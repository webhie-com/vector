import { randomBytes } from 'node:crypto';
import { existsSync, promises as fs } from 'node:fs';
import { hostname } from 'node:os';
import { dirname, extname, join, relative } from 'node:path';
import type { CheckpointAssetRecord, CheckpointManifest } from '../types';
import { writeJsonAtomic } from './atomic-json';
import { decompressBytes } from './compressor';
import { sha256Hex } from './hasher';
import { computeAssetFingerprint, isAbsolutePathPortable, normalizeLogicalPath } from './manifest';
import type { CheckpointArtifactMaterializerOptions } from './types';
import { CheckpointWorkerDecompressor } from './worker-decompressor';

const DEFAULT_MATERIALIZED_DIR = '_materialized';
const DEFAULT_LOCK_TIMEOUT_MS = 15_000;
const DEFAULT_LOCK_POLL_MS = 50;
const MIN_STALE_LOCK_MS = 60_000;
// Grace for the non-atomic `mkdir` → `owner.json` bootstrap window.
const MISSING_OWNER_GRACE_MS = 1_000;
const CACHE_FILE_MODE = 0o444;

interface MaterializedMarker {
  fingerprint: string;
  createdAt: string;
}

interface LockOwner {
  pid: number;
  hostname: string;
  createdAt: string;
}

export class CheckpointArtifactMaterializer {
  private verifyChecksums: boolean;
  private materializedDirName: string;
  private lockTimeoutMs: number;

  constructor(options: CheckpointArtifactMaterializerOptions = {}) {
    this.verifyChecksums = options.verifyChecksums ?? true;
    this.materializedDirName = options.materializedDirName ?? DEFAULT_MATERIALIZED_DIR;
    this.lockTimeoutMs = options.lockTimeoutMs ?? DEFAULT_LOCK_TIMEOUT_MS;
  }

  async materialize(manifest: CheckpointManifest, storageDir: string): Promise<void> {
    const versionDir = join(storageDir, manifest.version);
    const markerPath = join(versionDir, '.assets.ready.json');
    const lockPath = join(versionDir, '.assets.lock');
    const materializedRoot = join(versionDir, this.materializedDirName);
    const fingerprint = computeAssetFingerprint(manifest.assets);

    if (await this.isReady(markerPath, fingerprint, manifest.assets, materializedRoot)) {
      return;
    }

    await this.acquireLock(lockPath);
    try {
      if (await this.isReady(markerPath, fingerprint, manifest.assets, materializedRoot)) {
        return;
      }

      await fs.rm(materializedRoot, { recursive: true, force: true });
      await fs.mkdir(materializedRoot, { recursive: true });

      // Bounded parallel materialization (CKPT-24): concurrency equals the worker
      // count, and the decompressor pool is only created for gzip manifests.
      const hasGzipAssets = manifest.assets.some((asset) => this.resolveCodec(asset) === 'gzip');
      const decompressor = hasGzipAssets ? new CheckpointWorkerDecompressor() : null;
      const concurrency = decompressor?.concurrency ?? 1;

      let cursor = 0;
      const runWorker = async (): Promise<void> => {
        while (cursor < manifest.assets.length) {
          const index = cursor++;
          const asset = manifest.assets[index];
          if (!asset) {
            continue;
          }
          asset.materializedPath = await this.materializeAsset(
            asset,
            storageDir,
            versionDir,
            materializedRoot,
            decompressor
          );
        }
      };

      const workerCount = Math.min(concurrency, manifest.assets.length);
      await Promise.all(Array.from({ length: workerCount }, () => runWorker()));

      const marker: MaterializedMarker = {
        fingerprint,
        createdAt: new Date().toISOString(),
      };
      await writeJsonAtomic(markerPath, marker);
    } finally {
      await fs.rm(lockPath, { recursive: true, force: true });
    }
  }

