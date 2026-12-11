import { afterEach, describe, expect, it } from 'bun:test';
import { promises as fs } from 'node:fs';
import { hostname } from 'node:os';
import { join } from 'node:path';
import { compressBytes } from '../../../src/checkpoint/artifacts/compressor';
import { sha256Hex } from '../../../src/checkpoint/artifacts/hasher';
import { CheckpointArtifactMaterializer } from '../../../src/checkpoint/artifacts/materializer';
import { CheckpointArtifactStore } from '../../../src/checkpoint/artifacts/store';
import {
  CheckpointWorkerDecompressor,
  DEFAULT_ASSET_WORKER_COUNT,
} from '../../../src/checkpoint/artifacts/worker-decompressor';
import {
  CHECKPOINT_FORMAT_VERSION,
  type CheckpointAssetRecord,
  type CheckpointManifest,
} from '../../../src/checkpoint/types';
import { formatBytes, isAlreadyExists, isAlreadyExistsOrLocked } from '../../../src/checkpoint/utils';
import { makeTempDir } from '../../helpers/tmp';

const tempDirs: string[] = [];

async function createTmp(prefix: string): Promise<string> {
  const dir = await makeTempDir(prefix);
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await fs.rm(dir, { recursive: true, force: true });
  }
});

function buildManifest(version: string, assets: CheckpointAssetRecord[]): CheckpointManifest {
  return {
    formatVersion: CHECKPOINT_FORMAT_VERSION,
    version,
    createdAt: '2026-01-01T00:00:00.000Z',
    entrypoint: 'checkpoint.js',
    routes: [],
    assets,
    bundleHash: 'a'.repeat(64),
    bundleSize: 64,
    readyProtocol: 4,
  };
}

describe('checkpoint utils and worker-decompressor', () => {
  it('formats bytes in B, KB, and MB and classifies EEXIST/EPERM errors', () => {
    expect(formatBytes(512)).toBe('512 B');
    expect(formatBytes(2048)).toBe('2.0 KB');
    expect(formatBytes(3 * 1024 * 1024)).toBe('3.0 MB');

    expect(isAlreadyExists(null)).toBe(false);
    expect(isAlreadyExists('EEXIST')).toBe(false);
    expect(isAlreadyExists({})).toBe(false);
    expect(isAlreadyExists({ code: 'EEXIST' })).toBe(true);
    expect(isAlreadyExists({ code: 'EPERM' })).toBe(false);

    expect(isAlreadyExistsOrLocked({ code: 'EEXIST' })).toBe(true);
    expect(isAlreadyExistsOrLocked({ code: 'EPERM' })).toBe(true);
    expect(isAlreadyExistsOrLocked({ code: 'ENOENT' })).toBe(false);
  });

  it('CheckpointWorkerDecompressor clamps concurrency, tracks instantiations, and decompresses gzip and none', () => {
    const before = CheckpointWorkerDecompressor.created;
    const def = new CheckpointWorkerDecompressor();
    expect(def.concurrency).toBe(DEFAULT_ASSET_WORKER_COUNT);
    const clamped = new CheckpointWorkerDecompressor(0);
    expect(clamped.concurrency).toBe(1);
    expect(CheckpointWorkerDecompressor.created).toBe(before + 2);

    const payload = new TextEncoder().encode('hello-worker-decompressor');
    const gz = compressBytes(payload, 'gzip');
    expect(new TextDecoder().decode(def.decompress(gz))).toBe('hello-worker-decompressor');
    expect(new TextDecoder().decode(def.decompress(payload, 'none'))).toBe('hello-worker-decompressor');
  });
});

