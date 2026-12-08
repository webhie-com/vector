import { existsSync } from 'node:fs';
import { mkdir, rm, symlink, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { stripVTControlCharacters } from 'node:util';
import { makeTempDir } from '../helpers/tmp';
import { track } from './live';

const REPO_ROOT = join(import.meta.dir, '..', '..');
/** The published `vector` bin (`package.json` → `bin.vector`), produced by `bun run build`. */
const CLI_PATH = join(REPO_ROOT, 'dist', 'cli.js');
/** Cold `bun dist/cli.js` boots on shared CI runners can be slow; match the other CLI e2e suites. */
const DEFAULT_TIMEOUT_MS = 45_000;
const STOP_GRACE_MS = 10_000;
const READY_LINES = /Listening on (http:\/\/\S+)\r?\n/g;

interface Waiter {
  match(output: string): string | null;
  /** What the waiter is waiting for, for error messages. */
  awaiting: string;
  resolve(value: string): void;
  reject(error: Error): void;
  timer: ReturnType<typeof setTimeout>;
}

export interface StartCliOptions {
  /** Files written into the temp project before the CLI starts, keyed by relative path. */
  files?: Record<string, string>;
  /**
   * Extra arguments, passed after `--host 127.0.0.1 --port 0`. A repeated option wins, so
   * `['--port', '4123']` overrides the ephemeral port.
   */
  args?: string[];
  /**
   * Variables to set for the CLI, on top of the test process's `process.env`. Without `env` the CLI
   * inherits the environment `bun test` was started with, as `Bun.spawn` does by default.
   */
  env?: Record<string, string>;
  /**
   * `true` (default): resolve once the CLI announces readiness, and reject if it exits first.
   * `false`: resolve as soon as the CLI is spawned, for a CLI that is not expected to become ready
   * yet; use `nextReady()` and `output` to follow it.
   */
  waitForReady?: boolean;
}

export interface CliApp extends AsyncDisposable {
  /**
   * Origin from the latest `Listening on <url>` line, or `''` before the first one. With `--port 0`,
   * `vector dev` binds a new port on every reload, so read it again after `nextReady()`.
   */
  readonly url: string;
  /** Everything the CLI has printed so far (stdout and stderr, in arrival order, ANSI codes stripped). */
  readonly output: string;
  /** The temp project directory (the CLI's cwd); removed by `stop()`. */
  readonly dir: string;
  /**
   * The CLI's process id. The CLI leads its own process group, so `process.kill(-pid, signal)`
   * signals it together with a `vector dev` child, as Ctrl+C in a terminal does, while
   * `process.kill(pid, signal)` reaches the CLI process alone.
   */
  readonly pid: number;
  /**
   * Resolves with the exit code once the CLI exits, without sending it anything, after what it
   * printed has been read into `output`.
   */
  readonly exited: Promise<number>;
  /**
   * Resolve with the URL of the next readiness line printed after this call, e.g. once `vector dev`
   * has reloaded. Call it before triggering the reload. Rejects if the CLI exits first or prints no
   * new readiness line within 45 s.
   */
  nextReady(): Promise<string>;
  /**
   * Resolve with the matching text once `output` (everything printed so far, not only what comes
   * after this call) contains `pattern`. Rejects if the CLI exits first or nothing matches within 45 s.
   */
  waitFor(pattern: string | RegExp): Promise<string>;
  /**
   * Send `SIGTERM`, kill whatever is left of the CLI's process group (after 10 s at the latest),
   * remove `dir`, and resolve the exit code. Idempotent.
   */
  stop(): Promise<number>;
}

// Each CLI runs in its own process group (`detached`), so stopping it also reaches the `vector dev`
// child. If the test runner itself is interrupted or terminated, kill every live group first.
const liveGroups = new Set<number>();
let runnerExitHooked = false;

function killGroup(pid: number, signal: NodeJS.Signals): void {
  try {
    process.kill(-pid, signal);
  } catch {
    // The whole group has already exited.
  }
}

function killGroupsWhenRunnerExits(): void {
  if (runnerExitHooked) {
    return;
  }
  runnerExitHooked = true;
  const killAll = () => {
    for (const pid of liveGroups) {
      killGroup(pid, 'SIGKILL');
    }
  };
  process.on('exit', killAll);
  for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP'] as const) {
    process.once(signal, () => {
      killAll();
      process.kill(process.pid, signal);
    });
  }
}

