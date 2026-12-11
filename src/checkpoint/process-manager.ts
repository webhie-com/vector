import { randomBytes, randomUUID } from 'node:crypto';
import { existsSync, promises as fs, lstatSync, readdirSync, unlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { logger } from '../utils/logger';
import { CheckpointArtifactMaterializer } from './artifacts/materializer';
import { CHECKPOINT_AUTH_HEADER, CHECKPOINT_CONTEXT_AUTH_PROTOCOL } from './forwarder';
import { monitorCheckpointStdout } from './ipc';
import { createCheckpointSpawnId, resolveCheckpointSocketPath } from './socket-path';
import type { BunFetchInit, CheckpointManifest } from './types';
import { assertValidCheckpointVersion, isSafeCheckpointEntrypoint } from './version';

function toAbsolute(dir: string): string {
  return isAbsolute(dir) ? dir : resolve(dir);
}

/**
 * Validates that an AOT checkpoint manifest declares target `platform` and `arch`
 * matching the current host before attempting to execute its native binary.
 * Legacy / `'js'` checkpoints are platform-independent and pass unchanged.
 */
export function assertCheckpointPlatformCompatibility(
  manifest: CheckpointManifest,
  hostPlatform: NodeJS.Platform = process.platform,
  hostArch: string = process.arch
): void {
  if (manifest.compileMode !== 'aot') {
    return;
  }
  if (!manifest.platform || !manifest.arch || manifest.platform !== hostPlatform || manifest.arch !== hostArch) {
    throw new Error(
      `Cannot spawn AOT checkpoint "${manifest.version}": built for ${manifest.platform ?? 'unknown'}/${manifest.arch ?? 'unknown'}, ` +
        `but host is ${hostPlatform}/${hostArch}. Rebuild the checkpoint on this platform or publish with compileMode: "js".`
    );
  }
}

/**
 * Builds the `Bun.spawn` argv for a checkpoint child: direct native execution for
 * `compileMode: 'aot'`, or `[execPath, 'run', bundlePath]` for `'js'` / legacy manifests.
 */
export function buildCheckpointSpawnCommand(
  manifest: CheckpointManifest,
  bundlePath: string,
  execPath: string = process.execPath
): string[] {
  if (manifest.compileMode === 'aot') {
    return [bundlePath];
  }
  return [execPath, 'run', bundlePath];
}

export interface SpawnedCheckpoint {
  version: string;
  socketPath: string;
  process: ReturnType<typeof Bun.spawn>;
  pid: number;
  /** Manifest `readyProtocol` (missing = 1); `>= 3` enables frame context transport. */
  contextProtocol: number;
  /** Per-spawn secret (`VECTOR_CHECKPOINT_SECRET`); `readyProtocol >= 4` children enforce it (CKPT-10). */
  secret: string;
}

const DEFAULT_READY_TIMEOUT_MS = 10_000;
const DEFAULT_IDLE_TIMEOUT_MS = 10 * 60 * 1000;
const DEFAULT_STOP_TIMEOUT_MS = 5_000;
const DEFAULT_HEALTH_TIMEOUT_MS = 1_500;
const DEFAULT_MAX_RUNNING_CHILDREN = 4;
const MAX_BUNDLE_INTEGRITY_CACHE_ENTRIES = 64;

function normalizeMaxRunningChildren(value: number | undefined): number {
  if (value === undefined) {
    return DEFAULT_MAX_RUNNING_CHILDREN;
  }
  if (!Number.isFinite(value) || value <= 0) {
    return 0;
  }
  return Math.floor(value);
}

const STALE_RUN_SOCKET = /^run-(\d+)-[0-9a-f]{8}\.sock$/;
const STALE_ROOT_SOCKET = /^vector-(?:[a-z0-9-]+-)?[0-9a-f]{16}-(\d+)-[0-9a-f]{8}\.sock$/;

export class CheckpointCapacityError extends Error {
  readonly version: string;
  readonly maxRunningChildren: number;
  constructor(version: string, maxRunningChildren: number) {
    super(
      `Cannot spawn checkpoint "${version}": running-child cap (${maxRunningChildren}) reached and no idle child is available to evict`
    );
    this.name = 'CheckpointCapacityError';
    this.version = version;
    this.maxRunningChildren = maxRunningChildren;
  }
}

export interface CheckpointProcessManagerOptions {
  readyTimeoutMs?: number;
  idleTimeoutMs?: number;
  stopTimeoutMs?: number;
  healthTimeoutMs?: number;
  maxRunningChildren?: number;
  development?: boolean;
  maxRequestBodySize?: number;
}

export interface CheckpointChildEnvOptions {
  socketPath: string;
  version: string;
  readyNonce: string;
  secret: string;
  assetsDir: string;
  development?: boolean;
  maxRequestBodySize?: number;
  baseEnv?: NodeJS.ProcessEnv;
}

/**
 * Builds the environment passed to a spawned checkpoint child process.
 *
 * When the host app explicitly configures `development: true` or `development: false`,
 * forwards `VECTOR_CHECKPOINT_DEVELOPMENT` as `'true'` or `'false'`. When `development`
 * is `undefined`, explicitly strips any inherited `VECTOR_CHECKPOINT_DEVELOPMENT` so the
 * child cleanly falls back to `resolveDevelopmentMode()`.
 *
 * Similarly forwards `VECTOR_CHECKPOINT_MAX_REQUEST_BODY_SIZE` when the parent resolves
 * a positive finite `maxRequestBodySize`, and strips any inherited value otherwise.
 */
export function buildCheckpointChildEnv(options: CheckpointChildEnvOptions): Record<string, string | undefined> {
  const env: Record<string, string | undefined> = {
    ...(options.baseEnv ?? process.env),
    VECTOR_CHECKPOINT_SOCKET: options.socketPath,
    VECTOR_CHECKPOINT_VERSION: options.version,
    VECTOR_CHECKPOINT_READY_NONCE: options.readyNonce,
    VECTOR_CHECKPOINT_SECRET: options.secret,
    // `resolveCheckpointAsset(logicalPath)` maps to `<versionDir>/_materialized`
    // inside the child (CKPT-24).
    VECTOR_CHECKPOINT_ASSETS_DIR: options.assetsDir,
  };

  if (typeof options.development === 'boolean') {
    env.VECTOR_CHECKPOINT_DEVELOPMENT = options.development ? 'true' : 'false';
  } else {
    delete env.VECTOR_CHECKPOINT_DEVELOPMENT;
  }

  if (
    typeof options.maxRequestBodySize === 'number' &&
    Number.isFinite(options.maxRequestBodySize) &&
    options.maxRequestBodySize > 0
  ) {
    env.VECTOR_CHECKPOINT_MAX_REQUEST_BODY_SIZE = String(Math.floor(options.maxRequestBodySize));
  } else {
    delete env.VECTOR_CHECKPOINT_MAX_REQUEST_BODY_SIZE;
  }

  return env;
}

export class CheckpointProcessManager {
  private running: Map<string, SpawnedCheckpoint> = new Map();
  private pending: Map<string, Promise<SpawnedCheckpoint>> = new Map();
  private stopping: Map<string, Promise<void>> = new Map();
  private terminating: Map<number, { version: string; promise: Promise<void> }> = new Map();
  private reservedSlots: Set<string> = new Set();
  private capacityQueue: Promise<void> = Promise.resolve();
  private closed = false;
  private readyTimeoutMs: number;
  private idleTimeoutMs: number;
  private stopTimeoutMs: number;
  private healthTimeoutMs: number;
  private maxRunningChildren: number;
  private development: boolean | undefined;
  private maxRequestBodySize: number | undefined;
  private idleTimers: Map<string, ReturnType<typeof setTimeout>> = new Map();
  private lastUsedAt: Map<string, number> = new Map();
  private inFlight: Map<string, number> = new Map();
  private pinned: Set<string> = new Set();
  private stoppedPids: Set<number> = new Set();
  private unexpectedExitListeners: Set<(version: string, code: number | null) => void> = new Set();
  private materializer: CheckpointArtifactMaterializer;
  private bundleIntegrityCache = new Map<string, { size: number; mtimeMs: number; hash: string; version: string }>();
  private versionBundlePaths: Map<string, string> = new Map();
  private legacyContextAuthWarned = false;

  constructor(options: number | CheckpointProcessManagerOptions = DEFAULT_READY_TIMEOUT_MS) {
    if (typeof options === 'number') {
      this.readyTimeoutMs = options;
      this.idleTimeoutMs = DEFAULT_IDLE_TIMEOUT_MS;
      this.stopTimeoutMs = DEFAULT_STOP_TIMEOUT_MS;
      this.healthTimeoutMs = DEFAULT_HEALTH_TIMEOUT_MS;
      this.maxRunningChildren = DEFAULT_MAX_RUNNING_CHILDREN;
      this.development = undefined;
      this.maxRequestBodySize = undefined;
    } else {
      this.readyTimeoutMs = options.readyTimeoutMs ?? DEFAULT_READY_TIMEOUT_MS;
      this.idleTimeoutMs = options.idleTimeoutMs ?? DEFAULT_IDLE_TIMEOUT_MS;
      this.stopTimeoutMs = options.stopTimeoutMs ?? DEFAULT_STOP_TIMEOUT_MS;
      this.healthTimeoutMs = options.healthTimeoutMs ?? DEFAULT_HEALTH_TIMEOUT_MS;
      this.maxRunningChildren = normalizeMaxRunningChildren(options.maxRunningChildren);
      this.development = options.development;
      this.maxRequestBodySize = options.maxRequestBodySize;
    }

    this.materializer = new CheckpointArtifactMaterializer();
    this.sweepStaleSocketRoots();
  }

  setDevelopmentMode(development?: boolean): void {
    this.development = development;
  }

  setMaxRequestBodySize(maxRequestBodySize?: number): void {
    this.maxRequestBodySize = maxRequestBodySize;
  }

  onUnexpectedExit(listener: (version: string, code: number | null) => void): void {
    this.unexpectedExitListeners.add(listener);
  }

  async spawn(manifest: CheckpointManifest, storageDir: string): Promise<SpawnedCheckpoint> {
    if (this.closed) {
      throw new Error(`CheckpointProcessManager is closed; cannot spawn version ${manifest.version}`);
    }

    // Return already-running checkpoint
    const running = this.running.get(manifest.version);
    if (running) {
      return running;
    }

    // Return in-flight spawn to prevent duplicate processes for same version
    const pending = this.pending.get(manifest.version);
    if (pending) {
      return pending;
    }

    const promise = this.doSpawn(manifest, storageDir);
    this.pending.set(manifest.version, promise);

    try {
      const result = await promise;
      return result;
    } finally {
      if (this.pending.get(manifest.version) === promise) {
        this.pending.delete(manifest.version);
      }
    }
  }

  private async doSpawn(manifest: CheckpointManifest, storageDir: string): Promise<SpawnedCheckpoint> {
    assertValidCheckpointVersion(manifest.version);

    if (typeof manifest.entrypoint !== 'string' || !isSafeCheckpointEntrypoint(manifest.entrypoint)) {
      throw new Error(`Invalid checkpoint entrypoint for ${manifest.version}: ${JSON.stringify(manifest.entrypoint)}`);
    }

    assertCheckpointPlatformCompatibility(manifest);

    // Serialize with an in-progress stop of the same version (CKPT-06/13a).
    const stopping = this.stopping.get(manifest.version);
    if (stopping) {
      await stopping.catch(() => {});
    }

    const versionDir = join(storageDir, manifest.version);
    const bundlePath = join(versionDir, manifest.entrypoint);
    const spawnId = createCheckpointSpawnId();
    const socketPath = resolveCheckpointSocketPath(storageDir, manifest.version, spawnId);

    if (!existsSync(bundlePath)) {
      throw new Error(`Checkpoint bundle not found: ${bundlePath}`);
    }

    await this.verifyBundleIntegrity(bundlePath, manifest);

    // Materialize declared assets into the checkpoint version directory before boot.
    await this.materializer.materialize(manifest, storageDir);

    // Ensure socket parent exists when fallback roots are used.
    await fs.mkdir(dirname(socketPath), { recursive: true });

    // Remove sockets left behind by dead processes in our own directories.
    // Never touches live paths of other processes (unique spawnId per spawn).
    this.sweepStaleSockets(versionDir);
    this.sweepStaleSockets(dirname(socketPath));

    const readyNonce = randomUUID();
    // Per-spawn shared secret (CKPT-10): `readyProtocol >= 4` children reject any request
    // (health check included) whose `x-vector-checkpoint-auth` header does not match.
    const secret = randomBytes(32).toString('hex');

    if ((manifest.readyProtocol ?? 1) < CHECKPOINT_CONTEXT_AUTH_PROTOCOL && !this.legacyContextAuthWarned) {
      this.legacyContextAuthWarned = true;
      logger.warn(
        `[CheckpointProcessManager] Version ${manifest.version} was published before context auth ` +
          `(readyProtocol ${manifest.readyProtocol ?? 1} < ${CHECKPOINT_CONTEXT_AUTH_PROTOCOL}): ` +
          'the child does not verify the parent context secret. Re-publish to enable authentication.'
      );
    }

    if (this.closed) {
      throw new Error(`CheckpointProcessManager is closed; aborted spawn of version ${manifest.version}`);
    }

    await this.reserveSpawnSlot(manifest.version);

    try {
      // `stdin: 'pipe'` lets the child detect parent death via stdin EOF (CKPT-13b);
      // `process.execPath` avoids PATH lookups for the `bun` binary (CKPT-26), while
      // AOT checkpoints execute their verified native binary path directly.
      const spawnBundlePath = manifest.compileMode === 'aot' ? toAbsolute(bundlePath) : bundlePath;
      const spawnCommand = buildCheckpointSpawnCommand(manifest, spawnBundlePath);
      const proc = Bun.spawn(spawnCommand, {
        env: buildCheckpointChildEnv({
          socketPath,
          version: manifest.version,
          readyNonce,
          secret,
          assetsDir: join(versionDir, '_materialized'),
          development: this.development,
          maxRequestBodySize: this.maxRequestBodySize,
        }),
        stdin: 'pipe',
        stdout: 'pipe',
        stderr: 'inherit',
      });

      // Guard against null stdout (shouldn't happen with stdout: 'pipe' but be safe)
      if (!proc.stdout) {
        await this.terminate(proc, socketPath);
        throw new Error(`Checkpoint process for ${manifest.version} did not provide stdout`);
      }

      const monitor = monitorCheckpointStdout(proc.stdout as ReadableStream<Uint8Array>, {
        version: manifest.version,
        nonce: readyNonce,
        legacyReady: (manifest.readyProtocol ?? 1) < 2,
        timeoutMs: this.readyTimeoutMs,
      });
      try {
        await monitor.ready;
      } catch (err) {
        await this.terminate(proc, socketPath);
        throw err;
      }

      if (this.closed) {
        await this.terminate(proc, socketPath);
        throw new Error(`CheckpointProcessManager is closed; aborted spawn of version ${manifest.version}`);
      }

      const spawned: SpawnedCheckpoint = {
        version: manifest.version,
        socketPath,
        process: proc,
        pid: proc.pid,
        contextProtocol: manifest.readyProtocol ?? 1,
        secret,
      };

      this.reservedSlots.delete(manifest.version);
      this.running.set(manifest.version, spawned);
      this.lastUsedAt.delete(manifest.version);
      this.lastUsedAt.set(manifest.version, Date.now());
      this.scheduleIdleCheck(manifest.version);

      // Detect unexpected post-READY crashes (kill -9, OOM, uncaught exit): drop the entry
      // and notify crash-backoff listeners (CKPT-4) without triggering on intentional stops.
      void proc.exited.then((code) => {
        const intentional = this.stoppedPids.delete(proc.pid);
        if (!intentional && this.running.get(manifest.version)?.process === proc) {
          this.running.delete(manifest.version);
          this.clearIdleTimer(manifest.version);
          this.lastUsedAt.delete(manifest.version);
          this.inFlight.delete(manifest.version);
          this.evictBundleIntegrityForVersion(manifest.version);
          this.tryUnlinkSocket(socketPath);
          logger.error(`[CheckpointProcessManager] Checkpoint ${manifest.version} exited with code ${code}`);
          for (const listener of this.unexpectedExitListeners) {
            listener(manifest.version, code);
          }
        }
      });

      return spawned;
    } finally {
      this.reservedSlots.delete(manifest.version);
    }
  }

  invalidate(version: string, pid?: number): void {
    const entry = this.running.get(version);
    if (!entry || (pid !== undefined && entry.pid !== pid)) {
      return;
    }
    this.running.delete(version);
    this.clearIdleTimer(version);
    this.lastUsedAt.delete(version);
    this.inFlight.delete(version);
    this.evictBundleIntegrityForVersion(version);
    this.stoppedPids.add(entry.pid);
    this.tryUnlinkSocket(entry.socketPath);

    // Reuse `terminate()` (SIGTERM -> grace period -> SIGKILL -> await exit) while
    // tracking the dying process so `stop()` / `stopAll()` wait for it and its exit
    // never triggers crash backoff (CKPT-11).
    const termPromise = this.terminate(entry.process, entry.socketPath).finally(() => {
      this.terminating.delete(entry.pid);
    });
    this.terminating.set(entry.pid, { version, promise: termPromise });
  }

  markUsed(version: string): void {
    if (!this.running.has(version)) {
      return;
    }
    this.lastUsedAt.delete(version);
    this.lastUsedAt.set(version, Date.now());
  }

  /**
   * Count a request as in-flight so `handleIdleCheck` defers the idle stop
   * until the response body fully drains (CKPT-18).
   */
  acquire(version: string, pid?: number): void {
    const entry = this.running.get(version);
    if (!entry || (pid !== undefined && entry.pid !== pid)) {
      return;
    }
    this.inFlight.set(version, (this.inFlight.get(version) ?? 0) + 1);
    this.markUsed(version);
  }

  release(version: string, pid?: number): void {
    if (pid !== undefined) {
      const entry = this.running.get(version);
      if (!entry || entry.pid !== pid) {
        return;
      }
    }
    const current = this.inFlight.get(version);
    if (current === undefined) {
      return;
    }
    const next = current - 1;
    if (next > 0) {
      this.inFlight.set(version, next);
    } else {
      this.inFlight.delete(version);
    }
  }

  /**
   * Protect a version from the idle stop (VEC-24): the active version is
   * pinned so its pre-spawned child is kept warm. Pins survive crashes —
   * the respawned child stays pinned (VEC-19 respawn-on-next-request is
   * unchanged). In-flight draining (CKPT-18) still applies.
   */
  pin(version: string): void {
    this.pinned.add(version);
  }

  unpin(version: string): void {
    this.pinned.delete(version);
    if (this.running.has(version)) {
      this.scheduleIdleCheck(version);
    }
  }

  isPinned(version: string): boolean {
    return this.pinned.has(version);
  }

  async stop(version: string): Promise<void> {
    const inProgress = this.stopping.get(version);
    if (inProgress) {
      await inProgress.catch(() => {});
    }

    const snap = this.running.get(version);
    if (snap) {
      this.running.delete(version);
      this.clearIdleTimer(version);
      this.lastUsedAt.delete(version);
      this.inFlight.delete(version);
      this.evictBundleIntegrityForVersion(version);
      this.stoppedPids.add(snap.pid);

      const promise = this.terminate(snap.process, snap.socketPath);
      this.stopping.set(version, promise);
      try {
        await promise;
      } finally {
        if (this.stopping.get(version) === promise) {
          this.stopping.delete(version);
        }
      }
    }

    const pendingTerminations = [...this.terminating.values()]
      .filter((entry) => entry.version === version)
      .map((entry) => entry.promise);
    if (pendingTerminations.length > 0) {
      await Promise.allSettled(pendingTerminations);
    }
  }

  async stopAll(): Promise<void> {
    this.closed = true;

    // Never leave a child that appeared after stopAll started (CKPT-13a):
    // await in-flight spawns (doSpawn self-terminates when closed) first.
    await Promise.allSettled(this.pending.values());

    const inFlightStops = [...this.stopping.values()];
    const inFlightTerminations = [...this.terminating.values()].map((entry) => entry.promise);
    const versions = [...this.running.keys()];
    await Promise.allSettled([
      ...versions.map((version) => this.stop(version)),
      ...inFlightStops,
      ...inFlightTerminations,
    ]);
    this.bundleIntegrityCache.clear();
    this.versionBundlePaths.clear();
  }

  isRunning(version: string): boolean {
    return this.running.has(version);
  }

  getRunning(version: string): SpawnedCheckpoint | undefined {
    return this.running.get(version);
  }

  async health(version: string, pid?: number): Promise<boolean> {
    const snap = this.running.get(version);
    if (!snap || (pid !== undefined && snap.pid !== pid)) return false;

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.healthTimeoutMs);
    if (typeof timer.unref === 'function') {
      timer.unref();
    }

    try {
      const init: BunFetchInit = {
        unix: snap.socketPath,
        redirect: 'manual',
        signal: controller.signal,
      };
      if (snap.secret) {
        init.headers = { [CHECKPOINT_AUTH_HEADER]: snap.secret };
      }
      const response = await fetch('http://localhost/_vector/health', init);
      void response.body?.cancel?.().catch(() => {});
      return response.ok;
    } catch {
      return false;
    } finally {
      clearTimeout(timer);
    }
  }

  getRunningVersions(): string[] {
    return [...this.running.keys()];
  }

  /**
   * Serializes running-child cap enforcement (CKPT-3) across concurrent spawns so
   * `running.size + reservedSlots.size` never exceeds `maxRunningChildren`. Evicts
   * the least-recently-used idle (unpinned, `inFlight === 0`) child when at cap, or
   * throws `CheckpointCapacityError` if every running child is active or pinned.
   */
  private async reserveSpawnSlot(version: string): Promise<void> {
    if (this.maxRunningChildren <= 0) {
      return;
    }

    const previous = this.capacityQueue;
    let releaseQueue!: () => void;
    this.capacityQueue = new Promise<void>((resolve) => {
      releaseQueue = resolve;
    });

    await previous;
    try {
      if (this.closed) {
        throw new Error(`CheckpointProcessManager is closed; aborted spawn of version ${version}`);
      }
      while (this.running.size + this.reservedSlots.size >= this.maxRunningChildren) {
        const victim = this.findLruIdleVersion();
        if (!victim) {
          throw new CheckpointCapacityError(version, this.maxRunningChildren);
        }
        await this.stop(victim);
        if (this.closed) {
          throw new Error(`CheckpointProcessManager is closed; aborted spawn of version ${version}`);
        }
      }
      this.reservedSlots.add(version);
    } finally {
      releaseQueue();
    }
  }

  private findLruIdleVersion(): string | null {
    for (const version of this.lastUsedAt.keys()) {
      if (!this.running.has(version)) {
        continue;
      }
      if (this.pinned.has(version)) {
        continue;
      }
      if ((this.inFlight.get(version) ?? 0) > 0) {
        continue;
      }
      return version;
    }
    return null;
  }

  private scheduleIdleCheck(version: string, delayMs = this.idleTimeoutMs): void {
    this.clearIdleTimer(version);
    if (this.idleTimeoutMs <= 0) {
      return;
    }

    const timer = setTimeout(
      () => {
        void this.handleIdleCheck(version);
      },
      Math.max(1, delayMs)
    );

    if (typeof timer.unref === 'function') {
      timer.unref();
    }

    this.idleTimers.set(version, timer);
  }

  /**
   * Stream-hash the bundle (sha256) and compare against the manifest's
   * `bundleHash`/`bundleSize` before any process is started. Results are cached
   * per `(path, size, mtimeMs)`.
   *
   * Threat model: this detects accidental corruption and partial writes on disk.
   * It is NOT a defense against an attacker who can rewrite `manifest.json`
   * alongside the bundle (manifest signing is out of scope).
   */
  private async verifyBundleIntegrity(bundlePath: string, manifest: CheckpointManifest): Promise<void> {
    const stat = await fs.stat(bundlePath);

    if (manifest.bundleSize !== stat.size) {
      throw new Error(`Checkpoint bundle hash mismatch for ${manifest.version}`);
    }

    const cached = this.bundleIntegrityCache.get(bundlePath);
    let hash = cached?.hash;
    if (cached && cached.size === stat.size && cached.mtimeMs === stat.mtimeMs) {
      // Refresh LRU recency on hit.
      cached.version = manifest.version;
      this.bundleIntegrityCache.delete(bundlePath);
      this.bundleIntegrityCache.set(bundlePath, cached);
    } else {
      const hasher = new Bun.CryptoHasher('sha256');
      for await (const chunk of Bun.file(bundlePath).stream()) {
        hasher.update(chunk);
      }
      const computedHash = hasher.digest('hex');
      hash = computedHash;
      this.setBundleIntegrityCacheEntry(bundlePath, {
        size: stat.size,
        mtimeMs: stat.mtimeMs,
        hash: computedHash,
        version: manifest.version,
      });
    }

    if (hash !== manifest.bundleHash) {
      throw new Error(`Checkpoint bundle hash mismatch for ${manifest.version}`);
    }
    this.versionBundlePaths.set(manifest.version, bundlePath);
  }

  private setBundleIntegrityCacheEntry(
    bundlePath: string,
    entry: { size: number; mtimeMs: number; hash: string; version: string }
  ): void {
    this.bundleIntegrityCache.delete(bundlePath);
    this.bundleIntegrityCache.set(bundlePath, entry);
    while (this.bundleIntegrityCache.size > MAX_BUNDLE_INTEGRITY_CACHE_ENTRIES) {
      const oldest = this.bundleIntegrityCache.entries().next().value;
      if (oldest === undefined) {
        break;
      }
      const [oldestPath, oldestEntry] = oldest;
      this.bundleIntegrityCache.delete(oldestPath);
      if (this.versionBundlePaths.get(oldestEntry.version) === oldestPath) {
        this.versionBundlePaths.delete(oldestEntry.version);
      }
    }
  }

  private evictBundleIntegrityForVersion(version: string): void {
    const bundlePath = this.versionBundlePaths.get(version);
    if (bundlePath !== undefined) {
      this.versionBundlePaths.delete(version);
      this.bundleIntegrityCache.delete(bundlePath);
    }
  }

  private async handleIdleCheck(version: string): Promise<void> {
    if (!this.running.has(version)) {
      return;
    }

    // Pinned versions (active child, VEC-24) are exempt from the idle stop.
    if (this.pinned.has(version)) {
      return;
    }

    // Drain in-flight streams/uploads before stopping (CKPT-18).
    if ((this.inFlight.get(version) ?? 0) > 0) {
      this.scheduleIdleCheck(version, this.idleTimeoutMs);
      return;
    }

    const lastUsedAt = this.lastUsedAt.get(version) ?? 0;
    const idleForMs = Date.now() - lastUsedAt;
    const remainingMs = this.idleTimeoutMs - idleForMs;

    if (remainingMs > 0) {
      this.scheduleIdleCheck(version, remainingMs);
      return;
    }

    try {
      await this.stop(version);
    } catch (error) {
      logger.error(`[CheckpointProcessManager] Failed to stop idle checkpoint ${version}:`, error);
    }
  }

  private clearIdleTimer(version: string): void {
    const timer = this.idleTimers.get(version);
    if (!timer) {
      return;
    }
    clearTimeout(timer);
    this.idleTimers.delete(version);
  }

  private tryUnlinkSocket(socketPath: string): void {
    try {
      if (existsSync(socketPath)) {
        unlinkSync(socketPath);
      }
    } catch {
      // Ignore cleanup failures
    }
  }

  private sweepStaleSocketRoots(): void {
    const override = process.env.VECTOR_CHECKPOINT_SOCKET_DIR?.trim();
    const xdgRuntimeDir = process.env.XDG_RUNTIME_DIR?.trim();
    const uid = typeof process.getuid === 'function' ? process.getuid() : undefined;
    const roots = [
      ...(override ? [toAbsolute(override)] : []),
      ...(xdgRuntimeDir && isAbsolute(xdgRuntimeDir) ? [join(toAbsolute(xdgRuntimeDir), 'vector')] : []),
      join(toAbsolute(tmpdir().replace(/\/+$/, '')), uid === undefined ? 'vector' : `vector-${uid}`),
    ];
    for (const root of roots) {
      this.sweepStaleSockets(root);
    }
  }

  /**
   * Remove `run-<pid>-*.sock` / `vector-*-<pid>-*.sock` whose `<pid>` no longer
   * exists, but only inside directories owned by the current user.
   */
  private sweepStaleSockets(dir: string): void {
    let dirStat;
    try {
      dirStat = lstatSync(dir);
    } catch {
      return;
    }

    // Refuse symlinks and non-directories: sweeping through a symlink could
    // unlink files outside the intended socket directory.
    if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) {
      return;
    }

    if (typeof process.getuid === 'function' && dirStat.uid !== process.getuid()) {
      return;
    }

    let entries: string[];
    try {
      entries = readdirSync(dir);
    } catch {
      return;
    }

    for (const entry of entries) {
      const match = STALE_RUN_SOCKET.exec(entry) ?? STALE_ROOT_SOCKET.exec(entry);
      if (!match) {
        continue;
      }

      const pid = Number(match[1]);
      if (!Number.isSafeInteger(pid) || pid <= 0) {
        continue;
      }

      try {
        process.kill(pid, 0);
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code === 'ESRCH') {
          this.tryUnlinkSocket(join(dir, entry));
        }
      }
    }
  }

  /**
   * SIGTERM → wait stopTimeoutMs → SIGKILL → await exit → unlink socket.
   */
  private async terminate(proc: ReturnType<typeof Bun.spawn>, socketPath: string): Promise<void> {
    try {
      proc.kill('SIGTERM');
    } catch {
      // Process may have already exited
    }

    let stopTimer: ReturnType<typeof setTimeout> | undefined;
    let exited = false;
    try {
      exited = await Promise.race([
        proc.exited.then(() => true),
        new Promise<false>((resolve) => {
          stopTimer = setTimeout(() => resolve(false), this.stopTimeoutMs);
          if (typeof stopTimer.unref === 'function') {
            stopTimer.unref();
          }
        }),
      ]);
    } finally {
      if (stopTimer !== undefined) {
        clearTimeout(stopTimer);
      }
    }

    if (!exited) {
      try {
        proc.kill('SIGKILL');
        await proc.exited;
      } catch {
        // Process may have already exited between the check and SIGKILL
      }
    }

    this.tryUnlinkSocket(socketPath);
  }
}
