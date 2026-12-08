// Unit tests for the VEC-102 options of `installGracefulShutdownHandlers` (src/cli/graceful-shutdown.ts):
// the deadline comes from the started app's `shutdownTimeoutMs`, and a `vector dev` child can ignore
// a repeated signal. The VEC-32 basics (exit codes, timeout, second signal) are covered in
// tests/integration/server/graceful-shutdown.test.ts; the behaviour end to end in
// tests/e2e/graceful-shutdown.e2e.test.ts.
import { describe, expect, it } from 'bun:test';
import { DEFAULT_SHUTDOWN_TIMEOUT_MS, installGracefulShutdownHandlers } from '../../../src/cli/graceful-shutdown';

type SignalEvent = 'SIGINT' | 'SIGTERM';

function createSignalBus() {
  const listeners: Record<SignalEvent, Array<() => void>> = { SIGINT: [], SIGTERM: [] };
  return {
    on(event: SignalEvent, listener: () => void) {
      listeners[event].push(listener);
    },
    off(event: SignalEvent, listener: () => void) {
      listeners[event] = listeners[event].filter((item) => item !== listener);
    },
    emit(event: SignalEvent) {
      for (const listener of listeners[event]) {
        listener();
      }
    },
  };
}

/** Records the delays of the timers the handlers create, without letting them fire. */
function createTimerSpy() {
  const created: number[] = [];
  return {
    created,
    setTimeoutImpl: (_handler: () => void, ms: number) => {
      created.push(ms);
      return setTimeout(() => {}, 0);
    },
    clearTimeoutImpl: (timer: ReturnType<typeof setTimeout>) => clearTimeout(timer),
  };
}

const tick = () => new Promise((resolve) => setImmediate(resolve));

/** A shutdown that runs until the test calls `finish()`. */
function pendingShutdown() {
  let finish: () => void = () => {};
  const shutdown = () =>
    new Promise<void>((resolve) => {
      finish = resolve;
    });
  return { shutdown, finish: () => finish() };
}

describe('installGracefulShutdownHandlers (VEC-102)', () => {
  it("takes the deadline from the target's timeoutMs, then the timeoutMs option, then 10 s", async () => {
    const cases = [
      { target: 1234, option: 5000, expected: 1234 },
      { target: undefined, option: 5000, expected: 5000 },
      { target: undefined, option: undefined, expected: DEFAULT_SHUTDOWN_TIMEOUT_MS },
    ];
    expect(DEFAULT_SHUTDOWN_TIMEOUT_MS).toBe(10_000);

    for (const { target, option, expected } of cases) {
      const bus = createSignalBus();
      const timers = createTimerSpy();
      installGracefulShutdownHandlers({
        getTarget: () => ({ timeoutMs: target, shutdown: async () => {} }),
        timeoutMs: option,
        on: bus.on,
        off: bus.off,
        exit: () => {},
        setTimeoutImpl: timers.setTimeoutImpl,
        clearTimeoutImpl: timers.clearTimeoutImpl,
      });

      bus.emit('SIGTERM');
      await tick();

      expect(timers.created).toEqual([expected]);
    }
  });

  it('with repeatSignalForcesExit: false, a repeated signal does not cut the shutdown short', async () => {
    const bus = createSignalBus();
    const exitCodes: number[] = [];
    const pending = pendingShutdown();

    installGracefulShutdownHandlers({
      getTarget: () => ({ shutdown: pending.shutdown }),
      repeatSignalForcesExit: false,
      on: bus.on,
      off: bus.off,
      exit: (code) => {
        exitCodes.push(code);
      },
    });

    bus.emit('SIGINT');
    await tick();
    bus.emit('SIGINT');
    bus.emit('SIGTERM');
    await tick();
    expect(exitCodes).toEqual([]);

    pending.finish();
    await tick();
    expect(exitCodes).toEqual([130]);
  });

  it('by default, a repeated signal exits at once with 128 + N of the repeat', async () => {
    const bus = createSignalBus();
    const exitCodes: number[] = [];
    const pending = pendingShutdown();

    installGracefulShutdownHandlers({
      getTarget: () => ({ shutdown: pending.shutdown }),
      on: bus.on,
      off: bus.off,
      exit: (code) => {
        exitCodes.push(code);
      },
    });

    bus.emit('SIGINT');
    await tick();
    bus.emit('SIGTERM');

    expect(exitCodes).toEqual([143]);
  });
});
