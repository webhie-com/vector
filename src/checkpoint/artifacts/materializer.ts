import { randomBytes } from 'node:crypto';
import { existsSync, promises as fs } from 'node:fs';
import { hostname } from 'node:os';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import type { CheckpointAssetRecord, CheckpointManifest } from '../types';
import { isAlreadyExists, isAlreadyExistsOrLocked } from '../utils';
import { assertValidCheckpointVersion } from '../version';
import { writeJsonAtomic } from './atomic-json';
import { DEFAULT_MAX_ASSET_BYTES, decompressBytes } from './compressor';
import { sha256Hex } from './hasher';
import {
  computeAssetFingerprint,
  isAbsolutePathPortable,
  isValidSha256Hex,
  normalizeLogicalPath,
  resolveSafeCacheExtension,
} from './manifest';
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
  token?: string;
}

function normalizePath(path: string): string {
  return path.replace(/\\/g, '/');
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolvePromise) => setTimeout(resolvePromise, ms));
}

function isWithinDir(targetPath: string, containerDir: string): boolean {
  const resolvedContainer = resolve(containerDir);
  const resolvedTarget = resolve(targetPath);
  const prefix = resolvedContainer.endsWith(sep) ? resolvedContainer : `${resolvedContainer}${sep}`;
  return resolvedTarget.startsWith(prefix);
}

function assertContainedPath(targetPath: string, containerDir: string, label: string): string {
  const resolvedTarget = resolve(targetPath);
  if (!isWithinDir(resolvedTarget, containerDir)) {
    throw new Error(`Checkpoint ${label} escapes storage directory: ${targetPath}`);
  }
  return resolvedTarget;
}

async function assertRealpathWithin(targetPath: string, realContainerDir: string, label: string): Promise<string> {
  const realTarget = await fs.realpath(targetPath);
  if (realTarget !== realContainerDir && !isWithinDir(realTarget, realContainerDir)) {
    throw new Error(`Checkpoint ${label} escapes storage directory: ${targetPath}`);
  }
  return realTarget;
}

function assertValidAssetHashes(asset: CheckpointAssetRecord): string {
  if (asset.hash !== undefined && !isValidSha256Hex(asset.hash)) {
    throw new Error(
      `Invalid checkpoint asset hash for ${asset.logicalPath}: must be a 64-character lowercase hex SHA-256 digest`
    );
  }
  if (asset.contentHash !== undefined && !isValidSha256Hex(asset.contentHash)) {
    throw new Error(
      `Invalid checkpoint asset contentHash for ${asset.logicalPath}: must be a 64-character lowercase hex SHA-256 digest`
    );
  }
  if (asset.blobHash !== undefined && !isValidSha256Hex(asset.blobHash)) {
    throw new Error(
      `Invalid checkpoint asset blobHash for ${asset.logicalPath}: must be a 64-character lowercase hex SHA-256 digest`
    );
  }
  const expectedContentHash = asset.contentHash ?? asset.hash;
  if (!isValidSha256Hex(expectedContentHash)) {
    throw new Error(
      `Invalid checkpoint asset contentHash for ${asset.logicalPath}: must be a 64-character lowercase hex SHA-256 digest`
    );
  }
  return expectedContentHash;
}

export class CheckpointArtifactMaterializer {
  private verifyChecksums: boolean;
  private materializedDirName: string;
  private lockTimeoutMs: number;
  private maxAssetBytes: number;

  constructor(options: CheckpointArtifactMaterializerOptions = {}) {
    this.verifyChecksums = options.verifyChecksums ?? true;
    this.materializedDirName = options.materializedDirName ?? DEFAULT_MATERIALIZED_DIR;
    this.lockTimeoutMs = options.lockTimeoutMs ?? DEFAULT_LOCK_TIMEOUT_MS;
    this.maxAssetBytes =
      options.maxAssetBytes !== undefined && Number.isFinite(options.maxAssetBytes) && options.maxAssetBytes >= 0
        ? Math.floor(options.maxAssetBytes)
        : DEFAULT_MAX_ASSET_BYTES;
  }

