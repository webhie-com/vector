import { rm } from 'node:fs/promises';
import { format } from 'node:util';
import { type StartedVectorApp, type StartVectorOptions, startVector as startRootVector } from '../../src/index';
// Both entries build a fresh runtime per call and serve HTTP through the same runtime class; the root
// entry adds config files and route discovery (see README.md).
import { startVector } from '../../src/static';
import { makeTempDir } from '../helpers/tmp';
import { track } from './live';

export interface StartAppOptions {
  /** Static routes (`route()`, `routeGroup()`, modules), exactly as `startVector({ routes })` takes them. */
  routes?: StartVectorOptions['routes'];
  /** Config, as `startVector({ config })` takes it. `port` and `hostname` are always overridden. */
  config?: StartVectorOptions['config'];
  /** Optional checkpoint gateway (instance, factory, or `null`), as `startVector({ checkpointGateway })` takes it. */
  checkpointGateway?: StartVectorOptions['checkpointGateway'];
  /**
   * `'static'` (default): `vector-framework/static`. `'root'`: the root entry's `startVector()`, which
   * also discovers route files (`config.routesDir`). Each call starts an app with its own runtime.
   */
  entry?: 'static' | 'root';
}

export interface LogEntry {
  level: 'debug' | 'info' | 'warn' | 'error';
  /** The console arguments joined the way `console.log` would print them. */
  text: string;
}

export interface TestApp extends AsyncDisposable {
  /** Origin of the running server, e.g. `http://127.0.0.1:41234` (no trailing slash). */
  readonly url: string;
  /** A fresh temp directory for files the test needs; removed by `stop()`. */
  readonly dir: string;
  /** Console output (Vector's logs included, at debug level) captured while the app was running. */
  readonly logs: LogEntry[];
  /** `fetch(url + path, init)`; `path` keeps its percent-encoding and trailing slash. */
  fetch(path: string, init?: RequestInit): Promise<Response>;
  /** Close every connection, shut the app down and remove `dir`. Idempotent; never leaves the app running. */
  stop(): Promise<void>;
}

const CONSOLE_LEVELS = {
  debug: 'debug',
  info: 'info',
  log: 'info',
  warn: 'warn',
  error: 'error',
} as const satisfies Record<string, LogEntry['level']>;

type ConsoleMethod = keyof typeof CONSOLE_LEVELS;

// Console capture is process-wide: while any app runs, console output goes to every running app's
// `logs` instead of the terminal, and Vector logs at debug level. The console methods are wrapped
// once and pass straight through while nothing captures, so nothing ever needs restoring, not even
// when a timed-out test never stops its app. A wrapper replaced by something else (say, a spy's
// stand-in) is wrapped again on the next capture.
const capturing = new Set<LogEntry[]>();
const wrappers = new WeakSet<object>();
const CAPTURE_LEVEL = 'debug';
let levelBeforeCapture: string | undefined;

/**
 * Console arguments joined as `console.log` prints them. `format()` throws for an Error whose `name`
 * or `message` getter throws, which Bun's console still prints, so those fall back to `Bun.inspect`.
 */
function formatArgs(args: unknown[]): string {
  try {
    return format(...args);
  } catch {
    return args.map((arg) => (typeof arg === 'string' ? arg : Bun.inspect(arg))).join(' ');
  }
}

function wrapConsole(): void {
  for (const [method, level] of Object.entries(CONSOLE_LEVELS) as [ConsoleMethod, LogEntry['level']][]) {
    if (wrappers.has(console[method])) {
      continue;
    }
    const passThrough = console[method];
    const wrapper = (...args: unknown[]) => {
      if (capturing.size === 0) {
        passThrough.apply(console, args);
        return;
      }
      const entry = { level, text: formatArgs(args) };
      for (const logs of capturing) {
        logs.push(entry);
      }
    };
    wrappers.add(wrapper);
    console[method] = wrapper;
  }
}

function captureConsole(logs: LogEntry[]): () => void {
  wrapConsole();
  if (capturing.size === 0) {
    levelBeforeCapture = process.env.VECTOR_LOG_LEVEL;
    process.env.VECTOR_LOG_LEVEL = CAPTURE_LEVEL;
  }
  capturing.add(logs);

  return () => {
    if (!capturing.delete(logs) || capturing.size > 0) {
      return;
    }
    // Restore the level only if it is still the one set here (a test may have changed it since).
    if (process.env.VECTOR_LOG_LEVEL !== CAPTURE_LEVEL) {
      return;
    }
    if (levelBeforeCapture === undefined) {
      delete process.env.VECTOR_LOG_LEVEL;
    } else {
      process.env.VECTOR_LOG_LEVEL = levelBeforeCapture;
    }
  };
}

/**
 * Start a fresh Vector app through the public `startVector()` on `127.0.0.1` and an ephemeral
 * port, with its own temp dir. Prefer `await using app = await startApp(...)` so it stops even
 * when the test fails; if the test times out instead, the preload's safety net stops it.
 */
export async function startApp({
  routes,
  config,
  checkpointGateway,
  entry = 'static',
}: StartAppOptions = {}): Promise<TestApp> {
  const logs: LogEntry[] = [];
  const dir = await makeTempDir('vec-harness-app-');
  const stopCapture = captureConsole(logs);
  const release = async () => {
    stopCapture();
    await rm(dir, { recursive: true, force: true });
  };

  let started: StartedVectorApp;
  try {
    const start = entry === 'root' ? startRootVector : startVector;
    started = await start({
      routes,
      config: { ...config, port: 0, hostname: '127.0.0.1' },
      ...(checkpointGateway !== undefined ? { checkpointGateway } : {}),
    });
  } catch (error) {
    await release();
    throw error;
  }

  const url = `http://127.0.0.1:${started.server.port}`;
  let stopping: Promise<void> | undefined;
  const stop = () => {
    stopping ??= (async () => {
      try {
        // Force-close open connections (keep-alive, unfinished streams) so shutdown cannot hang
        // on a request the test abandoned; `shutdown()` then runs Vector's teardown and hooks.
        await started.server.stop(true);
        await started.shutdown();
      } finally {
        await release();
      }
    })();
    return stopping;
  };
  track(stop);

  return {
    url,
    dir,
    logs,
    fetch: (path, init) => fetch(`${url}${path}`, init),
    stop,
    [Symbol.asyncDispose]: stop,
  };
}

/** The message `startApp(options)` rejects with; throws if the app starts (after stopping it). */
export async function startupError(options: StartAppOptions): Promise<string> {
  try {
    const app = await startApp(options);
    await app.stop();
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
  throw new Error('expected startup to fail');
}