describe('CheckpointArtifactStore.collect()', () => {
  it('collects embedded and sidecar files, deduplicates existing blobs, and supports codec: none', async () => {
    const root = await createTmp('vec-art-store-');
    const storageDir = join(root, 'store');
    const embFile = join(root, 'emb.txt');
    const sideFile = join(root, 'side.txt');
    await fs.writeFile(embFile, 'embedded-data');
    await fs.writeFile(sideFile, 'sidecar-data');

    const gzipStore = new CheckpointArtifactStore(storageDir, { assetCodec: 'gzip' });
    const records = await gzipStore.collect([embFile], [sideFile]);
    expect(records).toHaveLength(2);
    expect(records[0]!.type).toBe('embedded');
    expect(records[1]!.type).toBe('sidecar');
    expect(records[0]!.blobPath).toMatch(/\.gz$/);

    // Re-adding the same content hits the existing-blob mtime-bump branch
    const dedup = await gzipStore.addEmbedded('dup.txt', embFile);
    expect(dedup.blobHash).toBe(records[0]!.blobHash);

    const rawStore = new CheckpointArtifactStore(storageDir, { assetCodec: 'none' });
    const rawRec = await rawStore.addSidecar('raw.txt', sideFile);
    expect(rawRec.codec).toBe('none');
    expect(rawRec.blobPath).not.toMatch(/\.gz$/);
  });
});

