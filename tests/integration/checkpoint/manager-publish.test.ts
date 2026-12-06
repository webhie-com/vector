import { afterEach, beforeEach, describe, expect, it, spyOn } from 'bun:test';
import { existsSync, promises as fs, readFileSync, utimesSync } from 'node:fs';
import { join } from 'node:path';
import { AssetStore } from '../../../src/checkpoint/asset-store';
import { CheckpointManager } from '../../../src/checkpoint/manager';
import { checkpointSocketFallbackPrefix } from '../../../src/checkpoint/socket-path';
import { cleanupDir, createFakeCheckpoint } from '../../helpers/checkpoint';
import { makeTempDir, withTempDir } from '../../helpers/tmp';

const TEST_STORAGE_DIR = await withTempDir('vec-test-checkpoints-');
function createManager(config?: { maxCheckpoints?: number }) {
  return new CheckpointManager({
    storageDir: TEST_STORAGE_DIR,
    ...config,
  });
}
describe('CheckpointManager', () => {
  beforeEach(() => cleanupDir(TEST_STORAGE_DIR));
  afterEach(() => cleanupDir(TEST_STORAGE_DIR));
  describe('publish', () => {
    it('publishes a checkpoint and creates manifest + bundle', async () => {
      const manager = createManager();
      const manifest = await manager.publish({
        version: '1.0.0',
        routesDir: './tests/fixtures/routes',
      });
      expect(manifest.version).toBe('1.0.0');
      expect(manifest.bundleHash).toMatch(/^[a-f0-9]{64}$/);
      expect(manifest.bundleSize).toBeGreaterThan(0);
      expect(manifest.entrypoint).toBe('checkpoint.js');
      expect(manifest.checkpointArchivePath).toBeTruthy();
      expect(manifest.checkpointArchiveHash).toMatch(/^[a-f0-9]{64}$/);
      expect(manifest.checkpointArchiveSize).toBeGreaterThan(0);
      expect(manifest.checkpointArchiveCodec).toBe('gzip');
      // Verify bundle exists
      const bundlePath = join(manager.versionDir('1.0.0'), 'checkpoint.js');
      expect(existsSync(bundlePath)).toBe(true);
      // Verify compressed archive exists and starts with gzip magic number.
      const archivePath = join(manager.getStorageDir(), manifest.checkpointArchivePath!);
      expect(existsSync(archivePath)).toBe(true);
      const archiveBytes = readFileSync(archivePath);
      expect(archiveBytes[0]).toBe(0x1f);
      expect(archiveBytes[1]).toBe(0x8b);
      // Verify entrypoint.ts was cleaned up
      const entrypointPath = join(manager.versionDir('1.0.0'), 'entrypoint.ts');
      expect(existsSync(entrypointPath)).toBe(false);
    });
    it('publishes with asset paths', async () => {
      const manager = createManager();
      // Create a small fixture file for embedded asset
      const fixtureDir = join(TEST_STORAGE_DIR, 'fixture-assets');
      await fs.mkdir(fixtureDir, { recursive: true });
      const smallFile = join(fixtureDir, 'config.json');
      await fs.writeFile(smallFile, '{"key":"value"}', 'utf-8');
      const manifest = await manager.publish({
        version: '1.0.0',
        routesDir: './tests/fixtures/routes',
        embeddedAssetPaths: [smallFile],
      });
      expect(manifest.assets).toHaveLength(1);
      expect(manifest.assets[0]!.type).toBe('embedded');
      expect(manifest.assets[0]!.size).toBe(15);
      expect(manifest.assets[0]!.contentHash).toBe(manifest.assets[0]!.hash);
      expect(manifest.assets[0]!.blobHash).toMatch(/^[a-f0-9]{64}$/);
      expect(manifest.assets[0]!.blobPath).toContain('_assets/blobs/');
      expect(manifest.assets[0]!.codec).toBe('gzip');
    });
    it('packages archive without manifest.json to avoid self-referential hash drift', async () => {
      expect.hasAssertions();
      const manager = createManager();
      const manifest = await manager.publish({
        version: '3.0.0',
        routesDir: './tests/fixtures/routes',
      });
      const archivePath = join(manager.getStorageDir(), manifest.checkpointArchivePath!);
      const Archive = (Bun as any).Archive;
      if (typeof Archive === 'function') {
        const compressed = readFileSync(archivePath);
        const tarBytes = Bun.gunzipSync(
          new Uint8Array(compressed.buffer, compressed.byteOffset, compressed.byteLength)
        );
        const parsed = new Archive(tarBytes);
        const files = await parsed.files();
        expect(files.has('manifest.json')).toBe(false);
        expect(files.has('checkpoint.js')).toBe(true);
        return;
      }
      const listed = Bun.spawnSync(['tar', '-tzf', archivePath], {
        stdout: 'pipe',
        stderr: 'pipe',
      });
      expect(listed.exitCode).toBe(0);
      const fileList = new TextDecoder().decode(listed.stdout).split('\n').filter(Boolean);
      expect(fileList.includes('manifest.json')).toBe(false);
      expect(fileList.includes('checkpoint.js')).toBe(true);
    });
    it('triggers pruneOld after publish', async () => {
      const manager = createManager({ maxCheckpoints: 1 });
      await manager.publish({
        version: '1.0.0',
        routesDir: './tests/fixtures/routes',
      });
      await manager.publish({
        version: '2.0.0',
        routesDir: './tests/fixtures/routes',
      });
      const versions = await manager.listVersions();
      expect(versions).toHaveLength(1);
      expect(versions[0]!.version).toBe('2.0.0');
    });
    it('throws when publishing a version that already exists (immutable versions)', async () => {
      const manager = createManager();
      await manager.publish({ version: '1.0.0', routesDir: './tests/fixtures/routes' });
      await expect(manager.publish({ version: '1.0.0', routesDir: './tests/fixtures/routes' })).rejects.toThrow(
        'Checkpoint version 1.0.0 already exists'
      );
    });
    it('force publish fully replaces the version directory and archive (no stale _materialized)', async () => {
      const manager = createManager();
      const versionDir = manager.versionDir('1.0.0');
      await manager.publish({ version: '1.0.0', routesDir: './tests/fixtures/routes' });
      // Simulate a previously materialized + marked version directory.
      await fs.mkdir(join(versionDir, '_materialized', 'fixtures'), { recursive: true });
      await fs.writeFile(join(versionDir, '_materialized', 'fixtures', 'stale.json'), 'stale', 'utf-8');
      await fs.writeFile(join(versionDir, '.assets.ready.json'), '{"fingerprint":"stale"}', 'utf-8');
      const manifest2 = await manager.publish({ version: '1.0.0', routesDir: './tests/fixtures/routes', force: true });
      expect(manifest2.version).toBe('1.0.0');
      expect(existsSync(join(versionDir, '_materialized'))).toBe(false);
      expect(existsSync(join(versionDir, '.assets.ready.json'))).toBe(false);
      expect(existsSync(join(versionDir, 'checkpoint.js'))).toBe(true);
      expect(existsSync(join(manager.getStorageDir(), manifest2.checkpointArchivePath!))).toBe(true);
      const versions = await manager.listVersions();
      expect(versions.filter((v) => v.version === '1.0.0')).toHaveLength(1);
      // No staging/trash leftovers.
      const entries = await fs.readdir(manager.getStorageDir());
      expect(entries.filter((e) => e.startsWith('.staging-') || e.startsWith('.trash-'))).toEqual([]);
    });
    it('leaves no version dir, staging dir, or archive when the bundle fails (syntax-error route)', async () => {
      const manager = createManager();
      await expect(
        manager.publish({ version: '9.9.9', routesDir: './tests/fixtures/routes-syntax-error' })
      ).rejects.toThrow(/bundle failed/i);
      expect(existsSync(manager.versionDir('9.9.9'))).toBe(false);
      expect(existsSync(join(manager.getStorageDir(), '_archives', '9.9.9.tar.gz'))).toBe(false);
      const entries = await fs.readdir(manager.getStorageDir());
      expect(entries.filter((e) => e.startsWith('.staging-') || e.startsWith('.trash-'))).toEqual([]);
      // No half-written archive temps either.
      const archivesDir = join(manager.getStorageDir(), '_archives');
      const archives = existsSync(archivesDir) ? await fs.readdir(archivesDir) : [];
      expect(archives.filter((e) => e.includes('9.9.9') || e.includes('.tmp'))).toEqual([]);
    });
    it('writes manifests atomically (no .tmp leftovers in storage)', async () => {
      expect.hasAssertions();
      const manager = createManager();
      await manager.publish({ version: '1.0.0', routesDir: './tests/fixtures/routes' });
      await manager.setActive('1.0.0');
      const leftovers: string[] = [];
      const walk = async (dir: string): Promise<void> => {
        for (const entry of await fs.readdir(dir, { withFileTypes: true })) {
          const full = join(dir, entry.name);
          if (entry.isDirectory()) {
            await walk(full);
          } else if (entry.name.includes('.tmp')) {
            leftovers.push(full);
          }
        }
      };
      await walk(manager.getStorageDir());
      expect(leftovers).toEqual([]);
    });
  });
  describe('remove + asset GC', () => {
    it('prune removes version archives and GC deletes unreferenced files older than 1 hour', async () => {
      const manager = createManager({ maxCheckpoints: 2 });
      const fixtureDir = join(TEST_STORAGE_DIR, 'fixture-assets');
      await fs.mkdir(fixtureDir, { recursive: true });
      const contents: Record<string, string> = {
        '1.0.0': '{"v":1}',
        '2.0.0': '{"v":2}',
        '3.0.0': '{"v":3}',
      };
      for (const version of ['1.0.0', '2.0.0', '3.0.0']) {
        const assetFile = join(fixtureDir, `${version}.json`);
        await fs.writeFile(assetFile, contents[version]!, 'utf-8');
        await manager.publish({
          version,
          routesDir: './tests/fixtures/routes',
          sidecarAssetPaths: [assetFile],
        });
      }
      // Prune kept exactly maxCheckpoints=2 archives (1.0.0's archive is gone).
      const archives = await fs.readdir(join(TEST_STORAGE_DIR, '_archives'));
      expect(archives).toHaveLength(2);
      expect(archives.sort()).toEqual(['2.0.0.tar.gz', '3.0.0.tar.gz']);
      expect(existsSync(manager.versionDir('1.0.0'))).toBe(false);
      const blobDir = join(TEST_STORAGE_DIR, '_assets', 'blobs');
      const cacheDir = join(TEST_STORAGE_DIR, '_assets', 'cache');
      await fs.mkdir(blobDir, { recursive: true });
      await fs.mkdir(cacheDir, { recursive: true });
      const oldTime = new Date(Date.now() - 2 * 60 * 60 * 1000);
      const orphanBlob = join(blobDir, 'a'.repeat(64));
      const orphanCache = join(cacheDir, `${'b'.repeat(64)}.json`);
      const recentOrphanBlob = join(blobDir, 'c'.repeat(64));
      await fs.writeFile(orphanBlob, 'orphan blob', 'utf-8');
      await fs.writeFile(orphanCache, 'orphan cache', 'utf-8');
      await fs.writeFile(recentOrphanBlob, 'recent orphan', 'utf-8');
      utimesSync(orphanBlob, oldTime, oldTime);
      utimesSync(orphanCache, oldTime, oldTime);
      await manager.gcAssets();
      expect(existsSync(orphanBlob)).toBe(false);
      expect(existsSync(orphanCache)).toBe(false);
      expect(existsSync(recentOrphanBlob)).toBe(true);
      // Blobs still referenced by surviving manifests are kept.
      const survivingBlobs = (await manager.readManifest('2.0.0')).assets
        .concat((await manager.readManifest('3.0.0')).assets)
        .map((asset) => join(TEST_STORAGE_DIR, asset.blobPath ?? asset.storedPath));
      for (const blob of survivingBlobs) {
        expect(existsSync(blob)).toBe(true);
      }
    });
    it('remove deletes the version dir, its archive, then GCs', async () => {
      const manager = createManager();
      const fixtureDir = join(TEST_STORAGE_DIR, 'fixture-assets');
      await fs.mkdir(fixtureDir, { recursive: true });
      const assetFile = join(fixtureDir, 'rm.json');
      await fs.writeFile(assetFile, '{"rm":true}', 'utf-8');
      await manager.publish({
        version: '1.0.0',
        routesDir: './tests/fixtures/routes',
        sidecarAssetPaths: [assetFile],
      });
      expect(existsSync(join(TEST_STORAGE_DIR, '_archives', '1.0.0.tar.gz'))).toBe(true);
      await manager.remove('1.0.0');
      expect(existsSync(manager.versionDir('1.0.0'))).toBe(false);
      expect(existsSync(join(TEST_STORAGE_DIR, '_archives', '1.0.0.tar.gz'))).toBe(false);
    });
    it('remove refuses a version whose directory holds a live run socket, unless force', async () => {
      const manager = createManager();
      await createFakeCheckpoint(manager, '1.0.0');
      const socketPath = join(manager.versionDir('1.0.0'), `run-${process.pid}-deadbee0.sock`);
      await fs.writeFile(socketPath, '', 'utf-8');
      await expect(manager.remove('1.0.0')).rejects.toThrow(/running/i);
      expect(existsSync(manager.versionDir('1.0.0'))).toBe(true);
      await manager.remove('1.0.0', { force: true });
      expect(existsSync(manager.versionDir('1.0.0'))).toBe(false);
    });

    it('detects live spawns in fallback socket roots during remove, pruneOld, and force publish (VEC-79)', async () => {
      const originalSocketDir = process.env.VECTOR_CHECKPOINT_SOCKET_DIR;
      const fallbackRoot = await makeTempDir('vec-fallback-live-');
      process.env.VECTOR_CHECKPOINT_SOCKET_DIR = fallbackRoot;

      try {
        const longStorageDir = join(TEST_STORAGE_DIR, 'a'.repeat(80), 'b'.repeat(80));
        const manager = new CheckpointManager({ storageDir: longStorageDir, maxCheckpoints: 1 });
        await createFakeCheckpoint(manager, '1.0.0', { createdAt: '2024-01-01T00:00:00Z' });
        await createFakeCheckpoint(manager, '2.0.0', { createdAt: '2024-02-01T00:00:00Z' });

        const prefix = checkpointSocketFallbackPrefix(manager.getStorageDir(), '1.0.0');
        const fallbackSock = join(fallbackRoot, `${prefix}${process.pid}-deadbeef.sock`);
        await fs.writeFile(fallbackSock, '', 'utf-8');

        // remove() without force must refuse while fallback socket has a live PID.
        await expect(manager.remove('1.0.0')).rejects.toThrow(/running/i);
        expect(existsSync(manager.versionDir('1.0.0'))).toBe(true);

        // pruneOld() must protect the running version even beyond maxCheckpoints.
        await manager.pruneOld();
        expect(existsSync(manager.versionDir('1.0.0'))).toBe(true);

        // publish({ force: true }) must refuse to overwrite a running version.
        await expect(
          manager.publish({ version: '1.0.0', routesDir: './tests/fixtures/routes', force: true })
        ).rejects.toThrow(/Cannot overwrite running checkpoint version 1\.0\.0/);

        // Removing the live socket unblocks remove().
        await fs.rm(fallbackSock, { force: true });
        await manager.remove('1.0.0');
        expect(existsSync(manager.versionDir('1.0.0'))).toBe(false);
      } finally {
        if (originalSocketDir === undefined) {
          delete process.env.VECTOR_CHECKPOINT_SOCKET_DIR;
        } else {
          process.env.VECTOR_CHECKPOINT_SOCKET_DIR = originalSocketDir;
        }
        await fs.rm(fallbackRoot, { recursive: true, force: true });
      }
    });

    it('force publish restores previous versionDir and keeps previous archive intact if swap fails (VEC-79)', async () => {
      const manager = createManager();
      const firstManifest = await manager.publish({ version: '1.0.0', routesDir: './tests/fixtures/routes' });
      const versionDir = manager.versionDir('1.0.0');
      const archivePath = join(manager.getStorageDir(), firstManifest.checkpointArchivePath!);
      const originalArchiveBytes = readFileSync(archivePath);
      const sentinelFile = join(versionDir, 'original-sentinel.txt');
      await fs.writeFile(sentinelFile, 'v1-intact', 'utf-8');

      // Inject failure on the second rename (stagingDir -> versionDir) AFTER versionDir -> trashDir succeeded.
      const realRename = fs.rename;
      const renameSpy = spyOn(fs, 'rename').mockImplementation(async (oldPath, newPath) => {
        if (String(oldPath).includes('.staging-') && String(newPath) === versionDir) {
          throw Object.assign(new Error('simulated swap failure'), { code: 'EIO' });
        }
        return await realRename(oldPath, newPath);
      });

      try {
        await expect(
          manager.publish({ version: '1.0.0', routesDir: './tests/fixtures/routes', force: true })
        ).rejects.toThrow('simulated swap failure');
      } finally {
        renameSpy.mockRestore();
      }

      // Previous versionDir was restored from trashDir and archive was never overwritten!
      expect(existsSync(versionDir)).toBe(true);
      expect(await fs.readFile(sentinelFile, 'utf-8')).toBe('v1-intact');
      expect(readFileSync(archivePath)).toEqual(originalArchiveBytes);

      // No leftover staging, trash, or temp archive files.
      const rootEntries = await fs.readdir(manager.getStorageDir());
      expect(rootEntries.filter((e) => e.startsWith('.staging-') || e.startsWith('.trash-'))).toEqual([]);
      const archiveEntries = await fs.readdir(join(manager.getStorageDir(), '_archives'));
      expect(archiveEntries.filter((e) => e.includes('.tmp'))).toEqual([]);
    });

    it('force publish rolls back versionDir if committing the staged archive fails (VEC-79)', async () => {
      const manager = createManager();
      const firstManifest = await manager.publish({ version: '1.0.0', routesDir: './tests/fixtures/routes' });
      const versionDir = manager.versionDir('1.0.0');
      const archivePath = join(manager.getStorageDir(), firstManifest.checkpointArchivePath!);
      const originalArchiveBytes = readFileSync(archivePath);
      const sentinelFile = join(versionDir, 'original-sentinel.txt');
      await fs.writeFile(sentinelFile, 'v1-before-archive-fail', 'utf-8');

      const realRename = fs.rename;
      const renameSpy = spyOn(fs, 'rename').mockImplementation(async (oldPath, newPath) => {
        if (String(newPath) === archivePath) {
          throw Object.assign(new Error('simulated archive commit failure'), { code: 'EIO' });
        }
        return await realRename(oldPath, newPath);
      });

      try {
        await expect(
          manager.publish({ version: '1.0.0', routesDir: './tests/fixtures/routes', force: true })
        ).rejects.toThrow('simulated archive commit failure');
      } finally {
        renameSpy.mockRestore();
      }

      expect(existsSync(versionDir)).toBe(true);
      expect(await fs.readFile(sentinelFile, 'utf-8')).toBe('v1-before-archive-fail');
      expect(readFileSync(archivePath)).toEqual(originalArchiveBytes);
    });

    it('force publish refuses to overwrite a version with a live run socket in versionDir (VEC-79)', async () => {
      const manager = createManager();
      await manager.publish({ version: '1.0.0', routesDir: './tests/fixtures/routes' });
      const liveSocket = join(manager.versionDir('1.0.0'), `run-${process.pid}-abcdef01.sock`);
      await fs.writeFile(liveSocket, '', 'utf-8');

      await expect(
        manager.publish({ version: '1.0.0', routesDir: './tests/fixtures/routes', force: true })
      ).rejects.toThrow(/Cannot overwrite running checkpoint version 1\.0\.0/);
    });

    it('handles concurrent non-force publish race without overwriting the winner or its archive (VEC-79)', async () => {
      const manager = createManager();
      const results = await Promise.allSettled([
        manager.publish({ version: '1.0.0', routesDir: './tests/fixtures/routes' }),
        manager.publish({ version: '1.0.0', routesDir: './tests/fixtures/routes' }),
      ]);

      const fulfilled = results.filter((r) => r.status === 'fulfilled');
      const rejected = results.filter((r) => r.status === 'rejected');
      expect(fulfilled).toHaveLength(1);
      expect(rejected).toHaveLength(1);
      expect(String((rejected[0] as PromiseRejectedResult).reason)).toContain('already exists');

      const winnerManifest = (fulfilled[0] as PromiseFulfilledResult<Awaited<ReturnType<typeof manager.publish>>>)
        .value;
      const diskManifest = await manager.readManifest('1.0.0');
      expect(diskManifest.checkpointArchiveHash).toBe(winnerManifest.checkpointArchiveHash);
      expect(existsSync(join(manager.getStorageDir(), winnerManifest.checkpointArchivePath!))).toBe(true);
    });

    it('writes manifest.json only once per publish (no redundant pre-package write) (VEC-79)', async () => {
      const manager = createManager();
      const realRename = fs.rename;
      let manifestRenames = 0;
      const renameSpy = spyOn(fs, 'rename').mockImplementation(async (oldPath, newPath) => {
        if (String(newPath).endsWith('manifest.json')) {
          manifestRenames += 1;
        }
        return await realRename(oldPath, newPath);
      });

      try {
        await manager.publish({ version: '4.0.0', routesDir: './tests/fixtures/routes' });
      } finally {
        renameSpy.mockRestore();
      }

      expect(manifestRenames).toBe(1);
    });

    it('gcAssets protects blobs referenced by in-flight .staging-* manifests and freshly reused old blobs (VEC-79)', async () => {
      const manager = createManager();
      await manager.ensureStorageDir();
      const fixtureDir = join(TEST_STORAGE_DIR, 'gc-fixtures');
      await fs.mkdir(fixtureDir, { recursive: true });
      const stagingFile = join(fixtureDir, 'staging.json');
      const reusedFile = join(fixtureDir, 'reused.json');
      await fs.writeFile(stagingFile, '{"staging":true}', 'utf-8');
      await fs.writeFile(reusedFile, '{"reused":true}', 'utf-8');

      const assetStore = new AssetStore(TEST_STORAGE_DIR);
      const stagingAsset = await assetStore.addSidecar('staging.json', stagingFile);
      const reusedAsset = await assetStore.addSidecar('reused.json', reusedFile);

      // Backdate both blobs to 2 hours ago (past the 1h retention threshold).
      const oldTime = new Date(Date.now() - 2 * 60 * 60 * 1000);
      utimesSync(stagingAsset.storedPath, oldTime, oldTime);
      utimesSync(reusedAsset.storedPath, oldTime, oldTime);

      // Reference `stagingAsset` only from a `.staging-*` manifest (no published version yet).
      const stagingDir = join(TEST_STORAGE_DIR, '.staging-inflight123');
      await fs.mkdir(stagingDir, { recursive: true });
      await fs.writeFile(
        join(stagingDir, 'manifest.json'),
        JSON.stringify({
          formatVersion: 1,
          version: '9.0.0',
          createdAt: new Date().toISOString(),
          entrypoint: 'checkpoint.js',
          routes: [],
          assets: [stagingAsset],
          bundleHash: 'a'.repeat(64),
          bundleSize: 10,
        }),
        'utf-8'
      );

      // Reuse `reusedAsset` via AssetStore (bumps mtime to now).
      await assetStore.addSidecar('reused.json', reusedFile);

      await manager.gcAssets();

      expect(existsSync(stagingAsset.storedPath)).toBe(true);
      expect(existsSync(reusedAsset.storedPath)).toBe(true);
    });
  });
});
