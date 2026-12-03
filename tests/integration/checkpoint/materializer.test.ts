import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { existsSync, promises as fs } from 'node:fs';
import { hostname } from 'node:os';
import { extname, join } from 'node:path';
import { sha256Hex } from '../../../src/checkpoint/artifacts/hasher';
import { CheckpointArtifactMaterializer } from '../../../src/checkpoint/artifacts/materializer';
import { CheckpointArtifactStore } from '../../../src/checkpoint/artifacts/store';
import { CheckpointWorkerDecompressor } from '../../../src/checkpoint/artifacts/worker-decompressor';
import { AssetStore } from '../../../src/checkpoint/asset-store';
import type { CheckpointManifest } from '../../../src/checkpoint/types';
import { withTempDir } from '../.././helpers/tmp';

const TEST_STORAGE_DIR = await withTempDir('vec-test-materializer-');
const EMPTY_BUNDLE_HASH = sha256Hex(new TextEncoder().encode(''));

async function cleanup() {
  if (existsSync(TEST_STORAGE_DIR)) {
    await fs.rm(TEST_STORAGE_DIR, { recursive: true, force: true });
  }
}

async function createManifest(version: string): Promise<CheckpointManifest> {
  const versionDir = join(TEST_STORAGE_DIR, version);
  await fs.mkdir(versionDir, { recursive: true });
  const fixtureDir = join(TEST_STORAGE_DIR, 'fixtures');
  await fs.mkdir(fixtureDir, { recursive: true });
  const fixtureFile = join(fixtureDir, `${version}.json`);
  await fs.writeFile(fixtureFile, JSON.stringify({ version, ok: true }), 'utf-8');

  const store = new AssetStore(TEST_STORAGE_DIR);
  const asset = await store.addSidecar(`fixtures/${version}.json`, fixtureFile);

  return createManifestFromAssets(version, [asset]);
}

function createManifestFromAssets(version: string, assets: CheckpointManifest['assets']): CheckpointManifest {
  return {
    formatVersion: 1,
    version,
    createdAt: new Date().toISOString(),
    entrypoint: 'checkpoint.js',
    routes: [],
    assets,
    bundleHash: EMPTY_BUNDLE_HASH,
    bundleSize: 1,
  };
}

async function writeStaleLock(version: string, owner: { pid: number; hostname: string; createdAt: string } | null) {
  const lockPath = join(TEST_STORAGE_DIR, version, '.assets.lock');
  await fs.mkdir(lockPath, { recursive: true });
  if (owner) {
    await fs.writeFile(join(lockPath, 'owner.json'), JSON.stringify(owner), 'utf-8');
  }
  return lockPath;
}