describe('CheckpointArtifactMaterializer', () => {
  it('materializes gzip and plain assets, writes marker, skips when ready, and re-materializes on corruption', async () => {
    const root = await createTmp('vec-mat-basic-');
    const storageDir = join(root, 'storage');
    const versionDir = join(storageDir, '1.0.0');
    await fs.mkdir(versionDir, { recursive: true });

    const gzipStore = new CheckpointArtifactStore(storageDir, { assetCodec: 'gzip' });
    const rawStore = new CheckpointArtifactStore(storageDir, { assetCodec: 'none' });
    const gzAsset = await gzipStore.addEmbedded(
      'templates/welcome.txt',
      'unused',
      new TextEncoder().encode('hello-gz')
    );
    const rawAsset = await rawStore.addSidecar('data/plain.txt', 'unused', new TextEncoder().encode('hello-raw'));

    // First: uncompressed-only manifest must NOT instantiate CheckpointWorkerDecompressor
    const beforePlain = CheckpointWorkerDecompressor.created;
    const plainManifest = buildManifest('1.0.0', [{ ...rawAsset }]);
    const materializer = new CheckpointArtifactMaterializer();
    await materializer.materialize(plainManifest, storageDir);
    expect(CheckpointWorkerDecompressor.created).toBe(beforePlain);
    expect(await fs.readFile(join(versionDir, '_materialized/data/plain.txt'), 'utf-8')).toBe('hello-raw');

    // Second: gzip + raw manifest instantiates decompressor, materializes both, writes marker
    const beforeGz = CheckpointWorkerDecompressor.created;
    const fullManifest = buildManifest('1.0.0', [{ ...gzAsset }, { ...rawAsset }]);
    await materializer.materialize(fullManifest, storageDir);
    expect(CheckpointWorkerDecompressor.created).toBe(beforeGz + 1);
    expect(await fs.readFile(join(versionDir, '_materialized/templates/welcome.txt'), 'utf-8')).toBe('hello-gz');

    // Ready fast-path: repeated call with intact marker + files returns without re-decompressing
    const beforeFast = CheckpointWorkerDecompressor.created;
    await materializer.materialize(fullManifest, storageDir);
    expect(CheckpointWorkerDecompressor.created).toBe(beforeFast);

    // Corrupt marker JSON -> forces re-materialization using valid cache hit
    await fs.writeFile(join(versionDir, '.assets.ready.json'), '{not-json');
    await materializer.materialize(fullManifest, storageDir);
    expect(await fs.readFile(join(versionDir, '_materialized/templates/welcome.txt'), 'utf-8')).toBe('hello-gz');

    // Truncate materialized file (size mismatch) -> forces re-materialization
    const matWelcome = join(versionDir, '_materialized/templates/welcome.txt');
    await fs.unlink(matWelcome);
    await fs.writeFile(matWelcome, 'x');
    await materializer.materialize(fullManifest, storageDir);
    expect(await fs.readFile(matWelcome, 'utf-8')).toBe('hello-gz');

    // Corrupt cached file with same byte length -> verifyChecksums catches it and restores from blob
    const cacheFile = join(storageDir, '_assets/cache', `${gzAsset.contentHash}.txt`);
    await fs.chmod(cacheFile, 0o644);
    await fs.writeFile(cacheFile, 'XXXXXXXX'); // same length (8) as 'hello-gz'
    await fs.rm(join(versionDir, '.assets.ready.json'), { force: true });
    await materializer.materialize(fullManifest, storageDir);
    expect(await fs.readFile(matWelcome, 'utf-8')).toBe('hello-gz');

    // verifyChecksums: false skips SHA-256 verification and reuses the cached file when size matches
    const fastMat = new CheckpointArtifactMaterializer({ verifyChecksums: false });
    await fs.chmod(cacheFile, 0o644);
    await fs.writeFile(cacheFile, 'YYYYYYYY'); // same length (8) as 'hello-gz', distinct content
    await fs.rm(join(versionDir, '.assets.ready.json'), { force: true });
    await fastMat.materialize(fullManifest, storageDir);
    expect(await fs.readFile(matWelcome, 'utf-8')).toBe('YYYYYYYY');
  });

  it('rejects invalid hashes, checksum mismatches, missing blobs, and escaping paths', async () => {
    const root = await createTmp('vec-mat-invalid-');
    const storageDir = join(root, 'storage');
    await fs.mkdir(join(storageDir, '1.0.0'), { recursive: true });
    const materializer = new CheckpointArtifactMaterializer();

    const validHash = 'b'.repeat(64);
    const baseAsset: CheckpointAssetRecord = {
      type: 'embedded',
      logicalPath: 'a.txt',
      storedPath: '_assets/blobs/test.gz',
      blobPath: '_assets/blobs/test.gz',
      hash: validHash,
      contentHash: validHash,
      size: 4,
      contentSize: 4,
      codec: 'none',
    };

    // Invalid hash, contentHash, blobHash, and missing valid contentHash
    await expect(
      materializer.materialize(buildManifest('1.0.0', [{ ...baseAsset, hash: 'BAD' }]), storageDir)
    ).rejects.toThrow(/Invalid checkpoint asset hash/);
    await expect(
      materializer.materialize(buildManifest('1.0.0', [{ ...baseAsset, contentHash: 'BAD' }]), storageDir)
    ).rejects.toThrow(/Invalid checkpoint asset contentHash/);
    await expect(
      materializer.materialize(buildManifest('1.0.0', [{ ...baseAsset, blobHash: 'BAD' }]), storageDir)
    ).rejects.toThrow(/Invalid checkpoint asset blobHash/);
    await expect(
      materializer.materialize(
        buildManifest('1.0.0', [{ ...baseAsset, hash: undefined as any, contentHash: undefined }]),
        storageDir
      )
    ).rejects.toThrow(/Invalid checkpoint asset contentHash/);

    // Invalid / escaping blob paths
    await expect(
      materializer.materialize(buildManifest('1.0.0', [{ ...baseAsset, blobPath: '', storedPath: '' }]), storageDir)
    ).rejects.toThrow(/Invalid checkpoint asset blob path/);
    await expect(
      materializer.materialize(
        buildManifest('1.0.0', [{ ...baseAsset, blobPath: '../outside.bin', storedPath: '../outside.bin' }]),
        storageDir
      )
    ).rejects.toThrow(/escapes storage directory/);
    await expect(
      materializer.materialize(
        buildManifest('1.0.0', [{ ...baseAsset, blobPath: 'C:\\evil.bin', storedPath: 'C:\\evil.bin' }]),
        storageDir
      )
    ).rejects.toThrow(/escapes storage directory/);

    // Missing blob file on disk
    await expect(materializer.materialize(buildManifest('1.0.0', [baseAsset]), storageDir)).rejects.toThrow(
      /Checkpoint asset blob not found/
    );

    // Blob checksum mismatch and content checksum mismatch
    const blobFile = join(storageDir, '_assets/blobs/test.gz');
    await fs.mkdir(join(storageDir, '_assets/blobs'), { recursive: true });
    const rawBytes = new TextEncoder().encode('real');
    await fs.writeFile(blobFile, rawBytes);

    await expect(
      materializer.materialize(
        buildManifest('1.0.0', [
          { ...baseAsset, blobHash: 'c'.repeat(64), contentHash: sha256Hex(rawBytes), hash: sha256Hex(rawBytes) },
        ]),
        storageDir
      )
    ).rejects.toThrow(/blob checksum mismatch/);

    await expect(
      materializer.materialize(
        buildManifest('1.0.0', [
          { ...baseAsset, blobHash: sha256Hex(rawBytes), contentHash: 'd'.repeat(64), hash: 'd'.repeat(64) },
        ]),
        storageDir
      )
    ).rejects.toThrow(/content checksum mismatch/);
  });

  it('reclaims stale locks (dead PID, expired createdAt, aged missing owner) and times out on live locks', async () => {
    const root = await createTmp('vec-mat-lock-');
    const storageDir = join(root, 'storage');
    const versionDir = join(storageDir, '1.0.0');
    await fs.mkdir(versionDir, { recursive: true });

    const store = new CheckpointArtifactStore(storageDir, { assetCodec: 'none' });
    const asset = await store.addEmbedded('ok.txt', 'unused', new TextEncoder().encode('ok'));
    const manifest = buildManifest('1.0.0', [asset]);
    const lockPath = join(versionDir, '.assets.lock');

    // 1. Dead PID on same host -> reclaimed immediately
    await fs.mkdir(lockPath, { recursive: true });
    await fs.writeFile(
      join(lockPath, 'owner.json'),
      JSON.stringify({ pid: 999_999_999, hostname: hostname(), createdAt: new Date().toISOString(), token: 'dead' })
    );
    const mat = new CheckpointArtifactMaterializer({ lockTimeoutMs: 500 });
    await mat.materialize(manifest, storageDir);
    expect(await fs.readFile(join(versionDir, '_materialized/ok.txt'), 'utf-8')).toBe('ok');

    // 2. Expired createdAt -> reclaimed immediately
    await fs.rm(join(versionDir, '.assets.ready.json'), { force: true });
    await fs.mkdir(lockPath, { recursive: true });
    await fs.writeFile(
      join(lockPath, 'owner.json'),
      JSON.stringify({ pid: process.pid, hostname: hostname(), createdAt: '2020-01-01T00:00:00.000Z', token: 'old' })
    );
    await mat.materialize(manifest, storageDir);

    // 3. Missing owner.json older than grace window -> reclaimed
    await fs.rm(join(versionDir, '.assets.ready.json'), { force: true });
    await fs.mkdir(lockPath, { recursive: true });
    const past = new Date(Date.now() - 5_000);
    await fs.utimes(lockPath, past, past);
    await mat.materialize(manifest, storageDir);

    // 4. Live lock held by current PID -> times out cleanly
    await fs.rm(join(versionDir, '.assets.ready.json'), { force: true });
    await fs.mkdir(lockPath, { recursive: true });
    await fs.writeFile(
      join(lockPath, 'owner.json'),
      JSON.stringify({ pid: process.pid, hostname: hostname(), createdAt: new Date().toISOString(), token: 'live' })
    );
    const shortTimeoutMat = new CheckpointArtifactMaterializer({ lockTimeoutMs: 30 });
    await expect(shortTimeoutMat.materialize(manifest, storageDir)).rejects.toThrow(
      /Timed out waiting for checkpoint asset lock/
    );
  });

  it('rejects gzip decompression bombs, oversized blobs, and size mismatches without writing cache or materialized files', async () => {
    const root = await createTmp('vec-mat-bomb-');
    const storageDir = join(root, 'storage');
    const versionDir = join(storageDir, '1.0.0');
    const blobsDir = join(storageDir, '_assets', 'blobs');
    await fs.mkdir(versionDir, { recursive: true });
    await fs.mkdir(blobsDir, { recursive: true });

    // 256 KiB of zeros compresses to < 1 KiB.
    const rawPayload = new Uint8Array(256 * 1024);
    const gzBlob = compressBytes(rawPayload, 'gzip');
    expect(gzBlob.byteLength).toBeLessThan(1024);
    const blobHash = sha256Hex(gzBlob);
    const contentHash = sha256Hex(rawPayload);
    const blobRelPath = `_assets/blobs/${blobHash}.gz`;
    await fs.writeFile(join(storageDir, blobRelPath), gzBlob);

    const cacheFile = join(storageDir, '_assets', 'cache', `${contentHash}.bin`);
    const matFile = join(versionDir, '_materialized', 'bomb.bin');

    // 1. Lying manifest declares contentSize: 64 KiB, but gzip expands to 256 KiB -> aborted by gunzipSync cap.
    const lyingAsset: CheckpointAssetRecord = {
      type: 'embedded',
      logicalPath: 'bomb.bin',
      storedPath: blobRelPath,
      blobPath: blobRelPath,
      blobHash,
      blobSize: gzBlob.byteLength,
      hash: contentHash,
      contentHash,
      size: 64 * 1024,
      contentSize: 64 * 1024,
      codec: 'gzip',
    };
    const matDefault = new CheckpointArtifactMaterializer();
    await expect(matDefault.materialize(buildManifest('1.0.0', [lyingAsset]), storageDir)).rejects.toThrow(
      /bomb\.bin.*exceeds maximum size limit of 65536 bytes/
    );
    expect(await fs.stat(cacheFile).catch(() => null)).toBeNull();
    expect(await fs.stat(matFile).catch(() => null)).toBeNull();

    // 2. Explicit maxAssetBytes (64 KiB) rejects asset whose declared contentSize is omitted (gzip bomb) or > cap.
    const matCapped = new CheckpointArtifactMaterializer({ maxAssetBytes: 64 * 1024 });
    const undeclaredSizeAsset: CheckpointAssetRecord = {
      type: 'embedded',
      logicalPath: 'bomb.bin',
      storedPath: blobRelPath,
      blobPath: blobRelPath,
      blobHash,
      blobSize: gzBlob.byteLength,
      hash: contentHash,
      contentHash,
      size: undefined as unknown as number,
      codec: 'gzip',
    };
    await expect(matCapped.materialize(buildManifest('1.0.0', [undeclaredSizeAsset]), storageDir)).rejects.toThrow(
      /bomb\.bin.*exceeds maximum size limit of 65536 bytes/
    );
    expect(await fs.stat(cacheFile).catch(() => null)).toBeNull();
    expect(await fs.stat(matFile).catch(() => null)).toBeNull();

    await expect(
      matCapped.materialize(
        buildManifest('1.0.0', [{ ...lyingAsset, size: rawPayload.byteLength, contentSize: rawPayload.byteLength }]),
        storageDir
      )
    ).rejects.toThrow(/bomb\.bin.*exceeds maximum size limit of 65536 bytes/);

    // 3. Compressed blob larger than maxAssetBytes rejected before reading.
    const tinyCapMat = new CheckpointArtifactMaterializer({ maxAssetBytes: 16 });
    await expect(tinyCapMat.materialize(buildManifest('1.0.0', [lyingAsset]), storageDir)).rejects.toThrow(
      /blob for bomb\.bin exceeds maximum size limit of 16 bytes/
    );

    // 4. Declared blobSize mismatch rejected before reading.
    await expect(
      matDefault.materialize(buildManifest('1.0.0', [{ ...lyingAsset, blobSize: gzBlob.byteLength + 5 }]), storageDir)
    ).rejects.toThrow(/blob size\/checksum mismatch/);

    // 5. Actual decompressed length smaller than declared contentSize rejected before writing cache.
    const smallPayload = new TextEncoder().encode('tiny');
    const smallGz = compressBytes(smallPayload, 'gzip');
    const smallBlobHash = sha256Hex(smallGz);
    const smallContentHash = sha256Hex(smallPayload);
    await fs.writeFile(join(blobsDir, `${smallBlobHash}.gz`), smallGz);
    await expect(
      matDefault.materialize(
        buildManifest('1.0.0', [
          {
            type: 'embedded',
            logicalPath: 'short.txt',
            storedPath: `_assets/blobs/${smallBlobHash}.gz`,
            blobPath: `_assets/blobs/${smallBlobHash}.gz`,
            blobHash: smallBlobHash,
            blobSize: smallGz.byteLength,
            hash: smallContentHash,
            contentHash: smallContentHash,
            size: 100,
            contentSize: 100,
            codec: 'gzip',
          },
        ]),
        storageDir
      )
    ).rejects.toThrow(/content size mismatch/);

    // 6. Uncompressed (codec: 'none') blob larger than declared contentSize is rejected before reading.
    const rawOversized = new Uint8Array(1024);
    const rawOversizedHash = sha256Hex(rawOversized);
    const rawBlobRel = `_assets/blobs/${rawOversizedHash}.bin`;
    await fs.writeFile(join(storageDir, rawBlobRel), rawOversized);
    const rawCacheFile = join(storageDir, '_assets', 'cache', `${rawOversizedHash}.bin`);
    await expect(
      matDefault.materialize(
        buildManifest('1.0.0', [
          {
            type: 'sidecar',
            logicalPath: 'raw-over.bin',
            storedPath: rawBlobRel,
            blobPath: rawBlobRel,
            hash: rawOversizedHash,
            contentHash: rawOversizedHash,
            size: 64,
            contentSize: 64,
            codec: 'none',
          },
        ]),
        storageDir
      )
    ).rejects.toThrow(/content size mismatch/);
    expect(await fs.stat(rawCacheFile).catch(() => null)).toBeNull();

    // 7. Invalid negative / NaN / Infinity contentSize rejected before reading even with custom maxAssetBytes.
    for (const badSize of [-1, Number.NaN, Number.POSITIVE_INFINITY]) {
      await expect(
        matCapped.materialize(
          buildManifest('1.0.0', [{ ...lyingAsset, size: badSize, contentSize: badSize }]),
          storageDir
        )
      ).rejects.toThrow(/Invalid checkpoint asset size/);
    }
  });

  it('rejects symlinks in _assets/blobs, _assets/cache, and _materialized escaping storageDir while allowing internal cache symlinks', async () => {
    const root = await createTmp('vec-mat-symlink-');
    const storageDir = join(root, 'storage');
    const versionDir = join(storageDir, '1.0.0');
    await fs.mkdir(versionDir, { recursive: true });

    const outsideSecret = join(root, 'outside-secret.txt');
    const secretText = 'TOP-SECRET-VALUE'; // 16 bytes
    await fs.writeFile(outsideSecret, secretText, 'utf-8');
    const secretBytes = new TextEncoder().encode(secretText);
    const secretHash = sha256Hex(secretBytes);

    const materializer = new CheckpointArtifactMaterializer();

    // 0. blobPath outside _assets/blobs (even inside storageDir) is rejected.
    await fs.writeFile(join(storageDir, '1.0.0', 'leak.txt'), secretText, 'utf-8');
    await expect(
      materializer.materialize(
        buildManifest('1.0.0', [
          {
            type: 'sidecar',
            logicalPath: 'leak.txt',
            storedPath: '1.0.0/leak.txt',
            blobPath: '1.0.0/leak.txt',
            hash: secretHash,
            contentHash: secretHash,
            size: secretBytes.byteLength,
            contentSize: secretBytes.byteLength,
            codec: 'none',
          },
        ]),
        storageDir
      )
    ).rejects.toThrow(/escapes storage directory/);

    // 1. Symlink planted in _assets/blobs pointing to outside-secret.txt -> materialize() rejects.
    const blobsDir = join(storageDir, '_assets', 'blobs');
    await fs.mkdir(blobsDir, { recursive: true });
    const symlinkBlobPath = join(blobsDir, `${secretHash}.bin`);
    await fs.symlink(outsideSecret, symlinkBlobPath);

    const asset: CheckpointAssetRecord = {
      type: 'sidecar',
      logicalPath: 'secret.txt',
      storedPath: `_assets/blobs/${secretHash}.bin`,
      blobPath: `_assets/blobs/${secretHash}.bin`,
      hash: secretHash,
      contentHash: secretHash,
      size: secretBytes.byteLength,
      contentSize: secretBytes.byteLength,
      codec: 'none',
    };
    await expect(materializer.materialize(buildManifest('1.0.0', [asset]), storageDir)).rejects.toThrow(
      /must be a regular file, not a symlink/
    );
    await fs.rm(symlinkBlobPath, { force: true });

    // Replace with real blob so we can test _assets/cache and _materialized symlinks.
    const realText = 'SAFE-ASSET-VALUE'; // 16 bytes (same length as outside-secret.txt!)
    const realBytes = new TextEncoder().encode(realText);
    const realHash = sha256Hex(realBytes);
    await fs.writeFile(join(blobsDir, `${realHash}.bin`), realBytes);
    const realAsset: CheckpointAssetRecord = {
      type: 'sidecar',
      logicalPath: 'data.txt',
      storedPath: `_assets/blobs/${realHash}.bin`,
      blobPath: `_assets/blobs/${realHash}.bin`,
      hash: realHash,
      contentHash: realHash,
      size: realBytes.byteLength,
      contentSize: realBytes.byteLength,
      codec: 'none',
    };
    const manifest = buildManifest('1.0.0', [realAsset]);

    // 2. Symlink planted in _assets/cache pointing to outside-secret.txt -> materialize() rejects.
    const cacheDir = join(storageDir, '_assets', 'cache');
    await fs.mkdir(cacheDir, { recursive: true });
    const cacheFile = join(cacheDir, `${realHash}.txt`);
    await fs.symlink(outsideSecret, cacheFile);
    await expect(materializer.materialize(manifest, storageDir)).rejects.toThrow(/cache file must not be a symlink/);
    await fs.rm(cacheFile, { force: true });

    // Materialize cleanly first so cache, _materialized, and .assets.ready.json exist.
    await materializer.materialize(manifest, storageDir);
    const matFile = join(versionDir, '_materialized', 'data.txt');
    expect(await fs.readFile(matFile, 'utf-8')).toBe(realText);

    // Internal linkWithFallback symlink pointing to _assets/cache inside storageDir MUST remain ready!
    await fs.rm(matFile, { force: true });
    await fs.symlink(cacheFile, matFile);
    const isReadyFn = (
      materializer as unknown as {
        isReady: (
          markerPath: string,
          fingerprint: string,
          assets: CheckpointAssetRecord[],
          materializedRoot: string,
          realStorageDir: string
        ) => Promise<boolean>;
      }
    ).isReady.bind(materializer);
    const markerPath = join(versionDir, '.assets.ready.json');
    const marker = JSON.parse(await fs.readFile(markerPath, 'utf-8')) as { fingerprint: string };
    const realStorageDir = await fs.realpath(storageDir);
    const materializedRoot = join(versionDir, '_materialized');
    expect(await isReadyFn(markerPath, marker.fingerprint, manifest.assets, materializedRoot, realStorageDir)).toBe(
      true
    );

    // 3. Symlink planted in _materialized pointing to outside-secret.txt (same 16-byte size, intact marker)
    //    -> isReady() returns false AND materialize() rejects!
    await fs.rm(matFile, { force: true });
    await fs.symlink(outsideSecret, matFile);
    expect(await isReadyFn(markerPath, marker.fingerprint, manifest.assets, materializedRoot, realStorageDir)).toBe(
      false
    );
    await expect(materializer.materialize(manifest, storageDir)).rejects.toThrow(/escapes storage directory/);

    // 4. _materialized directory itself replaced by symlink pointing outside storageDir -> rejected!
    await fs.rm(materializedRoot, { recursive: true, force: true });
    const outsideDir = join(root, 'outside-dir');
    await fs.mkdir(outsideDir, { recursive: true });
    await fs.symlink(outsideDir, materializedRoot);
    await expect(materializer.materialize(manifest, storageDir)).rejects.toThrow(/escapes storage directory/);

    // 5. Intermediate directory symlink inside _materialized pointing outside storageDir -> rejected!
    await fs.rm(materializedRoot, { recursive: true, force: true });
    await fs.mkdir(materializedRoot, { recursive: true });
    await fs.symlink(outsideDir, join(materializedRoot, 'nested'));
    await fs.writeFile(join(outsideDir, 'data.txt'), realText, 'utf-8');
    const nestedAsset: CheckpointAssetRecord = { ...realAsset, logicalPath: 'nested/data.txt' };
    await expect(materializer.materialize(buildManifest('1.0.0', [nestedAsset]), storageDir)).rejects.toThrow(
      /escapes storage directory/
    );
    // Also rejected when the target file inside outsideDir does not exist yet.
    await fs.rm(join(outsideDir, 'data.txt'), { force: true });
    await expect(materializer.materialize(buildManifest('1.0.0', [nestedAsset]), storageDir)).rejects.toThrow(
      /escapes storage directory/
    );

    // 6. Dangling symlink at <storageDir>/<version> -> rejected with escapes storage directory (not ENOENT).
    const danglingVersionDir = join(storageDir, '2.0.0');
    await fs.symlink(join(root, 'does-not-exist-target'), danglingVersionDir);
    await expect(materializer.materialize(buildManifest('2.0.0', [realAsset]), storageDir)).rejects.toThrow(
      /escapes storage directory/
    );
  });
});
