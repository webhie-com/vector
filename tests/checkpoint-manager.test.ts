import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { existsSync, promises as fs, readFileSync, utimesSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { sha256Hex } from '../src/checkpoint/artifacts/hasher';
import { CheckpointManager } from '../src/checkpoint/manager';
import { resolveCheckpointSocketPath } from '../src/checkpoint/socket-path';
import { withTempDir } from './helpers/tmp';

const TEST_STORAGE_DIR = await withTempDir('vec-test-checkpoints-');
const FAKE_BUNDLE_HASH = sha256Hex(new TextEncoder().encode('// fake bundle'));

async function cleanup() {
  if (existsSync(TEST_STORAGE_DIR)) {
    await fs.rm(TEST_STORAGE_DIR, { recursive: true, force: true });
  }
}

function createManager(config?: { maxCheckpoints?: number }) {
  return new CheckpointManager({
    storageDir: TEST_STORAGE_DIR,
    ...config,
  });
}

async function createFakeCheckpoint(manager: CheckpointManager, version: string, createdAt?: string) {
  const versionDir = manager.versionDir(version);
  await fs.mkdir(versionDir, { recursive: true });

  const manifest = {
    formatVersion: 1,
    version,
    createdAt: createdAt ?? new Date().toISOString(),
    entrypoint: 'checkpoint.js',
    routes: [{ method: 'GET', path: '/test' }],
    assets: [],
    bundleHash: FAKE_BUNDLE_HASH,
    bundleSize: 1024,
  };

  await fs.writeFile(join(versionDir, 'manifest.json'), JSON.stringify(manifest, null, 2), 'utf-8');

  // Create a fake bundle file
  await fs.writeFile(join(versionDir, 'checkpoint.js'), '// fake bundle', 'utf-8');

  return manifest;
}

describe('CheckpointManager', () => {
  beforeEach(cleanup);
  afterEach(cleanup);

  describe('constructor', () => {
    it('uses default storage dir when none provided', () => {
      const manager = new CheckpointManager();
      expect(manager.getStorageDir()).toContain('.vector/checkpoints');
    });

    it('uses custom storage dir', () => {
      const manager = createManager();
      expect(manager.getStorageDir()).toBe(TEST_STORAGE_DIR);
    });
  });

  describe('ensureStorageDir', () => {
    it('creates storage directory recursively', async () => {
      const manager = createManager();
      expect(existsSync(TEST_STORAGE_DIR)).toBe(false);

      await manager.ensureStorageDir();
      expect(existsSync(TEST_STORAGE_DIR)).toBe(true);
    });

    it('is idempotent', async () => {
      const manager = createManager();
      await manager.ensureStorageDir();
      await manager.ensureStorageDir();
      expect(existsSync(TEST_STORAGE_DIR)).toBe(true);
    });
  });

  describe('versionDir', () => {
    it('returns path under storage dir', () => {
      const manager = createManager();
      expect(manager.versionDir('1.0.0')).toBe(join(TEST_STORAGE_DIR, '1.0.0'));
    });
  });
  describe('socketPath', () => {
    it('returns a per-spawn socket path inside the version dir', () => {
      const manager = createManager();
      const socketPath = manager.socketPath('1.0.0');

      // Same version-dir root the resolver derives for short storage dirs.
      expect(dirname(resolveCheckpointSocketPath(TEST_STORAGE_DIR, '1.0.0'))).toBe(manager.versionDir('1.0.0'));
      expect(dirname(socketPath)).toBe(manager.versionDir('1.0.0'));
      expect(socketPath).toMatch(/run-\d+-[0-9a-f]{8}\.sock$/);
      expect(manager.socketPath('1.0.0')).not.toBe(socketPath);
    });

    it('falls back to a short socket path when default path is too long', () => {
      const longStorageDir = join(TEST_STORAGE_DIR, 'a'.repeat(120), 'b'.repeat(120));
      const manager = new CheckpointManager({ storageDir: longStorageDir });
      const socketPath = manager.socketPath('1.0.0');

      expect(socketPath).not.toContain(longStorageDir);
      expect(dirname(socketPath)).toBe(dirname(resolveCheckpointSocketPath(longStorageDir, '1.0.0')));
      expect(Buffer.byteLength(socketPath, 'utf8')).toBeLessThanOrEqual(103);
      expect(socketPath).toMatch(/vector-[0-9a-f]{16}-\d+-[0-9a-f]{8}\.sock$/);
    });
  });

  describe('listVersions', () => {
    it('returns empty array when no versions exist', async () => {
      const manager = createManager();
      const versions = await manager.listVersions();
      expect(versions).toEqual([]);
    });

    it('returns manifests sorted by createdAt descending', async () => {
      const manager = createManager();

      await createFakeCheckpoint(manager, '1.0.0', '2024-01-01T00:00:00Z');
      await createFakeCheckpoint(manager, '1.1.0', '2024-02-01T00:00:00Z');
      await createFakeCheckpoint(manager, '1.0.1', '2024-01-15T00:00:00Z');

      const versions = await manager.listVersions();
      expect(versions).toHaveLength(3);
      expect(versions[0]!.version).toBe('1.1.0');
      expect(versions[1]!.version).toBe('1.0.1');
      expect(versions[2]!.version).toBe('1.0.0');
    });

    it('skips directories without manifest.json', async () => {
      const manager = createManager();
      await manager.ensureStorageDir();
      await fs.mkdir(join(TEST_STORAGE_DIR, 'no-manifest'), { recursive: true });

      await createFakeCheckpoint(manager, '1.0.0');

      const versions = await manager.listVersions();
      expect(versions).toHaveLength(1);
      expect(versions[0]!.version).toBe('1.0.0');
    });
  });

  describe('readManifest / writeManifest', () => {
    it('round-trips manifest JSON', async () => {
      const manager = createManager();
      const manifest = await createFakeCheckpoint(manager, '1.0.0');

      const read = await manager.readManifest('1.0.0');
      expect(read.version).toBe(manifest.version);
      expect(read.bundleHash).toBe(manifest.bundleHash);
      expect(read.routes).toEqual(manifest.routes);
    });

    it('throws on missing version', async () => {
      const manager = createManager();
      await expect(manager.readManifest('nonexistent')).rejects.toThrow();
    });

    it('defaults formatVersion to 1 for legacy manifests', async () => {
      const manager = createManager();
      const versionDir = manager.versionDir('legacy-1');
      await fs.mkdir(versionDir, { recursive: true });

      await fs.writeFile(
        join(versionDir, 'manifest.json'),
        JSON.stringify(
          {
            version: 'legacy-1',
            createdAt: '2024-01-01T00:00:00.000Z',
            entrypoint: 'checkpoint.js',
            routes: [],
            assets: [],
            bundleHash: FAKE_BUNDLE_HASH,
            bundleSize: 123,
          },
          null,
          2
        ),
        'utf-8'
      );

      const read = await manager.readManifest('legacy-1');
      expect(read.formatVersion).toBe(1);
    });

    it('infers gzip codec for legacy assets when blob path ends with .gz', async () => {
      const manager = createManager();
      const versionDir = manager.versionDir('legacy-codec-gzip');
      await fs.mkdir(versionDir, { recursive: true });

      await fs.writeFile(
        join(versionDir, 'manifest.json'),
        JSON.stringify(
          {
            version: 'legacy-codec-gzip',
            createdAt: '2024-01-01T00:00:00.000Z',
            entrypoint: 'checkpoint.js',
            routes: [],
            assets: [
              {
                type: 'embedded',
                logicalPath: 'fixtures/test.json',
                storedPath: '/tmp/blobs/abc123.gz',
                hash: 'abc123',
                size: 123,
              },
            ],
            bundleHash: FAKE_BUNDLE_HASH,
            bundleSize: 123,
          },
          null,
          2
        ),
        'utf-8'
      );

      const read = await manager.readManifest('legacy-codec-gzip');
      expect(read.assets).toHaveLength(1);
      expect(read.assets[0]!.codec).toBe('gzip');
    });

    it('defaults codec to none for legacy assets without .gz blob paths', async () => {
      const manager = createManager();
      const versionDir = manager.versionDir('legacy-codec-none');
      await fs.mkdir(versionDir, { recursive: true });

      await fs.writeFile(
        join(versionDir, 'manifest.json'),
        JSON.stringify(
          {
            version: 'legacy-codec-none',
            createdAt: '2024-01-01T00:00:00.000Z',
            entrypoint: 'checkpoint.js',
            routes: [],
            assets: [
              {
                type: 'embedded',
                logicalPath: 'fixtures/test.json',
                storedPath: '/tmp/blobs/abc123',
                hash: 'abc123',
                size: 123,
              },
            ],
            bundleHash: FAKE_BUNDLE_HASH,
            bundleSize: 123,
          },
          null,
          2
        ),
        'utf-8'
      );

      const read = await manager.readManifest('legacy-codec-none');
      expect(read.assets).toHaveLength(1);
      expect(read.assets[0]!.codec).toBe('none');
    });
  });

  describe('setActive / getActive', () => {
    it('returns null when no active pointer exists', async () => {
      const manager = createManager();
      const active = await manager.getActive();
      expect(active).toBeNull();
    });

    it('sets and retrieves active pointer', async () => {
      const manager = createManager();
      await createFakeCheckpoint(manager, '1.0.0');

      await manager.setActive('1.0.0');
      const active = await manager.getActive();

      expect(active).not.toBeNull();
      expect(active!.version).toBe('1.0.0');
      expect(active!.activatedAt).toBeTruthy();
    });

    it('overwrites previous active pointer', async () => {
      const manager = createManager();
      await createFakeCheckpoint(manager, '1.0.0');
      await createFakeCheckpoint(manager, '1.1.0');

      await manager.setActive('1.0.0');
      await manager.setActive('1.1.0');

      const active = await manager.getActive();
      expect(active!.version).toBe('1.1.0');
    });

    it('throws when version does not exist', async () => {
      const manager = createManager();
      await manager.ensureStorageDir();

      await expect(manager.setActive('nonexistent')).rejects.toThrow('does not exist');
    });

    it('throws when version has no manifest', async () => {
      const manager = createManager();
      await fs.mkdir(manager.versionDir('1.0.0'), { recursive: true });

      await expect(manager.setActive('1.0.0')).rejects.toThrow('no manifest');
    });
  });

  describe('remove', () => {
    it('removes a version directory', async () => {
      const manager = createManager();
      await createFakeCheckpoint(manager, '1.0.0');

      expect(existsSync(manager.versionDir('1.0.0'))).toBe(true);
      await manager.remove('1.0.0');
      expect(existsSync(manager.versionDir('1.0.0'))).toBe(false);
    });

    it('throws when removing active version', async () => {
      const manager = createManager();
      await createFakeCheckpoint(manager, '1.0.0');
      await manager.setActive('1.0.0');

      await expect(manager.remove('1.0.0')).rejects.toThrow('Cannot remove active');
    });

    it('throws when version does not exist', async () => {
      const manager = createManager();
      await manager.ensureStorageDir();

      await expect(manager.remove('nonexistent')).rejects.toThrow('does not exist');
    });
  });

  describe('pruneOld', () => {
    it('removes oldest versions beyond maxCheckpoints', async () => {
      const manager = createManager({ maxCheckpoints: 2 });

      await createFakeCheckpoint(manager, '1.0.0', '2024-01-01T00:00:00Z');
      await createFakeCheckpoint(manager, '1.1.0', '2024-02-01T00:00:00Z');
      await createFakeCheckpoint(manager, '1.2.0', '2024-03-01T00:00:00Z');

      await manager.pruneOld();

      const versions = await manager.listVersions();
      expect(versions).toHaveLength(2);
      expect(versions[0]!.version).toBe('1.2.0');
      expect(versions[1]!.version).toBe('1.1.0');
    });

    it('never removes the active version', async () => {
      const manager = createManager({ maxCheckpoints: 1 });

      await createFakeCheckpoint(manager, '1.0.0', '2024-01-01T00:00:00Z');
      await createFakeCheckpoint(manager, '1.1.0', '2024-02-01T00:00:00Z');
      await manager.setActive('1.0.0');

      await manager.pruneOld();

      // Active version 1.0.0 should survive even though it's oldest
      expect(existsSync(manager.versionDir('1.0.0'))).toBe(true);
    });

    it('does nothing when maxCheckpoints is 0', async () => {
      const manager = createManager({ maxCheckpoints: 0 });

      await createFakeCheckpoint(manager, '1.0.0');
      await createFakeCheckpoint(manager, '1.1.0');
      await createFakeCheckpoint(manager, '1.2.0');

      await manager.pruneOld();

      const versions = await manager.listVersions();
      expect(versions).toHaveLength(3);
    });

    it('active version survives and non-active versions are pruned', async () => {
      const manager = createManager({ maxCheckpoints: 1 });

      await createFakeCheckpoint(manager, '1.0.0', '2024-01-01T00:00:00Z');
      await createFakeCheckpoint(manager, '1.1.0', '2024-02-01T00:00:00Z');
      await manager.setActive('1.0.0');

      await manager.pruneOld();

      // 1.1.0 is the newest, so it stays (within maxCheckpoints=1)
      // 1.0.0 is the oldest but active, so it also stays
      expect(existsSync(manager.versionDir('1.0.0'))).toBe(true);
      expect(existsSync(manager.versionDir('1.1.0'))).toBe(true);
    });
  });

  describe('listVersions edge cases', () => {
    it('skips directories with corrupted manifest.json', async () => {
      const manager = createManager();
      await createFakeCheckpoint(manager, '1.0.0');

      // Create a corrupted manifest
      const corruptDir = join(TEST_STORAGE_DIR, 'corrupt');
      await fs.mkdir(corruptDir, { recursive: true });
      await fs.writeFile(join(corruptDir, 'manifest.json'), '{invalid json}', 'utf-8');

      const versions = await manager.listVersions();
      expect(versions).toHaveLength(1);
      expect(versions[0]!.version).toBe('1.0.0');
    });

    it('ignores active.json file in storage dir', async () => {
      const manager = createManager();
      await createFakeCheckpoint(manager, '1.0.0');
      await manager.setActive('1.0.0');

      const versions = await manager.listVersions();
      expect(versions).toHaveLength(1);
    });
  });

  describe('getActive edge cases', () => {
    it('returns null for corrupted active.json', async () => {
      const manager = createManager();
      await manager.ensureStorageDir();
      await fs.writeFile(join(TEST_STORAGE_DIR, 'active.json'), '{not valid json}', 'utf-8');

      const active = await manager.getActive();
      expect(active).toBeNull();
    });
  });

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
  });
});
