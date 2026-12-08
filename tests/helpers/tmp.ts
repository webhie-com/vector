import { afterAll, afterEach } from 'bun:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

/**
 * Create a uniquely named temp directory under the OS tmp root (`mkdtemp`).
 * Paths are short and unique per call, so socket paths derived from them
 * stay within the ~103-byte AF_UNIX limit regardless of the checkout path.
 */
export async function makeTempDir(prefix = 'vec-'): Promise<string> {
  return mkdtemp(join(tmpdir(), prefix));
}

export interface WithTempDirOptions {
  /** `'each'` removes the directory after every test; `'all'` after the file. */
  scope?: 'each' | 'all';
}

/**
 * `makeTempDir()` plus automatic cleanup registered in `afterEach`/`afterAll`.
 * Safe when the directory was already removed by a per-test cleanup (`force: true`).
 */
export function withTempDir(prefix = 'vec-', { scope = 'all' }: WithTempDirOptions = {}): Promise<string> {
  const dir = makeTempDir(prefix);
  // Return the removal so the hook waits for it: an un-awaited `rm` in the last test file can
  // still be running when `bun test` exits, leaving the directory behind.
  const cleanup = () => dir.then((path) => rm(path, { recursive: true, force: true }));
  if (scope === 'each') {
    afterEach(cleanup);
  } else {
    afterAll(cleanup);
  }
  return dir;
}
