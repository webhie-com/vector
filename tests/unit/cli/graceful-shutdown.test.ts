// Unit tests for `installGracefulShutdownHandlers` (src/cli/graceful-shutdown.ts) with injected signal,
// exit and timer fakes: the VEC-32 basics (exit codes, the timeout, a second signal, disposal) and the
// VEC-102 options (the deadline comes from the started app's `shutdownTimeoutMs`, and a `vector dev`
// child can ignore a repeated signal). The behaviour end to end is in
// tests/e2e/graceful-shutdown.e2e.test.ts.
import { describe, expect, it } from 'bun:test';
import { DEFAULT_SHUTDOWN_TIMEOUT_MS, installGracefulShutdownHandlers } from '../../../src/cli/graceful-shutdown';
import { waitFor } from '../../helpers/wait';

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

/** Records the delays of the timers the handlers create and the timers they clear; timers still fire. */
function createRecordingTimers() {
  const created: number[] = [];
  const cleared: ReturnType<typeof setTimeout>[] = [];
  return {
    created,
    cleared,
    setTimeoutImpl: (handler: () => void, ms: number) => {
      created.push(ms);
      return setTimeout(handler, ms);
    },
    clearTimeoutImpl: (timer: ReturnType<typeof setTimeout>) => {
      cleared.push(timer);
      clearTimeout(timer);
    },
  };
}

// setImmediate keeps the tick free of setTimeout, so timer spies stay exact.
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

describe('installGracefulShutdownHandlers (VEC-32)', () => {
  it('exits with 143 after a SIGTERM-initiated shutdown completes', async () => {
    const bus = createSignalBus();
    let shutdownCalled = false;
    const exitCodes: number[] = [];

    installGracefulShutdownHandlers({
      getTarget: () => ({
        shutdown: async () => {
          shutdownCalled = true;
        },
      }),
      on: bus.on,
      off: bus.off,
      exit: (code) => {
        exitCodes.push(code);
      },
    });

    bus.emit('SIGTERM');
    await tick();

    expect(shutdownCalled).toBe(true);
    expect(exitCodes).toEqual([143]);
  });

  it('exits with 130 after a SIGINT-initiated shutdown completes', async () => {
    const bus = createSignalBus();
    const exitCodes: number[] = [];

    installGracefulShutdownHandlers({
      getTarget: () => ({
        shutdown: async () => {},
      }),
      on: bus.on,
      off: bus.off,
      exit: (code) => {
        exitCodes.push(code);
      },
    });

    bus.emit('SIGINT');
    await tick();

    expect(exitCodes).toEqual([130]);
  });

  it('falls back to stop when shutdown is not available', async () => {
    const bus = createSignalBus();
    let stopCalled = false;
    const exitCodes: number[] = [];

    installGracefulShutdownHandlers({
      getTarget: () => ({
        stop: () => {
          stopCalled = true;
        },
      }),
      on: bus.on,
      off: bus.off,
      exit: (code) => {
        exitCodes.push(code);
      },
    });

    bus.emit('SIGINT');
    await tick();

    expect(stopCalled).toBe(true);
    expect(exitCodes).toEqual([130]);
  });

  it('exits with code 1 when shutdown throws', async () => {
    const bus = createSignalBus();
    const exitCodes: number[] = [];
    const logs: string[] = [];

    installGracefulShutdownHandlers({
      getTarget: () => ({
        shutdown: async () => {
          throw new Error('boom');
        },
      }),
      on: bus.on,
      off: bus.off,
      exit: (code) => {
        exitCodes.push(code);
      },
      logError: (...args) => {
        logs.push(args.map(String).join(' '));
      },
    });

    bus.emit('SIGTERM');
    await tick();

    expect(exitCodes).toEqual([1]);
    expect(logs.length).toBeGreaterThan(0);
  });

  it('exits immediately with 128+N when a second signal arrives while shutting down', async () => {
    const bus = createSignalBus();
    let shutdownCalls = 0;
    const exitCodes: number[] = [];

    installGracefulShutdownHandlers({
      getTarget: () => ({
        shutdown: () => {
          shutdownCalls += 1;
          return new Promise<void>(() => {});
        },
      }),
      on: bus.on,
      off: bus.off,
      exit: (code) => {
        exitCodes.push(code);
      },
    });

    bus.emit('SIGINT');
    await tick();
    bus.emit('SIGINT');
    await tick();

    expect(shutdownCalls).toBe(1);
    expect(exitCodes).toEqual([130]);
  });

  it('exits with 130 when the second signal is SIGINT after SIGTERM', async () => {
    const bus = createSignalBus();
    const exitCodes: number[] = [];

    installGracefulShutdownHandlers({
      getTarget: () => ({
        shutdown: () => new Promise<void>(() => {}),
      }),
      on: bus.on,
      off: bus.off,
      exit: (code) => {
        exitCodes.push(code);
      },
    });

    bus.emit('SIGTERM');
    await tick();
    bus.emit('SIGINT');

    expect(exitCodes).toEqual([130]);
  });

  it('logs and exits with 1 when shutdown hangs past timeoutMs', async () => {
    const bus = createSignalBus();
    const exitCodes: number[] = [];
    const logs: string[] = [];

    installGracefulShutdownHandlers({
      getTarget: () => ({
        shutdown: () => new Promise<void>(() => {}),
      }),
      timeoutMs: 10,
      on: bus.on,
      off: bus.off,
      exit: (code) => {
        exitCodes.push(code);
      },
      logError: (...args) => {
        logs.push(args.map(String).join(' '));
      },
    });

    bus.emit('SIGTERM');
    await waitFor(() => exitCodes.length > 0, { timeoutMs: 2000 });

    expect(exitCodes).toEqual([1]);
    expect(logs.join(' ')).toContain('forcing exit');
  });

  it('clears the shutdown timeout timer when shutdown finishes in time', async () => {
    const bus = createSignalBus();
    const timers = createRecordingTimers();
    const exitCodes: number[] = [];

    installGracefulShutdownHandlers({
      getTarget: () => ({
        shutdown: async () => {},
      }),
      timeoutMs: 5000,
      on: bus.on,
      off: bus.off,
      exit: (code) => {
        exitCodes.push(code);
      },
      setTimeoutImpl: timers.setTimeoutImpl,
      clearTimeoutImpl: timers.clearTimeoutImpl,
    });

    bus.emit('SIGTERM');
    await tick();

    expect(exitCodes).toEqual([143]);
    expect(timers.created).toEqual([5000]);
    expect(timers.cleared).toHaveLength(1);
  });

  it('returned disposer removes both signal listeners', async () => {
    expect.hasAssertions();
    const registered = new Map<string, Array<() => void>>();
    const on = (event: string, listener: () => void) => {
      registered.set(event, [...(registered.get(event) ?? []), listener]);
    };
    const off = (event: string, listener: () => void) => {
      registered.set(
        event,
        (registered.get(event) ?? []).filter((l) => l !== listener)
      );
    };
    let exits: number[] = [];

    const dispose = installGracefulShutdownHandlers({
      getTarget: () => ({ stop: () => undefined }),
      on,
      off,
      exit: (code) => {
        exits.push(code);
      },
    });

    expect(registered.get('SIGINT')).toHaveLength(1);
    expect(registered.get('SIGTERM')).toHaveLength(1);

    dispose();

    expect(registered.get('SIGINT')).toHaveLength(0);
    expect(registered.get('SIGTERM')).toHaveLength(0);

    // Signals after disposal no longer trigger shutdown.
    exits = [];
    (registered.get('SIGINT') ?? []).forEach((l) => l());
    expect(exits).toEqual([]);
  });
});