  private async materializeAsset(
    asset: CheckpointAssetRecord,
    storageDir: string,
    versionDir: string,
    root: string,
    decompressor: CheckpointWorkerDecompressor | null
  ): Promise<string> {
    const sourcePath = this.resolveSourcePath(asset, storageDir);
    if (!existsSync(sourcePath)) {
      throw new Error(`Checkpoint asset blob not found: ${sourcePath}`);
    }

    const blob = await fs.readFile(sourcePath);
    const blobBytes = new Uint8Array(blob.buffer, blob.byteOffset, blob.byteLength);
    const expectedBlobHash = asset.blobHash;
    if (this.verifyChecksums && expectedBlobHash && sha256Hex(blobBytes) !== expectedBlobHash) {
      throw new Error(`Checkpoint asset blob checksum mismatch for ${asset.logicalPath}`);
    }

    const codec = this.resolveCodec(asset);
    const contentBytes = decompressor ? decompressor.decompress(blobBytes, codec) : decompressBytes(blobBytes, codec);
    const expectedContentHash = asset.contentHash ?? asset.hash;
    if (this.verifyChecksums && expectedContentHash && sha256Hex(contentBytes) !== expectedContentHash) {
      throw new Error(`Checkpoint asset content checksum mismatch for ${asset.logicalPath}`);
    }

    const cachedFile = await this.writeDecompressedCache(asset, storageDir, contentBytes);
    const safeLogicalPath = normalizeLogicalPath(asset.logicalPath);
    const destinationPath = join(root, safeLogicalPath);
    await fs.mkdir(dirname(destinationPath), { recursive: true });
    await fs.rm(destinationPath, { force: true });
    await this.linkWithFallback(cachedFile, destinationPath);

    return normalizePath(relative(versionDir, destinationPath));
  }

  private resolveCodec(asset: CheckpointAssetRecord): 'none' | 'gzip' {
    return asset.codec ?? (asset.blobHash ? 'gzip' : 'none');
  }

  private async writeDecompressedCache(
    asset: CheckpointAssetRecord,
    storageDir: string,
    bytes: Uint8Array
  ): Promise<string> {
    const hash = asset.contentHash ?? asset.hash;
    const expectedSize = asset.contentSize ?? asset.size;
    const extension = extname(asset.logicalPath) || '.bin';
    const cacheFile = join(storageDir, '_assets/cache', `${hash}${extension}`);
    await fs.mkdir(dirname(cacheFile), { recursive: true });

    if (existsSync(cacheFile)) {
      if (!this.verifyChecksums) {
        return cacheFile;
      }
      try {
        const stats = await fs.stat(cacheFile);
        // Size check (CKPT-23): cheap corruption signal without re-hashing;
        // same-size silent corruption is caught by content verification above.
        if (stats.size === expectedSize) {
          return cacheFile;
        }
      } catch {
        // Fall through and rewrite.
      }
    }

    // Temp + rename (CKPT-23): readers/hard links keep the OLD inode while a
    // concurrent writer publishes the new one — never a truncated shared inode.
    await this.writeAtomically(cacheFile, bytes);
    try {
      await fs.chmod(cacheFile, CACHE_FILE_MODE);
    } catch {
      // Best effort: read-only mode is defence in depth, not a security barrier.
    }
    return cacheFile;
  }

  private async writeAtomically(path: string, bytes: Uint8Array): Promise<void> {
    // Random nonce (not Date.now()): concurrent materializations of different
    // versions in the SAME process can share a millisecond timestamp.
    const tempPath = `${path}.tmp.${process.pid}.${randomBytes(6).toString('hex')}`;
    await fs.writeFile(tempPath, bytes);
    try {
      await fs.rename(tempPath, path);
    } catch (error) {
      if (!isAlreadyExists(error)) {
        throw error;
      }
      await fs.rm(path, { force: true });
      await fs.rename(tempPath, path);
    }
  }

  private resolveSourcePath(asset: CheckpointAssetRecord, storageDir: string): string {
    const rawPath = asset.blobPath ?? asset.storedPath;
    if (isAbsolutePathPortable(rawPath)) {
      return rawPath;
    }
    return join(storageDir, rawPath);
  }

  private async linkWithFallback(sourcePath: string, destinationPath: string): Promise<void> {
    try {
      await fs.link(sourcePath, destinationPath);
      return;
    } catch {
      // Fall through to symlink/copy.
    }

    try {
      await fs.symlink(sourcePath, destinationPath);
      return;
    } catch {
      // Fall through to copy.
    }

    await fs.copyFile(sourcePath, destinationPath);
  }