  async materialize(manifest: CheckpointManifest, storageDir: string): Promise<void> {
    assertValidCheckpointVersion(manifest.version);
    const versionDir = assertContainedPath(join(storageDir, manifest.version), storageDir, 'version directory');
    const materializedRoot = assertContainedPath(
      join(versionDir, this.materializedDirName),
      versionDir,
      'materialized root'
    );

    // Validate every asset's hashes and path containment upfront so even a
    // pre-existing `.assets.ready.json` marker cannot bypass security checks.
    for (const asset of manifest.assets) {
      const contentHash = assertValidAssetHashes(asset);
      this.resolveSourcePath(asset, storageDir);
      this.resolveCachePath(contentHash, asset.logicalPath, storageDir);
    }

    const realStorageDir = await fs.realpath(storageDir);
    const versionStats = await fs.lstat(versionDir).catch(() => null);
    if (versionStats?.isSymbolicLink()) {
      throw new Error(`Checkpoint version directory escapes storage directory: ${versionDir}`);
    }
    if (versionStats) {
      await assertRealpathWithin(versionDir, realStorageDir, 'version directory');
    }

    const markerPath = join(versionDir, '.assets.ready.json');
    const lockPath = join(versionDir, '.assets.lock');
    const fingerprint = computeAssetFingerprint(manifest.assets);

    if (await this.isReady(markerPath, fingerprint, manifest.assets, materializedRoot, realStorageDir)) {
      return;
    }

    const lockToken = await this.acquireLock(lockPath);
    try {
      if (await this.isReady(markerPath, fingerprint, manifest.assets, materializedRoot, realStorageDir)) {
        return;
      }

      await this.assertNoEscapingMaterializedSymlinks(materializedRoot, manifest.assets, realStorageDir);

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
            realStorageDir,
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
      await this.releaseLock(lockPath, lockToken);
    }
  }

  private async materializeAsset(
    asset: CheckpointAssetRecord,
    storageDir: string,
    realStorageDir: string,
    versionDir: string,
    root: string,
    decompressor: CheckpointWorkerDecompressor | null
  ): Promise<string> {
    const expectedContentHash = assertValidAssetHashes(asset);
    const sourcePath = this.resolveSourcePath(asset, storageDir);
    const safeLogicalPath = normalizeLogicalPath(asset.logicalPath);
    const cacheFile = this.resolveCachePath(expectedContentHash, safeLogicalPath, storageDir);
    const expectedSize = asset.contentSize ?? asset.size;
    if (expectedSize !== undefined && (!Number.isFinite(expectedSize) || expectedSize < 0)) {
      throw new Error(`Invalid checkpoint asset size for ${asset.logicalPath}: ${String(expectedSize)}`);
    }

    // Cache-first verification: avoid reading/decompressing the blob on valid cache hits,
    // while catching silent same-size corruption via SHA-256 when verifyChecksums is enabled.
    let cachedFile = await this.tryReuseCachedFile(cacheFile, expectedContentHash, expectedSize, realStorageDir);
    if (!cachedFile) {
      let sourceStats;
      try {
        sourceStats = await fs.lstat(sourcePath);
      } catch {
        throw new Error(`Checkpoint asset blob not found: ${sourcePath}`);
      }
      if (sourceStats.isSymbolicLink() || !sourceStats.isFile()) {
        throw new Error(`Checkpoint asset blob must be a regular file, not a symlink: ${sourcePath}`);
      }
      await assertRealpathWithin(dirname(sourcePath), realStorageDir, 'asset source directory');
      if (sourceStats.size > this.maxAssetBytes) {
        throw new Error(
          `Checkpoint asset blob for ${asset.logicalPath} exceeds maximum size limit of ${this.maxAssetBytes} bytes`
        );
      }
      if (asset.blobSize !== undefined && sourceStats.size !== asset.blobSize) {
        throw new Error(
          `Checkpoint asset blob size/checksum mismatch for ${asset.logicalPath}: expected ${asset.blobSize} bytes, got ${sourceStats.size}`
        );
      }
      if (expectedSize !== undefined && expectedSize > this.maxAssetBytes) {
        throw new Error(
          `Checkpoint asset ${asset.logicalPath} exceeds maximum size limit of ${this.maxAssetBytes} bytes`
        );
      }
      const codec = this.resolveCodec(asset);
      if (codec === 'none' && expectedSize !== undefined && sourceStats.size !== expectedSize) {
        throw new Error(
          `Checkpoint asset content size mismatch for ${asset.logicalPath}: expected ${expectedSize} bytes, got ${sourceStats.size}`
        );
      }

      const blob = await fs.readFile(sourcePath);
      const blobBytes = new Uint8Array(blob.buffer, blob.byteOffset, blob.byteLength);
      const expectedBlobHash = asset.blobHash;
      if (this.verifyChecksums && expectedBlobHash && sha256Hex(blobBytes) !== expectedBlobHash) {
        throw new Error(`Checkpoint asset blob checksum mismatch for ${asset.logicalPath}`);
      }

      const maxOutputLength =
        expectedSize !== undefined ? Math.min(expectedSize, this.maxAssetBytes) : this.maxAssetBytes;
      let contentBytes: Uint8Array;
      try {
        contentBytes = decompressor
          ? decompressor.decompress(blobBytes, codec, maxOutputLength)
          : decompressBytes(blobBytes, codec, maxOutputLength);
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        if (message.includes('exceeds maximum')) {
          throw new Error(
            `Checkpoint asset ${asset.logicalPath} exceeds maximum size limit of ${maxOutputLength} bytes`,
            { cause: error }
          );
        }
        throw error;
      }
      if (expectedSize !== undefined && contentBytes.byteLength !== expectedSize) {
        throw new Error(
          `Checkpoint asset content size mismatch for ${asset.logicalPath}: expected ${expectedSize} bytes, got ${contentBytes.byteLength}`
        );
      }
      if (this.verifyChecksums && sha256Hex(contentBytes) !== expectedContentHash) {
        throw new Error(`Checkpoint asset content checksum mismatch for ${asset.logicalPath}`);
      }

      cachedFile = await this.writeDecompressedCache(cacheFile, contentBytes, realStorageDir);
    }

    const destinationPath = assertContainedPath(join(root, safeLogicalPath), root, 'materialized asset path');
    await fs.mkdir(dirname(destinationPath), { recursive: true });
    await assertRealpathWithin(dirname(destinationPath), realStorageDir, 'materialized asset directory');
    await fs.rm(destinationPath, { force: true });
    await this.linkWithFallback(cachedFile, destinationPath);

    return normalizePath(relative(versionDir, destinationPath));
  }

