import { logger } from '../utils/logger';
import type { CheckpointManager } from './manager';
import { CheckpointCapacityError, type CheckpointProcessManager } from './process-manager';
import type { CheckpointManifest } from './types';
import { isValidCheckpointVersion } from './version';

const DEFAULT_VERSION_HEADER = 'x-vector-checkpoint-version';
const FALLBACK_VERSION_HEADER = 'x-vector-checkpoint';
const INITIAL_BACKOFF_MS = 1_000;
const MAX_BACKOFF_MS = 60_000;

export class CheckpointUnknownVersionError extends Error {
  readonly version: string;
  constructor(version: string) {
    super(`Unknown checkpoint version "${version}"`);
    this.name = 'CheckpointUnknownVersionError';
    this.version = version;
  }
}

export class CheckpointInvalidVersionError extends Error {
  readonly version: string;
  constructor(version: string) {
    super(`Invalid checkpoint version "${version}"`);
    this.name = 'CheckpointInvalidVersionError';
    this.version = version;
  }
}

interface StartFailureState {
  attempts: number;
  backoffMs: number;
  until: number;
  lastReadyAt?: number;
}

export interface CheckpointResolverOptions {
  versionHeader?: string;
  cacheKeyOverride?: boolean;
}

/** Where a request should be forwarded: the per-spawn socket, pid, context protocol, and auth secret (CKPT-10). */
export interface CheckpointResolvedTarget {
  version: string;
  socketPath: string;
  secret: string;
  pid: number;
  contextProtocol: number;
}

export class CheckpointResolver {
  private manager: CheckpointManager;
  private processManager: CheckpointProcessManager;
  private versionHeader: string;
  private cacheKeyOverride: boolean;
  private allowFallbackVersionHeader: boolean;
  private pendingVersionResolves: Map<string, Promise<CheckpointResolvedTarget | null>> = new Map();
  private startFailures: Map<string, StartFailureState> = new Map();

  constructor(
    manager: CheckpointManager,
    processManager: CheckpointProcessManager,
    options: CheckpointResolverOptions = {}
  ) {
    this.manager = manager;
    this.processManager = processManager;
    this.versionHeader = normalizeHeaderName(options.versionHeader ?? DEFAULT_VERSION_HEADER);
    this.cacheKeyOverride = options.cacheKeyOverride !== false;
    this.allowFallbackVersionHeader = options.versionHeader === undefined;
    this.processManager.onUnexpectedExit?.((version, code) => {
      this.recordUnexpectedExit(version, code);
    });
  }

  async resolve(request: Request): Promise<CheckpointResolvedTarget | null> {
    const requestedVersion = this.getRequestedVersion(request);
    if (!requestedVersion) {
      return null;
    }

    if (!isValidCheckpointVersion(requestedVersion)) {
      throw new CheckpointInvalidVersionError(requestedVersion);
    }

    return await this.resolveVersion(requestedVersion);
  }

  getRequestedVersion(request: Request): string | null {
    return this.getRequestedHeader(request)?.value ?? null;
  }

  getCacheKeyOverrideValue(request: Request): string | null {
    if (!this.cacheKeyOverride) {
      return null;
    }

    const requestedHeader = this.getRequestedHeader(request);
    if (!requestedHeader) {
      return null;
    }

    return `${requestedHeader.name}:${requestedHeader.value}`;
  }

  /**
   * `readyProtocol` of the running bundle for `version` (missing/unknown = 1, i.e. the
   * legacy header context transport).
   */
  getContextProtocol(version: string): number {
    return this.processManager.getRunning(version)?.contextProtocol ?? 1;
  }

  private getRequestedHeader(request: Request): { name: string; value: string } | null {
    const primary = request.headers.get(this.versionHeader);
    if (primary && primary.trim().length > 0) {
      return { name: this.versionHeader, value: primary.trim() };
    }

    if (this.allowFallbackVersionHeader && this.versionHeader !== FALLBACK_VERSION_HEADER) {
      const fallback = request.headers.get(FALLBACK_VERSION_HEADER);
      if (fallback && fallback.trim().length > 0) {
        return { name: FALLBACK_VERSION_HEADER, value: fallback.trim() };
      }
    }

    return null;
  }

