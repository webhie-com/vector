// Safety net for apps and CLI processes that a test started and never stopped, for example because
// the test timed out: Bun abandons a timed-out test body, so its `await using` and `finally` never
// run. tests/setup.ts (the `bun test` preload) calls these hooks around every test through
// `globalThis`, so the preload never imports the harness.
//
// Only resources started while a test (or its `beforeEach`) runs are tracked; one started in
// `beforeAll` belongs to the file, which stops it in `afterAll`. This assumes the tests of a file run
// one at a time, as they do unless a test opts into `test.concurrent`.

export interface HarnessHooks {
  testStarted(): void;
  testFinished(): Promise<void>;
}

let inTest = false;
const leftovers = new Set<() => Promise<unknown>>();

/** Call `stop` once the current test has finished (it must be idempotent: the test may stop first). */
export function track(stop: () => Promise<unknown>): void {
  if (inTest) {
    leftovers.add(stop);
  }
}

const hooks: HarnessHooks = {
  testStarted() {
    inTest = true;
  },
  async testFinished() {
    inTest = false;
    const pending = [...leftovers];
    leftovers.clear();
    await Promise.allSettled(pending.map((stop) => stop()));
  },
};

(globalThis as Record<symbol, unknown>)[Symbol.for('vector-framework.tests.harness')] = hooks;
