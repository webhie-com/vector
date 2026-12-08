// VEC-102: signal-initiated graceful shutdown under `vector start`, `vector dev` and a binary built by
// `vector build`. Written from docs/configuration.md (Runtime Note, `shutdownTimeoutMs`),
// docs/cli-and-discovery.md (Graceful shutdown) and CHANGELOG.md, against the BUILT CLI run as real
// processes in their own process groups (tests/harness/cli.ts).
//
// Synchronisation is on observable events only: readiness lines, lines the project's `shutdown` hook
// and routes print, and the first chunk of a stream. Time is measured only to bound behaviour that
// is documented in time (`shutdownTimeoutMs` and half of it), never to wait for something to happen.
//
// Vector serves no WebSockets, so open connections are covered as idle keep-alive connections,
// requests in flight and open SSE streams.
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { type BuiltBinary, buildBinary, type CliApp, startBinary, startCli } from '../harness';
import { track } from '../harness/live';

const TEST_TIMEOUT_MS = 90_000;
const SIGNAL_EXIT = { SIGINT: 130, SIGTERM: 143 } as const;
type Signal = keyof typeof SIGNAL_EXIT;

/**
 * The project's config. `SHUTDOWN_TIMEOUT_MS` sets `shutdownTimeoutMs` (unset: the default), and
 * `SHUTDOWN_HOOK` picks how the `shutdown` hook behaves: `quick` (default), `slow` (500 ms),
 * `hang` (never resolves) or `throw`. With `STARTUP_GATE` set to a path, the `startup` hook waits
 * until that file exists. The binary reads the same variables when it starts, so one build covers
 * every case. `start`/`dev` override `port` and `hostname` with their flags.
 */
const CONFIG = `const timeout = process.env.SHUTDOWN_TIMEOUT_MS;
const hook = process.env.SHUTDOWN_HOOK ?? 'quick';
const gate = process.env.STARTUP_GATE;

export default {
  port: 0,
  hostname: '127.0.0.1',
  shutdownTimeoutMs: timeout === undefined ? undefined : Number(timeout),
  startup: async () => {
    console.log('[test] startup hook ran');
    if (gate !== undefined) {
      console.log('[test] startup hook waiting');
      while (!(await Bun.file(gate).exists())) await Bun.sleep(10);
      console.log('[test] startup hook finished');
    }
  },
  shutdown: async () => {
    console.log('[test] shutdown hook started');
    if (hook === 'hang') await new Promise(() => {});
    if (hook === 'throw') throw new Error('shutdown hook exploded');
    if (hook === 'slow') await Bun.sleep(500);
    console.log('[test] shutdown hook finished');
  },
};
`;

const ROUTES = {
  // An SSE stream that sends one event and never ends on its own.
  'routes/sse.ts': `export default async () =>
  new Response(
    new ReadableStream({
      start(controller) {
        controller.enqueue(new TextEncoder().encode('data: open\\n\\n'));
      },
    }),
    { headers: { 'content-type': 'text/event-stream' } }
  );
`,
  // A request that is still running when the shutdown signal arrives, and for a while after it.
  'routes/slow.ts': `export default async () => {
  console.log('[test] request started');
  await new Promise((resolve) => {
    process.once('SIGINT', resolve);
    process.once('SIGTERM', resolve);
  });
  await Bun.sleep(300);
  console.log('[test] request finished');
  return Response.json({ finished: true });
};
`,
  'routes/hello.ts': `export default async () => Response.json({ hello: true });\n`,
};

const FILES = { 'vector.config.ts': CONFIG, ...ROUTES };

const HOOK_STARTED = '[test] shutdown hook started';
const HOOK_FINISHED = '[test] shutdown hook finished';
const DEV_STOPPING = '[vector] Stopping... press Ctrl+C again to force';
const forcedExit = (timeoutMs: number) => `Graceful shutdown did not finish within ${timeoutMs}ms; forcing exit`;

