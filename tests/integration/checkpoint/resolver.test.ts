import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { dirname } from 'node:path';
import { CheckpointManager } from '../../../src/checkpoint/manager';
import { CheckpointProcessManager } from '../../../src/checkpoint/process-manager';
import {
  CheckpointInvalidVersionError,
  CheckpointResolver,
  CheckpointUnknownVersionError,
} from '../../../src/checkpoint/resolver';
import { resolveCheckpointSocketPath } from '../../../src/checkpoint/socket-path';
import type { CheckpointManifest } from '../../../src/checkpoint/types';
import { cleanupDir, createFakeCheckpoint } from '../../helpers/checkpoint';
import { withTempDir } from '../../helpers/tmp';

const liveBundle = (version: string): string => `
const socketPath = process.env.VECTOR_CHECKPOINT_SOCKET;
const server = Bun.serve({
  unix: socketPath,
  routes: {
    '/_vector/health': {
      GET: () => Response.json({ status: 'ok', version: '${version}' }),
    },
    '/test': {
      GET: () => Response.json({ ok: true, version: '${version}' }),
    },
  },
  fetch(req) {
    return Response.json({ error: true, message: 'Not Found' }, { status: 404 });
  },
});
process.stdout.write('READY\\n');
process.on('SIGTERM', () => { server.stop(); process.exit(0); });
`;
const TEST_STORAGE_DIR = await withTempDir('vec-test-resolver-');
describe('CheckpointResolver', () => {
  let manager: CheckpointManager;
  let processManager: CheckpointProcessManager;
  let resolver: CheckpointResolver;
  beforeEach(async () => {
    await cleanupDir(TEST_STORAGE_DIR);
    manager = new CheckpointManager({ storageDir: TEST_STORAGE_DIR });
    processManager = new CheckpointProcessManager({ readyTimeoutMs: 5000, idleTimeoutMs: 60_000 });
    resolver = new CheckpointResolver(manager, processManager);
  });
  afterEach(async () => {
    await processManager.stopAll();
    await cleanupDir(TEST_STORAGE_DIR);
  });
  it('returns null when no checkpoints exist', async () => {
    const result = await resolver.resolve(new Request('http://localhost/test'));
    expect(result).toBeNull();
  });
  it('routes by version header and auto-spawns requested checkpoint', async () => {
    await createFakeCheckpoint(manager, '1.0.0', { bundle: liveBundle('1.0.0'), routes: [], pretty: false });
    expect(processManager.isRunning('1.0.0')).toBe(false);
    const result = await resolver.resolve(
      new Request('http://localhost/test', {
        headers: {
          'x-vector-checkpoint-version': '1.0.0',
        },
      })
    );
    expect(result).not.toBeNull();
    expect(dirname(result!.socketPath)).toBe(dirname(resolveCheckpointSocketPath(TEST_STORAGE_DIR, '1.0.0')));
    expect(result!.secret).toHaveLength(64);
    expect(processManager.isRunning('1.0.0')).toBe(true);
  });
  it('returns null when no version header is provided', async () => {
    await createFakeCheckpoint(manager, '1.0.0', { bundle: liveBundle('1.0.0'), routes: [], pretty: false });
    await manager.setActive('1.0.0');
    const result = await resolver.resolve(new Request('http://localhost/test'));
    expect(result).toBeNull();
  });
  it('throws CheckpointUnknownVersionError for unknown requested version header', async () => {
    await createFakeCheckpoint(manager, '1.0.0', { bundle: liveBundle('1.0.0'), routes: [], pretty: false });
    await expect(
      resolver.resolve(
        new Request('http://localhost/test', {
          headers: {
            'x-vector-checkpoint-version': '9.9.9',
          },
        })
      )
    ).rejects.toThrow(CheckpointUnknownVersionError);
  });
  it('rejects an invalid version header with CheckpointInvalidVersionError before any FS access', async () => {
    let readManifestCalls = 0;
    const countingManager = {
      async readManifest() {
        readManifestCalls += 1;
        throw new Error('FS should not be reached');
      },
      getStorageDir: () => TEST_STORAGE_DIR,
    } as any;
    const testResolver = new CheckpointResolver(countingManager, processManager);
    for (const headerValue of ['../x', 'a/b', "it's", 'x'.repeat(65)]) {
      await expect(
        testResolver.resolve(
          new Request('http://localhost/test', {
            headers: { 'x-vector-checkpoint-version': headerValue },
          })
        )
      ).rejects.toThrow(CheckpointInvalidVersionError);
    }
    expect(readManifestCalls).toBe(0);
  });
  it('treats a manifest version mismatch as unknown version without spawning', async () => {
    const fake = createFakeProcessManager();
    fake.spawnError = null;
    const mismatchedManager = {
      async readManifest(): Promise<CheckpointManifest> {
        return { version: 'v1', entrypoint: 'checkpoint.js', assets: [] } as unknown as CheckpointManifest;
      },
      getStorageDir: () => TEST_STORAGE_DIR,
    } as any;
    const testResolver = new CheckpointResolver(mismatchedManager, fake as any);
    await expect(
      testResolver.resolve(
        new Request('http://localhost/test', {
          headers: { 'x-vector-checkpoint-version': 'V1' },
        })
      )
    ).rejects.toThrow(CheckpointUnknownVersionError);
    expect(fake.spawnCount).toBe(0);
  });
  it('can route different requests to different versions via header', async () => {
    await createFakeCheckpoint(manager, '1.0.0', { bundle: liveBundle('1.0.0'), routes: [], pretty: false });
    await createFakeCheckpoint(manager, '2.0.0', { bundle: liveBundle('2.0.0'), routes: [], pretty: false });
    const first = await resolver.resolve(
      new Request('http://localhost/test', {
        headers: { 'x-vector-checkpoint-version': '1.0.0' },
      })
    );
    const second = await resolver.resolve(
      new Request('http://localhost/test', {
        headers: { 'x-vector-checkpoint-version': '2.0.0' },
      })
    );
    expect(dirname(first!.socketPath)).toBe(dirname(resolveCheckpointSocketPath(TEST_STORAGE_DIR, '1.0.0')));
    expect(dirname(second!.socketPath)).toBe(dirname(resolveCheckpointSocketPath(TEST_STORAGE_DIR, '2.0.0')));
    expect(processManager.getRunningVersions()).toHaveLength(2);
  });
});
interface FakeProcessManager {
  spawnCount: number;
  spawnError: Error | null;
  spawn(manifest: CheckpointManifest, storageDir: string): Promise<{ socketPath: string; pid: number }>;
  getRunning(version: string): { socketPath: string; pid: number } | undefined;
  markUsed(version: string): void;
  invalidate(version: string, pid: number): void;
}
function createFakeProcessManager(): FakeProcessManager {
  return {
    spawnCount: 0,
    spawnError: new Error('bundle boom'),
    async spawn() {
      this.spawnCount += 1;
      if (this.spawnError) {
        throw this.spawnError;
      }
      return { socketPath: '/tmp/fake.sock', pid: 1 };
    },
    getRunning: () => undefined,
    markUsed: () => {},
    invalidate: () => {},
  };
}
function createNotFoundManager(): any {
  return {
    async readManifest() {
      const err: any = new Error("ENOENT: no such file or directory, open 'manifest.json'");
      err.code = 'ENOENT';
      throw err;
    },
    getStorageDir: () => TEST_STORAGE_DIR,
  };
}
describe('CheckpointResolver start failures', () => {
  it('manifest ENOENT surfaces CheckpointUnknownVersionError (gateway 404 path)', async () => {
    const fake = createFakeProcessManager();
    const resolver = new CheckpointResolver(createNotFoundManager(), fake as any);
    await expect(
      resolver.resolve(new Request('http://localhost/test', { headers: { 'x-vector-checkpoint-version': '9.9.9' } }))
    ).rejects.toThrow(CheckpointUnknownVersionError);
    expect(fake.spawnCount).toBe(0);
  });
  it('spawn failure returns null (gateway 503 path) and logs via logger.error once per window', async () => {
    expect.hasAssertions();
    const fake = createFakeProcessManager();
    const resolver = new CheckpointResolver(
      {
        readManifest: async (): Promise<CheckpointManifest> => ({ version: '1.0.0' }) as CheckpointManifest,
        getStorageDir: () => TEST_STORAGE_DIR,
      } as any,
      fake as any
    );
    const errors: unknown[][] = [];
    const previousLevel = process.env.VECTOR_LOG_LEVEL;
    const originalError = console.error;
    process.env.VECTOR_LOG_LEVEL = 'error';
    console.error = (...args: unknown[]) => {
      errors.push(args);
    };
    try {
      const socketPath = await resolver.resolve(
        new Request('http://localhost/test', { headers: { 'x-vector-checkpoint-version': '1.0.0' } })
      );
      expect(socketPath).toBeNull();
    } finally {
      console.error = originalError;
      if (previousLevel === undefined) {
        delete process.env.VECTOR_LOG_LEVEL;
      } else {
        process.env.VECTOR_LOG_LEVEL = previousLevel;
      }
    }
    expect(errors).toHaveLength(1);
    expect(String(errors[0]![0])).toContain('[Checkpoint] Failed to start version 1.0.0: bundle boom');
  });

  it('spawn/materialization ENOENT records start failure with backoff (503) instead of CheckpointUnknownVersionError (404)', async () => {
    expect.hasAssertions();
    const fake = createFakeProcessManager();
    const enoent = Object.assign(new Error("ENOENT: no such file or directory, open 'blob'"), { code: 'ENOENT' });
    fake.spawnError = enoent;

    const resolver = new CheckpointResolver(
      {
        readManifest: async (): Promise<CheckpointManifest> => ({ version: '1.0.0' }) as CheckpointManifest,
        getStorageDir: () => TEST_STORAGE_DIR,
      } as any,
      fake as any
    );

    const request = new Request('http://localhost/test', {
      headers: { 'x-vector-checkpoint-version': '1.0.0' },
    });

    // Must return null (503) rather than throwing CheckpointUnknownVersionError (404).
    const first = await resolver.resolve(request);
    expect(first).toBeNull();
    expect(fake.spawnCount).toBe(1);

    // Backoff window must prevent re-spawning on immediate retry.
    const second = await resolver.resolve(request);
    expect(second).toBeNull();
    expect(fake.spawnCount).toBe(1);
  });
  it('negative cache: 100 requests within 1 s trigger at most 1 spawn', async () => {
    expect.hasAssertions();
    const fake = createFakeProcessManager();
    const resolver = new CheckpointResolver(
      {
        readManifest: async (): Promise<CheckpointManifest> => ({ version: '1.0.0' }) as CheckpointManifest,
        getStorageDir: () => TEST_STORAGE_DIR,
      } as any,
      fake as any
    );
    const originalError = console.error;
    console.error = () => {};
    try {
      const start = Date.now();
      let attempts = 0;
      while (Date.now() - start < 1000) {
        const socketPath = await resolver.resolve(
          new Request('http://localhost/test', { headers: { 'x-vector-checkpoint-version': '1.0.0' } })
        );
        expect(socketPath).toBeNull();
        attempts += 1;
        if (attempts >= 100) {
          break;
        }
      }
      expect(attempts).toBeGreaterThanOrEqual(100);
    } finally {
      console.error = originalError;
    }
    expect(fake.spawnCount).toBe(1);
  });
});
