import { randomUUID } from 'node:crypto';
import { existsSync, promises as fs, unlinkSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { logger } from '../utils/logger';
import { CheckpointArtifactMaterializer } from './artifacts/materializer';
import { monitorCheckpointStdout } from './ipc';
import { resolveCheckpointSocketPath } from './socket-path';
import type { CheckpointManifest } from './types';
import { assertValidCheckpointVersion, isSafeCheckpointEntrypoint } from './version';

export interface SpawnedCheckpoint {
  version: string;
  socketPath: string;
  process: ReturnType<typeof Bun.spawn>;
  pid: number;
  /** Manifest `readyProtocol` (missing = 1); `>= 3` enables frame context transport. */
  contextProtocol: number;
}

const DEFAULT_READY_TIMEOUT_MS = 10_000;
const DEFAULT_IDLE_TIMEOUT_MS = 10 * 60 * 1000;
const STOP_TIMEOUT_MS = 5_000;

export interface CheckpointProcessManagerOptions {
  readyTimeoutMs?: number;
  idleTimeoutMs?: number;
}

export class CheckpointProcessManager {
  private running: Map<string, SpawnedCheckpoint> = new Map();
  private pending: Map<string, Promise<SpawnedCheckpoint>> = new Map();
  private readyTimeoutMs: number;
  private idleTimeoutMs: number;
  private idleTimers: Map<string, ReturnType<typeof setTimeout>> = new Map();
  private lastUsedAt: Map<string, number> = new Map();
  private stoppedPids: Set<number> = new Set();
  private materializer: CheckpointArtifactMaterializer;
  private bundleIntegrityCache = new Map<string, { size: number; mtimeMs: number; hash: string }>();

  constructor(options: number | CheckpointProcessManagerOptions = DEFAULT_READY_TIMEOUT_MS) {
    if (typeof options === 'number') {
      this.readyTimeoutMs = options;
      this.idleTimeoutMs = DEFAULT_IDLE_TIMEOUT_MS;
    } else {
      this.readyTimeoutMs = options.readyTimeoutMs ?? DEFAULT_READY_TIMEOUT_MS;
      this.idleTimeoutMs = options.idleTimeoutMs ?? DEFAULT_IDLE_TIMEOUT_MS;
    }

    this.materializer = new CheckpointArtifactMaterializer();
  }

  async spawn(manifest: CheckpointManifest, storageDir: string): Promise<SpawnedCheckpoint> {
    // Return already-running checkpoint
    if (this.running.has(manifest.version)) {
      return this.running.get(manifest.version)!;
    }

    // Return in-flight spawn to prevent duplicate processes for same version
    if (this.pending.has(manifest.version)) {
      return this.pending.get(manifest.version)!;
    }

    const promise = this.doSpawn(manifest, storageDir);
    this.pending.set(manifest.version, promise);

    try {
      const result = await promise;
      return result;
    } finally {
      this.pending.delete(manifest.version);
    }
  }

  private async doSpawn(manifest: CheckpointManifest, storageDir: string): Promise<SpawnedCheckpoint> {
    assertValidCheckpointVersion(manifest.version);

    if (typeof manifest.entrypoint !== 'string' || !isSafeCheckpointEntrypoint(manifest.entrypoint)) {
      throw new Error(`Invalid checkpoint entrypoint for ${manifest.version}: ${JSON.stringify(manifest.entrypoint)}`);
    }

    const versionDir = join(storageDir, manifest.version);
    const bundlePath = join(versionDir, manifest.entrypoint);
    const socketPath = resolveCheckpointSocketPath(storageDir, manifest.version);

    if (!existsSync(bundlePath)) {
      throw new Error(`Checkpoint bundle not found: ${bundlePath}`);
    }

    await this.verifyBundleIntegrity(bundlePath, manifest);

    // Materialize declared assets into the checkpoint version directory before boot.
    await this.materializer.materialize(manifest, storageDir);

    // Ensure socket parent exists when fallback roots are used.
    await fs.mkdir(dirname(socketPath), { recursive: true });

    // Clean up stale socket file if it exists
    this.tryUnlinkSocket(socketPath);

    const readyNonce = randomUUID();
    const proc = Bun.spawn(['bun', 'run', bundlePath], {
      env: {
        ...process.env,
        VECTOR_CHECKPOINT_SOCKET: socketPath,
        VECTOR_CHECKPOINT_VERSION: manifest.version,
        VECTOR_CHECKPOINT_READY_NONCE: readyNonce,
      },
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

    const spawned: SpawnedCheckpoint = {
      version: manifest.version,
      socketPath,
      process: proc,
      pid: proc.pid,
      contextProtocol: manifest.readyProtocol ?? 1,
    };

    this.running.set(manifest.version, spawned);
    this.lastUsedAt.set(manifest.version, Date.now());
    this.scheduleIdleCheck(manifest.version);

    // Detect crashes (kill -9, OOM, ...): drop the entry so the next request respawns.
    void proc.exited.then((code) => {
      const intentional = this.stoppedPids.delete(proc.pid);
      if (!intentional && this.running.get(manifest.version)?.process === proc) {
        this.running.delete(manifest.version);
        this.clearIdleTimer(manifest.version);
        this.lastUsedAt.delete(manifest.version);
        this.tryUnlinkSocket(socketPath);
        logger.error(`[CheckpointProcessManager] Checkpoint ${manifest.version} exited with code ${code}`);
      }
    });

    return spawned;
  }

  invalidate(version: string, pid: number): void {
    const entry = this.running.get(version);
    if (!entry || entry.pid !== pid) {
      return;
    }
    this.running.delete(version);
    this.clearIdleTimer(version);
    this.lastUsedAt.delete(version);
    this.tryUnlinkSocket(entry.socketPath);
  }

  markUsed(version: string): void {
    if (!this.running.has(version)) {
      return;
    }
    this.lastUsedAt.set(version, Date.now());
  }

  async stop(version: string): Promise<void> {
    const snap = this.running.get(version);
    if (!snap) return;

    this.running.delete(version);
    this.clearIdleTimer(version);
    this.lastUsedAt.delete(version);
    this.stoppedPids.add(snap.pid);

    await this.terminate(snap.process, snap.socketPath);
  }

  async stopAll(): Promise<void> {
    const versions = [...this.running.keys()];
    for (const version of versions) {
      await this.stop(version);
    }
  }

  isRunning(version: string): boolean {
    return this.running.has(version);
  }

  getRunning(version: string): SpawnedCheckpoint | undefined {
    return this.running.get(version);
  }

  async health(version: string): Promise<boolean> {
    const snap = this.running.get(version);
    if (!snap) return false;

    try {
      const response = await fetch('http://localhost/_vector/health', {
        unix: snap.socketPath,
        signal: AbortSignal.timeout(2000),
      } as any);
      return response.ok;
    } catch {
      return false;
    }
  }

  getRunningVersions(): string[] {
    return [...this.running.keys()];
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

    if (typeof (timer as any).unref === 'function') {
      (timer as any).unref();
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
    if (!cached || cached.size !== stat.size || cached.mtimeMs !== stat.mtimeMs) {
      const hasher = new Bun.CryptoHasher('sha256');
      for await (const chunk of Bun.file(bundlePath).stream()) {
        hasher.update(chunk);
      }
      hash = hasher.digest('hex');
      this.bundleIntegrityCache.set(bundlePath, { size: stat.size, mtimeMs: stat.mtimeMs, hash });
    }

    if (hash !== manifest.bundleHash) {
      throw new Error(`Checkpoint bundle hash mismatch for ${manifest.version}`);
    }
  }

  private async handleIdleCheck(version: string): Promise<void> {
    if (!this.running.has(version)) {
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

  /**
   * SIGTERM → wait STOP_TIMEOUT_MS → SIGKILL → await exit → unlink socket.
   */
  private async terminate(proc: ReturnType<typeof Bun.spawn>, socketPath: string): Promise<void> {
    try {
      proc.kill('SIGTERM');
    } catch {
      // Process may have already exited
    }

    const exited = await Promise.race([
      proc.exited.then(() => true),
      new Promise<false>((resolve) => setTimeout(() => resolve(false), STOP_TIMEOUT_MS)),
    ]);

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
