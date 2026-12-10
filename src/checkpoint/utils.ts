/**
 * Shared checkpoint helpers: byte formatting, asset collection loops, and the two
 * EEXIST error predicates with intentionally different semantics (CKPT-25).
 */
import { assertNoAssetPathCollisions } from './artifacts/manifest';

/** Human-readable byte size (`B` / `KB` / `MB`, one decimal). */
export function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

/**
 * Collects asset records by adding every embedded path first, then every sidecar
 * path, in order (single loop shared by `AssetStore` and `CheckpointArtifactStore`).
 */
export async function collectAssets<T>(
  embeddedPaths: string[],
  sidecarPaths: string[],
  addEmbedded: (path: string) => Promise<T>,
  addSidecar: (path: string) => Promise<T>
): Promise<T[]> {
  assertNoAssetPathCollisions([...embeddedPaths, ...sidecarPaths]);
  const records: T[] = [];

  for (const embeddedPath of embeddedPaths) {
    records.push(await addEmbedded(embeddedPath));
  }

  for (const sidecarPath of sidecarPaths) {
    records.push(await addSidecar(sidecarPath));
  }

  return records;
}

function getErrorCode(error: unknown): string | undefined {
  if (typeof error !== 'object' || error === null || !('code' in error)) {
    return undefined;
  }
  return (error as { code?: string }).code;
}

/** True only for `EEXIST` (a file at this exact path already exists). */
export function isAlreadyExists(error: unknown): boolean {
  return getErrorCode(error) === 'EEXIST';
}

/**
 * True for `EEXIST` or `EPERM`: on Windows, renaming onto an existing file another
 * process holds open surfaces as `EPERM`, so atomic-replace writers treat both as
 * "already exists (or locked)" and retry.
 */
export function isAlreadyExistsOrLocked(error: unknown): boolean {
  const code = getErrorCode(error);
  return code === 'EEXIST' || code === 'EPERM';
}