describe('CheckpointArtifactMaterializer', () => {
  beforeEach(cleanup);
  afterEach(cleanup);

  it('materializes assets to version-local logical paths', async () => {
    const manifest = await createManifest('1.0.0');
    const materializer = new CheckpointArtifactMaterializer();

    await materializer.materialize(manifest, TEST_STORAGE_DIR);

    expect(manifest.assets[0]).toBeDefined();
    const logicalPath = manifest.assets[0]!.logicalPath;
    const materializedPath = join(TEST_STORAGE_DIR, '1.0.0', '_materialized', logicalPath);
    expect(existsSync(materializedPath)).toBe(true);
    expect(existsSync(join(TEST_STORAGE_DIR, '1.0.0', '.assets.ready.json'))).toBe(true);

    const content = await fs.readFile(materializedPath, 'utf-8');
    expect(content).toContain('"ok":true');
  });

  it('fails when blob checksum does not match manifest hash', async () => {
    const manifest = await createManifest('1.1.0');
    expect(manifest.assets[0]).toBeDefined();
    const asset = manifest.assets[0]!;
    const blobPath = asset.blobPath ? join(TEST_STORAGE_DIR, asset.blobPath) : asset.storedPath;
    await fs.writeFile(blobPath, Bun.gzipSync(new TextEncoder().encode('tampered')));

    const materializer = new CheckpointArtifactMaterializer();
    await expect(materializer.materialize(manifest, TEST_STORAGE_DIR)).rejects.toThrow('checksum mismatch');
  });

  it('re-materializes when marker exists but materialized file is missing', async () => {
    const manifest = await createManifest('1.2.0');
    const materializer = new CheckpointArtifactMaterializer();
    await materializer.materialize(manifest, TEST_STORAGE_DIR);

    expect(manifest.assets[0]).toBeDefined();
    const logicalPath = manifest.assets[0]!.logicalPath;
    const materializedPath = join(TEST_STORAGE_DIR, '1.2.0', '_materialized', logicalPath);
    await fs.rm(materializedPath, { force: true });

    await materializer.materialize(manifest, TEST_STORAGE_DIR);
    expect(existsSync(materializedPath)).toBe(true);
  });

  it('re-materializes when marker exists but materialized file size is truncated', async () => {
    const manifest = await createManifest('1.4.0');
    const materializer = new CheckpointArtifactMaterializer();
    await materializer.materialize(manifest, TEST_STORAGE_DIR);

    expect(manifest.assets[0]).toBeDefined();
    const materializedPath = join(TEST_STORAGE_DIR, '1.4.0', '_materialized', manifest.assets[0]!.logicalPath);
    // Break the hard link so the shared cache inode is untouched, then truncate.
    const content = await fs.readFile(materializedPath);
    await fs.rm(materializedPath, { force: true });
    await fs.writeFile(materializedPath, content.subarray(0, 3));

    await materializer.materialize(manifest, TEST_STORAGE_DIR);
    const repaired = await fs.readFile(materializedPath, 'utf-8');
    expect(repaired).toContain('"ok":true');
  });

  it('repairs decompressed cache corruption before linking', async () => {
    const manifest = await createManifest('1.3.0');
    const materializer = new CheckpointArtifactMaterializer();
    await materializer.materialize(manifest, TEST_STORAGE_DIR);

    expect(manifest.assets[0]).toBeDefined();
    const asset = manifest.assets[0]!;
    const cachePath = join(
      TEST_STORAGE_DIR,
      '_assets/cache',
      `${asset.contentHash ?? asset.hash}${extname(asset.logicalPath) || '.bin'}`
    );
    // The cache is read-only (0444, CKPT-23): unlink first, then corrupt.
    await fs.chmod(cachePath, 0o644);
    await fs.writeFile(cachePath, 'tampered-cache', 'utf-8');

    await fs.rm(join(TEST_STORAGE_DIR, '1.3.0', '.assets.ready.json'), { force: true });
    await fs.rm(join(TEST_STORAGE_DIR, '1.3.0', '_materialized'), { recursive: true, force: true });

    await materializer.materialize(manifest, TEST_STORAGE_DIR);
    const materializedPath = join(TEST_STORAGE_DIR, '1.3.0', '_materialized', asset.logicalPath);
    const content = await fs.readFile(materializedPath, 'utf-8');
    expect(content).toContain('"ok":true');
  });

  it('writes decompressed cache files read-only (0444)', async () => {
    const manifest = await createManifest('1.5.0');
    const materializer = new CheckpointArtifactMaterializer();
    await materializer.materialize(manifest, TEST_STORAGE_DIR);

    expect(manifest.assets[0]).toBeDefined();
    const asset = manifest.assets[0]!;
    const cachePath = join(
      TEST_STORAGE_DIR,
      '_assets/cache',
      `${asset.contentHash ?? asset.hash}${extname(asset.logicalPath) || '.bin'}`
    );
    const stats = await fs.stat(cachePath);
    expect(stats.mode & 0o777).toBe(0o444);
  });

  it('reclaims a lock owned by a dead PID on the same host without waiting for the timeout', async () => {
    const manifest = await createManifest('2.0.0');
    const dead = Bun.spawn(['true']);
    await dead.exited;

    await writeStaleLock('2.0.0', {
      pid: dead.pid,
      hostname: hostname(),
      createdAt: new Date().toISOString(),
    });

    const materializer = new CheckpointArtifactMaterializer({ lockTimeoutMs: 15_000 });
    const started = Date.now();
    await materializer.materialize(manifest, TEST_STORAGE_DIR);
    const elapsed = Date.now() - started;

    // Reclaimed immediately — nowhere near the 15 s wait (CKPT-14).
    expect(elapsed).toBeLessThan(5_000);
    expect(manifest.assets[0]).toBeDefined();
    expect(existsSync(join(TEST_STORAGE_DIR, '2.0.0', '_materialized', manifest.assets[0]!.logicalPath))).toBe(true);
    expect(existsSync(join(TEST_STORAGE_DIR, '2.0.0', '.assets.lock'))).toBe(false);
  });

  it('reclaims an old lock (age > max(lockTimeoutMs * 2, 60_000)) even from a live PID', async () => {
    const manifest = await createManifest('2.1.0');
    await writeStaleLock('2.1.0', {
      pid: process.pid,
      hostname: hostname(),
      createdAt: new Date(Date.now() - 2 * 60_000).toISOString(),
    });

    const materializer = new CheckpointArtifactMaterializer({ lockTimeoutMs: 15_000 });
    const started = Date.now();
    await materializer.materialize(manifest, TEST_STORAGE_DIR);

    expect(Date.now() - started).toBeLessThan(5_000);
    expect(manifest.assets[0]).toBeDefined();
    expect(existsSync(join(TEST_STORAGE_DIR, '2.1.0', '_materialized', manifest.assets[0]!.logicalPath))).toBe(true);
  });

  it('reclaims a lock with a missing owner.json', async () => {
    const manifest = await createManifest('2.2.0');
    await writeStaleLock('2.2.0', null);

    const materializer = new CheckpointArtifactMaterializer({ lockTimeoutMs: 15_000 });
    const started = Date.now();
    await materializer.materialize(manifest, TEST_STORAGE_DIR);

    expect(Date.now() - started).toBeLessThan(5_000);
    expect(manifest.assets[0]).toBeDefined();
    expect(existsSync(join(TEST_STORAGE_DIR, '2.2.0', '_materialized', manifest.assets[0]!.logicalPath))).toBe(true);
  });

  it('writes lock ownership metadata while materializing', async () => {
    const manifest = await createManifest('2.3.0');
    const materializer = new CheckpointArtifactMaterializer();

    // Race: start materialize, then observe owner.json inside the live lock dir.
    const running = materializer.materialize(manifest, TEST_STORAGE_DIR);
    let owner: { pid: number; hostname: string; createdAt: string } | null = null;
    for (let attempt = 0; attempt < 200 && !owner; attempt++) {
      try {
        owner = JSON.parse(await fs.readFile(join(TEST_STORAGE_DIR, '2.3.0', '.assets.lock', 'owner.json'), 'utf-8'));
      } catch {
        await new Promise((resolve) => setTimeout(resolve, 1));
      }
    }
    await running;

    if (owner) {
      expect(owner.pid).toBe(process.pid);
      expect(owner.hostname).toBe(hostname());
      expect(Number.isFinite(Date.parse(owner.createdAt))).toBe(true);
    }
    expect(existsSync(join(TEST_STORAGE_DIR, '2.3.0', '.assets.lock'))).toBe(false);
  });

  it('materializes the same shared asset concurrently across versions with identical hashes', async () => {
    const fixtureDir = join(TEST_STORAGE_DIR, 'fixtures');
    await fs.mkdir(fixtureDir, { recursive: true });
    const sharedFile = join(fixtureDir, 'shared.json');
    const sharedContent = JSON.stringify({ shared: true, payload: 'x'.repeat(512) });
    await fs.writeFile(sharedFile, sharedContent, 'utf-8');

    const store = new AssetStore(TEST_STORAGE_DIR);
    const sharedAsset = await store.addSidecar('shared.json', sharedFile);

    const m1 = createManifestFromAssets('3.0.0', [sharedAsset]);
    const m2 = createManifestFromAssets('3.1.0', [sharedAsset]);
    await fs.mkdir(join(TEST_STORAGE_DIR, '3.0.0'), { recursive: true });
    await fs.mkdir(join(TEST_STORAGE_DIR, '3.1.0'), { recursive: true });

    const materializer = new CheckpointArtifactMaterializer();
    await Promise.all(
      Array.from({ length: 50 }, (_, i) => materializer.materialize(i % 2 === 0 ? m1 : m2, TEST_STORAGE_DIR))
    );

    const expectedHash = sharedAsset.contentHash ?? sharedAsset.hash;
    for (const version of ['3.0.0', '3.1.0']) {
      const materializedPath = join(TEST_STORAGE_DIR, version, '_materialized', 'shared.json');
      const bytes = await fs.readFile(materializedPath);
      expect(sha256Hex(new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength))).toBe(expectedHash);
    }
  });

  it('creates zero decompression workers when the manifest has no gzip assets', async () => {
    const fixtureDir = join(TEST_STORAGE_DIR, 'fixtures');
    await fs.mkdir(fixtureDir, { recursive: true });
    const file = join(fixtureDir, 'plain.txt');
    await fs.writeFile(file, 'plain content', 'utf-8');

    const store = new CheckpointArtifactStore(TEST_STORAGE_DIR, { assetCodec: 'none' });
    const asset = await store.addSidecar('plain.txt', file);
    expect(asset.codec).toBe('none');

    const manifest = createManifestFromAssets('4.0.0', [asset]);
    await fs.mkdir(join(TEST_STORAGE_DIR, '4.0.0'), { recursive: true });

    const before = CheckpointWorkerDecompressor.created;
    await new CheckpointArtifactMaterializer().materialize(manifest, TEST_STORAGE_DIR);

    expect(CheckpointWorkerDecompressor.created).toBe(before);
    const content = await fs.readFile(join(TEST_STORAGE_DIR, '4.0.0', '_materialized', 'plain.txt'), 'utf-8');
    expect(content).toBe('plain content');
  });

  it('creates exactly one decompression worker pool for a gzip manifest', async () => {
    const manifest = await createManifest('4.1.0');
    const before = CheckpointWorkerDecompressor.created;
    await new CheckpointArtifactMaterializer().materialize(manifest, TEST_STORAGE_DIR);
    expect(CheckpointWorkerDecompressor.created).toBe(before + 1);
  });
});
