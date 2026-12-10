import { randomUUID } from 'node:crypto';
import { existsSync, promises as fs, readdirSync } from 'node:fs';
import { basename, join, resolve } from 'node:path';
import { writeJsonAtomic } from './artifacts/atomic-json';
import {
  assertNoAssetPathCollisions,
  isAbsolutePathPortable,
  isValidSha256Hex,
  resolveSafeCacheExtension,
  SHA256_HEX_PATTERN,
} from './artifacts/manifest';
import { CheckpointPackager } from './artifacts/packager';
import type { StagedCheckpointArchive } from './artifacts/types';
import { AssetStore } from './asset-store';
import { CheckpointBundler } from './bundler';
import { CheckpointEntrypointGenerator } from './entrypoint-generator';
import {
  checkpointSocketFallbackPrefix,
  createCheckpointSpawnId,
  getCandidateCheckpointSocketRoots,
  resolveCheckpointSocketPath,
} from './socket-path';
import {
  type ActivePointer,
  CHECKPOINT_FORMAT_VERSION,
  type CheckpointAssetRecord,
  type CheckpointCompileMode,
  type CheckpointConfig,
  type CheckpointManifest,
  type CheckpointPublishOptions,
} from './types';
import { assertValidCheckpointVersion, isSafeCheckpointEntrypoint, isValidCheckpointVersion } from './version';

const DEFAULT_STORAGE_DIR = '.vector/checkpoints';
const ACTIVE_POINTER_FILE = 'active.json';
const ARCHIVE_DIR = '_archives';
const ASSETS_BLOBS_DIR = '_assets/blobs';
const ASSETS_CACHE_DIR = '_assets/cache';
const GC_RETENTION_MS = 60 * 60 * 1000;
const RUN_SOCKET_PATTERN = /^run-(\d+)-[0-9a-f]{8}\.sock$/;
const SPAWN_SOCKET_SUFFIX_PATTERN = /^(\d+)-[0-9a-f]{8}\.sock$/;

function inferLegacyAssetCodec(asset: {
  codec?: 'none' | 'gzip';
  blobPath?: string;
  storedPath?: string;
}): 'none' | 'gzip' {
  if (asset.codec) {
    return asset.codec;
  }

  const rawPath = (asset.blobPath ?? asset.storedPath ?? '').trim().toLowerCase();
  return rawPath.endsWith('.gz') ? 'gzip' : 'none';
}

function normalizeAndValidateAsset(version: string, raw: unknown): CheckpointAssetRecord {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error(`Invalid checkpoint manifest for ${version}: asset entry must be an object`);
  }

  const asset = raw as Partial<CheckpointAssetRecord>;
  if (typeof asset.logicalPath !== 'string' || asset.logicalPath.trim().length === 0) {
    throw new Error(`Invalid checkpoint manifest for ${version}: asset logicalPath must be a non-empty string`);
  }

  if (asset.hash !== undefined && !isValidSha256Hex(asset.hash)) {
    throw new Error(
      `Invalid checkpoint manifest for ${version}: asset hash for ${asset.logicalPath} must be a 64-character lowercase hex SHA-256 digest`
    );
  }
  if (asset.contentHash !== undefined && !isValidSha256Hex(asset.contentHash)) {
    throw new Error(
      `Invalid checkpoint manifest for ${version}: asset contentHash for ${asset.logicalPath} must be a 64-character lowercase hex SHA-256 digest`
    );
  }
  if (asset.blobHash !== undefined && !isValidSha256Hex(asset.blobHash)) {
    throw new Error(
      `Invalid checkpoint manifest for ${version}: asset blobHash for ${asset.logicalPath} must be a 64-character lowercase hex SHA-256 digest`
    );
  }

  const contentHash = asset.contentHash ?? asset.hash;
  if (!isValidSha256Hex(contentHash)) {
    throw new Error(
      `Invalid checkpoint manifest for ${version}: asset ${asset.logicalPath} is missing a valid 64-character lowercase hex SHA-256 contentHash`
    );
  }

  return {
    ...(asset as CheckpointAssetRecord),
    hash: asset.hash ?? contentHash,
    contentHash,
    contentSize: asset.contentSize ?? asset.size,
    blobPath: asset.blobPath ?? asset.storedPath,
    blobHash: asset.blobHash,
    blobSize: asset.blobSize,
    codec: inferLegacyAssetCodec(asset),
  };
}

