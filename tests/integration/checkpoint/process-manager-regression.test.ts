import { afterEach, beforeEach, describe, expect, it, spyOn } from 'bun:test';
import { existsSync, promises as fs } from 'node:fs';
import { join } from 'node:path';
import { CheckpointProcessManager } from '../../../src/checkpoint/process-manager';
import { cleanupDir, createManifest } from '../../helpers/checkpoint';
import { withTempDir } from '../../helpers/tmp';

const TEST_STORAGE_DIR = await withTempDir('vec-test-process-mgr-regression-');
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
describe('CheckpointProcessManager regression', () => {
  let processManager: CheckpointProcessManager;
  let originalSpawn: typeof Bun.spawn;
  beforeEach(async () => {
    await cleanupDir(TEST_STORAGE_DIR);
    processManager = new CheckpointProcessManager({ readyTimeoutMs: 1000 });
    originalSpawn = Bun.spawn;
  });
  afterEach(async () => {
    (Bun as any).spawn = originalSpawn;
    await processManager.stopAll();
    await cleanupDir(TEST_STORAGE_DIR);
  });
  it('spawn succeeds when READY is chunked across stdout segments', async () => {
    expect.hasAssertions();
    const manifest = await createManifest('chunked-ready', TEST_STORAGE_DIR);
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
    expect.hasAssertions();
    const manifest = await createManifest('chunked-error', TEST_STORAGE_DIR);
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
    expect.hasAssertions();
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
    expect.hasAssertions();
    const manifest = await createManifest('tampered', TEST_STORAGE_DIR);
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
    expect.hasAssertions();
    const manifest = await createManifest('unsafe-entrypoint', TEST_STORAGE_DIR);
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

  it('clears the STOP_TIMEOUT_MS timer when a child exits cleanly during stop()', async () => {
    expect.hasAssertions();
    const manifest = await createManifest('timer-clear', TEST_STORAGE_DIR);
    (Bun as any).spawn = () => createMockSpawnProcess(createChunkedReadyStdout(['READY\n']));

    await processManager.spawn(manifest, TEST_STORAGE_DIR);

    const clearSpy = spyOn(globalThis, 'clearTimeout');
    try {
      await processManager.stop('timer-clear');
      // At least the idle timer and the STOP_TIMEOUT_MS termination timer are cleared.
      expect(clearSpy.mock.calls.length).toBeGreaterThanOrEqual(2);
    } finally {
      clearSpy.mockRestore();
    }
  });

  it('does not call Bun.spawn when stopAll() closes the manager during pre-spawn async work', async () => {
    expect.hasAssertions();
    const manifest = await createManifest('closed-before-spawn', TEST_STORAGE_DIR);

    let releaseExit!: (code: number) => void;
    let spawnCallCount = 0;
    (Bun as any).spawn = () => {
      spawnCallCount += 1;
      const exited = new Promise<number>((resolve) => {
        releaseExit = resolve;
      });
      return {
        pid: 4242 + spawnCallCount,
        stdout: createChunkedReadyStdout(['READY\n']),
        stderr: null,
        exited,
        kill() {
          // Intentionally keep exit pending until test releases it.
        },
      };
    };

    await processManager.spawn(manifest, TEST_STORAGE_DIR);
    expect(spawnCallCount).toBe(1);

    // Start stopping the first child (exit stays pending).
    const stopPromise = processManager.stop('closed-before-spawn');
    // Start a respawn that blocks awaiting `this.stopping.get(version)`.
    const respawnPromise = processManager.spawn(manifest, TEST_STORAGE_DIR).catch((err) => err);
    await Bun.sleep(10);

    // Close the manager while `doSpawn` is still waiting before `Bun.spawn()`.
    const stopAllPromise = processManager.stopAll();
    releaseExit(0);
    await Promise.all([stopPromise, stopAllPromise]);

    const result = await respawnPromise;
    expect(result).toBeInstanceOf(Error);
    expect((result as Error).message).toContain('closed');
    // Crucial: the second spawn must have aborted BEFORE calling Bun.spawn().
    expect(spawnCallCount).toBe(1);
  });

  it('sweepStaleSockets refuses symlinked directories via lstatSync', async () => {
    expect.hasAssertions();
    const realTargetDir = join(TEST_STORAGE_DIR, 'real-socket-target');
    const symlinkDir = join(TEST_STORAGE_DIR, 'symlink-socket-dir');
    await fs.mkdir(realTargetDir, { recursive: true });
    const protectedSocket = join(realTargetDir, 'vector-sym-0123456789abcdef-999999-deadbeef.sock');
    await fs.writeFile(protectedSocket, 'do-not-delete');
    await fs.symlink(realTargetDir, symlinkDir);

    const savedOverride = process.env.VECTOR_CHECKPOINT_SOCKET_DIR;
    process.env.VECTOR_CHECKPOINT_SOCKET_DIR = symlinkDir;
    try {
      const symlinkManager = new CheckpointProcessManager({ readyTimeoutMs: 1000 });
      await symlinkManager.stopAll();
      expect(existsSync(protectedSocket)).toBe(true);
    } finally {
      if (savedOverride === undefined) {
        delete process.env.VECTOR_CHECKPOINT_SOCKET_DIR;
      } else {
        process.env.VECTOR_CHECKPOINT_SOCKET_DIR = savedOverride;
      }
    }
  });
});
