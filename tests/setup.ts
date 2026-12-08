// Preload for `bun test` (see bunfig.toml): keep library logs out of a green run.
// Tests that assert logging set `VECTOR_LOG_LEVEL` themselves or use a capturing sink.
import { afterEach, beforeEach } from 'bun:test';
import type { HarnessHooks } from './harness/live';

process.env.VECTOR_LOG_LEVEL ??= 'silent';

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
