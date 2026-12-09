import { afterEach, describe, expect, it, jest } from 'bun:test';
import {
  DEV_CHILD_PORT_ENV,
  DEV_CHILD_PORT_MESSAGE,
  runDevSupervisor,
  type SupervisorChild,
  type SupervisorDeps,
} from '../../../src/cli/dev-supervisor';
import { type LogSink, setLogSink } from '../../../src/utils/logger';

interface FakeWatcher {
  on: (event: string, listener: (arg: unknown) => void) => FakeWatcher;
  close: () => void;
  closed: boolean;
  listeners: Map<string, Array<(arg: unknown) => void>>;
  emit: (event: string, arg?: unknown) => void;
}

interface FakeChild extends SupervisorChild {
  signals: Array<NodeJS.Signals | number>;
  resolveExit: (code: number) => void;
}

function createFakeWatcher(): FakeWatcher {
  const listeners = new Map<string, Array<(arg: unknown) => void>>();
  const watcher: FakeWatcher = {
    listeners,
    closed: false,
    on: (event, listener) => {
      const existing = listeners.get(event) ?? [];
      existing.push(listener);
      listeners.set(event, existing);
      return watcher;
    },
    close: () => {
      watcher.closed = true;
    },
    emit: (event, arg) => {
      for (const listener of listeners.get(event) ?? []) {
        listener(arg);
      }
    },
  };
  return watcher;
}

function createFakeChild(pid: number): FakeChild {
  let resolveExit: (code: number) => void = () => {};
  const exited = new Promise<number>((resolve) => {
    resolveExit = resolve;
  });
  const child: FakeChild = {
    pid,
    signals: [],
    exited,
    kill: (signal) => {
      child.signals.push(signal ?? 'SIGTERM');
      return true;
    },
    resolveExit,
  };
  return child;
}

