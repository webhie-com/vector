import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { existsSync, promises as fs } from 'node:fs';
import { join } from 'node:path';
import { sha256Hex } from '../src/checkpoint/artifacts/hasher';
import { CheckpointProcessManager } from '../src/checkpoint/process-manager';
import type { CheckpointManifest } from '../src/checkpoint/types';
import { createTestCheckpoint } from './checkpoint-process-manager.test';

const TEST_STORAGE_DIR = join(process.cwd(), '.vector/test-process-mgr-regression');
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
    const defaultSocketPath = join(longStorageDir, 'long-path', 'run.sock');
    let socketFromEnv = '';

    (Bun as any).spawn = (_cmd: string[], options: { env?: Record<string, string> }) => {
      socketFromEnv = options.env?.VECTOR_CHECKPOINT_SOCKET ?? '';
      return createMockSpawnProcess(createChunkedReadyStdout(['READY\n']));
    };

    const spawned = await processManager.spawn(manifest, longStorageDir);

    if (process.platform === 'win32') {
      expect(spawned.socketPath).toBe(defaultSocketPath);
      return;
    }

    expect(spawned.socketPath).not.toBe(defaultSocketPath);
    expect(spawned.socketPath).toBe(socketFromEnv);
    expect(Buffer.byteLength(spawned.socketPath, 'utf8')).toBeLessThanOrEqual(103);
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

describe('CheckpointProcessManager child-process regressions', () => {
  let liveManager: CheckpointProcessManager;
  const childPids: number[] = [];

  beforeEach(async () => {
    await cleanup();
    (Bun as any).spawn = REAL_SPAWN;
    liveManager = new CheckpointProcessManager({ readyTimeoutMs: 5000, idleTimeoutMs: 600_000 });
  });

  afterEach(async () => {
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
      expect(existsSync(join(TEST_STORAGE_DIR, 'stubborn', 'run.sock'))).toBe(false);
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
});
