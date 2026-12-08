// Preload for `bun test` (see bunfig.toml): keep library logs out of a green run.
// Tests that assert logging set `VECTOR_LOG_LEVEL` themselves or use a capturing sink.
import { afterEach, beforeEach } from 'bun:test';
import * as fc from 'fast-check';
import type { HarnessHooks } from './harness/live';

process.env.VECTOR_LOG_LEVEL ??= 'silent';

// Property suites (fast-check) use a fixed seed, so every PR and local run checks the same
// inputs. The nightly workflow (.github/workflows/property-nightly.yml) sets FC_SEED=random to
// explore new ones. A failing property prints its seed: rerun it with FC_SEED=<seed>. Suites read
// FC_NUM_RUNS themselves (default 100).
const FIXED_FC_SEED = 1_142_026;
const seedOption = process.env.FC_SEED?.trim();
const fcSeed =
  seedOption === 'random' ? Math.floor(Math.random() * 2 ** 31) : seedOption ? Number(seedOption) : FIXED_FC_SEED;
if (!Number.isSafeInteger(fcSeed)) {
  throw new Error(`FC_SEED must be an integer or "random", got "${seedOption}"`);
}
if (seedOption === 'random') console.error(`[fast-check] FC_SEED=random: using seed ${fcSeed}`);
fc.configureGlobal({ seed: fcSeed });

// tests/harness safety net (see tests/harness/live.ts): stop apps and CLI processes a test left
// running, e.g. because it timed out. The harness publishes its hooks on globalThis when it loads,
// so this preload stays free of harness imports (the type import is erased) and does nothing for
// tests that don't use it.
const harnessHooks = () =>
  (globalThis as Record<symbol, HarnessHooks | undefined>)[Symbol.for('vector-framework.tests.harness')];

beforeEach(() => {
  harnessHooks()?.testStarted();
});
afterEach(async () => {
  await harnessHooks()?.testFinished();
});
