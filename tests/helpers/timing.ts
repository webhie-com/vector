import { expect, test } from 'bun:test';

/**
 * Wall-clock checks in unit, property and integration tests (VEC-131).
 *
 * - No absolute budget below a millisecond: a per-operation budget is a regression guard in
 *   `bench/` (for example `bun run bench:graphql`), which runs on a quiet machine.
 * - A performance check in a test is either a generous ceiling, far above what a loaded machine
 *   takes and below the pathological case it guards against (an exponential walk, a ReDoS), or a
 *   comparison between measurements taken together in the same test.
 * - Mutation runs set `VECTOR_MUTATION_RUN=1`. They run many suites at once on a busy machine and
 *   are about behaviour, so these checks are skipped there.
 */
export const timingChecksEnabled = !process.env.VECTOR_MUTATION_RUN;

/** A `test` whose point is a timing comparison: skipped under `VECTOR_MUTATION_RUN`. */
export const timingTest = test.skipIf(!timingChecksEnabled);

/**
 * `expect(elapsedMs).toBeGreaterThanOrEqual(floorMs)`: something documented to take at least this
 * long (a TTL, a timeout) did not happen early. Load only makes a floor easier to meet, so unlike a
 * ceiling it also runs under `VECTOR_MUTATION_RUN`, where it catches a unit slip such as a TTL in
 * seconds read as milliseconds.
 */
export function expectElapsedAtLeast(elapsedMs: number, floorMs: number): void {
  expect(elapsedMs).toBeGreaterThanOrEqual(floorMs);
}

/** `expect(elapsedMs).toBeLessThan(ceilingMs)`, skipped under `VECTOR_MUTATION_RUN`. */
export function expectElapsedBelow(elapsedMs: number, ceilingMs: number): void {
  if (ceilingMs < 1) {
    throw new Error(`expectElapsedBelow: a ${ceilingMs} ms ceiling is a micro-budget; put it in bench/ instead`);
  }
  if (timingChecksEnabled) {
    expect(elapsedMs).toBeLessThan(ceilingMs);
  }
}
