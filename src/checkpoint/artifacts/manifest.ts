import { basename, extname, isAbsolute, relative } from 'node:path';
import type { CheckpointAssetRecord } from '../types';

export const SHA256_HEX_PATTERN = /^[0-9a-f]{64}$/;

const UNSAFE_SEGMENT_PATTERN = /[^a-zA-Z0-9._/-]/g;
const SAFE_CACHE_EXTENSION_PATTERN = /^\.[A-Za-z0-9._-]+$/;
const WINDOWS_DRIVE_ABS_PATTERN = /^[a-zA-Z]:[\\/]/;
const WINDOWS_UNC_BACKSLASH_PATTERN = /^\\\\[^\\/]+\\[^\\/]+(?:\\|$)/;
const WINDOWS_UNC_SLASH_PATTERN = /^\/\/[^/]+\/[^/]+(?:\/|$)/;
const ONLY_DOTS_PATTERN = /^\.+$/;

function normalizeSlashes(value: string): string {
  return value.replace(/\\/g, '/');
}

function isUncPath(input: string): boolean {
  return WINDOWS_UNC_BACKSLASH_PATTERN.test(input) || WINDOWS_UNC_SLASH_PATTERN.test(input);
}

export function isValidSha256Hex(value: unknown): value is string {
  return typeof value === 'string' && SHA256_HEX_PATTERN.test(value);
}

export function isAbsolutePathPortable(input: string): boolean {
  const trimmed = input.trim();
  const normalized = normalizeSlashes(trimmed);
  return isAbsolute(normalized) || WINDOWS_DRIVE_ABS_PATTERN.test(normalized) || isUncPath(trimmed);
}

function toPortableRelativePath(input: string): string {
  const trimmed = input.trim();
  const normalized = normalizeSlashes(trimmed);
  if (WINDOWS_DRIVE_ABS_PATTERN.test(normalized)) {
    return normalized.replace(/^[a-zA-Z]:/, '').replace(/^\/+/, '');
  }

  if (isUncPath(trimmed) || WINDOWS_UNC_SLASH_PATTERN.test(normalized)) {
    return normalized.replace(/^\/\/[^/]+\/[^/]+/, '').replace(/^\/+/, '');
  }

  return normalizeSlashes(relative(process.cwd(), normalized));
}

export function normalizeLogicalPath(input: string): string {
  const trimmedInput = input.trim();
  const normalizedInput = normalizeSlashes(trimmedInput);
  const rel = isAbsolutePathPortable(trimmedInput) ? toPortableRelativePath(trimmedInput) : normalizedInput;

  const cleaned = rel
    .split('/')
    .filter((segment) => segment.length > 0 && segment !== '.' && segment !== '..')
    .join('/');

  const sanitized = cleaned.replace(UNSAFE_SEGMENT_PATTERN, '_').replace(/^\/+/, '');
  if (sanitized.length > 0) {
    return sanitized;
  }

  const fallback = basename(normalizedInput).replace(UNSAFE_SEGMENT_PATTERN, '_');
  if (fallback.length === 0 || ONLY_DOTS_PATTERN.test(fallback)) {
    return 'external/asset.bin';
  }
  return `external/${fallback}`;
}

/**
 * Rejects an asset input list when two entries normalize to the same `logicalPath`
 * (CKPT-10), throwing an error that names both conflicting input paths and the
 * normalized target path.
 */
export function assertNoAssetPathCollisions(assetPaths: readonly string[]): void {
  const seen = new Map<string, string>();
  for (const inputPath of assetPaths) {
    const logicalPath = normalizeLogicalPath(inputPath);
    const existing = seen.get(logicalPath);
    if (existing !== undefined) {
      throw new Error(
        `Checkpoint asset logical path collision: "${existing}" and "${inputPath}" both normalize to "${logicalPath}"`
      );
    }
    seen.set(logicalPath, inputPath);
  }
}

export function resolveSafeCacheExtension(logicalPath: string): string {
  const normalized = normalizeLogicalPath(logicalPath);
  const ext = extname(normalized);
  if (ext.length > 0 && SAFE_CACHE_EXTENSION_PATTERN.test(ext) && !ext.includes('..')) {
    return ext;
  }
  return '.bin';
}

export function normalizeRelativePath(input: string): string {
  return normalizeSlashes(input).replace(/^\/+/, '');
}

export function computeAssetFingerprint(assets: CheckpointAssetRecord[]): string {
  const stable = assets
    .map((asset) => ({
      type: asset.type,
      logicalPath: asset.logicalPath,
      contentHash: asset.contentHash ?? asset.hash,
      blobHash: asset.blobHash ?? '',
      blobPath: asset.blobPath ?? asset.storedPath,
      codec: asset.codec ?? 'none',
      size: asset.contentSize ?? asset.size,
    }))
    .sort((a, b) =>
      `${a.type}:${a.logicalPath}:${a.contentHash}:${a.blobHash}`.localeCompare(
        `${b.type}:${b.logicalPath}:${b.contentHash}:${b.blobHash}`
      )
    );

  return JSON.stringify(stable);
}
