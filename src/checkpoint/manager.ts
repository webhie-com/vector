import { randomUUID } from 'node:crypto';
import { existsSync, promises as fs, readdirSync } from 'node:fs';
import { extname, join, resolve } from 'node:path';
import { writeJsonAtomic } from './artifacts/atomic-json';
import { isAbsolutePathPortable } from './artifacts/manifest';
import { CheckpointPackager } from './artifacts/packager';
import { AssetStore } from './asset-store';
import { CheckpointBundler } from './bundler';
import { CheckpointEntrypointGenerator } from './entrypoint-generator';
import { createCheckpointSpawnId, resolveCheckpointSocketPath } from './socket-path';
import {
  type ActivePointer,
  CHECKPOINT_FORMAT_VERSION,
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
const BUNDLE_HASH_PATTERN = /^[0-9a-f]{64}$/;
const GC_RETENTION_MS = 60 * 60 * 1000;
const RUN_SOCKET_PATTERN = /^run-(\d+)-[0-9a-f]{8}\.sock$/;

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

export class CheckpointManager {
  private storageDir: string;
  private maxCheckpoints: number;

  constructor(config: CheckpointConfig = {}) {
    this.storageDir = resolve(process.cwd(), config.storageDir ?? DEFAULT_STORAGE_DIR);
    this.maxCheckpoints = config.maxCheckpoints ?? 10;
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
   * (so relative route imports stay valid), packaged into `_archives` via
   * temp+rename, and only then atomically `rename`d into place. Any failure
   * removes the staging dir and temp archive, leaving no half-written version.
   * Re-publishing an existing version requires `force`, which swaps the old
   * directory out through `.trash-<nonce>` and removes it afterwards.
   */
  async publish(options: CheckpointPublishOptions): Promise<CheckpointManifest> {
    await this.ensureStorageDir();

    const versionDir = this.versionDir(options.version);
    if (!options.force && existsSync(versionDir)) {
      throw new Error(`Checkpoint version ${options.version} already exists`);
    }

    const nonce = randomUUID().replace(/-/g, '').slice(0, 12);
    const stagingDir = join(this.storageDir, `.staging-${nonce}`);
    const trashDir = join(this.storageDir, `.trash-${nonce}`);

    try {
      await fs.mkdir(stagingDir, { recursive: true });

      // Generate entrypoint
      const generator = new CheckpointEntrypointGenerator();
      const entrypointPath = await generator.generate({
        version: options.version,
        outputDir: stagingDir,
        routesDir: resolve(process.cwd(), options.routesDir),
        socketPath: this.socketPath(options.version),
      });

      // Bundle
      const bundler = new CheckpointBundler();
      const bundleResult = await bundler.bundle({
        entrypointPath,
        outputDir: stagingDir,
      });

      // Collect assets
      const assetStore = new AssetStore(this.storageDir);
      const assets = await assetStore.collect(options.embeddedAssetPaths ?? [], options.sidecarAssetPaths ?? []);
      assetStore.validateBudgets(assets);

      // Build manifest
      const manifest: CheckpointManifest = {
        formatVersion: CHECKPOINT_FORMAT_VERSION,
        version: options.version,
        createdAt: new Date().toISOString(),
        entrypoint: 'checkpoint.js',
        routes: generator.getDiscoveredRoutes(),
        assets,
        bundleHash: bundleResult.hash,
        bundleSize: bundleResult.size,
        checkpointArchivePath: undefined,
        checkpointArchiveHash: undefined,
        checkpointArchiveSize: undefined,
        checkpointArchiveCodec: undefined,
        // readyProtocol 4: nonce READY handshake (2), frame-based context transport (3),
        // and per-spawn `x-vector-checkpoint-auth` context authentication (CKPT-10).
        readyProtocol: 4,
      };

      await writeJsonAtomic(join(stagingDir, 'manifest.json'), manifest);

      // Clean up entrypoint source (keep only the bundle)
      try {
        await fs.unlink(entrypointPath);
      } catch {
        // Ignore cleanup failures
      }

      // Package the staging directory with compression for local transport workflows.
      const packager = new CheckpointPackager(this.storageDir);
      const archive = await packager.packageVersion(options.version, stagingDir);
      manifest.checkpointArchivePath = archive.archivePath;
      manifest.checkpointArchiveHash = archive.archiveHash;
      manifest.checkpointArchiveSize = archive.archiveSize;
      manifest.checkpointArchiveCodec = archive.codec;
      await writeJsonAtomic(join(stagingDir, 'manifest.json'), manifest);

      // Atomic swap into place: the version only becomes visible once the
      // bundle AND its archive are complete (no archive-less "valid" versions).
      if (existsSync(versionDir)) {
        await fs.rename(versionDir, trashDir);
        await fs.rename(stagingDir, versionDir);
        await fs.rm(trashDir, { recursive: true, force: true });
      } else {
        await fs.rename(stagingDir, versionDir);
      }

      await this.pruneOld();

      return manifest;
    } catch (error) {
      await fs.rm(stagingDir, { recursive: true, force: true }).catch(() => {});
      await fs.rm(trashDir, { recursive: true, force: true }).catch(() => {});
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
   * unreferenced blobs/cache (CKPT-17). Refuses to delete a version whose
   * directory still holds a live `run-<pid>-*.sock` unless `force` is set.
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
      const livePid = this.findLiveSpawnPid(versionDir);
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
      if (this.findLiveSpawnPid(versionDir) !== null) continue;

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
   * files (`<contentHash><ext>`) referenced by remaining manifests, and delete
   * unreferenced files only when older than 1 hour (in-flight safety window).
   */
  async gcAssets(): Promise<void> {
    const manifests = await this.listVersions();
    const reachable = new Set<string>();

    for (const manifest of manifests) {
      for (const asset of manifest.assets) {
        const rawBlob = asset.blobPath ?? asset.storedPath;
        if (rawBlob) {
          reachable.add(resolve(this.storageDir, isAbsolutePathPortable(rawBlob) ? rawBlob : join('.', rawBlob)));
        }
        const contentHash = asset.contentHash ?? asset.hash;
        if (contentHash) {
          const extension = extname(asset.logicalPath) || '.bin';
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

  private async removeArchives(version: string): Promise<void> {
    for (const suffix of ['.tar.gz', '.tar']) {
      await fs.rm(join(this.storageDir, ARCHIVE_DIR, `${version}${suffix}`), { force: true }).catch(() => {});
    }
  }

  private findLiveSpawnPid(versionDir: string): number | null {
    let entries: string[];
    try {
      entries = readdirSync(versionDir);
    } catch {
      return null;
    }

    for (const entry of entries) {
      const match = RUN_SOCKET_PATTERN.exec(entry);
      if (!match) {
        continue;
      }
      const pid = Number(match[1]);
      if (!Number.isSafeInteger(pid) || pid <= 0) {
        continue;
      }
      try {
        process.kill(pid, 0);
        return pid;
      } catch (error) {
        // EPERM means the process exists but belongs to another user: still live.
        if ((error as NodeJS.ErrnoException).code !== 'ESRCH') {
          return pid;
        }
      }
    }

    return null;
  }
}

export function parseManifest(json: unknown): CheckpointManifest {
  if (!json || typeof json !== 'object' || Array.isArray(json)) {
    throw new Error('Invalid checkpoint manifest: expected a JSON object');
  }

  const manifest = json as Partial<CheckpointManifest>;

  if (typeof manifest.version !== 'string' || manifest.version.length === 0) {
    throw new Error('Invalid checkpoint manifest: missing version');
  }
  assertValidCheckpointVersion(manifest.version);

  const entrypoint = manifest.entrypoint ?? 'checkpoint.js';
  if (typeof entrypoint !== 'string' || !isSafeCheckpointEntrypoint(entrypoint)) {
    throw new Error(`Invalid checkpoint manifest: unsafe entrypoint ${JSON.stringify(entrypoint)}`);
  }

  if (typeof manifest.bundleHash !== 'string' || !BUNDLE_HASH_PATTERN.test(manifest.bundleHash)) {
    throw new Error(
      `Invalid checkpoint manifest for ${manifest.version}: bundleHash must be a 64-character lowercase hex SHA-256 digest`
    );
  }

  const normalizedAssets = (manifest.assets ?? []).map((asset) => ({
    ...asset,
    contentHash: asset.contentHash ?? asset.hash,
    contentSize: asset.contentSize ?? asset.size,
    blobPath: asset.blobPath ?? asset.storedPath,
    blobHash: asset.blobHash,
    blobSize: asset.blobSize,
    codec: inferLegacyAssetCodec(asset),
  }));

  return {
    formatVersion: manifest.formatVersion ?? CHECKPOINT_FORMAT_VERSION,
    version: manifest.version,
    createdAt: typeof manifest.createdAt === 'string' ? manifest.createdAt : new Date(0).toISOString(),
    entrypoint,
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