/** Resolve `promise`, or `undefined` once `ms` has passed. */
function within<T>(promise: Promise<T>, ms: number): Promise<T | undefined> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<undefined>((resolve) => {
    timer = setTimeout(() => resolve(undefined), ms);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

const readyUrls = (output: string) => [...output.matchAll(READY_LINES)].map((match) => match[1] ?? '');

function assertBuilt(caller: string): void {
  if (!existsSync(CLI_PATH)) {
    throw new Error(`${caller}: ${CLI_PATH} is missing; run \`bun run build\` first`);
  }
}

/** A fresh temp project holding `files`, with `vector-framework` linked to this repo's package. */
async function createProject(files: Record<string, string>): Promise<string> {
  const dir = await makeTempDir('vec-harness-cli-');
  try {
    await mkdir(join(dir, 'node_modules'));
    await symlink(REPO_ROOT, join(dir, 'node_modules', 'vector-framework'), 'dir');
    for (const [file, contents] of Object.entries(files)) {
      await mkdir(dirname(join(dir, file)), { recursive: true });
      await writeFile(join(dir, file), contents);
    }
  } catch (error) {
    await rm(dir, { recursive: true, force: true });
    throw error;
  }
  return dir;
}

interface LaunchOptions {
  /** The process's cwd; `stop()` removes it. */
  dir: string;
  env?: Record<string, string>;
  waitForReady: boolean;
  /** Names the process in error messages, e.g. `vector start`. */
  label: string;
}

/** Spawn `argv` in its own process group and follow its output (see `CliApp`). */
async function launch(argv: string[], { dir, env, waitForReady, label }: LaunchOptions): Promise<CliApp> {
  killGroupsWhenRunnerExits();
  const proc = Bun.spawn(argv, {
    cwd: dir,
    env: env ? { ...process.env, ...env } : undefined,
    detached: true,
    stdin: 'ignore',
    stdout: 'pipe',
    stderr: 'pipe',
  });
  liveGroups.add(proc.pid);

  let raw = '';
  let exited = false;
  const output = () => stripVTControlCharacters(raw);
  const waiters = new Set<Waiter>();
  const settle = (waiter: Waiter, result: string | Error) => {
    clearTimeout(waiter.timer);
    waiters.delete(waiter);
    if (result instanceof Error) {
      waiter.reject(result);
    } else {
      waiter.resolve(result);
    }
  };
  const pump = async (stream: ReadableStream<Uint8Array>) => {
    const decoder = new TextDecoder();
    for await (const chunk of stream) {
      raw += decoder.decode(chunk, { stream: true });
      const text = output();
      for (const waiter of waiters) {
        const result = waiter.match(text);
        if (result) {
          settle(waiter, result);
        }
      }
    }
  };
  const drained = Promise.all([pump(proc.stdout), pump(proc.stderr)]);
  const onExit = (code: unknown) => {
    exited = true;
    for (const waiter of waiters) {
      settle(waiter, new Error(`startCli: ${label} exited (${code}) before ${waiter.awaiting}:\n${output()}`));
    }
  };
  // Waiters fail once the CLI has exited and everything it printed has been read.
  Promise.all([proc.exited, drained]).then(([code]) => onExit(code), onExit);

  const wait = (awaiting: string, match: (text: string) => string | null) =>
    new Promise<string>((resolve, reject) => {
      const already = match(output());
      if (already) {
        resolve(already);
        return;
      }
      if (exited) {
        reject(new Error(`startCli: ${label} already exited:\n${output()}`));
        return;
      }
      const waiter: Waiter = {
        match,
        awaiting,
        resolve,
        reject,
        timer: setTimeout(() => {
          settle(
            waiter,
            new Error(`startCli: gave up waiting for ${awaiting} after ${DEFAULT_TIMEOUT_MS}ms. Output:\n${output()}`)
          );
        }, DEFAULT_TIMEOUT_MS),
      };
      waiters.add(waiter);
    });

  const nextReady = () => {
    const seen = readyUrls(output()).length;
    return wait('a new readiness line', (text) => readyUrls(text)[seen] ?? null);
  };

  const waitFor = (pattern: string | RegExp) =>
    wait(`output matching ${pattern}`, (text) => {
      if (typeof pattern === 'string') {
        return text.includes(pattern) ? pattern : null;
      }
      return pattern.exec(text)?.[0] ?? null;
    });

  // Leave the output pipes a bounded time to close: an orphaned `vector dev` child would hold them.
  const exitedAndRead = proc.exited.then(async (code) => {
    await within(drained, STOP_GRACE_MS);
    return code;
  });

  let stopping: Promise<number> | undefined;
  const stop = () => {
    stopping ??= (async () => {
      try {
        if (proc.exitCode === null && proc.signalCode === null) {
          proc.kill('SIGTERM');
          const forced = setTimeout(() => killGroup(proc.pid, 'SIGKILL'), STOP_GRACE_MS);
          await proc.exited;
          clearTimeout(forced);
        }
        // Anything the CLI left behind in its group (say, an orphaned `vector dev` child) still holds
        // the output pipes; kill it so they close.
        killGroup(proc.pid, 'SIGKILL');
        liveGroups.delete(proc.pid);
        await within(drained, STOP_GRACE_MS);
        return await proc.exited;
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    })();
    return stopping;
  };
  track(stop);

  if (waitForReady) {
    try {
      await nextReady();
    } catch (error) {
      await stop();
      throw error;
    }
  }

  return {
    get url() {
      return readyUrls(output()).at(-1) ?? '';
    },
    get output() {
      return output();
    },
    dir,
    pid: proc.pid,
    exited: exitedAndRead,
    nextReady,
    waitFor,
    stop,
    [Symbol.asyncDispose]: async () => {
      await stop();
    },
  };
}

/**
 * Run the built `vector` CLI (`dev` or `start`) in a fresh temp project on `127.0.0.1` and an
 * ephemeral port, resolving once it prints its `Listening on <url>` readiness line (unless
 * `waitForReady` is `false`). Project files can `import ... from 'vector-framework'`: the project
 * links it to this repo's package (its `dist/`).
 */
export async function startCli(
  command: 'dev' | 'start',
  { files = {}, args = [], env, waitForReady = true }: StartCliOptions = {}
): Promise<CliApp> {
  assertBuilt('startCli');
  const dir = await createProject(files);
  return launch([process.execPath, CLI_PATH, command, '--host', '127.0.0.1', '--port', '0', ...args], {
    dir,
    env,
    waitForReady,
    label: `vector ${command}`,
  });
}

export interface BuildBinaryOptions {
  /** Files written into the temp project before `vector build` runs, keyed by relative path. */
  files?: Record<string, string>;
  /** Extra `vector build` arguments, passed after `--outfile <project>/server`. */
  args?: string[];
}

export interface BuiltBinary extends AsyncDisposable {
  /** The standalone executable `vector build` produced. */
  readonly path: string;
  /** What `vector build` printed. */
  readonly output: string;
  /** Remove the temp project and the binary. Idempotent. */
  remove(): Promise<void>;
}

/**
 * Run the built CLI's `vector build` in a fresh temp project (set up as for `startCli`) and resolve
 * with the standalone executable it compiled. Rejects with the build output if the build fails.
 * The binary listens where the project's `vector.config.ts` says, so give it `port: 0` and
 * `hostname: '127.0.0.1'`.
 */
export async function buildBinary({ files = {}, args = [] }: BuildBinaryOptions = {}): Promise<BuiltBinary> {
  assertBuilt('buildBinary');
  const dir = await createProject(files);
  const path = join(dir, process.platform === 'win32' ? 'server.exe' : 'server');
  const remove = () => rm(dir, { recursive: true, force: true });
  track(remove);

  killGroupsWhenRunnerExits();
  const proc = Bun.spawn([process.execPath, CLI_PATH, 'build', '--outfile', path, ...args], {
    cwd: dir,
    detached: true,
    stdin: 'ignore',
    stdout: 'pipe',
    stderr: 'pipe',
  });
  // A build that hangs past a timed-out hook is killed, with its `bun build` child, when the runner exits.
  liveGroups.add(proc.pid);
  const [stdout, stderr, code] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]).finally(() => liveGroups.delete(proc.pid));
  const output = stripVTControlCharacters(stdout + stderr);
  if (code !== 0 || !existsSync(path)) {
    await remove();
    throw new Error(`buildBinary: vector build exited (${code}):\n${output}`);
  }

  return { path, output, remove, [Symbol.asyncDispose]: remove };
}

export interface StartBinaryOptions {
  /** Variables to set for the binary, on top of the test process's `process.env`. */
  env?: Record<string, string>;
  /** As for `startCli`: `false` resolves as soon as the binary is spawned. */
  waitForReady?: boolean;
}

/**
 * Run a standalone executable (from `buildBinary`) in a fresh, empty temp directory, resolving once
 * it prints its `Listening on <url>` readiness line. It is followed and stopped like a `startCli`
 * process: same process group handling, `output`, `waitFor`, `exited` and safety net.
 */
export async function startBinary(
  path: string,
  { env, waitForReady = true }: StartBinaryOptions = {}
): Promise<CliApp> {
  const dir = await makeTempDir('vec-harness-bin-');
  return launch([path], { dir, env, waitForReady, label: 'the binary' });
}