export function parseManifest(json: unknown): CheckpointManifest {
  if (!json || typeof json !== 'object' || Array.isArray(json)) {
    throw new Error('Invalid checkpoint manifest: expected a JSON object');
  }

  const manifest = json as Partial<CheckpointManifest>;

  if (typeof manifest.version !== 'string' || manifest.version.length === 0) {
    throw new Error('Invalid checkpoint manifest: missing version');
  }
  const version = manifest.version;
  assertValidCheckpointVersion(version);

  const entrypoint = manifest.entrypoint ?? 'checkpoint.js';
  if (typeof entrypoint !== 'string' || !isSafeCheckpointEntrypoint(entrypoint)) {
    throw new Error(`Invalid checkpoint manifest: unsafe entrypoint ${JSON.stringify(entrypoint)}`);
  }

  if (typeof manifest.bundleHash !== 'string' || !SHA256_HEX_PATTERN.test(manifest.bundleHash)) {
    throw new Error(
      `Invalid checkpoint manifest for ${version}: bundleHash must be a 64-character lowercase hex SHA-256 digest`
    );
  }

  if (manifest.assets !== undefined && !Array.isArray(manifest.assets)) {
    throw new Error(`Invalid checkpoint manifest for ${version}: assets must be an array`);
  }

  if (manifest.compileMode !== undefined && manifest.compileMode !== 'js' && manifest.compileMode !== 'aot') {
    throw new Error(
      `Invalid checkpoint manifest for ${version}: compileMode must be "js" or "aot" (got ${JSON.stringify(manifest.compileMode)})`
    );
  }

  if (
    manifest.platform !== undefined &&
    (typeof manifest.platform !== 'string' || manifest.platform.trim().length === 0)
  ) {
    throw new Error(`Invalid checkpoint manifest for ${version}: platform must be a non-empty string`);
  }

  if (manifest.arch !== undefined && (typeof manifest.arch !== 'string' || manifest.arch.trim().length === 0)) {
    throw new Error(`Invalid checkpoint manifest for ${version}: arch must be a non-empty string`);
  }

  const normalizedAssets = (manifest.assets ?? []).map((asset) => normalizeAndValidateAsset(version, asset));

  return {
    formatVersion: manifest.formatVersion ?? CHECKPOINT_FORMAT_VERSION,
    version,
    createdAt: typeof manifest.createdAt === 'string' ? manifest.createdAt : new Date(0).toISOString(),
    entrypoint,
    compileMode: manifest.compileMode,
    platform: manifest.platform,
    arch: manifest.arch,
    routes: Array.isArray(manifest.routes) ? manifest.routes : [],
    assets: normalizedAssets,
    bundleHash: manifest.bundleHash,
    bundleSize: typeof manifest.bundleSize === 'number' ? manifest.bundleSize : 0,
    checkpointArchivePath: manifest.checkpointArchivePath,
    checkpointArchiveHash: manifest.checkpointArchiveHash,
    checkpointArchiveSize: manifest.checkpointArchiveSize,
    checkpointArchiveCodec: manifest.checkpointArchiveCodec,
    readyProtocol: manifest.readyProtocol,
  };
}

function isPidAlive(pid: number): boolean {
  if (!Number.isSafeInteger(pid) || pid <= 0) {
    return false;
  }
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    // EPERM means the process exists but belongs to another user: still live.
    return (error as NodeJS.ErrnoException).code !== 'ESRCH';
  }
}