  private async acquireLock(lockPath: string): Promise<void> {
    const deadline = Date.now() + this.lockTimeoutMs;
    for (;;) {
      try {
        await fs.mkdir(lockPath);
      } catch (error) {
        if (!isAlreadyExists(error)) {
          throw error;
        }
        if (await this.shouldReclaimLock(lockPath)) {
          await this.removeStaleLock(lockPath);
          continue;
        }
        if (Date.now() >= deadline) {
          throw new Error(`Timed out waiting for checkpoint asset lock: ${lockPath}`);
        }
        await sleep(DEFAULT_LOCK_POLL_MS);
        continue;
      }

      try {
        await this.writeLockOwner(lockPath);
      } catch (error) {
        // Lost a reclaim race: another reclaimer removed this dir between our
        // `mkdir` and `writeLockOwner`. Retry the loop from `mkdir`.
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
          continue;
        }
        throw error;
      }
      return;
    }
  }

  /**
   * Re-verify staleness and directory generation (mtime changes when a rival
   * `mkdir`s a fresh lock or the delayed holder finally publishes `owner.json`)
   * immediately before `rm`, so two concurrent reclaimers never delete the
   * winner's brand-new lock directory.
   */
  private async removeStaleLock(lockPath: string): Promise<void> {
    const before = await fs.stat(lockPath).catch(() => null);
    if (!before || !(await this.shouldReclaimLock(lockPath))) {
      return;
    }
    const latest = await fs.stat(lockPath).catch(() => null);
    if (!latest || latest.mtimeMs !== before.mtimeMs) {
      return;
    }
    await fs.rm(lockPath, { recursive: true, force: true }).catch(() => {});
  }

  private async writeLockOwner(lockPath: string): Promise<void> {
    const owner: LockOwner = {
      pid: process.pid,
      hostname: hostname(),
      createdAt: new Date().toISOString(),
    };
    await fs.writeFile(join(lockPath, 'owner.json'), JSON.stringify(owner), 'utf-8');
  }

  /**
   * Stale-lock detection (CKPT-14): reclaim when the owning PID is dead on the
   * SAME host, or when `owner.json` is missing/corrupt/older than
   * `max(lockTimeoutMs * 2, 60_000)` (clock-skew/cross-host safety net).
   */
  private async shouldReclaimLock(lockPath: string): Promise<boolean> {
    let owner: LockOwner;
    try {
      owner = JSON.parse(await fs.readFile(join(lockPath, 'owner.json'), 'utf-8')) as LockOwner;
    } catch {
      // `mkdir` + `owner.json` are not atomic: a lock dir younger than the
      // grace window may simply not have published its owner yet (the holder
      // can be delayed under heavy event-loop load). Older locks with a
      // missing/corrupt owner are reclaimed.
      const stats = await fs.stat(lockPath).catch(() => null);
      return !stats || Date.now() - stats.mtimeMs >= MISSING_OWNER_GRACE_MS;
    }

    const createdAt = Date.parse(owner?.createdAt ?? '');
    if (!Number.isFinite(createdAt) || Date.now() - createdAt > Math.max(this.lockTimeoutMs * 2, MIN_STALE_LOCK_MS)) {
      return true;
    }

    if (owner.hostname === hostname() && Number.isSafeInteger(owner.pid) && owner.pid > 0) {
      try {
        process.kill(owner.pid, 0);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ESRCH') {
          return true;
        }
      }
    }

    return false;
  }

  private async isReady(
    markerPath: string,
    fingerprint: string,
    assets: CheckpointAssetRecord[],
    materializedRoot: string
  ): Promise<boolean> {
    if (!existsSync(markerPath)) {
      return false;
    }

    try {
      const marker = JSON.parse(await fs.readFile(markerPath, 'utf-8')) as MaterializedMarker;
      if (marker.fingerprint !== fingerprint) {
        return false;
      }
      for (const asset of assets) {
        const expectedPath = join(materializedRoot, normalizeLogicalPath(asset.logicalPath));
        const stats = await fs.stat(expectedPath);
        // Size vs contentSize (CKPT-23): a marker alone (or an empty/truncated
        // file) no longer counts as ready.
        if (stats.size !== (asset.contentSize ?? asset.size)) {
          return false;
        }
      }
      return true;
    } catch {
      return false;
    }
  }
}

function normalizePath(path: string): string {
  return path.replace(/\\/g, '/');
}

function isAlreadyExists(error: unknown): boolean {
  return (
    typeof error === 'object' && error !== null && 'code' in error && (error as { code?: string }).code === 'EEXIST'
  );
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