interface ShutdownEnv {
  timeoutMs?: number;
  hook?: 'quick' | 'slow' | 'hang' | 'throw';
}

function shutdownEnv({ timeoutMs, hook }: ShutdownEnv): Record<string, string> {
  return {
    ...(timeoutMs === undefined ? {} : { SHUTDOWN_TIMEOUT_MS: String(timeoutMs) }),
    ...(hook === undefined ? {} : { SHUTDOWN_HOOK: hook }),
  };
}

/** The exit code, or `'still running'` if the process has not exited within `ms`. */
async function exitWithin(app: CliApp, ms: number): Promise<number | 'still running'> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<'still running'>((resolve) => {
    timer = setTimeout(() => resolve('still running'), ms);
  });
  try {
    return await Promise.race([app.exited, deadline]);
  } finally {
    clearTimeout(timer);
  }
}

/** Send `signal` (to the whole process group with `group`) and measure how long the exit takes. */
async function signalAndExit(
  app: CliApp,
  signal: Signal,
  { group = false, within }: { group?: boolean; within: number }
): Promise<{ code: number | 'still running'; elapsedMs: number }> {
  const sent = performance.now();
  process.kill(group ? -app.pid : app.pid, signal);
  const code = await exitWithin(app, within);
  return { code, elapsedMs: performance.now() - sent };
}

/** Open the SSE route and read its first event, so the stream is known to be open. */
async function openStream(url: string): Promise<{ ended: Promise<void> }> {
  const res = await fetch(`${url}/sse`);
  expect(res.status).toBe(200);
  const reader = (res.body as ReadableStream<Uint8Array>).getReader();
  const first = await reader.read();
  expect(new TextDecoder().decode(first.value)).toContain('data: open');
  // Settles once the server ends the stream, whether it closes the stream or the connection.
  const ended = (async () => {
    try {
      while (!(await reader.read()).done) {
        // Drain anything else the server sends.
      }
    } catch {
      // The connection was closed under the stream.
    }
  })();
  return { ended };
}

const STARTUP_WAITING = '[test] startup hook waiting';
const STARTUP_FINISHED = '[test] startup hook finished';

/** A file for the `startup` hook to wait for (`STARTUP_GATE`); `open()` lets startup finish. */
function startupGate(): { env: Record<string, string>; open: () => Promise<void> } & Disposable {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'vec-startup-gate-')));
  const path = join(dir, 'open');
  const remove = () => rmSync(dir, { recursive: true, force: true });
  track(async () => remove()); // also removed if the test times out before disposing it
  return {
    env: { STARTUP_GATE: path },
    open: async () => {
      await Bun.write(path, '');
    },
    [Symbol.dispose]: remove,
  };
}

/** Starts the entrypoint under test with `env` added, without waiting for it to listen. */
type Launch = (env: Record<string, string>) => Promise<CliApp>;

/**
 * SIGTERM while the `startup` hook runs, before the server listens: the process waits for startup
 * to finish, then shuts down as usual. The signal is sent before the gate opens, so a process with
 * no handler for it yet would be killed before its startup could finish.
 */
async function signalDuringStartup(launch: Launch): Promise<void> {
  using gate = startupGate();
  await using app = await launch(gate.env);
  await app.waitFor(STARTUP_WAITING);

  process.kill(app.pid, 'SIGTERM');
  await gate.open();

  expect(await exitWithin(app, 20_000)).toBe(SIGNAL_EXIT.SIGTERM);
  expect(app.output).toContain(STARTUP_FINISHED);
  expect(app.output).toContain(HOOK_FINISHED);
}

