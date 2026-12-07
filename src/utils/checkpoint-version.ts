const CHECKPOINT_VERSION_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const RESERVED_CHECKPOINT_VERSIONS = new Set(['active.json', '_assets', '_archives']);

export function isValidCheckpointVersion(version: string): boolean {
  return (
    typeof version === 'string' &&
    CHECKPOINT_VERSION_PATTERN.test(version) &&
    !version.includes('..') &&
    !RESERVED_CHECKPOINT_VERSIONS.has(version.toLowerCase())
  );
}