  private async assertNoEscapingMaterializedSymlinks(
    materializedRoot: string,
    assets: CheckpointAssetRecord[],
    realStorageDir: string
  ): Promise<void> {
    const rootStats = await fs.lstat(materializedRoot).catch(() => null);
    if (!rootStats) {
      return;
    }
    if (rootStats.isSymbolicLink()) {
      throw new Error(`Checkpoint materialized root escapes storage directory: ${materializedRoot}`);
    }
    for (const asset of assets) {
      const expectedPath = join(materializedRoot, normalizeLogicalPath(asset.logicalPath));
      const entryStats = await fs.lstat(expectedPath).catch(() => null);
      if (entryStats) {
        await assertRealpathWithin(expectedPath, realStorageDir, 'materialized asset path');
      }
      for (let dir = dirname(expectedPath); dir !== materializedRoot && dir !== dirname(dir); dir = dirname(dir)) {
        const parentStats = await fs.lstat(dir).catch(() => null);
        if (parentStats) {
          await assertRealpathWithin(dir, realStorageDir, 'materialized asset directory');
        }
      }
    }
  }

  private resolveCodec(asset: CheckpointAssetRecord): 'none' | 'gzip' {
    return asset.codec ?? (asset.blobHash ? 'gzip' : 'none');
  }

  private resolveCachePath(contentHash: string, logicalPath: string, storageDir: string): string {
    const cacheRoot = join(storageDir, '_assets/cache');
    const extension = resolveSafeCacheExtension(logicalPath);
    return assertContainedPath(join(cacheRoot, `${contentHash}${extension}`), cacheRoot, 'asset cache path');
  }