/** SIGTERM while the `startup` hook never finishes: exit 1 at the configured shutdownTimeoutMs. */
async function signalDuringHangingStartup(launch: Launch): Promise<void> {
  const timeoutMs = 1500;
  using gate = startupGate(); // never opened
  await using app = await launch({ ...gate.env, ...shutdownEnv({ timeoutMs }) });
  await app.waitFor(STARTUP_WAITING);

  const { code, elapsedMs } = await signalAndExit(app, 'SIGTERM', { within: timeoutMs + 10_000 });

  expect(code).toBe(1);
  expect(app.output).toContain(forcedExit(timeoutMs));
  expect(elapsedMs).toBeGreaterThanOrEqual(timeoutMs);
  expect(app.output).not.toContain(HOOK_STARTED);
}

describe('vector start: graceful shutdown', () => {
  const launchStart: Launch = (env) => startCli('start', { files: FILES, env, waitForReady: false });

  // @behaviour LIFE-011
  test(
    'SIGTERM during the startup hook waits for startup, then runs the shutdown hook and exits 143',
    () => signalDuringStartup(launchStart),
    TEST_TIMEOUT_MS
  );

  // @behaviour LIFE-011
  test(
    'SIGTERM while the startup hook hangs exits 1 at the configured shutdownTimeoutMs',
    () => signalDuringHangingStartup(launchStart),
    TEST_TIMEOUT_MS
  );

  // @behaviour LIFE-008 LIFE-009 LIFE-005 CLI-026
  test(
    'with an open SSE stream, SIGTERM closes it once half of shutdownTimeoutMs has passed, runs the shutdown hook and exits 143 within the timeout',
    async () => {
      const timeoutMs = 3000;
      await using app = await startCli('start', { files: FILES, env: shutdownEnv({ timeoutMs }) });
      const stream = await openStream(app.url);

      const { code, elapsedMs } = await signalAndExit(app, 'SIGTERM', { within: timeoutMs + 10_000 });

      expect(code).toBe(SIGNAL_EXIT.SIGTERM);
      await stream.ended;
      expect(app.output).toContain(HOOK_STARTED);
      expect(app.output).toContain(HOOK_FINISHED);
      // It waited for the stream first, and finished well before the timeout.
      expect(elapsedMs).toBeGreaterThanOrEqual(timeoutMs / 2);
      expect(elapsedMs).toBeLessThan(timeoutMs);
    },
    TEST_TIMEOUT_MS
  );

  // @behaviour LIFE-008 LIFE-009
  test(
    'shutdownTimeoutMs defaults to 10 s: an open SSE stream is closed after 5 s, then the hook runs and the process exits 143',
    async () => {
      await using app = await startCli('start', { files: FILES });
      const stream = await openStream(app.url);

      const { code, elapsedMs } = await signalAndExit(app, 'SIGTERM', { within: 20_000 });

      expect(code).toBe(SIGNAL_EXIT.SIGTERM);
      await stream.ended;
      expect(app.output).toContain(HOOK_FINISHED);
      expect(elapsedMs).toBeGreaterThanOrEqual(5000);
      expect(elapsedMs).toBeLessThan(10_000);
    },
    TEST_TIMEOUT_MS
  );

  // @behaviour CLI-025 CLI-026
  test(
    'an idle keep-alive connection does not hold the shutdown back',
    async () => {
      await using app = await startCli('start', { files: FILES });
      const res = await fetch(`${app.url}/hello`, { headers: { connection: 'keep-alive' } });
      expect(await res.json()).toEqual({ hello: true });

      const { code, elapsedMs } = await signalAndExit(app, 'SIGTERM', { within: 20_000 });

      expect(code).toBe(SIGNAL_EXIT.SIGTERM);
      expect(app.output).toContain(HOOK_FINISHED);
      // Half of the default 10 s timeout is when a connection that is still open gets closed.
      expect(elapsedMs).toBeLessThan(5000);
    },
    TEST_TIMEOUT_MS
  );

  // @behaviour CLI-029 LIFE-005
  test(
    'a request in flight when the signal arrives completes before the shutdown hook runs',
    async () => {
      await using app = await startCli('start', { files: FILES });
      const pending = fetch(`${app.url}/slow`);
      await app.waitFor('[test] request started');

      const { code } = await signalAndExit(app, 'SIGTERM', { within: 20_000 });
      const res = await pending;

      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ finished: true });
      expect(code).toBe(SIGNAL_EXIT.SIGTERM);
      const finished = app.output.indexOf('[test] request finished');
      expect(finished).toBeGreaterThan(-1);
      expect(app.output.indexOf(HOOK_STARTED)).toBeGreaterThan(finished);
    },
    TEST_TIMEOUT_MS
  );

  // @behaviour CLI-025 CLI-026 LIFE-005
  test.each(['SIGINT', 'SIGTERM'] as const)(
    '%s runs the shutdown hook to completion and exits 128 + N',
    async (signal) => {
      await using app = await startCli('start', { files: FILES, env: shutdownEnv({ hook: 'slow' }) });

      const { code } = await signalAndExit(app, signal, { within: 20_000 });

      expect(code).toBe(SIGNAL_EXIT[signal]);
      expect(app.output).toContain(HOOK_FINISHED);
    },
    TEST_TIMEOUT_MS
  );

  // @behaviour CLI-032
  test(
    'a shutdown hook that throws exits 1 with the error, without waiting for the timeout',
    async () => {
      const timeoutMs = 20_000;
      await using app = await startCli('start', { files: FILES, env: shutdownEnv({ timeoutMs, hook: 'throw' }) });

      const { code, elapsedMs } = await signalAndExit(app, 'SIGTERM', { within: timeoutMs + 10_000 });

      expect(code).toBe(1);
      expect(app.output).toContain('shutdown hook exploded');
      expect(elapsedMs).toBeLessThan(timeoutMs / 2);
    },
    TEST_TIMEOUT_MS
  );

  // @behaviour CLI-028
  test(
    'a shutdown hook that never resolves exits 1 at shutdownTimeoutMs with a forced-exit message',
    async () => {
      const timeoutMs = 1500;
      await using app = await startCli('start', { files: FILES, env: shutdownEnv({ timeoutMs, hook: 'hang' }) });

      const { code, elapsedMs } = await signalAndExit(app, 'SIGTERM', { within: timeoutMs + 10_000 });

      expect(code).toBe(1);
      expect(app.output).toContain(HOOK_STARTED);
      expect(app.output).toContain(forcedExit(timeoutMs));
      expect(elapsedMs).toBeGreaterThanOrEqual(timeoutMs);
    },
    TEST_TIMEOUT_MS
  );

  // @behaviour CLI-027
  test.each([
    ['SIGTERM', 'SIGINT'],
    ['SIGINT', 'SIGINT'],
    ['SIGTERM', 'SIGTERM'],
    ['SIGINT', 'SIGTERM'],
  ] as const)(
    'a second signal while the hook hangs (%s, then %s) exits 128 + N of the second at once',
    async (first, second) => {
      const timeoutMs = 30_000;
      await using app = await startCli('start', { files: FILES, env: shutdownEnv({ timeoutMs, hook: 'hang' }) });

      process.kill(app.pid, first);
      await app.waitFor(HOOK_STARTED);
      const { code, elapsedMs } = await signalAndExit(app, second, { within: 10_000 });

      expect(code).toBe(SIGNAL_EXIT[second]);
      expect(app.output).not.toContain(forcedExit(timeoutMs));
      expect(elapsedMs).toBeLessThan(5000);
    },
    TEST_TIMEOUT_MS
  );

  // @behaviour LIFE-010
  test.each(['0', '-1', '1.5', 'NaN', 'Infinity', '2147483648'])(
    'shutdownTimeoutMs: %s fails startup with exit 1 before the startup hook runs',
    async (value) => {
      const outcome = await startCli('start', { files: FILES, env: { SHUTDOWN_TIMEOUT_MS: value } }).then(
        async (app) => {
          await app.stop();
          return `started on ${app.url}`;
        },
        (rejection: unknown) => (rejection as Error).message
      );

      expect(outcome).toMatch(/exited \(1\)[\s\S]*shutdownTimeoutMs/);
      expect(outcome).not.toContain('[test] startup hook ran');
    },
    TEST_TIMEOUT_MS
  );
});

