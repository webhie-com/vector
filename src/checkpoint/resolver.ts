import type { CheckpointManager } from './manager';
import type { CheckpointProcessManager } from './process-manager';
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
}

export interface CheckpointResolverOptions {
  versionHeader?: string;
  cacheKeyOverride?: boolean;
}

/** Where a request should be forwarded: the per-spawn socket and its context-auth secret (CKPT-10). */
export interface CheckpointResolvedTarget {
  socketPath: string;
  secret: string;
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
    this.cacheKeyOverride = options.cacheKeyOverride === true;
    this.allowFallbackVersionHeader = options.versionHeader === undefined;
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
        try {
          const manifest = await this.manager.readManifest(version);
          if (manifest.version !== version) {
            throw new CheckpointUnknownVersionError(version);
          }
          const spawned = await this.processManager.spawn(manifest, this.manager.getStorageDir());
          this.startFailures.delete(version);
          return { socketPath: spawned.socketPath, secret: spawned.secret };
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
    return { socketPath: running.socketPath, secret: running.secret };
  }

  /**
   * Drop a stale running entry (e.g. after the child died) so the next
   * request respawns it.
   */
  invalidate(version: string): void {
    const running = this.processManager.getRunning(version);
    this.processManager.invalidate(version, running?.pid ?? -1);
  }

  private isBackingOff(version: string): boolean {
    const failure = this.startFailures.get(version);
    return !!failure && Date.now() < failure.until;
  }

  private recordStartFailure(version: string, err: unknown): void {
    const previous = this.startFailures.get(version);
    const attempts = (previous?.attempts ?? 0) + 1;
    const backoffMs = Math.min(INITIAL_BACKOFF_MS * 2 ** (attempts - 1), MAX_BACKOFF_MS);
    this.startFailures.set(version, { attempts, backoffMs, until: Date.now() + backoffMs });
    const message = err instanceof Error ? err.message : String(err);
    console.error(`[Checkpoint] Failed to start version ${version}: ${message}`);
  }

  /**
   * Legacy no-op retained for compatibility with tests and existing integrations.
   */
  invalidateCache(): void {
    // No caching, so nothing to invalidate.
  }
}

function normalizeHeaderName(value: string): string {
  const normalized = value.trim().toLowerCase();
  return normalized.length > 0 ? normalized : DEFAULT_VERSION_HEADER;
}

function isNotFoundError(err: unknown): boolean {
  return !!err && typeof err === 'object' && (err as { code?: unknown }).code === 'ENOENT';
}
