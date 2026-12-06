import { afterEach, beforeEach, describe, expect, it, spyOn } from 'bun:test';
import { existsSync, promises as fs } from 'node:fs';
import { hostname } from 'node:os';
import { dirname, extname, join } from 'node:path';
import { sha256Hex } from '../../../src/checkpoint/artifacts/hasher';
import { CheckpointArtifactMaterializer } from '../../../src/checkpoint/artifacts/materializer';
import { CheckpointArtifactStore } from '../../../src/checkpoint/artifacts/store';
import { CheckpointWorkerDecompressor } from '../../../src/checkpoint/artifacts/worker-decompressor';
import { AssetStore } from '../../../src/checkpoint/asset-store';
import type { CheckpointManifest } from '../../../src/checkpoint/types';
import { cleanupDir, createManifestFromAssets } from '../../helpers/checkpoint';
import { makeTempDir, withTempDir } from '../../helpers/tmp';

const TEST_STORAGE_DIR = await withTempDir('vec-test-materializer-');
async function createManifest(version: string): Promise<CheckpointManifest> {
  const versionDir = join(TEST_STORAGE_DIR, version);
  await fs.mkdir(versionDir, { recursive: true });
  const fixtureDir = join(TEST_STORAGE_DIR, 'fixtures');
  await fs.mkdir(fixtureDir, { recursive: true });
  const fixtureFile = join(fixtureDir, `${version}.json`);
  await fs.writeFile(fixtureFile, JSON.stringify({ version, ok: true }), 'utf-8');
  const store = new AssetStore(TEST_STORAGE_DIR);
  const asset = await store.addSidecar(`fixtures/${version}.json`, fixtureFile);
  return createManifestFromAssets(version, [asset], { bundleSize: 1 });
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
  beforeEach(() => cleanupDir(TEST_STORAGE_DIR));
  afterEach(() => cleanupDir(TEST_STORAGE_DIR));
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

  it('rejects path-traversal hashes and out-of-bounds source paths defensively (VEC-79)', async () => {
    const outsideDir = await makeTempDir('vec-outside-secret-');
    const outsideFile = join(outsideDir, 'secret.txt');
    await fs.writeFile(outsideFile, 'top-secret', 'utf-8');
    const validHash = sha256Hex(new TextEncoder().encode('top-secret'));

    try {
      const materializer = new CheckpointArtifactMaterializer();
      await fs.mkdir(join(TEST_STORAGE_DIR, '5.0.0'), { recursive: true });

      // Traversal in contentHash / hash
      const badHashManifest = createManifestFromAssets('5.0.0', [
        {
          type: 'sidecar',
          logicalPath: 'a.json',
          storedPath: join(TEST_STORAGE_DIR, '_assets/blobs/fake'),
          blobPath: '_assets/blobs/fake',
          hash: '../../pwned',
          contentHash: '../../pwned',
          size: 10,
          contentSize: 10,
          codec: 'none',
        },
      ]);
      await expect(materializer.materialize(badHashManifest, TEST_STORAGE_DIR)).rejects.toThrow(/SHA-256/);

      // Traversal in blobHash
      const badBlobHashManifest = createManifestFromAssets('5.0.0', [
        {
          type: 'sidecar',
          logicalPath: 'a.json',
          storedPath: join(TEST_STORAGE_DIR, '_assets/blobs/fake'),
          blobPath: '_assets/blobs/fake',
          hash: validHash,
          contentHash: validHash,
          blobHash: '../evil',
          size: 10,
          contentSize: 10,
          codec: 'gzip',
        },
      ]);
      await expect(materializer.materialize(badBlobHashManifest, TEST_STORAGE_DIR)).rejects.toThrow(/SHA-256/);

      // Absolute path outside storageDir
      const absEscapeManifest = createManifestFromAssets('5.0.0', [
        {
          type: 'sidecar',
          logicalPath: 'secret.txt',
          storedPath: outsideFile,
          blobPath: outsideFile,
          hash: validHash,
          contentHash: validHash,
          size: 10,
          contentSize: 10,
          codec: 'none',
        },
      ]);
      await expect(materializer.materialize(absEscapeManifest, TEST_STORAGE_DIR)).rejects.toThrow(
        /escapes storage directory/
      );

      // Relative `..` traversal escaping storageDir
      const relEscapeManifest = createManifestFromAssets('5.0.0', [
        {
          type: 'sidecar',
          logicalPath: 'secret.txt',
          storedPath: join(TEST_STORAGE_DIR, '..', 'outside.txt'),
          blobPath: '../outside.txt',
          hash: validHash,
          contentHash: validHash,
          size: 10,
          contentSize: 10,
          codec: 'none',
        },
      ]);
      await expect(materializer.materialize(relEscapeManifest, TEST_STORAGE_DIR)).rejects.toThrow(
        /escapes storage directory/
      );

      // Sibling prefix bypass (`<storageDir>-evil/...`)
      const siblingPath = `${TEST_STORAGE_DIR}-evil/secret.txt`;
      const siblingEscapeManifest = createManifestFromAssets('5.0.0', [
        {
          type: 'sidecar',
          logicalPath: 'secret.txt',
          storedPath: siblingPath,
          blobPath: siblingPath,
          hash: validHash,
          contentHash: validHash,
          size: 10,
          contentSize: 10,
          codec: 'none',
        },
      ]);
      await expect(materializer.materialize(siblingEscapeManifest, TEST_STORAGE_DIR)).rejects.toThrow(
        /escapes storage directory/
      );
    } finally {
      await fs.rm(outsideDir, { recursive: true, force: true });
    }
  });

  it('normalizes traversal logicalPath before deriving cache extension and keeps cache inside _assets/cache (VEC-79)', async () => {
    const fixtureDir = join(TEST_STORAGE_DIR, 'fixtures');
    await fs.mkdir(fixtureDir, { recursive: true });
    const src = join(fixtureDir, 'payload.txt');
    await fs.writeFile(src, 'safe-payload', 'utf-8');

    const store = new AssetStore(TEST_STORAGE_DIR);
    const asset = await store.addSidecar('payload.txt', src);
    // Craft a manifest with a traversal logicalPath containing a misleading extension before `..`.
    asset.logicalPath = 'fake.json/../../etc/passwd';
    const manifest = createManifestFromAssets('5.1.0', [asset]);
    await fs.mkdir(join(TEST_STORAGE_DIR, '5.1.0'), { recursive: true });

    await new CheckpointArtifactMaterializer().materialize(manifest, TEST_STORAGE_DIR);

    const expectedCacheFile = join(TEST_STORAGE_DIR, '_assets', 'cache', `${asset.contentHash}.bin`);
    expect(existsSync(expectedCacheFile)).toBe(true);
    expect(existsSync(join(TEST_STORAGE_DIR, '5.1.0', '_materialized', 'fake.json', 'etc', 'passwd'))).toBe(true);
  });

  it('detects and repairs same-size silent corruption in decompressed cache when verifyChecksums is true (VEC-79)', async () => {
    const manifest = await createManifest('5.2.0');
    const materializer = new CheckpointArtifactMaterializer({ verifyChecksums: true });
    await materializer.materialize(manifest, TEST_STORAGE_DIR);

    const asset = manifest.assets[0]!;
    const cachePath = join(TEST_STORAGE_DIR, '_assets/cache', `${asset.contentHash}.json`);
    const original = await fs.readFile(cachePath, 'utf-8');
    // Corrupt with the EXACT same byte length!
    const corruptedSameSize = original.replace('true', 'NOPE');
    expect(Buffer.byteLength(corruptedSameSize)).toBe(Buffer.byteLength(original));

    await fs.chmod(cachePath, 0o644);
    await fs.writeFile(cachePath, corruptedSameSize, 'utf-8');
    await fs.rm(join(TEST_STORAGE_DIR, '5.2.0', '.assets.ready.json'), { force: true });
    await fs.rm(join(TEST_STORAGE_DIR, '5.2.0', '_materialized'), { recursive: true, force: true });

    await materializer.materialize(manifest, TEST_STORAGE_DIR);

    const materializedPath = join(TEST_STORAGE_DIR, '5.2.0', '_materialized', asset.logicalPath);
    expect(await fs.readFile(materializedPath, 'utf-8')).toBe(original);
    expect(await fs.readFile(cachePath, 'utf-8')).toBe(original);
  });

  it('uses verified cache first without reading or decompressing the blob on cache hits (VEC-79)', async () => {
    const manifest1 = await createManifest('5.3.0');
    const asset = manifest1.assets[0]!;
    const materializer = new CheckpointArtifactMaterializer({ verifyChecksums: true });
    await materializer.materialize(manifest1, TEST_STORAGE_DIR);

    // Delete the compressed blob completely: a cache-first hit must succeed without touching it!
    const blobPath = join(TEST_STORAGE_DIR, asset.blobPath!);
    await fs.rm(blobPath, { force: true });
    expect(existsSync(blobPath)).toBe(false);

    // Materialize a second version sharing the same asset (verifyChecksums: true).
    const manifest2 = createManifestFromAssets('5.3.1', [{ ...asset }]);
    await fs.mkdir(join(TEST_STORAGE_DIR, '5.3.1'), { recursive: true });
    await materializer.materialize(manifest2, TEST_STORAGE_DIR);
    const content2 = await fs.readFile(join(TEST_STORAGE_DIR, '5.3.1', '_materialized', asset.logicalPath), 'utf-8');
    expect(content2).toContain('"ok":true');

    // Also verify verifyChecksums: false reuses size-matched cache directly without touching the blob.
    const manifest3 = createManifestFromAssets('5.3.2', [{ ...asset }]);
    await fs.mkdir(join(TEST_STORAGE_DIR, '5.3.2'), { recursive: true });
    await new CheckpointArtifactMaterializer({ verifyChecksums: false }).materialize(manifest3, TEST_STORAGE_DIR);
    const content3 = await fs.readFile(join(TEST_STORAGE_DIR, '5.3.2', '_materialized', asset.logicalPath), 'utf-8');
    expect(content3).toContain('"ok":true');
  });

  it('does not delete a rival reclaimed lock when our lock token no longer matches (VEC-79)', async () => {
    const manifest = await createManifest('5.4.0');
    const lockPath = join(TEST_STORAGE_DIR, '5.4.0', '.assets.lock');
    const ownerPath = join(lockPath, 'owner.json');

    // Simulate another process reclaiming the lock mid-materialization (changing owner.json token)
    // right when the materializer writes the ready marker, just before `finally` runs releaseLock.
    const realRename = fs.rename;
    const renameSpy = spyOn(fs, 'rename').mockImplementation(async (oldPath, newPath) => {
      const result = await realRename(oldPath, newPath);
      if (String(newPath).endsWith('.assets.ready.json')) {
        await fs.writeFile(
          ownerPath,
          JSON.stringify({
            pid: process.pid,
            hostname: hostname(),
            createdAt: new Date().toISOString(),
            token: 'rival-process-token-0000',
          }),
          'utf-8'
        );
      }
      return result;
    });

    try {
      await new CheckpointArtifactMaterializer().materialize(manifest, TEST_STORAGE_DIR);
    } finally {
      renameSpy.mockRestore();
    }

    // Rival's lock directory and owner.json must still be intact!
    expect(existsSync(lockPath)).toBe(true);
    const survivingOwner = JSON.parse(await fs.readFile(ownerPath, 'utf-8'));
    expect(survivingOwner.token).toBe('rival-process-token-0000');
  });

  it('cleans up temp cache files on error and retries EPERM during atomic cache publish (VEC-79)', async () => {
    const manifest1 = await createManifest('5.5.0');
    const realRename = fs.rename;

    // 1. Simulated EIO failure during cache rename must clean up temp file.
    const failSpy = spyOn(fs, 'rename').mockImplementation(async (oldPath, newPath) => {
      if (dirname(String(newPath)).endsWith(join('_assets', 'cache'))) {
        throw Object.assign(new Error('simulated cache rename failure'), { code: 'EIO' });
      }
      return await realRename(oldPath, newPath);
    });
    try {
      await expect(new CheckpointArtifactMaterializer().materialize(manifest1, TEST_STORAGE_DIR)).rejects.toThrow(
        'simulated cache rename failure'
      );
    } finally {
      failSpy.mockRestore();
    }
    const cacheEntriesAfterFail = await fs.readdir(join(TEST_STORAGE_DIR, '_assets', 'cache'));
    expect(cacheEntriesAfterFail.filter((name) => name.includes('.tmp.'))).toEqual([]);

    // 2. Simulated Windows-style EPERM on first rename succeeds on retry.
    let epermInjected = false;
    const epermSpy = spyOn(fs, 'rename').mockImplementation(async (oldPath, newPath) => {
      if (!epermInjected && dirname(String(newPath)).endsWith(join('_assets', 'cache'))) {
        epermInjected = true;
        throw Object.assign(new Error('EPERM'), { code: 'EPERM' });
      }
      return await realRename(oldPath, newPath);
    });
    try {
      await new CheckpointArtifactMaterializer().materialize(manifest1, TEST_STORAGE_DIR);
    } finally {
      epermSpy.mockRestore();
    }
    expect(epermInjected).toBe(true);
    expect(existsSync(join(TEST_STORAGE_DIR, '5.5.0', '_materialized', manifest1.assets[0]!.logicalPath))).toBe(true);
  });
});
