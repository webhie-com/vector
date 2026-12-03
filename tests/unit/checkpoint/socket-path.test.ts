import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { resolveCheckpointSocketPath } from '../../../src/checkpoint/socket-path';
import { makeTempDir } from '../.././helpers/tmp';

const SPAWN_ID = '1234-deadbeef';
const SOCKET_PATH_MAX_BYTES = 103;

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
    const storageDir = join(await makeTempDir('vec-socket-long-'), longDirName, longDirName);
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
    const overrideRoot = await mkdtemp(join(tmpdir(), 'vec-socket-override-'));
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
});