export class CheckpointManager {
  private storageDir: string;
  private maxCheckpoints: number;
  private compileMode: CheckpointCompileMode;

  constructor(config: CheckpointConfig = {}) {
    this.storageDir = resolve(process.cwd(), config.storageDir ?? DEFAULT_STORAGE_DIR);
    this.maxCheckpoints = config.maxCheckpoints ?? 10;
    this.compileMode = config.compileMode ?? 'js';
  }

  getStorageDir(): string {
    return this.storageDir;
  }

  versionDir(version: string): string {
    assertValidCheckpointVersion(version);
    return join(this.storageDir, version);
  }

  /**
   * Informational default socket path (fresh spawnId per call). The actual
   * socket a child binds is the per-spawn `VECTOR_CHECKPOINT_SOCKET` env value
   * set by `CheckpointProcessManager` — that is the source of truth.
   */
  socketPath(version: string): string {
    return resolveCheckpointSocketPath(this.storageDir, version, createCheckpointSpawnId());
  }

  async ensureStorageDir(): Promise<void> {
    await fs.mkdir(this.storageDir, { recursive: true });
  }

  /**
   * Immutable publish (CKPT-17): everything is generated/bundled into a
   * `.staging-<nonce>` directory at the SAME depth as the final version dir
   * (so relative route imports stay valid), packaged into a staged temp archive
   * under `_archives`, and only then atomically swapped into place before
   * committing the archive. Any failure rolls back `versionDir` (for `force`)
   * and removes the staging dir and temp archive, leaving no half-written or
   * desynced version.
   */
  async publish(options: CheckpointPublishOptions): Promise<CheckpointManifest> {
    await this.ensureStorageDir();

    const versionDir = this.versionDir(options.version);
    if (!options.force && existsSync(versionDir)) {
      throw new Error(`Checkpoint version ${options.version} already exists`);
    }
    if (options.force) {
      const livePid = this.findLiveSpawnPid(options.version);
      if (livePid !== null) {
        throw new Error(
          `Cannot overwrite running checkpoint version ${options.version} (pid ${livePid}). Stop it first.`
        );
      }
    }

    const compileMode: CheckpointCompileMode = options.compileMode ?? this.compileMode;
    if (compileMode !== 'js' && compileMode !== 'aot') {
      throw new Error(`Invalid checkpoint compileMode ${JSON.stringify(compileMode)}: expected "js" or "aot"`);
    }

    assertNoAssetPathCollisions([...(options.embeddedAssetPaths ?? []), ...(options.sidecarAssetPaths ?? [])]);

    const nonce = randomUUID().replace(/-/g, '').slice(0, 12);
    const stagingDir = join(this.storageDir, `.staging-${nonce}`);
    const trashDir = join(this.storageDir, `.trash-${nonce}`);
    let stagedArchive: StagedCheckpointArchive | null = null;
    let movedOldToTrash = false;
    let installedNewVersion = false;
    let committedArchive = false;

    try {
      await fs.mkdir(stagingDir, { recursive: true });

      // Generate entrypoint
      const generator = new CheckpointEntrypointGenerator();
      const entrypointPath = await generator.generate({
        version: options.version,
        outputDir: stagingDir,
        routesDir: resolve(process.cwd(), options.routesDir),
        socketPath: this.socketPath(options.version),
        routeExcludePatterns: options.routeExcludePatterns,
      });

      // Bundle
      const bundler = new CheckpointBundler();
      const bundleResult = await bundler.bundle({
        entrypointPath,
        outputDir: stagingDir,
        compileMode,
      });

      // Collect assets
      const assetStore = new AssetStore(this.storageDir);
      const assets = await assetStore.collect(options.embeddedAssetPaths ?? [], options.sidecarAssetPaths ?? []);
      assetStore.validateBudgets(assets);

      // Clean up entrypoint source (keep only the bundle)
      try {
        await fs.unlink(entrypointPath);
      } catch {
        // Ignore cleanup failures
      }

      // Stage the packaged archive at a temporary path; commit only after `versionDir` swaps cleanly.
      const packager = new CheckpointPackager(this.storageDir);
      stagedArchive = await packager.stageVersion(options.version, stagingDir);

      // Build and write final manifest once (packager excludes manifest.json).
      const entrypoint = basename(bundleResult.outputPath);
      const manifest: CheckpointManifest = {
        formatVersion: CHECKPOINT_FORMAT_VERSION,
        version: options.version,
        createdAt: new Date().toISOString(),
        entrypoint,
        compileMode,
        ...(compileMode === 'aot' ? { platform: process.platform, arch: process.arch } : {}),
        routes: generator.getDiscoveredRoutes(),
        assets,
        bundleHash: bundleResult.hash,
        bundleSize: bundleResult.size,
        checkpointArchivePath: stagedArchive.archivePath,
        checkpointArchiveHash: stagedArchive.archiveHash,
        checkpointArchiveSize: stagedArchive.archiveSize,
        checkpointArchiveCodec: stagedArchive.codec,
        // readyProtocol 4: nonce READY handshake (2), frame-based context transport (3),
        // and per-spawn `x-vector-checkpoint-auth` context authentication (CKPT-10).
        readyProtocol: 4,
      };
      await writeJsonAtomic(join(stagingDir, 'manifest.json'), manifest);

      // Atomic swap into place.
      if (options.force) {
        const livePid = this.findLiveSpawnPid(options.version);
        if (livePid !== null) {
          throw new Error(
            `Cannot overwrite running checkpoint version ${options.version} (pid ${livePid}). Stop it first.`
          );
        }
        try {
          await fs.rename(versionDir, trashDir);
          movedOldToTrash = true;
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
            throw error;
          }
        }
        await fs.rename(stagingDir, versionDir);
        installedNewVersion = true;
      } else {
        try {
          await fs.rename(stagingDir, versionDir);
          installedNewVersion = true;
        } catch (error) {
          const code = (error as NodeJS.ErrnoException).code;
          if (
            (code === 'ENOTEMPTY' || code === 'EEXIST' || code === 'EPERM' || code === 'EACCES') &&
            existsSync(versionDir)
          ) {
            throw new Error(`Checkpoint version ${options.version} already exists`);
          }
          throw error;
        }
      }

      // Commit staged archive only after `versionDir` is safely in place.
      await fs.rename(stagedArchive.stagedPath, stagedArchive.finalPath);
      committedArchive = true;

      if (movedOldToTrash) {
        await fs.rm(trashDir, { recursive: true, force: true }).catch(() => {});
      }

      await this.pruneOld();

      return manifest;
    } catch (error) {
      if (installedNewVersion && !committedArchive) {
        await fs.rm(versionDir, { recursive: true, force: true }).catch(() => {});
        installedNewVersion = false;
      }
      if (movedOldToTrash && !installedNewVersion) {
        await fs.rename(trashDir, versionDir).catch(() => {});
      }
      if (stagedArchive && !committedArchive) {
        await fs.rm(stagedArchive.stagedPath, { force: true }).catch(() => {});
      }
      await fs.rm(stagingDir, { recursive: true, force: true }).catch(() => {});
      throw error;
    }
  }

  async readManifest(version: string): Promise<CheckpointManifest> {
    const manifestPath = join(this.versionDir(version), 'manifest.json');
    const content = await fs.readFile(manifestPath, 'utf-8');
    return parseManifest(JSON.parse(content));
  }

  async writeManifest(version: string, manifest: CheckpointManifest): Promise<void> {
    await writeJsonAtomic(join(this.versionDir(version), 'manifest.json'), manifest);
  }

  async listVersions(): Promise<CheckpointManifest[]> {
    if (!existsSync(this.storageDir)) {
      return [];
    }

    const entries = await fs.readdir(this.storageDir);
    const manifests: CheckpointManifest[] = [];

    for (const entry of entries) {
      // Dot dirs (`.staging-*`, `.trash-*`), `_archives`, `_assets`, and
      // `active.json` all fail version validation and are skipped (CKPT-17).
      if (!isValidCheckpointVersion(entry)) {
        continue;
      }

      const manifestPath = join(this.storageDir, entry, 'manifest.json');
      if (existsSync(manifestPath)) {
        try {
          const content = await fs.readFile(manifestPath, 'utf-8');
          manifests.push(parseManifest(JSON.parse(content)));
        } catch {
          // Skip corrupted or invalid manifests
        }
      }
    }

    // Sort by createdAt descending (newest first)
    manifests.sort((a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime());
    return manifests;
  }

  async getActive(): Promise<ActivePointer | null> {
    const pointerPath = join(this.storageDir, ACTIVE_POINTER_FILE);
    if (!existsSync(pointerPath)) {
      return null;
    }

    try {
      const content = await fs.readFile(pointerPath, 'utf-8');
      return JSON.parse(content) as ActivePointer;
    } catch {
      return null;
    }
  }

  async setActive(version: string): Promise<void> {
    // Verify version exists
    const versionDir = this.versionDir(version);
    if (!existsSync(versionDir)) {
      throw new Error(`Checkpoint version ${version} does not exist`);
    }

    const manifestPath = join(versionDir, 'manifest.json');
    if (!existsSync(manifestPath)) {
      throw new Error(`Checkpoint version ${version} has no manifest`);
    }

    await this.ensureStorageDir();

    const pointer: ActivePointer = {
      version,
      activatedAt: new Date().toISOString(),
    };

    await writeJsonAtomic(join(this.storageDir, ACTIVE_POINTER_FILE), pointer);
  }

  /**
   * Delete a version directory AND its `_archives/<version>.tar.gz`, then GC
   * unreferenced blobs/cache (CKPT-17). Refuses to delete a version that still
   * has a live spawn socket (in `versionDir` or fallback socket roots) unless
   * `force` is set.
   */
  async remove(version: string, options: { force?: boolean } = {}): Promise<void> {
    // Check if this is the active version
    const active = await this.getActive();
    if (active?.version === version) {
      throw new Error(`Cannot remove active checkpoint version ${version}. Rollback to a different version first.`);
    }

    const versionDir = this.versionDir(version);
    if (!existsSync(versionDir)) {
      throw new Error(`Checkpoint version ${version} does not exist`);
    }

    if (!options.force) {
      const livePid = this.findLiveSpawnPid(version);
      if (livePid !== null) {
        throw new Error(
          `Cannot remove running checkpoint version ${version} (pid ${livePid}). Stop it first or pass force.`
        );
      }
    }

    await fs.rm(versionDir, { recursive: true, force: true });
    await this.removeArchives(version);
    await this.gcAssets();
  }

  async pruneOld(): Promise<void> {
    if (this.maxCheckpoints <= 0) return;

    const manifests = await this.listVersions();
    if (manifests.length <= this.maxCheckpoints) return;

    const active = await this.getActive();
    const toRemove = manifests.slice(this.maxCheckpoints);

    for (const manifest of toRemove) {
      // Never remove the active version
      if (active?.version === manifest.version) continue;

      const versionDir = this.versionDir(manifest.version);
      // Never remove a version with a live spawn (protects its run.sock, CKPT-17).
      if (this.findLiveSpawnPid(manifest.version) !== null) continue;

      try {
        await fs.rm(versionDir, { recursive: true, force: true });
        await this.removeArchives(manifest.version);
      } catch {
        // Ignore removal failures during pruning
      }
    }

    await this.gcAssets();
  }

  /**
   * Mark-and-sweep asset GC: keep blobs (`blobPath`/`storedPath`) and cache
   * files (`<contentHash><ext>`) referenced by remaining manifests (and any
   * in-flight `.staging-*` manifests), and delete unreferenced files only when
   * older than 1 hour (in-flight safety window).
   */
  async gcAssets(): Promise<void> {
    const manifests = [...(await this.listVersions()), ...(await this.listStagingManifests())];
    const reachable = new Set<string>();

    for (const manifest of manifests) {
      for (const asset of manifest.assets) {
        const rawBlob = asset.blobPath ?? asset.storedPath;
        if (rawBlob) {
          reachable.add(resolve(this.storageDir, isAbsolutePathPortable(rawBlob) ? rawBlob : join('.', rawBlob)));
        }
        const contentHash = asset.contentHash ?? asset.hash;
        if (contentHash) {
          const extension = resolveSafeCacheExtension(asset.logicalPath);
          reachable.add(resolve(join(this.storageDir, ASSETS_CACHE_DIR, `${contentHash}${extension}`)));
        }
      }
    }

    const now = Date.now();
    for (const dir of [join(this.storageDir, ASSETS_BLOBS_DIR), join(this.storageDir, ASSETS_CACHE_DIR)]) {
      let entries: string[];
      try {
        entries = await fs.readdir(dir);
      } catch {
        continue;
      }

      for (const entry of entries) {
        const fullPath = join(dir, entry);
        if (reachable.has(resolve(fullPath))) {
          continue;
        }
        try {
          const stats = await fs.stat(fullPath);
          if (!stats.isFile() || now - stats.mtimeMs <= GC_RETENTION_MS) {
            continue;
          }
          await fs.rm(fullPath, { force: true });
        } catch {
          // Ignore stat/removal races with concurrent publishers.
        }
      }
    }
  }

  private async listStagingManifests(): Promise<CheckpointManifest[]> {
    if (!existsSync(this.storageDir)) {
      return [];
    }

    let entries: string[];
    try {
      entries = await fs.readdir(this.storageDir);
    } catch {
      return [];
    }

    const manifests: CheckpointManifest[] = [];
    for (const entry of entries) {
      if (!entry.startsWith('.staging-')) {
        continue;
      }
      const manifestPath = join(this.storageDir, entry, 'manifest.json');
      try {
        const content = await fs.readFile(manifestPath, 'utf-8');
        manifests.push(parseManifest(JSON.parse(content)));
      } catch {
        // Staging dir may not have written manifest.json yet or may have just completed.
      }
    }
    return manifests;
  }

  private async removeArchives(version: string): Promise<void> {
    for (const suffix of ['.tar.gz', '.tar']) {
      await fs.rm(join(this.storageDir, ARCHIVE_DIR, `${version}${suffix}`), { force: true }).catch(() => {});
    }
  }

  private findLiveSpawnPid(version: string): number | null {
    const versionDir = this.versionDir(version);
    const localPid = this.findLivePidInDir(versionDir, (entry) => {
      const match = RUN_SOCKET_PATTERN.exec(entry);
      return match ? Number(match[1]) : null;
    });
    if (localPid !== null) {
      return localPid;
    }

    const fallbackPrefix = checkpointSocketFallbackPrefix(this.storageDir, version);
    for (const root of getCandidateCheckpointSocketRoots()) {
      const fallbackPid = this.findLivePidInDir(root, (entry) => {
        if (!entry.startsWith(fallbackPrefix)) {
          return null;
        }
        const match = SPAWN_SOCKET_SUFFIX_PATTERN.exec(entry.slice(fallbackPrefix.length));
        return match ? Number(match[1]) : null;
      });
      if (fallbackPid !== null) {
        return fallbackPid;
      }
    }

    return null;
  }

  private findLivePidInDir(dir: string, extractPid: (entry: string) => number | null): number | null {
    let entries: string[];
    try {
      entries = readdirSync(dir);
    } catch {
      return null;
    }

    for (const entry of entries) {
      const pid = extractPid(entry);
      if (pid !== null && isPidAlive(pid)) {
        return pid;
      }
    }

    return null;
  }
}
