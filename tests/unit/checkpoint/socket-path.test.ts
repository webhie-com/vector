import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { chmod, mkdir, mkdtemp, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { resolveCheckpointSocketPath } from '../../../src/checkpoint/socket-path';
import { makeTempDir, tempDir } from '../../helpers/tmp';

const SPAWN_ID = '1234-deadbeef';
const SOCKET_PATH_MAX_BYTES = 103;
// macOS `os.tmpdir()` (`/var/folders/.../T`, ~49 bytes) pushes override dirs past
// the 103-byte AF_UNIX limit; use `/tmp` on POSIX for tests asserting short roots.
const SHORT_TMP_ROOT = process.platform === 'win32' ? tmpdir() : '/tmp';

describe('resolveCheckpointSocketPath', () => {
  const originalSocketDir = process.env.VECTOR_CHECKPOINT_SOCKET_DIR;
  const originalXdgRuntimeDir = process.env.XDG_RUNTIME_DIR;

  beforeEach(() => {
    delete process.env.VECTOR_CHECKPOINT_SOCKET_DIR;
    delete process.env.XDG_RUNTIME_DIR;
  });

  afterEach(() => {
    if (originalSocketDir === undefined) {
      delete process.env.VECTOR_CHECKPOINT_SOCKET_DIR;
    } else {
      process.env.VECTOR_CHECKPOINT_SOCKET_DIR = originalSocketDir;
    }
    if (originalXdgRuntimeDir === undefined) {
      delete process.env.XDG_RUNTIME_DIR;
    } else {
      process.env.XDG_RUNTIME_DIR = originalXdgRuntimeDir;
    }
  });

  it('returns a path inside the version dir for a short storage dir', async () => {
    const storageDir = await makeTempDir('vec-socket-short-');
    try {
      const socketPath = resolveCheckpointSocketPath(storageDir, '1.0.0', SPAWN_ID);
      expect(socketPath).toBe(join(storageDir, '1.0.0', `run-${SPAWN_ID}.sock`));
      expect(Buffer.byteLength(socketPath, 'utf8')).toBeLessThanOrEqual(SOCKET_PATH_MAX_BYTES);
    } finally {
      await rm(storageDir, { recursive: true, force: true });
    }
  });

  it('falls back to a short path under the tmp socket root for a long storage dir', async () => {
    const longDirName = 'a'.repeat(120);
    await using tmp = await tempDir('vec-socket-long-');
    const storageDir = join(tmp.path, longDirName, longDirName);
    // The default `<storageDir>/<version>/run-<spawnId>.sock` candidate exceeds the
    // AF_UNIX limit, so the resolver must fall back to a hashed name under a short root.
    const socketPath = resolveCheckpointSocketPath(storageDir, '1.0.0', SPAWN_ID);

    expect(socketPath).not.toContain(storageDir);
    expect(Buffer.byteLength(socketPath, 'utf8')).toBeLessThanOrEqual(SOCKET_PATH_MAX_BYTES);
    expect(socketPath).toMatch(/vector-[0-9a-f]{16}-1234-deadbeef\.sock$/);
    const uid = typeof process.getuid === 'function' ? process.getuid() : undefined;
    expect(
      socketPath.startsWith(join(tmpdir().replace(/\/+$/, ''), uid === undefined ? 'vector' : `vector-${uid}`))
    ).toBe(true);
  });

  it('honours the VECTOR_CHECKPOINT_SOCKET_DIR override for the fallback root', async () => {
    const overrideRoot = await mkdtemp(join(SHORT_TMP_ROOT, 'v-sock-'));
    process.env.VECTOR_CHECKPOINT_SOCKET_DIR = overrideRoot;
    try {
      const longDirName = 'a'.repeat(120);
      const storageDir = join(overrideRoot, longDirName, longDirName, longDirName);
      const socketPath = resolveCheckpointSocketPath(storageDir, '1.0.0', SPAWN_ID);

      expect(socketPath.startsWith(join(overrideRoot, 'vector-'))).toBe(true);
      expect(Buffer.byteLength(socketPath, 'utf8')).toBeLessThanOrEqual(SOCKET_PATH_MAX_BYTES);
      expect(socketPath).toMatch(/vector-[0-9a-f]{16}-1234-deadbeef\.sock$/);
      expect(socketPath).toBe(resolveCheckpointSocketPath(storageDir, '1.0.0', SPAWN_ID));
    } finally {
      await rm(overrideRoot, { recursive: true, force: true });
    }
  });

  it('rejects Windows upfront even when the default socket path is short (VEC-79)', () => {
    const originalDescriptor = Object.getOwnPropertyDescriptor(process, 'platform');
    Object.defineProperty(process, 'platform', { value: 'win32', configurable: true });
    try {
      expect(() => resolveCheckpointSocketPath('/tmp/s', '1.0.0', SPAWN_ID)).toThrow(
        'Checkpoints are not supported on Windows yet'
      );
    } finally {
      if (originalDescriptor) {
        Object.defineProperty(process, 'platform', originalDescriptor);
      }
    }
  });

  it('rejects a symlink socket root without clobbering the target directory permissions (VEC-79)', async () => {
    const scratch = await mkdtemp(join(SHORT_TMP_ROOT, 'v-sym-'));
    const targetDir = join(scratch, 't');
    const symlinkRoot = join(scratch, 'l');
    await mkdir(targetDir, { mode: 0o755 });
    await chmod(targetDir, 0o755);
    await symlink(targetDir, symlinkRoot);

    const longDirName = 'a'.repeat(120);
    const storageDir = join(scratch, longDirName, longDirName);

    try {
      // Test both exact symlink path and trailing-slash symlink path (POSIX lstat pitfall).
      for (const override of [symlinkRoot, `${symlinkRoot}/`]) {
        process.env.VECTOR_CHECKPOINT_SOCKET_DIR = override;
        expect(() => resolveCheckpointSocketPath(storageDir, '1.0.0', SPAWN_ID)).toThrow(
          /must be a real directory, not a symlink or file/
        );
        const targetStats = await stat(targetDir);
        expect(targetStats.mode & 0o777).toBe(0o755);
      }
    } finally {
      await rm(scratch, { recursive: true, force: true });
    }
  });

  it('rejects a regular file or dangling symlink as the fallback socket root (VEC-79)', async () => {
    const scratch = await mkdtemp(join(SHORT_TMP_ROOT, 'v-fil-'));
    const regularFile = join(scratch, 'f');
    const danglingLink = join(scratch, 'd');
    await writeFile(regularFile, 'hi', 'utf-8');
    await chmod(regularFile, 0o644);
    await symlink(join(scratch, 'missing-target'), danglingLink);

    const longDirName = 'a'.repeat(120);
    const storageDir = join(scratch, longDirName, longDirName);

    try {
      process.env.VECTOR_CHECKPOINT_SOCKET_DIR = regularFile;
      expect(() => resolveCheckpointSocketPath(storageDir, '1.0.0', SPAWN_ID)).toThrow(
        /must be a real directory, not a symlink or file/
      );
      expect((await stat(regularFile)).mode & 0o777).toBe(0o644);

      process.env.VECTOR_CHECKPOINT_SOCKET_DIR = danglingLink;
      expect(() => resolveCheckpointSocketPath(storageDir, '1.0.0', SPAWN_ID)).toThrow(
        /must be a real directory, not a symlink or file/
      );
    } finally {
      await rm(scratch, { recursive: true, force: true });
    }
  });

  it('falls back to /tmp/vector-<uid> when TMPDIR is too long for a 6-digit PID (VEC-86)', () => {
    const savedTmpdir = process.env.TMPDIR;
    process.env.TMPDIR = '/var/folders/q2/p1t6rgxj5fj32g1dc7dmd49r0000gn/T/long-runner/';
    try {
      const uid = typeof process.getuid === 'function' ? process.getuid() : undefined;
      const suffix = uid === undefined ? 'vector' : `vector-${uid}`;
      const longDirName = 'a'.repeat(120);
      const storageDir = join('/tmp', longDirName, longDirName);
      const longPidSpawnId = '123456-deadbeef';

      const socketPath = resolveCheckpointSocketPath(storageDir, '1.0.0', longPidSpawnId);
      expect(Buffer.byteLength(socketPath, 'utf8')).toBeLessThanOrEqual(SOCKET_PATH_MAX_BYTES);
      expect(socketPath.startsWith(join('/tmp', suffix, 'vector-'))).toBe(true);
    } finally {
      if (savedTmpdir === undefined) {
        delete process.env.TMPDIR;
      } else {
        process.env.TMPDIR = savedTmpdir;
      }
    }
  });
});
