import { afterEach, beforeEach, describe, expect, it, spyOn } from 'bun:test';
import { existsSync, promises as fs } from 'node:fs';
import { dirname, join } from 'node:path';
import { sha256Hex } from '../../../src/checkpoint/artifacts/hasher';
import { CheckpointProcessManager } from '../../../src/checkpoint/process-manager';
import { resolveCheckpointSocketPath } from '../../../src/checkpoint/socket-path';
import type { CheckpointManifest } from '../../../src/checkpoint/types';
import { logger } from '../../../src/utils/logger';
import { cleanupDir, createTestCheckpoint } from '../../helpers/checkpoint';
import { withTempDir } from '../../helpers/tmp';
import { waitFor } from '../../helpers/wait';

const TEST_STORAGE_DIR = await withTempDir('vec-test-process-mgr-');
const EMPTY_BUNDLE_HASH = sha256Hex(new TextEncoder().encode(''));

describe('CheckpointProcessManager', () => {
  let processManager: CheckpointProcessManager;

  beforeEach(async () => {
    await cleanupDir(TEST_STORAGE_DIR);
    processManager = new CheckpointProcessManager(5000);
  });

  afterEach(async () => {
    await processManager.stopAll();
    await cleanupDir(TEST_STORAGE_DIR);
  });

  describe('spawn', () => {
    it('starts a checkpoint child process', async () => {
      const manifest = await createTestCheckpoint(TEST_STORAGE_DIR, '1.0.0');
      const spawned = await processManager.spawn(manifest, TEST_STORAGE_DIR);

      expect(spawned.version).toBe('1.0.0');
      expect(spawned.pid).toBeGreaterThan(0);
      expect(dirname(spawned.socketPath)).toBe(dirname(resolveCheckpointSocketPath(TEST_STORAGE_DIR, '1.0.0')));
      expect(spawned.socketPath).toMatch(/(?:run|vector-[0-9a-f]{16})-\d+-[0-9a-f]{8}\.sock$/);
      expect(spawned.secret).toMatch(/^[0-9a-f]{64}$/);
    });

    it('logs a one-time warning when spawning a pre-context-auth manifest (readyProtocol 3)', async () => {
      expect.hasAssertions();
      const warnSpy = spyOn(logger, 'warn').mockImplementation(() => {});
      try {
        const manifest = await createTestCheckpoint(TEST_STORAGE_DIR, '1.0.0', { readyProtocol: 3 });
        await processManager.spawn(manifest, TEST_STORAGE_DIR);
        await processManager.stop('1.0.0');
        await processManager.spawn(manifest, TEST_STORAGE_DIR);

        expect(warnSpy).toHaveBeenCalledTimes(1);
        const message = String(warnSpy.mock.calls[0]![0]);
        expect(message).toContain('readyProtocol 3');
        expect(message.toLowerCase()).toContain('re-publish');
      } finally {
        warnSpy.mockRestore();
      }
    });

    it('returns existing checkpoint if already running', async () => {
      const manifest = await createTestCheckpoint(TEST_STORAGE_DIR, '1.0.0');
      const first = await processManager.spawn(manifest, TEST_STORAGE_DIR);
      const second = await processManager.spawn(manifest, TEST_STORAGE_DIR);

      expect(first.pid).toBe(second.pid);
    });

    it('throws when bundle file does not exist', async () => {
      const manifest: CheckpointManifest = {
        formatVersion: 1,
        version: '1.0.0',
        createdAt: new Date().toISOString(),
        entrypoint: 'nonexistent.js',
        routes: [],
        assets: [],
        bundleHash: EMPTY_BUNDLE_HASH,
        bundleSize: 0,
      };

      await fs.mkdir(join(TEST_STORAGE_DIR, '1.0.0'), { recursive: true });

      await expect(processManager.spawn(manifest, TEST_STORAGE_DIR)).rejects.toThrow('not found');
    });

    it('materializes declared assets before process start', async () => {
      const manifest = await createTestCheckpoint(TEST_STORAGE_DIR, '1.2.0', { includeAsset: true });
      await processManager.spawn(manifest, TEST_STORAGE_DIR);

      expect(manifest.assets[0]).toBeDefined();
      const logicalPath = manifest.assets[0]!.logicalPath;
      const materializedPath = join(TEST_STORAGE_DIR, '1.2.0', '_materialized', logicalPath);
      expect(existsSync(materializedPath)).toBe(true);
      const materialized = await fs.readFile(materializedPath, 'utf-8');
      expect(materialized).toContain('"asset-materialization"');
    });
  });

  describe('isRunning', () => {
    it('returns false for unknown version', () => {
      expect(processManager.isRunning('1.0.0')).toBe(false);
    });

    it('returns true after spawn', async () => {
      const manifest = await createTestCheckpoint(TEST_STORAGE_DIR, '1.0.0');
      await processManager.spawn(manifest, TEST_STORAGE_DIR);

      expect(processManager.isRunning('1.0.0')).toBe(true);
    });

    it('returns false after stop', async () => {
      const manifest = await createTestCheckpoint(TEST_STORAGE_DIR, '1.0.0');
      await processManager.spawn(manifest, TEST_STORAGE_DIR);
      await processManager.stop('1.0.0');

      expect(processManager.isRunning('1.0.0')).toBe(false);
    });
  });

  describe('stop', () => {
    it('stops a running checkpoint process', async () => {
      const manifest = await createTestCheckpoint(TEST_STORAGE_DIR, '1.0.0');
      await processManager.spawn(manifest, TEST_STORAGE_DIR);

      expect(processManager.isRunning('1.0.0')).toBe(true);
      await processManager.stop('1.0.0');
      expect(processManager.isRunning('1.0.0')).toBe(false);
    });

    it('is a no-op for unknown version', async () => {
      await processManager.stop('nonexistent');
      // Should not throw
    });
  });

  describe('stopAll', () => {
    it('stops all running checkpoints', async () => {
      const manifest1 = await createTestCheckpoint(TEST_STORAGE_DIR, '1.0.0');
      const manifest2 = await createTestCheckpoint(TEST_STORAGE_DIR, '1.1.0');

      await processManager.spawn(manifest1, TEST_STORAGE_DIR);
      await processManager.spawn(manifest2, TEST_STORAGE_DIR);

      expect(processManager.getRunningVersions()).toHaveLength(2);

      await processManager.stopAll();

      expect(processManager.getRunningVersions()).toHaveLength(0);
    });
  });

  describe('health', () => {
    it('returns true for a healthy running checkpoint', async () => {
      const manifest = await createTestCheckpoint(TEST_STORAGE_DIR, '1.0.0');
      await processManager.spawn(manifest, TEST_STORAGE_DIR);

      const healthy = await processManager.health('1.0.0');
      expect(healthy).toBe(true);
    });

    it('returns false for unknown version', async () => {
      const healthy = await processManager.health('nonexistent');
      expect(healthy).toBe(false);
    });

    it('returns false after stop', async () => {
      const manifest = await createTestCheckpoint(TEST_STORAGE_DIR, '1.0.0');
      await processManager.spawn(manifest, TEST_STORAGE_DIR);
      await processManager.stop('1.0.0');

      const healthy = await processManager.health('1.0.0');
      expect(healthy).toBe(false);
    });

    it('sends x-vector-checkpoint-auth to auth-enforcing children and does not follow redirects', async () => {
      let externalHits = 0;
      const externalServer = Bun.serve({
        port: 0,
        hostname: '127.0.0.1',
        fetch() {
          externalHits += 1;
          return new Response('ok', { status: 200 });
        },
      });

      try {
        const authBundle = `
const socketPath = process.env.VECTOR_CHECKPOINT_SOCKET;
const secret = process.env.VECTOR_CHECKPOINT_SECRET;
const nonce = process.env.VECTOR_CHECKPOINT_READY_NONCE;
const server = Bun.serve({
  unix: socketPath,
  routes: {
    '/_vector/health': {
      GET: (req) => {
        if (req.headers.get('x-vector-checkpoint-auth') !== secret) {
          return new Response('Forbidden', { status: 403 });
        }
        return Response.json({ status: 'ok' });
      },
    },
  },
  fetch: () => new Response('not found', { status: 404 }),
});
process.stdout.write(JSON.stringify({ type: 'ready', nonce }) + '\\n');
process.on('SIGTERM', () => { server.stop(); process.exit(0); });
`;
        const authManifest = await createTestCheckpoint(TEST_STORAGE_DIR, '1.0.0', {
          bundle: authBundle,
          readyProtocol: 4,
        });
        await processManager.spawn(authManifest, TEST_STORAGE_DIR);
        expect(await processManager.health('1.0.0')).toBe(true);

        const redirectUrl = `http://127.0.0.1:${externalServer.port}/leak`;
        const redirectBundle = `
const socketPath = process.env.VECTOR_CHECKPOINT_SOCKET;
const nonce = process.env.VECTOR_CHECKPOINT_READY_NONCE;
const server = Bun.serve({
  unix: socketPath,
  routes: {
    '/_vector/health': {
      GET: () => new Response(null, { status: 302, headers: { location: ${JSON.stringify(redirectUrl)} } }),
    },
  },
  fetch: () => new Response('not found', { status: 404 }),
});
process.stdout.write(JSON.stringify({ type: 'ready', nonce }) + '\\n');
process.on('SIGTERM', () => { server.stop(); process.exit(0); });
`;
        const redirectManifest = await createTestCheckpoint(TEST_STORAGE_DIR, '2.0.0', {
          bundle: redirectBundle,
          readyProtocol: 4,
        });
        await processManager.spawn(redirectManifest, TEST_STORAGE_DIR);
        expect(await processManager.health('2.0.0')).toBe(false);
        expect(externalHits).toBe(0);
      } finally {
        externalServer.stop(true);
      }
    });
  });

  describe('getRunning', () => {
    it('returns undefined for unknown version', () => {
      expect(processManager.getRunning('1.0.0')).toBeUndefined();
    });

    it('returns SpawnedCheckpoint after spawn', async () => {
      const manifest = await createTestCheckpoint(TEST_STORAGE_DIR, '1.0.0');
      await processManager.spawn(manifest, TEST_STORAGE_DIR);

      const spawned = processManager.getRunning('1.0.0');
      expect(spawned).toBeDefined();
      expect(spawned!.version).toBe('1.0.0');
    });
  });

  describe('getRunningVersions', () => {
    it('returns empty array initially', () => {
      expect(processManager.getRunningVersions()).toEqual([]);
    });

    it('returns list of running versions', async () => {
      const manifest1 = await createTestCheckpoint(TEST_STORAGE_DIR, '1.0.0');
      const manifest2 = await createTestCheckpoint(TEST_STORAGE_DIR, '2.0.0');

      await processManager.spawn(manifest1, TEST_STORAGE_DIR);
      await processManager.spawn(manifest2, TEST_STORAGE_DIR);

      const versions = processManager.getRunningVersions();
      expect(versions).toContain('1.0.0');
      expect(versions).toContain('2.0.0');
    });
  });

  describe('edge cases', () => {
    it('cleans up stale socket file before spawn', async () => {
      const manifest = await createTestCheckpoint(TEST_STORAGE_DIR, '1.0.0');
      const staleSocketPath = join(TEST_STORAGE_DIR, '1.0.0', 'run-999999-deadbeef.sock');

      // Create a stale socket file attributed to a dead pid
      await fs.writeFile(staleSocketPath, 'stale');
      expect(existsSync(staleSocketPath)).toBe(true);

      // Spawn should succeed and sweep the stale file
      const spawned = await processManager.spawn(manifest, TEST_STORAGE_DIR);
      expect(spawned.version).toBe('1.0.0');
      expect(processManager.isRunning('1.0.0')).toBe(true);
      expect(existsSync(staleSocketPath)).toBe(false);
    });

    it('concurrent spawns for same version return same process', async () => {
      const manifest = await createTestCheckpoint(TEST_STORAGE_DIR, '1.0.0');

      // Launch two spawns concurrently
      const [first, second] = await Promise.all([
        processManager.spawn(manifest, TEST_STORAGE_DIR),
        processManager.spawn(manifest, TEST_STORAGE_DIR),
      ]);

      expect(first.pid).toBe(second.pid);
    });

    it('socket file is cleaned up after stop', async () => {
      const manifest = await createTestCheckpoint(TEST_STORAGE_DIR, '1.0.0');
      const spawned = await processManager.spawn(manifest, TEST_STORAGE_DIR);
      const socketPath = spawned.socketPath;

      await processManager.stop('1.0.0');

      expect(existsSync(socketPath)).toBe(false);
    });
  });

  describe('idle shutdown', () => {
    it('stops idle checkpoints after timeout', async () => {
      const idleManager = new CheckpointProcessManager({
        readyTimeoutMs: 5000,
        idleTimeoutMs: 50,
      });

      try {
        const manifest = await createTestCheckpoint(TEST_STORAGE_DIR, '3.0.0');
        await idleManager.spawn(manifest, TEST_STORAGE_DIR);
        expect(idleManager.isRunning('3.0.0')).toBe(true);

        await waitFor(() => !idleManager.isRunning('3.0.0'), { timeoutMs: 2000 });
      } finally {
        await idleManager.stopAll();
      }
    });

    it('extends lifetime when markUsed is called', async () => {
      const idleManager = new CheckpointProcessManager({
        readyTimeoutMs: 5000,
        idleTimeoutMs: 300,
      });

      try {
        const manifest = await createTestCheckpoint(TEST_STORAGE_DIR, '4.0.0');
        await idleManager.spawn(manifest, TEST_STORAGE_DIR);
        expect(idleManager.isRunning('4.0.0')).toBe(true);

        // Check well before the idle deadline (spawn + 50ms, then markUsed + 50ms
        // against a 300ms timeout), so CI load cannot make the assert race the timer.
        await Bun.sleep(50);
        idleManager.markUsed('4.0.0');
        await Bun.sleep(50);
        expect(idleManager.isRunning('4.0.0')).toBe(true);

        await waitFor(() => !idleManager.isRunning('4.0.0'), { timeoutMs: 2000 });
      } finally {
        await idleManager.stopAll();
      }
    });
  });

  describe('pin (VEC-24)', () => {
    it('pinned version survives idleTimeoutMs', async () => {
      const idleManager = new CheckpointProcessManager({
        readyTimeoutMs: 5000,
        idleTimeoutMs: 100,
      });

      try {
        const manifest = await createTestCheckpoint(TEST_STORAGE_DIR, '5.0.0');
        await idleManager.spawn(manifest, TEST_STORAGE_DIR);
        idleManager.pin('5.0.0');
        expect(idleManager.isRunning('5.0.0')).toBe(true);

        await Bun.sleep(500);
        expect(idleManager.isRunning('5.0.0')).toBe(true);
      } finally {
        await idleManager.stopAll();
      }
    });

    it('unpinned non-active version still idle-stops', async () => {
      const idleManager = new CheckpointProcessManager({
        readyTimeoutMs: 5000,
        idleTimeoutMs: 100,
      });

      try {
        const manifest = await createTestCheckpoint(TEST_STORAGE_DIR, '6.0.0');
        await idleManager.spawn(manifest, TEST_STORAGE_DIR);
        expect(idleManager.isRunning('6.0.0')).toBe(true);

        await waitFor(() => !idleManager.isRunning('6.0.0'), { timeoutMs: 2000 });
      } finally {
        await idleManager.stopAll();
      }
    });

    it('unpin re-arms the idle timer and the version stops', async () => {
      const idleManager = new CheckpointProcessManager({
        readyTimeoutMs: 5000,
        idleTimeoutMs: 100,
      });

      try {
        const manifest = await createTestCheckpoint(TEST_STORAGE_DIR, '7.0.0');
        await idleManager.spawn(manifest, TEST_STORAGE_DIR);
        idleManager.pin('7.0.0');

        await Bun.sleep(300);
        expect(idleManager.isRunning('7.0.0')).toBe(true);

        idleManager.unpin('7.0.0');
        await waitFor(() => !idleManager.isRunning('7.0.0'), { timeoutMs: 2000 });
      } finally {
        await idleManager.stopAll();
      }
    });
  });

  describe('bundleIntegrityCache bounds & eviction (VEC-84)', () => {
    it('caps bundleIntegrityCache at 64 LRU entries and evicts on stop, invalidate, and stopAll', async () => {
      const cacheMap = (processManager as any).bundleIntegrityCache as Map<
        string,
        { size: number; mtimeMs: number; hash: string }
      >;
      const verify = (processManager as any).verifyBundleIntegrity.bind(processManager) as (
        bundlePath: string,
        manifest: CheckpointManifest
      ) => Promise<void>;

      // Verify 70 distinct bundle files: cache size must never exceed 64 and oldest entries are evicted.
      const paths: string[] = [];
      for (let i = 0; i < 70; i += 1) {
        const version = `0.0.${i}`;
        const dir = join(TEST_STORAGE_DIR, 'cap-test', version);
        await fs.mkdir(dir, { recursive: true });
        const content = `// bundle ${i}`;
        const bundlePath = join(dir, 'bundle.js');
        await fs.writeFile(bundlePath, content);
        const bytes = new TextEncoder().encode(content);
        const manifest: CheckpointManifest = {
          formatVersion: 1,
          version,
          createdAt: new Date().toISOString(),
          entrypoint: 'bundle.js',
          routes: [],
          assets: [],
          bundleHash: sha256Hex(bytes),
          bundleSize: bytes.byteLength,
        };
        await verify(bundlePath, manifest);
        paths.push(bundlePath);
      }

      const versionPathsMap = (processManager as any).versionBundlePaths as Map<string, string>;
      expect(cacheMap.size).toBe(64);
      expect(versionPathsMap.size).toBe(64);
      expect(cacheMap.has(paths[0]!)).toBe(false);
      expect(versionPathsMap.has('0.0.0')).toBe(false);
      expect(cacheMap.has(paths[5]!)).toBe(false);
      expect(versionPathsMap.has('0.0.5')).toBe(false);
      expect(cacheMap.has(paths[6]!)).toBe(true);
      expect(versionPathsMap.has('0.0.6')).toBe(true);
      expect(cacheMap.has(paths[69]!)).toBe(true);
      expect(versionPathsMap.has('0.0.69')).toBe(true);

      // Spawning a real checkpoint populates the cache, and stop() evicts that version's entry.
      const manifest1 = await createTestCheckpoint(TEST_STORAGE_DIR, '8.0.0');
      const bundlePath1 = join(TEST_STORAGE_DIR, '8.0.0', manifest1.entrypoint);
      await processManager.spawn(manifest1, TEST_STORAGE_DIR);
      expect(cacheMap.has(bundlePath1)).toBe(true);

      await processManager.stop('8.0.0');
      expect(cacheMap.has(bundlePath1)).toBe(false);

      // invalidate() also evicts the version's cached integrity entry.
      const manifest2 = await createTestCheckpoint(TEST_STORAGE_DIR, '8.1.0');
      const bundlePath2 = join(TEST_STORAGE_DIR, '8.1.0', manifest2.entrypoint);
      const spawned2 = await processManager.spawn(manifest2, TEST_STORAGE_DIR);
      expect(cacheMap.has(bundlePath2)).toBe(true);

      processManager.invalidate('8.1.0', spawned2.pid);
      expect(cacheMap.has(bundlePath2)).toBe(false);

      // stopAll() clears any remaining entries.
      await processManager.stopAll();
      expect(cacheMap.size).toBe(0);
      expect(versionPathsMap.size).toBe(0);
    });
  });
});
