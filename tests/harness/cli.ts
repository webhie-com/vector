import { existsSync } from 'node:fs';
import { mkdir, rm, symlink, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { stripVTControlCharacters } from 'node:util';
import { makeTempDir } from '../helpers/tmp';

const REPO_ROOT = join(import.meta.dir, '..', '..');
/** The published `vector` bin (`package.json` → `bin.vector`), produced by `bun run build`. */
const CLI_PATH = join(REPO_ROOT, 'dist', 'cli.js');
/** Cold `bun dist/cli.js` boots on shared CI runners can be slow; match the other CLI e2e suites. */
const DEFAULT_TIMEOUT_MS = 45_000;
const STOP_GRACE_MS = 10_000;
const READY_LINE = /Listening on (http:\/\/\S+)/;
const READY_LINES = new RegExp(READY_LINE, 'g');

interface Waiter {
  pattern: RegExp;
  resolve(match: RegExpMatchArray): void;
  reject(error: Error): void;
  timer: ReturnType<typeof setTimeout>;
}

export interface StartCliOptions {
  /** Files written into the temp project before the CLI starts, keyed by relative path. */
  files?: Record<string, string>;
  /** Extra arguments, appended after `<command> --host 127.0.0.1 --port 0`. */
  args?: string[];
  /** How long to wait for the readiness line before giving up (default 45 s). */
  timeoutMs?: number;
}

export interface CliApp extends AsyncDisposable {
  /**
   * Origin from the latest `Listening on <url>` line. With `--port 0`, `vector dev` binds a new port
   * on every reload, so read it again after waiting for the next readiness line.
   */
  readonly url: string;
  /** The temp project directory (the CLI's cwd); removed by `stop()`. */
  readonly dir: string;
  /** Everything the CLI printed so far (stdout and stderr, colours stripped). */
  output(): string;
  /** Resolve once the output matches `pattern`; reject if the CLI exits or `timeoutMs` passes first. */
  waitForOutput(pattern: RegExp, timeoutMs?: number): Promise<RegExpMatchArray>;
  /** Send `SIGTERM` (then `SIGKILL` if it lingers), remove `dir`, and resolve the exit code. Idempotent. */
  stop(): Promise<number>;
}

/**
 * Run the built `vector` CLI (`dev` or `start`) in a fresh temp project on `127.0.0.1` and an
 * ephemeral port, resolving once it prints its `Listening on <url>` readiness line. Project files can
 * `import ... from 'vector-framework'`: the project links it to this repo's package (its `dist/`).
 */
export async function startCli(
  command: 'dev' | 'start',
  { files = {}, args = [], timeoutMs = DEFAULT_TIMEOUT_MS }: StartCliOptions = {}
): Promise<CliApp> {
  if (!existsSync(CLI_PATH)) {
    throw new Error(`startCli: ${CLI_PATH} is missing; run \`bun run build\` first`);
  }

  const dir = await makeTempDir('vec-cli-');
  await mkdir(join(dir, 'node_modules'));
  await symlink(REPO_ROOT, join(dir, 'node_modules', 'vector-framework'), 'dir');
  for (const [file, contents] of Object.entries(files)) {
    await mkdir(dirname(join(dir, file)), { recursive: true });
    await writeFile(join(dir, file), contents);
  }

  const proc = Bun.spawn([process.execPath, CLI_PATH, command, '--host', '127.0.0.1', '--port', '0', ...args], {
    cwd: dir,
    stdin: 'ignore',
    stdout: 'pipe',
    stderr: 'pipe',
  });

  let output = '';
  let exited = false;
  const waiters = new Set<Waiter>();
  const settle = (waiter: Waiter, result: RegExpMatchArray | Error) => {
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
      output += stripVTControlCharacters(decoder.decode(chunk, { stream: true }));
      for (const waiter of waiters) {
        const match = output.match(waiter.pattern);
        if (match) {
          settle(waiter, match);
        }
      }
    }
  };
  // Resolves with the exit code once the process has exited and both pipes are drained.
  const finished = Promise.all([pump(proc.stdout), pump(proc.stderr), proc.exited]).then(([, , code]) => code);
  const onExit = (code: unknown) => {
    exited = true;
    for (const waiter of waiters) {
      settle(
        waiter,
        new Error(`startCli: vector ${command} exited (${code}) before printing ${waiter.pattern}. Output:\n${output}`)
      );
    }
  };
  finished.then(onExit, onExit);

  const waitForOutput = (pattern: RegExp, waitMs = timeoutMs) =>
    new Promise<RegExpMatchArray>((resolve, reject) => {
      const match = output.match(pattern);
      if (match) {
        resolve(match);
        return;
      }
      if (exited) {
        reject(new Error(`startCli: vector ${command} already exited without printing ${pattern}. Output:\n${output}`));
        return;
      }
      const waiter: Waiter = {
        pattern,
        resolve,
        reject,
        timer: setTimeout(() => {
          settle(waiter, new Error(`startCli: no output matching ${pattern} within ${waitMs}ms. Output:\n${output}`));
        }, waitMs),
      };
      waiters.add(waiter);
    });

  let stopping: Promise<number> | undefined;
  const stop = () => {
    stopping ??= (async () => {
      try {
        if (proc.exitCode === null && proc.signalCode === null) {
          proc.kill('SIGTERM');
          const timer = setTimeout(() => proc.kill('SIGKILL'), STOP_GRACE_MS);
          await proc.exited;
          clearTimeout(timer);
        }
        return await finished;
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    })();
    return stopping;
  };

  try {
    await waitForOutput(READY_LINE);
  } catch (error) {
    await stop();
    throw error;
  }

  return {
    get url() {
      return [...output.matchAll(READY_LINES)].at(-1)?.[1] ?? '';
    },
    dir,
    output: () => output,
    waitForOutput,
    stop,
    [Symbol.asyncDispose]: async () => {
      await stop();
    },
  };
}