async function pollUntil(condition: () => boolean, deadlineMs = 2000): Promise<void> {
  const start = Date.now();
  while (!condition()) {
    if (Date.now() - start > deadlineMs) {
      throw new Error('pollUntil: deadline exceeded');
    }
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

function createDeps(overrides: Partial<SupervisorDeps> = {}): {
  deps: SupervisorDeps;
  watchers: FakeWatcher[];
  children: FakeChild[];
  logLines: string[];
  exitCode: { value: number | null };
} {
  const watchers: FakeWatcher[] = [];
  const children: FakeChild[] = [];
  const logLines: string[] = [];
  const exitCode = { value: null as number | null };
  process.env.VECTOR_LOG_LEVEL = 'debug';

  const sink: LogSink = {
    debug: (message) => logLines.push(`debug:${message}`),
    info: (message) => logLines.push(`info:${message}`),
    warn: (message) => logLines.push(`warn:${message}`),
    error: (message) => logLines.push(`error:${message}`),
  };
  setLogSink(sink);

  const deps: SupervisorDeps = {
    spawn: (_command, _options) => {
      const child = createFakeChild(1000 + children.length);
      children.push(child);
      return child;
    },
    watch: ((_path: string, _options: unknown, listener: (eventType: string, filename: string | null) => void) => {
      const watcher = createFakeWatcher();
      watcher.listeners.set('change', [listener as (arg: unknown) => void]);
      watchers.push(watcher);
      return watcher as unknown as ReturnType<SupervisorDeps['watch']>;
    }) as SupervisorDeps['watch'],
    execPath: process.execPath,
    scriptPath: '/tmp/vector-cli.ts',
    args: ['dev'],
    cwd: process.cwd(),
    onSignal: () => {},
    offSignal: () => {},
    exit: (code) => {
      exitCode.value = code;
    },
    debounceMs: 20,
    childExitTimeoutMs: 40,
    ...overrides,
  };

  return { deps, watchers, children, logLines, exitCode };
}

function triggerChange(watchers: FakeWatcher[]): void {
  for (const watcher of watchers) {
    for (const listener of watcher.listeners.get('change') ?? []) {
      (listener as (eventType: string, filename: string | null) => void)('change', 'routes/index.ts');
    }
  }
}

describe('dev supervisor', () => {
  afterEach(() => {
    setLogSink(null);
  });

  it('starts a child immediately and attaches an error listener to every watcher', async () => {
    const { deps, watchers, children, logLines } = createDeps();

    await runDevSupervisor(deps);

    expect(children).toHaveLength(1);
    expect(watchers.length).toBeGreaterThan(0);
    for (const watcher of watchers) {
      expect(watcher.listeners.has('error')).toBe(true);
    }
    expect(logLines.some((line) => line.includes('dev child started'))).toBe(true);
  });

  it('logs a watcher error once, closes only that watcher and keeps watching others', async () => {
    const { deps, watchers, logLines } = createDeps();

    await runDevSupervisor(deps);

    expect(watchers.length).toBeGreaterThanOrEqual(2);
    watchers[0]!.emit('error', new Error('ENOSPC: System limit for number of file watchers reached'));
    watchers[0]!.emit('error', new Error('ENOSPC again'));

    const errorLines = logLines.filter((line) => line.startsWith('error:'));
    expect(errorLines).toHaveLength(1);
    expect(errorLines[0]).toContain('ENOSPC');
    expect(watchers[0]!.closed).toBe(true);
    expect(watchers[1]!.closed).toBe(false);
  });

  it('forwards the signal to the child, waits for exit and exits with the child code', async () => {
    const signalListeners = new Map<string, Array<() => void>>();
    const { deps, watchers, children, exitCode } = createDeps({
      onSignal: (event, listener) => {
        signalListeners.set(event, [...(signalListeners.get(event) ?? []), listener]);
      },
      offSignal: (event, listener) => {
        signalListeners.set(
          event,
          (signalListeners.get(event) ?? []).filter((l) => l !== listener)
        );
      },
    });

    await runDevSupervisor(deps);
    expect(children[0]).toBeDefined();
    const child = children[0]!;

    expect(signalListeners.get('SIGINT')![0]).toBeDefined();
    signalListeners.get('SIGINT')![0]!();

    await pollUntil(() => child.signals.includes('SIGINT'));
    expect(watchers.every((watcher) => watcher.closed)).toBe(true);
    expect(exitCode.value).toBeNull();

    child.resolveExit(0);
    await pollUntil(() => exitCode.value === 0);
  });

  it('kills a SIGTERM-ignoring child after the timeout and spawns a fresh child on reload', async () => {
    const { deps, watchers, children, logLines } = createDeps();

    await runDevSupervisor(deps);
    expect(children[0]).toBeDefined();
    const first = children[0]!;

    triggerChange(watchers);

    await pollUntil(() => first.signals.includes('SIGTERM'));

    // Child never resolves `exited`, so the supervisor must SIGKILL it.
    await pollUntil(() => first.signals.includes(9));
    expect(logLines.some((line) => line.startsWith('warn:') && line.includes('SIGKILL'))).toBe(true);

    first.resolveExit(137);

    await pollUntil(() => children.length === 2);
    expect(children[1]).toBeDefined();
    expect(children[1]!.pid).not.toBe(first.pid);
  });

  it('does not respawn on child self-exit; waits for the next change', async () => {
    const { deps, watchers, children, logLines } = createDeps();

    await runDevSupervisor(deps);
    expect(children[0]).toBeDefined();
    const first = children[0]!;

    first.resolveExit(1);

    await pollUntil(() => logLines.some((line) => line.includes('exited with code 1')));
    expect(children).toHaveLength(1);

    triggerChange(watchers);

    await pollUntil(() => children.length === 2);
  });

  // A child that exits on its own (e.g. a config that fails to load, VEC-90) must not be restarted
  // on a timer: restarting would print the same error again and again until a file changes.
  it('starts no new child after a self-exit, however long it waits without a file change', async () => {
    jest.useFakeTimers();
    try {
      const { deps, children } = createDeps();

      await runDevSupervisor(deps);
      expect(children).toHaveLength(1);
      const first = children[0]!;

      first.resolveExit(1);
      // The supervisor's exit handler runs first; anything it schedules is a fake timer.
      await first.exited;
      jest.advanceTimersByTime(10_000);
      await Promise.resolve();

      expect(children).toHaveLength(1);
    } finally {
      jest.useRealTimers();
    }
  });

  it('coalesces changes during a restart into a single follow-up reload', async () => {
    const { deps, watchers, children } = createDeps();

    await runDevSupervisor(deps);
    expect(children[0]).toBeDefined();
    const first = children[0]!;

    triggerChange(watchers);
    await pollUntil(() => first.signals.includes('SIGTERM'));

    triggerChange(watchers);
    triggerChange(watchers);

    first.resolveExit(0);

    await pollUntil(() => children.length === 2);
    expect(children[1]).toBeDefined();
    const second = children[1]!;

    // The two queued changes must result in exactly ONE additional restart.
    await pollUntil(() => second.signals.includes('SIGTERM'));
    await pollUntil(() => children.length === 3);
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(children).toHaveLength(3);
  });

  it('SIGKILLs an abandoned live child on shutdown when its exit was never reported', async () => {
    const signalListeners = new Map<string, Array<() => void>>();
    const { deps, watchers, children, exitCode } = createDeps({
      onSignal: (event, listener) => {
        signalListeners.set(event, [...(signalListeners.get(event) ?? []), listener]);
      },
      offSignal: (event, listener) => {
        signalListeners.set(
          event,
          (signalListeners.get(event) ?? []).filter((l) => l !== listener)
        );
      },
    });

    await runDevSupervisor(deps);
    expect(children[0]).toBeDefined();
    const first = children[0]!;

    // First child ignores SIGTERM and SIGKILL: the restart gives up and a
    // second child is spawned while the first is still "live".
    triggerChange(watchers);
    await pollUntil(() => first.signals.includes(9));
    await pollUntil(() => children.length === 2);
    expect(children[1]).toBeDefined();
    const second = children[1]!;

    expect(signalListeners.get('SIGINT')![0]).toBeDefined();
    signalListeners.get('SIGINT')![0]!();
    await pollUntil(() => second.signals.includes('SIGINT'));
    second.resolveExit(0);
    await pollUntil(() => exitCode.value === 0);

    // The abandoned child must be swept (SIGKILL again) before the
    // supervisor exits, so no dev child outlives it.
    expect(first.signals.filter((signal) => signal === 9)).toHaveLength(2);
  });

  // VEC-102: the child enforces its own shutdownTimeoutMs, which may be longer than childExitTimeoutMs.
  it('on a shutdown signal, waits for the child past childExitTimeoutMs and exits with its code', async () => {
    jest.useFakeTimers();
    try {
      const signalListeners = new Map<string, Array<() => void>>();
      const { deps, children, exitCode } = createDeps({
        onSignal: (event, listener) => {
          signalListeners.set(event, [...(signalListeners.get(event) ?? []), listener]);
        },
      });

      await runDevSupervisor(deps);
      const child = children[0]!;

      signalListeners.get('SIGTERM')![0]!();
      expect(child.signals).toEqual(['SIGTERM']);
      jest.advanceTimersByTime(60_000);
      await Promise.resolve();

      // Not SIGKILLed after childExitTimeoutMs (40 ms here): the child's own timeout decides.
      expect(child.signals).toEqual(['SIGTERM']);
      expect(exitCode.value).toBeNull();

      child.resolveExit(1);
      await child.exited;
      await Promise.resolve();
      expect(exitCode.value).toBe(1);
    } finally {
      jest.useRealTimers();
    }
  });

  it('exits 1 on a shutdown signal when the child exit promise rejects', async () => {
    const signalListeners = new Map<string, Array<() => void>>();
    let rejectExit: (error: Error) => void = () => {};
    const { deps, exitCode } = createDeps({
      spawn: () => ({
        pid: 2000,
        kill: () => true,
        exited: new Promise<number>((_resolve, reject) => {
          rejectExit = reject;
        }),
      }),
      onSignal: (event, listener) => {
        signalListeners.set(event, [...(signalListeners.get(event) ?? []), listener]);
      },
    });

    await runDevSupervisor(deps);
    signalListeners.get('SIGINT')![0]!();
    rejectExit(new Error('lost the child'));

    await pollUntil(() => exitCode.value !== null);
    expect(exitCode.value).toBe(1);
  });

  it('reuses the in-flight stopPromise when SIGINT arrives mid-reload instead of double-signaling', async () => {
    const signalListeners = new Map<string, Array<() => void>>();
    const { deps, watchers, children, exitCode } = createDeps({
      onSignal: (event, listener) => {
        signalListeners.set(event, [...(signalListeners.get(event) ?? []), listener]);
      },
      offSignal: (event, listener) => {
        signalListeners.set(
          event,
          (signalListeners.get(event) ?? []).filter((l) => l !== listener)
        );
      },
    });

    await runDevSupervisor(deps);
    const first = children[0]!;

    // Start a reload so `first` is already being stopped via SIGTERM.
    triggerChange(watchers);
    await pollUntil(() => first.signals.includes('SIGTERM'));

    // SIGINT arrives while `first` is still stopping; must await the in-flight stop without double-signaling.
    signalListeners.get('SIGINT')![0]!();
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(first.signals).toEqual(['SIGTERM']);

    first.resolveExit(143);
    await pollUntil(() => exitCode.value === 143);
    expect(children).toHaveLength(1);
  });

  it('force-kills live children and exits 130/143 on a second signal during shutdown', async () => {
    const signalListeners = new Map<string, Array<() => void>>();
    const exitCodes: number[] = [];
    const { deps, children } = createDeps({
      childExitTimeoutMs: 5000,
      onSignal: (event, listener) => {
        signalListeners.set(event, [...(signalListeners.get(event) ?? []), listener]);
      },
      offSignal: (event, listener) => {
        signalListeners.set(
          event,
          (signalListeners.get(event) ?? []).filter((l) => l !== listener)
        );
      },
      exit: (code) => {
        exitCodes.push(code);
      },
    });

    await runDevSupervisor(deps);
    const first = children[0]!;

    // First SIGTERM initiates graceful shutdown; listener remains attached.
    signalListeners.get('SIGTERM')![0]!();
    await pollUntil(() => first.signals.includes('SIGTERM'));
    expect(signalListeners.get('SIGINT')).toHaveLength(1);
    expect(exitCodes).toEqual([]);

    // Second signal (SIGINT) immediately SIGKILLs all live children and exits 130 once.
    signalListeners.get('SIGINT')![0]!();
    expect(first.signals).toEqual(['SIGTERM', 9]);
    expect(exitCodes).toEqual([130]);

    // Resolving the child afterwards must not call exit a second time.
    first.resolveExit(137);
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(exitCodes).toEqual([130]);
  });

  it('exits 130/143 when a signal arrives after the child already crashed (child === null)', async () => {
    for (const [sig, expected] of [
      ['SIGINT', 130],
      ['SIGTERM', 143],
    ] as const) {
      const signalListeners = new Map<string, Array<() => void>>();
      const { deps, children, exitCode } = createDeps({
        onSignal: (event, listener) => {
          signalListeners.set(event, [...(signalListeners.get(event) ?? []), listener]);
        },
        offSignal: (event, listener) => {
          signalListeners.set(
            event,
            (signalListeners.get(event) ?? []).filter((l) => l !== listener)
          );
        },
      });

      await runDevSupervisor(deps);
      children[0]!.resolveExit(1);
      await new Promise((resolve) => setTimeout(resolve, 15));

      signalListeners.get(sig)![0]!();
      await pollUntil(() => exitCode.value === expected);
    }
  });

  it('handles throwing kill() and spawn() without unhandled rejections or hanging shutdown', async () => {
    const signalListeners = new Map<string, Array<() => void>>();
    let spawnAttempt = 0;
    const { deps, watchers, children, logLines, exitCode } = createDeps({
      spawn: () => {
        spawnAttempt += 1;
        if (spawnAttempt === 2) {
          throw new Error('ENOENT spawn failed');
        }
        const child = createFakeChild(2000 + spawnAttempt);
        child.kill = () => {
          throw new Error('ESRCH');
        };
        children.push(child);
        return child;
      },
      onSignal: (event, listener) => {
        signalListeners.set(event, [...(signalListeners.get(event) ?? []), listener]);
      },
      offSignal: (event, listener) => {
        signalListeners.set(
          event,
          (signalListeners.get(event) ?? []).filter((l) => l !== listener)
        );
      },
    });

    await runDevSupervisor(deps);
    const first = children[0]!;

    // Trigger reload: kill() throws (caught), child exits, 2nd spawn() throws (caught).
    triggerChange(watchers);
    await new Promise((resolve) => setTimeout(resolve, 30));
    first.resolveExit(0);
    await pollUntil(() => logLines.some((line) => line.includes('Failed to spawn dev child')));

    // A subsequent change recovers and spawns attempt #3.
    triggerChange(watchers);
    await pollUntil(() => children.length === 2);

    // Shutdown with a throwing kill() still completes and calls exit().
    signalListeners.get('SIGTERM')![0]!();
    children[1]!.resolveExit(143);
    await pollUntil(() => exitCode.value === 143);
  });
});

// VEC-132: a dev child asked for port 0 reports the port it got, and the supervisor hands that port to later
// children, so a reload keeps the URL.
describe('dev supervisor: the port a child got for port 0', () => {
  const savedPortEnv = process.env[DEV_CHILD_PORT_ENV];

  afterEach(() => {
    setLogSink(null);
    if (savedPortEnv === undefined) {
      delete process.env[DEV_CHILD_PORT_ENV];
    } else {
      process.env[DEV_CHILD_PORT_ENV] = savedPortEnv;
    }
  });

  /** A supervisor that records the options of every spawn, and a helper that reloads the current child. */
  function setup() {
    const spawns: Array<Record<string, unknown>> = [];
    const created = createDeps();
    const fakeSpawn = created.deps.spawn;
    created.deps.spawn = (command, options) => {
      spawns.push(options);
      return fakeSpawn(command, options);
    };
    const { children, watchers } = created;
    /** `VECTOR_DEV_PORT` as the `index`th child gets it (`Bun.spawn` leaves out undefined variables). */
    const portEnv = (index: number) => (spawns[index]!.env as Record<string, string | undefined>)[DEV_CHILD_PORT_ENV];
    /** Delivers `message` through the IPC handler of the `index`th child. */
    const send = (index: number, message: unknown) => (spawns[index]!.ipc as (message: unknown) => void)(message);
    const reload = async () => {
      const current = children.at(-1)!;
      const count = children.length;
      triggerChange(watchers);
      await pollUntil(() => current.signals.includes('SIGTERM'));
      current.resolveExit(143);
      await pollUntil(() => children.length === count + 1);
    };
    return { deps: created.deps, children, logLines: created.logLines, portEnv, send, reload };
  }

  const portReport = (port: unknown) => ({ type: DEV_CHILD_PORT_MESSAGE, port });

  // @behaviour CLI-034
  it('original repro: the port the first child reports is the port every later child gets', async () => {
    const { deps, portEnv, send, reload } = setup();

    await runDevSupervisor(deps);
    expect(portEnv(0)).toBeUndefined();

    send(0, portReport(41234));
    await reload();
    expect(portEnv(1)).toBe('41234');
    send(1, portReport(41234));
    await reload();
    expect(portEnv(2)).toBe('41234');
  });

  // @behaviour CLI-034
  it('sets no port before a child reports one, whatever the environment holds', async () => {
    process.env[DEV_CHILD_PORT_ENV] = '9999';
    const { deps, portEnv, reload } = setup();

    await runDevSupervisor(deps);
    await reload();
    expect([portEnv(0), portEnv(1)]).toEqual([undefined, undefined]);
  });

  // @behaviour CLI-034
  it('ignores a report that is not a port in 1..65535, and one from a child that has been replaced', async () => {
    const { deps, portEnv, send, reload } = setup();

    await runDevSupervisor(deps);
    for (const port of [0, -1, 65536, 1.5, Number.NaN, '41234', null, undefined]) {
      send(0, portReport(port));
    }
    for (const message of [{ type: 'something-else', port: 41234 }, { port: 41234 }, 'not an object', null]) {
      send(0, message);
    }
    await reload();
    expect(portEnv(1)).toBeUndefined();

    send(1, portReport(65535));
    await reload();
    // Children 0 and 1 have been replaced: what they report now changes nothing.
    send(0, portReport(50000));
    send(1, portReport(50001));
    await reload();
    expect([portEnv(2), portEnv(3)]).toEqual(['65535', '65535']);
  });

  // @behaviour CLI-034
  it('names the kept port and how to get a new one when a child exits on its own, not when a reload stops it', async () => {
    const { deps, children, logLines, send, reload } = setup();
    const exitLines = () => logLines.filter((line) => line.includes('dev child exited'));
    const hint = '(if port 41234 is taken, restart vector dev to pick a new port)';

    await runDevSupervisor(deps);
    send(0, portReport(41234));
    await reload();
    expect(exitLines()).toHaveLength(1);
    expect(exitLines()[0]).not.toContain('restart vector dev');

    children[1]!.resolveExit(1);
    await pollUntil(() => exitLines().length === 2);
    expect(exitLines()[1]).toBe(
      `info:[vector] dev child exited with code 1; waiting for a file change to start a new one ${hint}`
    );
  });

  // @behaviour CLI-034
  it('gives no port hint before any child has reported a port', async () => {
    const { deps, children, logLines } = setup();

    await runDevSupervisor(deps);
    children[0]!.resolveExit(1);
    await pollUntil(() => logLines.some((line) => line.includes('dev child exited')));
    expect(logLines.filter((line) => line.includes('restart vector dev'))).toEqual([]);
  });
});
