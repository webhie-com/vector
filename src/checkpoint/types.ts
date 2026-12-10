export const CHECKPOINT_FORMAT_VERSION = 1;

/**
 * `fetch` request init with Bun's non-spec extensions used by the checkpoint
 * forwarder/health checks: `unix` (Unix socket path), `duplex` (required for
 * streaming request bodies) and `decompress: false` (forward `content-encoding`
 * untouched).
 */
export interface BunFetchInit extends RequestInit {
  unix?: string;
  duplex?: 'half';
  decompress?: boolean;
}

export type CheckpointCompressionCodec = 'none' | 'gzip';
export type CheckpointCompileMode = 'js' | 'aot';

export interface CheckpointManifest {
  formatVersion: number;
  version: string;
  createdAt: string;
  entrypoint: string;
  compileMode?: CheckpointCompileMode;
  platform?: NodeJS.Platform;
  arch?: string;
  routes: CheckpointRouteRecord[];
  assets: CheckpointAssetRecord[];
  bundleHash: string;
  bundleSize: number;
  checkpointArchivePath?: string;
  checkpointArchiveHash?: string;
  checkpointArchiveSize?: number;
  checkpointArchiveCodec?: CheckpointCompressionCodec;
  /** Handshake protocol version; 2 = nonce READY, 3 = frame context, 4 = context auth secret. */
  readyProtocol?: number;
}

export interface CheckpointRouteRecord {
  method: string;
  path: string;
  metadata?: Record<string, unknown>;
}

export interface CheckpointAssetRecord {
  type: 'embedded' | 'sidecar';
  logicalPath: string;
  // Legacy field kept for compatibility with existing tests/fixtures.
  storedPath: string;
  // Legacy field kept for compatibility with existing tests/fixtures.
  hash: string;
  // Legacy field kept for compatibility with existing tests/fixtures.
  size: number;
  contentHash?: string;
  contentSize?: number;
  blobHash?: string;
  blobSize?: number;
  blobPath?: string;
  codec?: CheckpointCompressionCodec;
  materializedPath?: string;
}

/** @experimental Used by `startVector()` only with `experimental: { checkpoints: true }` in the config. */
export interface CheckpointConfig {
  enabled?: boolean;
  storageDir?: string;
  maxCheckpoints?: number;
  versionHeader?: string;
  idleTimeoutMs?: number;
  /**
   * Adds the requested checkpoint version to explicit string route cache keys
   * (`cache: { ttl, key: '...' }`), so a version-tagged request never fills the entry that requests
   * without the header read. Default: `true`. `false` shares one entry across versions and live
   * traffic: any client sending a valid version header on a miss decides what everyone is served.
   */
  cacheKeyOverride?: boolean;
  /**
   * Milliseconds allowed for a checkpoint child to return response headers before the
   * parent answers `504` ("Checkpoint timed out"). Streams/SSE keep flowing once headers
   * arrive. `0` disables the timeout. Default: 30000.
   */
  forwardTimeoutMs?: number;
  /**
   * Maximum number of checkpoint child processes allowed to run concurrently.
   * When spawning a new version would exceed this cap, the least-recently-used idle
   * (unpinned, no in-flight requests) child is stopped first; if none is idle, the
   * request fails with `503`. Set `<= 0` to disable the cap. Default: `4`.
   */
  maxRunningChildren?: number;
  /** Checkpoint compilation mode: 'js' (minified ESM bundle, default) or 'aot' (native standalone executable). */
  compileMode?: CheckpointCompileMode;
}

export interface CheckpointPublishOptions {
  version: string;
  routesDir: string;
  embeddedAssetPaths?: string[];
  sidecarAssetPaths?: string[];
  /** Additional glob patterns to exclude from checkpoint route discovery (appended to defaults). */
  routeExcludePatterns?: string[];
  /** Replace an existing immutable version (and its archive) instead of failing (CKPT-17). */
  force?: boolean;
  /** Compilation mode override for this checkpoint publish ('js' or 'aot'). */
  compileMode?: CheckpointCompileMode;
}

export interface ActivePointer {
  version: string;
  activatedAt: string;
}
