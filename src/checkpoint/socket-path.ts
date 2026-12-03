import { createHash, randomBytes } from 'node:crypto';
import { chmodSync, mkdirSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { isAbsolute, join, resolve } from 'node:path';

const UNIX_SOCKET_PATH_MAX_BYTES = 103;
const SOCKET_ROOT_MODE = 0o700;

function toAbsolute(dir: string): string {
  return isAbsolute(dir) ? dir : resolve(dir);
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

function socketFileName(storageDir: string, version: string, spawnId: string): string {
  const digest = createHash('sha256').update(storageDir).update('\0').update(version).digest('hex').slice(0, 16);
  // No version label: macOS `$TMPDIR/vector-<uid>` roots leave <103 bytes only
  // without it; the digest already keys the path to `(storageDir, version)`.
  return `vector-${digest}-${spawnId}.sock`;
}

function candidateSocketRoots(): string[] {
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
  roots.add(join(toAbsolute(tmpdir().replace(/\/+$/, '')), uid === undefined ? 'vector' : `vector-${uid}`));
  return [...roots];
}

/**
 * Create (mode 0700) and verify ownership of a socket root directory.
 * A pre-existing root owned by another user or with looser permissions is a
 * security problem (foreign `AF_UNIX` paths can be hijacked), so throw.
 */
function ensureSocketRoot(root: string): void {
  try {
    mkdirSync(root, { recursive: true, mode: SOCKET_ROOT_MODE });
  } catch {
    // EEXIST (already present) or permission issues surface via the stat below.
  }

  let stat;
  try {
    stat = statSync(root);
  } catch {
    throw new Error(`Unable to access checkpoint socket directory "${root}"`);
  }

  if (typeof process.getuid === 'function' && stat.uid !== process.getuid()) {
    throw new Error(
      `Checkpoint socket directory "${root}" is owned by uid ${stat.uid}, expected uid ${process.getuid()}`
    );
  }

  // `mkdir(mode: 0700)` is masked by the umask (0750 under macOS's default
  // 022). Force the exact owner-only mode after the ownership check, then
  // verify below.
  try {
    chmodSync(root, SOCKET_ROOT_MODE);
  } catch {
    // Surface via the stat check below.
  }

  stat = statSync(root);
  const mode = stat.mode & 0o777;
  if (mode !== SOCKET_ROOT_MODE) {
    throw new Error(`Checkpoint socket directory "${root}" must have mode 0700, found 0${mode.toString(8)}`);
  }
}

/**
 * Resolve the socket path for one spawn of `(storageDir, version)`.
 *
 * Default: `<versionDir>/run-<spawnId>.sock`. When that exceeds the 103-byte
 * `AF_UNIX` limit, fall back to `vector-<digest>-<spawnId>.sock` under
 * a short user-owned root (`VECTOR_CHECKPOINT_SOCKET_DIR` → `$XDG_RUNTIME_DIR/vector`
 * → `<tmpdir>/vector-<uid>`). If nothing fits, throw — never return an
 * over-long path (CKPT-26).
 */
export function resolveCheckpointSocketPath(
  storageDir: string,
  version: string,
  spawnId = createCheckpointSpawnId()
): string {
  const defaultPath = join(storageDir, version, `run-${spawnId}.sock`);
  if (unixSocketWithinLimit(defaultPath)) {
    return defaultPath;
  }

  const fileName = socketFileName(storageDir, version, spawnId);
  for (const root of candidateSocketRoots()) {
    const candidate = join(root, fileName);
    if (unixSocketWithinLimit(candidate)) {
      ensureSocketRoot(root);
      return candidate;
    }
  }

  if (process.platform === 'win32') {
    throw new Error('Checkpoints are not supported on Windows yet');
  }

  throw new Error(
    `Unable to resolve a checkpoint socket path within ${UNIX_SOCKET_PATH_MAX_BYTES} bytes for version "${version}"; ` +
      `set VECTOR_CHECKPOINT_SOCKET_DIR to a shorter directory`
  );
}
