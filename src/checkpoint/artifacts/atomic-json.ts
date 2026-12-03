import { randomBytes } from 'node:crypto';
import { promises as fs } from 'node:fs';
import { basename, dirname, join } from 'node:path';

/**
 * Serialize `value` as pretty JSON into a temp file in the SAME directory as
 * `path`, then `rename` over it (CKPT-17/CKPT-23): readers either see the old
 * or the new complete file, never a truncated/partial write, and failed writes
 * leave only a dot-prefixed `.tmp-<nonce>` temp file behind in the target dir.
 */
export async function writeJsonAtomic(path: string, value: unknown): Promise<void> {
  const dir = dirname(path);
  const tempPath = join(dir, `.${basename(path)}.tmp-${randomBytes(6).toString('hex')}`);
  await fs.writeFile(tempPath, JSON.stringify(value, null, 2), 'utf-8');
  await fs.rename(tempPath, path);
}
