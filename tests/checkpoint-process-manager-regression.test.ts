import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { existsSync, promises as fs, mkdtempSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { sha256Hex } from '../src/checkpoint/artifacts/hasher';
import { CheckpointForwarder } from '../src/checkpoint/forwarder';
import { CheckpointGateway } from '../src/checkpoint/gateway';
import { CheckpointManager } from '../src/checkpoint/manager';
import { CheckpointProcessManager } from '../src/checkpoint/process-manager';
import { CheckpointResolver } from '../src/checkpoint/resolver';
import type { CheckpointManifest } from '../src/checkpoint/types';
import { createTestCheckpoint } from './checkpoint-process-manager.test';
import { withTempDir } from './helpers/tmp';

const TEST_STORAGE_DIR = await withTempDir('vec-test-process-mgr-regression-');
const REAL_SPAWN = Bun.spawn;
const encoder = new TextEncoder();

async function cleanup(): Promise<void> {
  if (existsSync(TEST_STORAGE_DIR)) {
    await fs.rm(TEST_STORAGE_DIR, { recursive: true, force: true });
  }
}

async function createManifest(version: string, storageDir = TEST_STORAGE_DIR): Promise<CheckpointManifest> {
  const versionDir = join(storageDir, version);
  await fs.mkdir(versionDir, { recursive: true });
  const code = '// mocked spawn target';
  await fs.writeFile(join(versionDir, 'checkpoint.js'), code, 'utf-8');

  return {
    formatVersion: 1,
    version,
    createdAt: new Date().toISOString(),
    entrypoint: 'checkpoint.js',
    routes: [],
    assets: [],
    bundleHash: sha256Hex(new TextEncoder().encode(code)),
    bundleSize: Buffer.byteLength(code),
  };
}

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

describe('CheckpointProcessManager regression', () => {
  let processManager: CheckpointProcessManager;
  let originalSpawn: typeof Bun.spawn;

  beforeEach(async () => {
    await cleanup();
    processManager = new CheckpointProcessManager({ readyTimeoutMs: 1000 });
    originalSpawn = Bun.spawn;
  });

  afterEach(async () => {
    (Bun as any).spawn = originalSpawn;
    await processManager.stopAll();
    await cleanup();
  });

  it('spawn succeeds when READY is chunked across stdout segments', async () => {
    const manifest = await createManifest('chunked-ready');
    let spawnCallCount = 0;

    (Bun as any).spawn = () => {
      spawnCallCount += 1;
      return createMockSpawnProcess(createChunkedReadyStdout(['REA', 'DY']));
    };

    const spawned = await processManager.spawn(manifest, TEST_STORAGE_DIR);

    expect(spawned.version).toBe('chunked-ready');
    expect(spawned.pid).toBe(4242);
    expect(spawnCallCount).toBe(1);
    expect(processManager.isRunning('chunked-ready')).toBe(true);
  });

  it('spawn rejects when chunked JSON error arrives before READY', async () => {
    const manifest = await createManifest('chunked-error');
    let spawnCallCount = 0;

    (Bun as any).spawn = () => {
      spawnCallCount += 1;
      return createMockSpawnProcess(createChunkedReadyStdout(['{"type":"error","mes', 'sage":"startup failed"}\n']));
    };

    await expect(processManager.spawn(manifest, TEST_STORAGE_DIR)).rejects.toThrow('startup failed');
    expect(spawnCallCount).toBe(1);
    expect(processManager.isRunning('chunked-error')).toBe(false);
  });

  it('uses a short socket path when the checkpoint storage path is too long', async () => {
    const longStorageDir = join(TEST_STORAGE_DIR, 'a'.repeat(120), 'b'.repeat(120));
    const manifest = await createManifest('long-path', longStorageDir);
    let socketFromEnv = '';

    (Bun as any).spawn = (_cmd: string[], options: { env?: Record<string, string> }) => {
      socketFromEnv = options.env?.VECTOR_CHECKPOINT_SOCKET ?? '';
      return createMockSpawnProcess(createChunkedReadyStdout(['READY\n']));
    };

    const spawned = await processManager.spawn(manifest, longStorageDir);

    expect(spawned.socketPath).not.toContain(longStorageDir);
    expect(spawned.socketPath).toBe(socketFromEnv);
    expect(Buffer.byteLength(spawned.socketPath, 'utf8')).toBeLessThanOrEqual(103);
    expect(spawned.socketPath).toMatch(/vector-[0-9a-f]{16}-\d+-[0-9a-f]{8}\.sock$/);
  });

  it('spawn rejects a tampered bundle with a hash mismatch and starts no child process', async () => {
    const manifest = await createManifest('tampered');
    let spawnCallCount = 0;

    (Bun as any).spawn = () => {
      spawnCallCount += 1;
      return createMockSpawnProcess(createChunkedReadyStdout(['READY\n']));
    };

    const bundlePath = join(TEST_STORAGE_DIR, 'tampered', 'checkpoint.js');
    const bytes = await fs.readFile(bundlePath);
    bytes[0] = bytes[0] === 0x2f ? 0x2d : 0x2f;
    await fs.writeFile(bundlePath, bytes);

    await expect(processManager.spawn(manifest, TEST_STORAGE_DIR)).rejects.toThrow(/bundle hash mismatch/);
    expect(spawnCallCount).toBe(0);
    expect(processManager.isRunning('tampered')).toBe(false);
  });

  it('spawn rejects an unsafe manifest entrypoint without starting a child process', async () => {
    const manifest = await createManifest('unsafe-entrypoint');
    let spawnCallCount = 0;

    (Bun as any).spawn = () => {
      spawnCallCount += 1;
      return createMockSpawnProcess(createChunkedReadyStdout(['READY\n']));
    };

    for (const entrypoint of ['../checkpoint.js', 'nested/checkpoint.js', '..']) {
      await expect(
        processManager.spawn({ ...manifest, version: 'unsafe-entrypoint', entrypoint }, TEST_STORAGE_DIR)
      ).rejects.toThrow(/Invalid checkpoint entrypoint/);
    }
    expect(spawnCallCount).toBe(0);
  });
});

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
    await cleanup();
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
    await cleanup();
  });

  it('drains stdout continuously: 1000 requests to a 1 KB-logging route complete < 1 s each', async () => {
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

    const captured: string[] = [];
    const originalWrite = process.stdout.write.bind(process.stdout);
    (process.stdout as any).write = (chunk: any) => {
      captured.push(String(chunk));
      return true;
    };
    try {
      for (let i = 0; i < 1000; i++) {
        const started = Date.now();
        const response = await fetch('http://localhost/log', { unix: spawned.socketPath } as any);
        expect(response.status).toBe(200);
        expect(Date.now() - started).toBeLessThan(1000);
      }
    } finally {
      (process.stdout as any).write = originalWrite;
    }

    const prefixed = captured.filter((line) => line.startsWith('[checkpoint flood] '));
    expect(prefixed.length).toBeGreaterThanOrEqual(1000);
  });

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
    expect(detectedMs).toBeLessThan(100);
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
    const manifest = await createTestCheckpoint('legacy-ready', { storageDir: TEST_STORAGE_DIR });
    const spawned = await liveManager.spawn(manifest, TEST_STORAGE_DIR);
    childPids.push(spawned.pid);
    expect(liveManager.isRunning('legacy-ready')).toBe(true);
    const response = await fetch('http://localhost/test', { unix: spawned.socketPath } as any);
    expect(response.status).toBe(200);
  });

  it('concurrent stop + spawn with a slow-exit child leaves the new socket healthy', async () => {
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
});
