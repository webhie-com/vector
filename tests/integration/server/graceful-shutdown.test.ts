import { describe, expect, it } from 'bun:test';
import { installGracefulShutdownHandlers } from '../../../src/cli/graceful-shutdown';
import { waitFor } from '../.././helpers/wait';

type SignalEvent = 'SIGINT' | 'SIGTERM';

function createSignalBus() {
  const listeners: Record<SignalEvent, Array<() => void>> = {
    SIGINT: [],
    SIGTERM: [],
  };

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

function createTimerSpy() {
  const created: number[] = [];
  const cleared: ReturnType<typeof setTimeout>[] = [];

  return {
    setTimeoutImpl: (handler: () => void, ms: number) => {
      created.push(ms);
      return setTimeout(handler, ms);
    },
    clearTimeoutImpl: (timer: ReturnType<typeof setTimeout>) => {
      cleared.push(timer);
      clearTimeout(timer);
    },
    created,
    cleared,
  };
}

// setImmediate keeps the tick free of setTimeout, so timer spies stay exact.
const tick = () => new Promise((resolve) => setImmediate(resolve));

describe('graceful shutdown handlers', () => {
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
    const timers = createTimerSpy();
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
});
