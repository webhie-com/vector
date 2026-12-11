import { createHash, randomBytes } from 'node:crypto';
import { chmodSync, lstatSync, mkdirSync, mkdtempSync, rmSync, type Stats } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, isAbsolute, join, resolve } from 'node:path';

const UNIX_SOCKET_PATH_MAX_BYTES = 103;
const SOCKET_ROOT_MODE = 0o700;
const FALLBACK_TEMP_PREFIX = 'vec-sock-';

const fallbackTempRoots = new Map<string, string>();
let fallbackCleanupRegistered = false;

export interface ResolveCheckpointSocketOptions {
  /** Override automatic fallback roots (for testing squatted-root fallback without touching `/tmp`). */
  automaticRoots?: readonly string[];
}

function toAbsolute(dir: string): string {
  return resolve(dir);
}

function unixSocketWithinLimit(path: string): boolean {
  return Buffer.byteLength(path, 'utf8') <= UNIX_SOCKET_PATH_MAX_BYTES;
}

/**
 * Unique per spawn: `<pid>-<8 hex>`. Two processes sharing a storageDir never
 * derive the same socket path (CKPT-07), and a respawning child never reuses
 * a path an older `stop()` might still unlink (CKPT-06).
 */
export function createCheckpointSpawnId(): string {
  return `${process.pid}-${randomBytes(4).toString('hex')}`;
}

export function checkpointSocketDigest(storageDir: string, version: string): string {
  return createHash('sha256').update(storageDir).update('\0').update(version).digest('hex').slice(0, 16);
}

export function checkpointSocketFallbackPrefix(storageDir: string, version: string): string {
  return `vector-${checkpointSocketDigest(storageDir, version)}-`;
}

function socketFileName(storageDir: string, version: string, spawnId: string): string {
  // No version label: macOS `$TMPDIR/vector-<uid>` roots leave <103 bytes only
  // without it; the digest already keys the path to `(storageDir, version)`.
  return `${checkpointSocketFallbackPrefix(storageDir, version)}${spawnId}.sock`;
}

/** Remove any process-scoped atomic fallback socket roots created after a squatted root. */
export function cleanupFallbackCheckpointSocketRoots(): void {
  for (const dir of fallbackTempRoots.values()) {
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      // Best-effort cleanup.
    }
  }
  fallbackTempRoots.clear();
}

export function getCandidateCheckpointSocketRoots(): string[] {
  const roots = new Set<string>();
  const override = process.env.VECTOR_CHECKPOINT_SOCKET_DIR?.trim();
  if (override) {
    roots.add(toAbsolute(override));
  }

  const xdgRuntimeDir = process.env.XDG_RUNTIME_DIR?.trim();
  if (xdgRuntimeDir && isAbsolute(xdgRuntimeDir)) {
    roots.add(join(toAbsolute(xdgRuntimeDir), 'vector'));
  }

  // `getconf DARWIN_USER_TEMP_DIR` returns a trailing slash on macOS; a
  // doubled separator would push the candidate past the 103-byte limit.
  const uid = typeof process.getuid === 'function' ? process.getuid() : undefined;
  const suffix = uid === undefined ? 'vector' : `vector-${uid}`;
  const osTmp = toAbsolute(tmpdir().replace(/\/+$/, ''));
  roots.add(join(osTmp, suffix));
  // On macOS `$TMPDIR` (`/var/folders/.../T`, ~49 bytes) + `/vector-<uid>/` can
  // exceed 103 bytes for 5+ digit PIDs; fall back to `/tmp/vector-<uid>`.
  if (process.platform !== 'win32' && osTmp !== '/tmp') {
    roots.add(join('/tmp', suffix));
  }
  for (const tempRoot of fallbackTempRoots.values()) {
    roots.add(tempRoot);
  }
  return [...roots];
}

function statOwnedSocketDir(targetRoot: string): Stats {
  let stat;
  try {
    stat = lstatSync(targetRoot);
  } catch {
    throw new Error(`Unable to access checkpoint socket directory "${targetRoot}"`);
  }

  if (stat.isSymbolicLink() || !stat.isDirectory()) {
    throw new Error(`Checkpoint socket directory "${targetRoot}" must be a real directory, not a symlink or file`);
  }

  if (typeof process.getuid === 'function' && stat.uid !== process.getuid()) {
    throw new Error(
      `Checkpoint socket directory "${targetRoot}" is owned by uid ${stat.uid}, expected uid ${process.getuid()}`
    );
  }

  return stat;
}