  private async tryReuseCachedFile(
    cacheFile: string,
    expectedContentHash: string,
    expectedSize: number | undefined,
    realStorageDir: string
  ): Promise<string | null> {
    let stats;
    try {
      stats = await fs.lstat(cacheFile);
    } catch {
      return null;
    }
    if (stats.isSymbolicLink()) {
      throw new Error(`Checkpoint asset cache file must not be a symlink: ${cacheFile}`);
    }
    if (!stats.isFile()) {
      return null;
    }
    await assertRealpathWithin(dirname(cacheFile), realStorageDir, 'asset cache directory');

    if (stats.size > this.maxAssetBytes) {
      return null;
    }

    if (!this.verifyChecksums) {
      return expectedSize === undefined || stats.size === expectedSize ? cacheFile : null;
    }

    if (expectedSize !== undefined && stats.size !== expectedSize) {
      return null;
    }

    try {
      const cached = await fs.readFile(cacheFile);
      const cachedBytes = new Uint8Array(cached.buffer, cached.byteOffset, cached.byteLength);
      if (expectedSize !== undefined && cachedBytes.byteLength !== expectedSize) {
        return null;
      }
      if (sha256Hex(cachedBytes) === expectedContentHash) {
        return cacheFile;
      }
    } catch {
      return null;
    }

    return null;
  }

  private async writeDecompressedCache(cacheFile: string, bytes: Uint8Array, realStorageDir: string): Promise<string> {
    await fs.mkdir(dirname(cacheFile), { recursive: true });
    await assertRealpathWithin(dirname(cacheFile), realStorageDir, 'asset cache directory');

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
    try {
      await fs.writeFile(tempPath, bytes);
      try {
        await fs.rename(tempPath, path);
      } catch (error) {
        if (!isAlreadyExistsOrLocked(error)) {
          throw error;
        }
        await fs.rm(path, { force: true });
        await fs.rename(tempPath, path);
      }
    } catch (error) {
      await fs.rm(tempPath, { force: true }).catch(() => {});
      throw error;
    }
  }

  private resolveSourcePath(asset: CheckpointAssetRecord, storageDir: string): string {
    const rawPath = asset.blobPath ?? asset.storedPath;
    if (typeof rawPath !== 'string' || rawPath.trim().length === 0 || rawPath.includes('\0')) {
      throw new Error(`Invalid checkpoint asset blob path for ${asset.logicalPath}`);
    }
    const portableAbs = isAbsolutePathPortable(rawPath);
    if (portableAbs && !isAbsolute(rawPath)) {
      throw new Error(`Checkpoint asset source path escapes storage directory: ${rawPath}`);
    }
    const candidate = portableAbs ? rawPath : join(storageDir, rawPath);
    return assertContainedPath(candidate, join(storageDir, '_assets', 'blobs'), 'asset source path');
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

  private async acquireLock(lockPath: string): Promise<string> {
    const deadline = Date.now() + this.lockTimeoutMs;
    const token = randomBytes(12).toString('hex');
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
        await this.writeLockOwner(lockPath, token);
      } catch (error) {
        // Lost a reclaim race: another reclaimer removed this dir between our
        // `mkdir` and `writeLockOwner`. Retry the loop from `mkdir`.
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
          continue;
        }
        throw error;
      }
      return token;
    }
  }

  /**
   * Release the lock directory ONLY if `owner.json` still carries our unique
   * ownership token, preventing a stalled holder from removing a lock that
   * another process has since reclaimed.
   */
  private async releaseLock(lockPath: string, token: string): Promise<void> {
    try {
      const raw = await fs.readFile(join(lockPath, 'owner.json'), 'utf-8');
      const owner = JSON.parse(raw) as Partial<LockOwner>;
      if (owner.token !== token) {
        return;
      }
      await fs.rm(lockPath, { recursive: true, force: true });
    } catch {
      // Lock was already removed or reclaimed (owner.json missing/unreadable) — leave untouched.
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

  private async writeLockOwner(lockPath: string, token: string): Promise<void> {
    const owner: LockOwner = {
      pid: process.pid,
      hostname: hostname(),
      createdAt: new Date().toISOString(),
      token,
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
    materializedRoot: string,
    realStorageDir: string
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
        const realPath = await fs.realpath(expectedPath);
        if (!isWithinDir(realPath, realStorageDir)) {
          return false;
        }
        const stats = await fs.stat(realPath);
        // Size vs contentSize (CKPT-23): a marker alone (or an empty/truncated
        // file) no longer counts as ready.
        if (!stats.isFile() || stats.size !== (asset.contentSize ?? asset.size)) {
          return false;
        }
      }
      return true;
    } catch {
      return false;
    }
  }
}