describe('vector dev: graceful shutdown', () => {
  // @behaviour CLI-031 CLI-025 CLI-026 LIFE-005
  test(
    'Ctrl+C (SIGINT to the whole process group) counts as one signal: the shutdown hook finishes and dev exits 130',
    async () => {
      await using app = await startCli('dev', { files: FILES, env: shutdownEnv({ hook: 'slow' }) });

      const { code } = await signalAndExit(app, 'SIGINT', { group: true, within: 20_000 });

      expect(code).toBe(SIGNAL_EXIT.SIGINT);
      expect(app.output).toContain(HOOK_FINISHED);
    },
    TEST_TIMEOUT_MS
  );

  // @behaviour CLI-031 CLI-025 CLI-026
  test.each(['SIGINT', 'SIGTERM'] as const)(
    'kill -s %s <vector dev pid> stops the server process gracefully and exits 128 + N',
    async (signal) => {
      await using app = await startCli('dev', { files: FILES, env: shutdownEnv({ hook: 'slow' }) });

      const { code } = await signalAndExit(app, signal, { within: 20_000 });

      expect(code).toBe(SIGNAL_EXIT[signal]);
      expect(app.output).toContain(HOOK_FINISHED);
    },
    TEST_TIMEOUT_MS
  );

  // @behaviour CLI-027 CLI-031
  test(
    'a second Ctrl+C while the hook hangs exits 130 at once',
    async () => {
      const timeoutMs = 30_000;
      // `info` so the watcher's own log lines are printed (the test preload silences Vector's logger).
      const env = { ...shutdownEnv({ timeoutMs, hook: 'hang' }), VECTOR_LOG_LEVEL: 'info' };
      await using app = await startCli('dev', { files: FILES, env });

      process.kill(-app.pid, 'SIGINT');
      await app.waitFor(HOOK_STARTED);
      // The watcher's line says it has handled the first Ctrl+C; one sent before that may be merged with it.
      await app.waitFor(DEV_STOPPING);
      const { code, elapsedMs } = await signalAndExit(app, 'SIGINT', { group: true, within: 10_000 });

      expect(code).toBe(SIGNAL_EXIT.SIGINT);
      expect(elapsedMs).toBeLessThan(5000);
    },
    TEST_TIMEOUT_MS
  );

  // @behaviour LIFE-008 CLI-031
  test(
    'Ctrl+C with an open SSE stream closes it once half of shutdownTimeoutMs has passed, then the hook runs',
    async () => {
      const timeoutMs = 3000;
      await using app = await startCli('dev', { files: FILES, env: shutdownEnv({ timeoutMs }) });
      const stream = await openStream(app.url);

      const { code, elapsedMs } = await signalAndExit(app, 'SIGINT', { group: true, within: timeoutMs + 10_000 });

      expect(code).toBe(SIGNAL_EXIT.SIGINT);
      await stream.ended;
      expect(app.output).toContain(HOOK_FINISHED);
      expect(elapsedMs).toBeGreaterThanOrEqual(timeoutMs / 2);
      expect(elapsedMs).toBeLessThan(timeoutMs);
    },
    TEST_TIMEOUT_MS
  );

  // @behaviour CLI-028 CLI-031
  test(
    'a hanging hook exits 1 at a configured shutdownTimeoutMs longer than 5 s',
    async () => {
      const timeoutMs = 6000;
      await using app = await startCli('dev', { files: FILES, env: shutdownEnv({ timeoutMs, hook: 'hang' }) });

      const { code, elapsedMs } = await signalAndExit(app, 'SIGINT', { group: true, within: timeoutMs + 10_000 });

      expect(code).toBe(1);
      expect(app.output).toContain(forcedExit(timeoutMs));
      expect(elapsedMs).toBeGreaterThanOrEqual(timeoutMs);
    },
    TEST_TIMEOUT_MS
  );
});