/**
 * Create (mode 0700) and verify ownership of a socket root directory.
 * A pre-existing symlink, non-directory, foreign-owned root, or root with
 * looser permissions is a security problem (foreign `AF_UNIX` paths can be
 * hijacked or target permissions clobbered), so throw before `chmodSync`.
 */
function ensureSocketRoot(root: string): void {
  const targetRoot = resolve(root);

  try {
    mkdirSync(targetRoot, { recursive: true, mode: SOCKET_ROOT_MODE });
  } catch {
    // EEXIST (already present) or permission issues surface via the lstat below.
  }

  statOwnedSocketDir(targetRoot);

  // `mkdir(mode: 0700)` is masked by the umask (0750 under macOS's default
  // 022). Force the exact owner-only mode after the symlink & ownership checks,
  // then re-verify below with lstatSync.
  try {
    chmodSync(targetRoot, SOCKET_ROOT_MODE);
  } catch {
    // Surface via the lstat check below.
  }

  const stat = statOwnedSocketDir(targetRoot);
  const mode = stat.mode & 0o777;
  if (mode !== SOCKET_ROOT_MODE) {
    throw new Error(`Checkpoint socket directory "${targetRoot}" must have mode 0700, found 0${mode.toString(8)}`);
  }
}

function getOrCreateFallbackTempRoot(baseDir: string): string {
  const key = toAbsolute(baseDir);
  const cached = fallbackTempRoots.get(key);
  if (cached) {
    try {
      ensureSocketRoot(cached);
      return cached;
    } catch {
      fallbackTempRoots.delete(key);
    }
  }

  const created = mkdtempSync(join(key, FALLBACK_TEMP_PREFIX));
  ensureSocketRoot(created);
  fallbackTempRoots.set(key, created);
  if (!fallbackCleanupRegistered) {
    fallbackCleanupRegistered = true;
    process.once('exit', cleanupFallbackCheckpointSocketRoots);
  }
  return created;
}

/**
 * Resolve the socket path for one spawn of `(storageDir, version)`.
 *
 * Default: `<versionDir>/run-<spawnId>.sock`. When that exceeds the 103-byte
 * `AF_UNIX` limit, fall back to `vector-<digest>-<spawnId>.sock` under
 * a short user-owned root (`VECTOR_CHECKPOINT_SOCKET_DIR` → `$XDG_RUNTIME_DIR/vector`
 * → `<tmpdir>/vector-<uid>` → `/tmp/vector-<uid>`, or an atomic `0700` temp dir if
 * automatic roots are squatted). Explicit `VECTOR_CHECKPOINT_SOCKET_DIR` fails closed.
 * If nothing fits, throw — never return an over-long path (CKPT-26).
 */
export function resolveCheckpointSocketPath(
  storageDir: string,
  version: string,
  spawnId = createCheckpointSpawnId(),
  options?: ResolveCheckpointSocketOptions
): string {
  if (process.platform === 'win32') {
    throw new Error('Checkpoints are not supported on Windows yet');
  }

  const defaultPath = join(storageDir, version, `run-${spawnId}.sock`);
  if (unixSocketWithinLimit(defaultPath)) {
    return defaultPath;
  }

  const fileName = socketFileName(storageDir, version, spawnId);
  const override = process.env.VECTOR_CHECKPOINT_SOCKET_DIR?.trim();
  const explicitRoot = override ? toAbsolute(override) : null;
  const candidateRoots = options?.automaticRoots
    ? [...(explicitRoot ? [explicitRoot] : []), ...options.automaticRoots.map(toAbsolute)]
    : getCandidateCheckpointSocketRoots();
  const squattedBases: string[] = [];

  for (const root of candidateRoots) {
    const candidate = join(root, fileName);
    if (!unixSocketWithinLimit(candidate)) {
      continue;
    }
    if (explicitRoot !== null && root === explicitRoot) {
      ensureSocketRoot(root);
      return candidate;
    }
    try {
      ensureSocketRoot(root);
      return candidate;
    } catch {
      const baseDir = dirname(root);
      if (!squattedBases.includes(baseDir)) {
        squattedBases.push(baseDir);
      }
    }
  }

  for (const baseDir of squattedBases) {
    if (!unixSocketWithinLimit(join(baseDir, `${FALLBACK_TEMP_PREFIX}xxxxxx`, fileName))) {
      continue;
    }
    try {
      return join(getOrCreateFallbackTempRoot(baseDir), fileName);
    } catch {
      // Try next base directory.
    }
  }

  throw new Error(
    `Unable to resolve a checkpoint socket path within ${UNIX_SOCKET_PATH_MAX_BYTES} bytes for version "${version}"; ` +
      `set VECTOR_CHECKPOINT_SOCKET_DIR to a shorter directory`
  );
}
