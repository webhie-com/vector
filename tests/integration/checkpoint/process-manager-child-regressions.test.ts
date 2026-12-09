import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { existsSync, promises as fs, mkdtempSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { sha256Hex } from '../../../src/checkpoint/artifacts/hasher';
import { CheckpointForwarder } from '../../../src/checkpoint/forwarder';
import { CheckpointGateway } from '../../../src/checkpoint/gateway';
import { CheckpointManager } from '../../../src/checkpoint/manager';
import { CheckpointProcessManager } from '../../../src/checkpoint/process-manager';
import { CheckpointResolver } from '../../../src/checkpoint/resolver';
import type { CheckpointManifest } from '../../../src/checkpoint/types';
import { cleanupDir, createManifest, createTestCheckpoint } from '../../helpers/checkpoint';
import { expectElapsedBelow } from '../../helpers/timing';
import { withTempDir } from '../../helpers/tmp';
import { waitFor } from '../../helpers/wait';

const TEST_STORAGE_DIR = await withTempDir('vec-test-process-mgr-regression-');
const REAL_SPAWN = Bun.spawn;
const encoder = new TextEncoder();

function createChunkedReadyStdout(chunks: string[], delayMs = 5): ReadableStream<Uint8Array> {
  return new ReadableStream<Uint8Array>({
    async start(controller) {
      for (const chunk of chunks) {
        controller.enqueue(encoder.encode(chunk));
        await Bun.sleep(delayMs);
      }
      controller.close();
    },
  });
}

function createMockSpawnProcess(stdout: ReadableStream<Uint8Array>) {
  let resolveExit: ((code: number) => void) | null = null;
  const exited = new Promise<number>((resolve) => {
    resolveExit = resolve;
  });

  return {
    pid: 4242,
    stdout,
    stderr: null,
    exited,
    kill() {
      resolveExit?.(0);
    },
  };
}

function createProtocol2Child(body: string): string {
  return `
const socketPath = process.env.VECTOR_CHECKPOINT_SOCKET;
const nonce = process.env.VECTOR_CHECKPOINT_READY_NONCE;
${body}
process.stdout.write(JSON.stringify({ type: 'ready', nonce }) + '\\n');
process.on('SIGTERM', () => {
  try { server.stop(); } catch {}
  process.exit(0);
});
`;
}

async function createProtocol2Checkpoint(version: string, body: string): Promise<CheckpointManifest> {
  const versionDir = join(TEST_STORAGE_DIR, version);
  await fs.mkdir(versionDir, { recursive: true });
  const code = createProtocol2Child(body);
  await fs.writeFile(join(versionDir, 'checkpoint.js'), code, 'utf-8');
  const manifest: CheckpointManifest = {
    formatVersion: 1,
    version,
    createdAt: new Date().toISOString(),
    entrypoint: 'checkpoint.js',
    routes: [],
    assets: [],
    bundleHash: sha256Hex(new TextEncoder().encode(code)),
    bundleSize: Buffer.byteLength(code),
    readyProtocol: 2,
  };
  await fs.writeFile(join(versionDir, 'manifest.json'), JSON.stringify(manifest, null, 2), 'utf-8');
  return manifest;
}

const socketPathNonce = `const socketPath = process.env.VECTOR_CHECKPOINT_SOCKET;
const nonce = process.env.VECTOR_CHECKPOINT_READY_NONCE;
`;

async function createRawCheckpoint(version: string, code: string): Promise<CheckpointManifest> {
  const versionDir = join(TEST_STORAGE_DIR, version);
  await fs.mkdir(versionDir, { recursive: true });
  await fs.writeFile(join(versionDir, 'checkpoint.js'), code, 'utf-8');
  const manifest: CheckpointManifest = {
    formatVersion: 1,
    version,
    createdAt: new Date().toISOString(),
    entrypoint: 'checkpoint.js',
    routes: [],
    assets: [],
    bundleHash: sha256Hex(new TextEncoder().encode(code)),
    bundleSize: Buffer.byteLength(code),
    readyProtocol: 2,
  };
  await fs.writeFile(join(versionDir, 'manifest.json'), JSON.stringify(manifest, null, 2), 'utf-8');
  return manifest;
}

describe('CheckpointProcessManager child-process regressions', () => {
  let liveManager: CheckpointProcessManager;
  const childPids: number[] = [];

  beforeEach(async () => {
    await cleanupDir(TEST_STORAGE_DIR);
    (Bun as any).spawn = REAL_SPAWN;
    liveManager = new CheckpointProcessManager({ readyTimeoutMs: 5000, idleTimeoutMs: 600_000 });
  });

  afterEach(async () => {
    // Restore the real `Bun.spawn` unconditionally: the 'sweeps dead-pid
    // sockets' test mocks it mid-test, and a leaked mock (whose fake
    // `exited` never resolves) hangs every later file in the same
    // `bun test` process.
    (Bun as any).spawn = REAL_SPAWN;
    for (const pid of childPids) {
      try {
        process.kill(pid, 'SIGKILL');
      } catch {
        // Already gone
      }
    }
    childPids.length = 0;
    await liveManager.stopAll();
    await cleanupDir(TEST_STORAGE_DIR);
  });

  it('drains stdout continuously: 1000 requests to a 1 KB-logging route complete < 1 s each', async () => {
    expect.hasAssertions();
    const manifest = await createProtocol2Checkpoint(
      'flood',
      `const server = Bun.serve({
  unix: socketPath,
  routes: {
    '/_vector/health': { GET: () => Response.json({ status: 'ok' }) },
    '/log': {
      GET: () => {
        process.stdout.write('${'x'.repeat(1024)}\\n');
        return Response.json({ ok: true });
      },
    },
  },
  fetch: () => Response.json({ error: true }, { status: 404 }),
});`
    );
    const spawned = await liveManager.spawn(manifest, TEST_STORAGE_DIR);
    childPids.push(spawned.pid);

    let prefixed = 0;
    const originalWrite = process.stdout.write.bind(process.stdout);
    (process.stdout as any).write = (chunk: any) => {
      if (String(chunk).startsWith('[checkpoint flood] ')) {
        prefixed += 1;
      }
      return true;
    };
    try {
      for (let i = 0; i < 1000; i++) {
        const started = Date.now();
        const response = await fetch('http://localhost/log', { unix: spawned.socketPath } as any);
        expect(response.status).toBe(200);
        expectElapsedBelow(Date.now() - started, 1000);
      }
      // The response and the child's log line travel on different pipes (socket vs stdout), so the
      // last few lines can still be in flight when the last response arrives. Keep capturing until
      // every line has been forwarded; a line the parent dropped never arrives and fails below.
      // The lines arrive within a millisecond, so 3 s is plenty and stays inside the test timeout.
      await waitFor(() => prefixed >= 1000, { timeoutMs: 3000 }).catch(() => {});
    } finally {
      (process.stdout as any).write = originalWrite;
    }

    expect(prefixed).toBe(1000);
  }, 20_000);

  it('detects kill -9 crash: isRunning false within 100 ms and next spawn respawns', async () => {
    const manifest = await createProtocol2Checkpoint(
      'crash',
      `const server = Bun.serve({
  unix: socketPath,
  routes: {
    '/_vector/health': { GET: () => Response.json({ status: 'ok' }) },
    '/test': { GET: () => Response.json({ ok: true }) },
  },
  fetch: () => Response.json({ error: true }, { status: 404 }),
});`
    );
    const spawned = await liveManager.spawn(manifest, TEST_STORAGE_DIR);
    const firstPid = spawned.pid;

    const killAt = Date.now();
    process.kill(firstPid, 'SIGKILL');

    let detectedMs = -1;
    for (let i = 0; i < 100; i++) {
      if (!liveManager.isRunning('crash')) {
        detectedMs = Date.now() - killAt;
        break;
      }
      await Bun.sleep(2);
    }
    expect(detectedMs).toBeGreaterThanOrEqual(0);
    expectElapsedBelow(detectedMs, 100);
    expect(existsSync(spawned.socketPath)).toBe(false);

    const respawned = await liveManager.spawn(manifest, TEST_STORAGE_DIR);
    childPids.push(respawned.pid);
    expect(respawned.pid).not.toBe(firstPid);
    const response = await fetch('http://localhost/test', { unix: respawned.socketPath } as any);
    expect(response.status).toBe(200);
  });

  it(
    'SIGKILLs a SIGTERM-ignoring child after READY timeout and leaves no process/socket',
    async () => {
      const pidFile = join(TEST_STORAGE_DIR, 'stubborn.pid');
      const manifest = await createProtocol2Checkpoint(
        'stubborn',
        `require('node:fs').writeFileSync(${JSON.stringify(pidFile)}, String(process.pid));
// Never writes the ready handshake and ignores SIGTERM.
const server = { stop() {} };
process.on('SIGTERM', () => {});`
      );
      await fs.mkdir(TEST_STORAGE_DIR, { recursive: true });
      // Rewrite bundle without the trailing ready write (child never becomes ready).
      const rewritten = `require('node:fs').writeFileSync(${JSON.stringify(pidFile)}, String(process.pid));
process.on('SIGTERM', () => {});
setInterval(() => {}, 1000);
`;
      await fs.writeFile(join(TEST_STORAGE_DIR, 'stubborn', 'checkpoint.js'), rewritten);
      manifest.bundleHash = sha256Hex(new TextEncoder().encode(rewritten));
      manifest.bundleSize = Buffer.byteLength(rewritten);

      const timeoutManager = new CheckpointProcessManager({ readyTimeoutMs: 300, idleTimeoutMs: 600_000 });
      let rejected = false;
      try {
        await timeoutManager.spawn(manifest, TEST_STORAGE_DIR);
      } catch {
        rejected = true;
      }
      expect(rejected).toBe(true);
      await timeoutManager.stopAll();

      const childPid = Number(await fs.readFile(pidFile, 'utf-8'));
      const deadline = Date.now() + 6_000;
      let alive = true;
      while (Date.now() < deadline) {
        try {
          process.kill(childPid, 0);
          await Bun.sleep(20);
        } catch {
          alive = false;
          break;
        }
      }
      expect(alive).toBe(false);
      const versionEntries = await fs.readdir(join(TEST_STORAGE_DIR, 'stubborn'));
      expect(versionEntries.filter((entry) => entry.startsWith('run-') && entry.endsWith('.sock'))).toEqual([]);
    },
    { timeout: 20_000 }
  );

  it('early bare READY at module import does not resolve readiness for readyProtocol 2', async () => {
    const manifest = await createProtocol2Checkpoint(
      'early-ready',
      `process.stdout.write('READY\\n');
const server = Bun.serve({
  unix: socketPath,
  routes: { '/_vector/health': { GET: () => Response.json({ status: 'ok' }) } },
  fetch: () => Response.json({ error: true }, { status: 404 }),
});`
    );
    // Strip the trailing nonce handshake so the child only ever prints bare READY.
    const bundlePath = join(TEST_STORAGE_DIR, 'early-ready', 'checkpoint.js');
    const source = await fs.readFile(bundlePath, 'utf-8');
    const stripped = source.replace("process.stdout.write(JSON.stringify({ type: 'ready', nonce }) + '\\n');", '');
    await fs.writeFile(bundlePath, stripped);
    manifest.bundleHash = sha256Hex(new TextEncoder().encode(stripped));
    manifest.bundleSize = Buffer.byteLength(stripped);

    const shortManager = new CheckpointProcessManager({ readyTimeoutMs: 500, idleTimeoutMs: 600_000 });
    await expect(shortManager.spawn(manifest, TEST_STORAGE_DIR)).rejects.toThrow(/did not become ready/);
    await shortManager.stopAll();
  });

  it('legacy bare-READY bundles (no readyProtocol) still start', async () => {
    const manifest = await createTestCheckpoint(TEST_STORAGE_DIR, 'legacy-ready');
    const spawned = await liveManager.spawn(manifest, TEST_STORAGE_DIR);
    childPids.push(spawned.pid);
    expect(liveManager.isRunning('legacy-ready')).toBe(true);
    const response = await fetch('http://localhost/test', { unix: spawned.socketPath } as any);
    expect(response.status).toBe(200);
  });

  it('concurrent stop + spawn with a slow-exit child leaves the new socket healthy', async () => {
    expect.hasAssertions();
    const manifest = await createRawCheckpoint(
      'race',
      `${socketPathNonce}const server = Bun.serve({
  unix: socketPath,
  routes: { '/_vector/health': { GET: () => Response.json({ status: 'ok' }) } },
  fetch: () => Response.json({ error: true }, { status: 404 }),
});
process.stdout.write(JSON.stringify({ type: 'ready', nonce }) + '\\n');
// Exit only 1 s after SIGTERM so stop() is still in flight when spawn() runs.
process.on('SIGTERM', () => {
  setTimeout(() => {
    try { server.stop(); } catch {}
    process.exit(0);
  }, 1000);
});`
    );

    const first = await liveManager.spawn(manifest, TEST_STORAGE_DIR);
    childPids.push(first.pid);

    const stopPromise = liveManager.stop('race');
    const respawnPromise = liveManager.spawn(manifest, TEST_STORAGE_DIR);
    const [, respawned] = await Promise.all([stopPromise, respawnPromise]);
    childPids.push(respawned.pid);

    expect(respawned.pid).not.toBe(first.pid);
    expect(existsSync(respawned.socketPath)).toBe(true);
    const health = await fetch('http://localhost/_vector/health', { unix: respawned.socketPath } as any);
    expect(health.status).toBe(200);
  });

  it('two managers sharing a storageDir keep independent sockets', async () => {
    const manifest = await createProtocol2Checkpoint(
      'dual',
      `const server = Bun.serve({
  unix: socketPath,
  routes: { '/_vector/health': { GET: () => Response.json({ status: 'ok' }) } },
  fetch: () => Response.json({ error: true }, { status: 404 }),
});`
    );
    const managerB = new CheckpointProcessManager({ readyTimeoutMs: 5000, idleTimeoutMs: 600_000 });

    const a = await liveManager.spawn(manifest, TEST_STORAGE_DIR);
    const b = await managerB.spawn(manifest, TEST_STORAGE_DIR);
    childPids.push(a.pid, b.pid);

    expect(a.socketPath).not.toBe(b.socketPath);

    await managerB.stop('dual');
    expect(existsSync(a.socketPath)).toBe(true);
    const response = await fetch('http://localhost/_vector/health', { unix: a.socketPath } as any);
    expect(response.status).toBe(200);

    await managerB.stopAll();
  });

  it('stopAll during a slow READY terminates the child and closes the manager', async () => {
    expect.hasAssertions();
    const pidFile = join(TEST_STORAGE_DIR, 'slow-ready.pid');
    const manifest = await createRawCheckpoint(
      'slow-ready',
      `require('node:fs').writeFileSync(${JSON.stringify(pidFile)}, String(process.pid));
${socketPathNonce}await new Promise((resolve) => setTimeout(resolve, 500));
const server = Bun.serve({
  unix: socketPath,
  routes: { '/_vector/health': { GET: () => Response.json({ status: 'ok' }) } },
  fetch: () => Response.json({ error: true }, { status: 404 }),
});
process.stdout.write(JSON.stringify({ type: 'ready', nonce }) + '\\n');
process.on('SIGTERM', () => {
  try { server.stop(); } catch {}
  process.exit(0);
});`
    );

    const spawnPromise = liveManager.spawn(manifest, TEST_STORAGE_DIR).catch((err) => err);
    await Bun.sleep(100);
    await liveManager.stopAll();

    const result = await spawnPromise;
    expect(result).toBeInstanceOf(Error);
    expect(liveManager.isRunning('slow-ready')).toBe(false);

    const childPid = Number(await fs.readFile(pidFile, 'utf-8'));
    childPids.push(childPid);
    const deadline = Date.now() + 3_000;
    let alive = true;
    while (Date.now() < deadline) {
      try {
        process.kill(childPid, 0);
        await Bun.sleep(20);
      } catch {
        alive = false;
        break;
      }
    }
    expect(alive).toBe(false);
    const versionEntries = await fs.readdir(join(TEST_STORAGE_DIR, 'slow-ready'));
    expect(versionEntries.filter((entry) => entry.startsWith('run-') && entry.endsWith('.sock'))).toEqual([]);
    await expect(liveManager.spawn(manifest, TEST_STORAGE_DIR)).rejects.toThrow(/closed/);
  }, 15_000);

  it('streaming response longer than idleTimeoutMs completes, then child stops', async () => {
    await createProtocol2Checkpoint(
      'stream',
      `const server = Bun.serve({
  unix: socketPath,
  routes: {
    '/_vector/health': { GET: () => Response.json({ status: 'ok' }) },
    '/stream': {
      GET: () => new Response(new ReadableStream({
        async start(controller) {
          for (let i = 0; i < 5; i++) {
            controller.enqueue(new TextEncoder().encode('chunk' + i + '\\n'));
            await new Promise((resolve) => setTimeout(resolve, 200));
          }
          controller.enqueue(new TextEncoder().encode('done\\n'));
          controller.close();
        },
      })),
    },
  },
  fetch: () => Response.json({ error: true }, { status: 404 }),
});`
    );

    const manager = new CheckpointManager({ storageDir: TEST_STORAGE_DIR });
    const idleManager = new CheckpointProcessManager({ readyTimeoutMs: 5000, idleTimeoutMs: 200 });
    const resolver = new CheckpointResolver(manager, idleManager);
    const gateway = new CheckpointGateway(resolver, new CheckpointForwarder(), idleManager);

    try {
      const response = await gateway.handle(
        new Request('http://localhost/stream', { headers: { 'x-vector-checkpoint-version': 'stream' } })
      );
      expect(response).not.toBeNull();
      const running = idleManager.getRunning('stream');
      if (running) {
        childPids.push(running.pid);
      }

      const text = await response!.text();
      expect(text).toContain('done');

      const deadline = Date.now() + 5_000;
      while (idleManager.isRunning('stream') && Date.now() < deadline) {
        await Bun.sleep(25);
      }
      expect(idleManager.isRunning('stream')).toBe(false);
    } finally {
      await idleManager.stopAll();
    }
  }, 15_000);

  it('spawns with PATH unset via absolute execPath', async () => {
    const savedPath = process.env.PATH;
    try {
      process.env.PATH = '';
      const manifest = await createProtocol2Checkpoint(
        'no-path',
        `const server = Bun.serve({
  unix: socketPath,
  routes: { '/_vector/health': { GET: () => Response.json({ status: 'ok' }) } },
  fetch: () => Response.json({ error: true }, { status: 404 }),
});`
      );
      const spawned = await liveManager.spawn(manifest, TEST_STORAGE_DIR);
      childPids.push(spawned.pid);
      const response = await fetch('http://localhost/_vector/health', { unix: spawned.socketPath } as any);
      expect(response.status).toBe(200);
    } finally {
      process.env.PATH = savedPath;
    }
  });

  it('sweeps dead-pid sockets and enforces a 0700 user-owned socket dir', async () => {
    // mkdtemp keeps the override root short enough that `root + fallback
    // filename` stays within 103 bytes even under macOS's long $TMPDIR.
    const rootDir = mkdtempSync(join(tmpdir(), 'vsw-'));
    const savedOverride = process.env.VECTOR_CHECKPOINT_SOCKET_DIR;
    process.env.VECTOR_CHECKPOINT_SOCKET_DIR = rootDir;
    try {
      await fs.mkdir(rootDir, { recursive: true, mode: 0o700 });
      const stalePath = join(rootDir, 'vector-sweep-0123456789abcdef-999999-aabbccdd.sock');
      await fs.writeFile(stalePath, 'stale');

      const longStorageDir = join(TEST_STORAGE_DIR, 'a'.repeat(120), 'b'.repeat(120));
      const manifest = await createManifest('sweep', longStorageDir);

      const sweepManager = new CheckpointProcessManager({ readyTimeoutMs: 1000 });
      (Bun as any).spawn = () => createMockSpawnProcess(createChunkedReadyStdout(['READY\n']));
      const spawned = await sweepManager.spawn(manifest, longStorageDir);

      expect(existsSync(stalePath)).toBe(false);
      expect(spawned.socketPath.startsWith(rootDir)).toBe(true);
      expect(Buffer.byteLength(spawned.socketPath, 'utf8')).toBeLessThanOrEqual(103);

      const stat = statSync(rootDir);
      expect(stat.mode & 0o777).toBe(0o700);
      if (typeof process.getuid === 'function') {
        expect(stat.uid).toBe(process.getuid());
      }
    } finally {
      (Bun as any).spawn = REAL_SPAWN;
      if (savedOverride === undefined) {
        delete process.env.VECTOR_CHECKPOINT_SOCKET_DIR;
      } else {
        process.env.VECTOR_CHECKPOINT_SOCKET_DIR = savedOverride;
      }
      await fs.rm(rootDir, { recursive: true, force: true });
    }
  });

  it('stopAll stops running children concurrently and awaits in-progress stops', async () => {
    const slowExitBody = `${socketPathNonce}const server = Bun.serve({
  unix: socketPath,
  routes: { '/_vector/health': { GET: () => Response.json({ status: 'ok' }) } },
  fetch: () => Response.json({ error: true }, { status: 404 }),
});
process.stdout.write(JSON.stringify({ type: 'ready', nonce }) + '\\n');
process.on('SIGTERM', () => {
  setTimeout(() => {
    try { server.stop(); } catch {}
    process.exit(0);
  }, 350);
});`;

    const m1 = await createRawCheckpoint('conc-1', slowExitBody);
    const m2 = await createRawCheckpoint('conc-2', slowExitBody);
    const m3 = await createRawCheckpoint('conc-3', slowExitBody);

    const s1 = await liveManager.spawn(m1, TEST_STORAGE_DIR);
    const s2 = await liveManager.spawn(m2, TEST_STORAGE_DIR);
    const s3 = await liveManager.spawn(m3, TEST_STORAGE_DIR);
    childPids.push(s1.pid, s2.pid, s3.pid);

    // Begin an in-progress stop for conc-1 (removes it from `running`, puts it in `stopping`).
    const inProgressStop = liveManager.stop('conc-1');
    const started = Date.now();
    await liveManager.stopAll();
    const elapsed = Date.now() - started;
    await inProgressStop;

    // 3 children x 350ms sequential would be >= 1050ms; concurrent stopAll finishes well under 900ms.
    expectElapsedBelow(elapsed, 900);

    // Crucially, conc-1 (which was already in `stopping`) MUST have finished exiting before stopAll returned.
    for (const pid of [s1.pid, s2.pid, s3.pid]) {
      let alive = true;
      try {
        process.kill(pid, 0);
      } catch {
        alive = false;
      }
      expect(alive).toBe(false);
    }
  });

  it('invalidate(version, pid) best-effort SIGTERMs the invalidated child so it is not orphaned', async () => {
    const manifest = await createProtocol2Checkpoint(
      'orphan-check',
      `const server = Bun.serve({
  unix: socketPath,
  routes: { '/_vector/health': { GET: () => Response.json({ status: 'ok' }) } },
  fetch: () => Response.json({ error: true }, { status: 404 }),
});`
    );
    const spawned = await liveManager.spawn(manifest, TEST_STORAGE_DIR);
    childPids.push(spawned.pid);

    liveManager.invalidate('orphan-check', spawned.pid);
    expect(liveManager.isRunning('orphan-check')).toBe(false);

    const deadline = Date.now() + 2_000;
    let alive = true;
    while (Date.now() < deadline) {
      try {
        process.kill(spawned.pid, 0);
        await Bun.sleep(15);
      } catch {
        alive = false;
        break;
      }
    }
    expect(alive).toBe(false);
  });
});
