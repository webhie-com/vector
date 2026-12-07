import { isValidCheckpointVersion } from '../utils/checkpoint-version';

const CHECKPOINT_ENTRYPOINT_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

export { isValidCheckpointVersion };

export function assertValidCheckpointVersion(version: string): void {
  if (!isValidCheckpointVersion(version)) {
    throw new Error(
      `Invalid checkpoint version ${JSON.stringify(version)}: use 1-64 characters [A-Za-z0-9._-], starting with a letter or digit, without "..", and not a reserved name (active.json)`
    );
  }
}

export function isSafeCheckpointEntrypoint(entrypoint: string): boolean {
  return typeof entrypoint === 'string' && CHECKPOINT_ENTRYPOINT_PATTERN.test(entrypoint) && !entrypoint.includes('..');
}
