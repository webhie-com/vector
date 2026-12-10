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
});
