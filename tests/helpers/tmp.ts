import { afterAll, afterEach } from 'bun:test';
import { realpathSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { track } from '../harness/live';

/**
 * Create a uniquely named temp directory under the OS tmp root (`mkdtemp`).
 * Paths are short and unique per call, so socket paths derived from them
 * stay within the ~103-byte AF_UNIX limit regardless of the checkout path.
 * The caller removes it; prefer `tempDir` or `withTempDir`, which clean up for you.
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

export interface TempDir extends AsyncDisposable {
  /** The directory's real path (on macOS temp directories are under `/var` -> `/private/var`). */
  readonly path: string;
  /** Remove the directory. Idempotent. */
  remove(): Promise<void>;
}

/**
 * A fresh temp directory for one test, removed by `remove()` (or `await using`), and by the
 * harness safety net (`tests/harness/live.ts`) after a test that times out.
 */
export async function tempDir(prefix = 'vec-harness-tmp-'): Promise<TempDir> {
  const path = realpathSync(await makeTempDir(prefix));
  const remove = () => rm(path, { recursive: true, force: true });
  track(remove);
  return { path, remove, [Symbol.asyncDispose]: remove };
}