describe('binary built by vector build: graceful shutdown', () => {
  let binary: BuiltBinary;

  beforeAll(async () => {
    binary = await buildBinary({ files: FILES });
  }, TEST_TIMEOUT_MS);

  afterAll(async () => {
    await binary?.remove();
  });

  const launchBinary: Launch = (env) => startBinary(binary.path, { env, waitForReady: false });

  // @behaviour LIFE-011 BUILD-012
  test(
    'SIGTERM during the startup hook waits for startup, then runs the shutdown hook and exits 143',
    () => signalDuringStartup(launchBinary),
    TEST_TIMEOUT_MS
  );

  // @behaviour LIFE-011 BUILD-012
  test(
    'SIGTERM while the startup hook hangs exits 1 at the configured shutdownTimeoutMs',
    () => signalDuringHangingStartup(launchBinary),
    TEST_TIMEOUT_MS
  );

  // @behaviour BUILD-013
  test(
    'prints its Listening on <url> line once it serves requests',
    async () => {
      await using app = await startBinary(binary.path);

      expect(app.url).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);
      expect(await (await fetch(`${app.url}/hello`)).json()).toEqual({ hello: true });
    },
    TEST_TIMEOUT_MS
  );

  // @behaviour BUILD-012 LIFE-008
  test(
    'with an open SSE stream, SIGTERM runs the shutdown hook and exits 143 within shutdownTimeoutMs',
    async () => {
      const timeoutMs = 3000;
      await using app = await startBinary(binary.path, { env: shutdownEnv({ timeoutMs }) });
      const stream = await openStream(app.url);

      const { code, elapsedMs } = await signalAndExit(app, 'SIGTERM', { within: timeoutMs + 10_000 });

      expect(code).toBe(SIGNAL_EXIT.SIGTERM);
      await stream.ended;
      expect(app.output).toContain(HOOK_FINISHED);
      expect(elapsedMs).toBeGreaterThanOrEqual(timeoutMs / 2);
      expect(elapsedMs).toBeLessThan(timeoutMs);
    },
    TEST_TIMEOUT_MS
  );

  // @behaviour BUILD-012
  test(
    'a shutdown hook that never resolves exits 1 at shutdownTimeoutMs with a forced-exit message',
    async () => {
      const timeoutMs = 1500;
      await using app = await startBinary(binary.path, { env: shutdownEnv({ timeoutMs, hook: 'hang' }) });

      const { code, elapsedMs } = await signalAndExit(app, 'SIGINT', { within: timeoutMs + 10_000 });

      expect(code).toBe(1);
      expect(app.output).toContain(HOOK_STARTED);
      expect(app.output).toContain(forcedExit(timeoutMs));
      expect(elapsedMs).toBeGreaterThanOrEqual(timeoutMs);
    },
    TEST_TIMEOUT_MS
  );

  // @behaviour BUILD-012
  test.each([
    ['SIGTERM', 'SIGINT'],
    ['SIGINT', 'SIGTERM'],
  ] as const)(
    'a second signal while the hook hangs (%s, then %s) exits 128 + N of the second at once',
    async (first, second) => {
      const timeoutMs = 30_000;
      await using app = await startBinary(binary.path, { env: shutdownEnv({ timeoutMs, hook: 'hang' }) });

      process.kill(app.pid, first);
      await app.waitFor(HOOK_STARTED);
      const { code, elapsedMs } = await signalAndExit(app, second, { within: 10_000 });

      expect(code).toBe(SIGNAL_EXIT[second]);
      expect(elapsedMs).toBeLessThan(5000);
    },
    TEST_TIMEOUT_MS
  );
});