  private async resolveVersion(version: string): Promise<CheckpointResolvedTarget | null> {
    let running = this.processManager.getRunning(version);
    if (!running) {
      const pending = this.pendingVersionResolves.get(version);
      if (pending) {
        const target = await pending;
        if (!target) {
          return null;
        }

        this.processManager.markUsed(version);
        return target;
      }

      if (this.isBackingOff(version)) {
        return null;
      }

      const pendingResolve = (async (): Promise<CheckpointResolvedTarget | null> => {
        let manifest: CheckpointManifest;
        try {
          manifest = await this.manager.readManifest(version);
        } catch (err) {
          if (err instanceof CheckpointUnknownVersionError) {
            throw err;
          }
          if (isNotFoundError(err)) {
            throw new CheckpointUnknownVersionError(version);
          }
          this.recordStartFailure(version, err);
          return null;
        }

        if (manifest.version !== version) {
          throw new CheckpointUnknownVersionError(version);
        }

        try {
          const spawned = await this.processManager.spawn(manifest, this.manager.getStorageDir());
          const now = Date.now();
          const previous = this.startFailures.get(version);
          if (previous) {
            if (previous.lastReadyAt !== undefined && now - previous.lastReadyAt >= MAX_BACKOFF_MS) {
              this.startFailures.delete(version);
            } else {
              this.startFailures.set(version, {
                attempts: previous.attempts,
                backoffMs: previous.backoffMs,
                until: 0,
                lastReadyAt: now,
              });
            }
          }
          return {
            version,
            socketPath: spawned.socketPath,
            secret: spawned.secret,
            pid: spawned.pid,
            contextProtocol: spawned.contextProtocol ?? 1,
          };
        } catch (err) {
          if (err instanceof CheckpointCapacityError) {
            return null;
          }
          this.recordStartFailure(version, err);
          return null;
        }
      })();

      this.pendingVersionResolves.set(version, pendingResolve);
      let target: CheckpointResolvedTarget | null;
      try {
        target = await pendingResolve;
      } finally {
        this.pendingVersionResolves.delete(version);
      }

      if (!target) {
        return null;
      }

      this.processManager.markUsed(version);
      return target;
    }

    this.processManager.markUsed(version);
    return {
      version,
      socketPath: running.socketPath,
      secret: running.secret,
      pid: running.pid,
      contextProtocol: running.contextProtocol ?? 1,
    };
  }

  /**
   * Drop a specific stale running entry (matching `pid` when provided) so the next request
   * respawns it without touching a healthy child already respawned by another request.
   */
  invalidate(version: string, pid?: number): void {
    this.processManager.invalidate(version, pid);
  }

  /** Remaining backoff window in whole seconds (minimum `1`), used for `Retry-After` on `503`. */
  getRetryAfterSeconds(version: string): number {
    const failure = this.startFailures.get(version);
    if (!failure) {
      return 1;
    }
    const remainingMs = failure.until - Date.now();
    return remainingMs > 0 ? Math.max(1, Math.ceil(remainingMs / 1000)) : 1;
  }

  private isBackingOff(version: string): boolean {
    const failure = this.startFailures.get(version);
    return !!failure && Date.now() < failure.until;
  }

  private recordStartFailure(version: string, err: unknown): void {
    const now = Date.now();
    const previous = this.startFailures.get(version);
    const attempts = (previous?.lastReadyAt !== undefined ? 0 : (previous?.attempts ?? 0)) + 1;
    const backoffMs = Math.min(INITIAL_BACKOFF_MS * 2 ** (attempts - 1), MAX_BACKOFF_MS);
    this.startFailures.set(version, { attempts, backoffMs, until: now + backoffMs });
    const message = err instanceof Error ? err.message : String(err);
    logger.error(`[Checkpoint] Failed to start version ${version}: ${message}`);
  }

  private recordUnexpectedExit(version: string, code: number | null): void {
    const now = Date.now();
    const previous = this.startFailures.get(version);
    const ranStably = previous?.lastReadyAt !== undefined && now - previous.lastReadyAt >= MAX_BACKOFF_MS;
    const attempts = (ranStably ? 0 : (previous?.attempts ?? 0)) + 1;
    const backoffMs = Math.min(INITIAL_BACKOFF_MS * 2 ** (attempts - 1), MAX_BACKOFF_MS);
    this.startFailures.set(version, { attempts, backoffMs, until: now + backoffMs });
    logger.warn(
      `[Checkpoint] Backing off version ${version} for ${backoffMs}ms after unexpected exit (code ${String(code)})`
    );
  }
}

function normalizeHeaderName(value: string): string {
  const normalized = value.trim().toLowerCase();
  return normalized.length > 0 ? normalized : DEFAULT_VERSION_HEADER;
}

function isNotFoundError(err: unknown): boolean {
  return !!err && typeof err === 'object' && (err as { code?: unknown }).code === 'ENOENT';
}
