// VEC-90: a config file that cannot be loaded stops the CLI instead of running on defaults.
// Written from docs/configuration.md#config-loading-failures, docs/cli-and-discovery.md and
// docs/checkpoints.md, against the BUILT `vector` CLI (`bun run build`) run as a real process.
import { describe, expect, test } from 'bun:test';
import { existsSync, realpathSync } from 'node:fs';
import { mkdir, readdir, rm, symlink, writeFile } from 'node:fs/promises';
import { dirname, join, relative } from 'node:path';
import { stripVTControlCharacters } from 'node:util';
import { type CliApp, startCli } from '../harness';
import { makeTempDir } from '../helpers/tmp';
import { waitFor } from '../helpers/wait';

const REPO_ROOT = join(import.meta.dir, '..', '..');
const CLI_PATH = join(REPO_ROOT, 'dist', 'cli.js');
const STARTUP_MS = 45_000;
const TEST_TIMEOUT_MS = 90_000;

const helloRoute = `import { route } from 'vector-framework';
export const hello = route({ method: 'GET', path: '/hello', expose: true }, () => ({ hello: 'world' }));
`;

/** A config whose `after` middleware marks every response, so a test can tell it was loaded. */
const WORKING_CONFIG = `export default {
  after: [
    (response: Response) => {
      response.headers.set('x-config', 'loaded');
      return response;
    },
  ],
};
`;

const THROWN_CAUSE = 'config exploded: DATABASE_URL is not set';

/** Config files that exist but cannot be imported. `cause` is the text the error must carry. */
const BROKEN_CONFIGS = [
  {
    name: 'throws at import time',
    source: `throw new Error(${JSON.stringify(THROWN_CAUSE)});\nexport default {};\n`,
    cause: escapeRegExp(THROWN_CAUSE),
  },
  // The parser's wording is Bun's; the error must still carry some cause after the path.
  { name: 'has a syntax error', source: 'export default { port: ;\n', cause: '\\S.*' },
];

/**
 * Config files that load but do not default-export a config object. `detail` is the pattern that
 * follows "must default-export a config object" in the error.
 */
const NO_CONFIG_OBJECT = [
  { name: 'default-exports a number', source: 'export default 42;\n', detail: '' },
  { name: 'has only named exports', source: 'export const config = { after: [] };\n', detail: '' },
  {
    name: 'default-exports a Promise',
    source: 'export default Promise.resolve({ after: [] });\n',
    detail: escapeRegExp(', not a Promise: await it at the top level (export default await ...)'),
  },
];

const COMMANDS = [
  { name: 'start', command: 'start' as const, args: [] as string[] },
  { name: 'dev --no-watch', command: 'dev' as const, args: ['--no-watch'] },
];

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** The error line the CLI prints for a config file that exists but cannot be imported. */
function loadFailure(pathPattern: string, causePattern: string): RegExp {
  return new RegExp(`^Error: Failed to load config from ${pathPattern}: ${causePattern}`, 'm');
}

/** The error for a config file that loads but does not default-export a config object. */
function noConfigObject(pathPattern: string, detail: string): RegExp {
  return new RegExp(`Config file ${pathPattern} must default-export a config object${detail}`);
}

/** The error line the CLI prints for a `--config` file that does not exist. */
function notFound(pathPattern: string): RegExp {
  return new RegExp(`^Error: Config file not found: ${pathPattern}`, 'm');
}

/**
 * The path the CLI reports for `file` in project `dir`. The CLI resolves files against its
 * `process.cwd()`, which is the real path: on macOS temp dirs are under `/var` -> `/private/var`.
 */
function reportedPath(dir: string, file: string): string {
  return join(realpathSync(dir), file);
}

/** A port nothing listens on right now. */
function freePort(): number {
  const listener = Bun.listen({ hostname: '127.0.0.1', port: 0, socket: { data() {} } });
  const { port } = listener;
  listener.stop(true);
  return port;
}

async function accepts(port: number): Promise<boolean> {
  try {
    const socket = await Bun.connect({ hostname: '127.0.0.1', port, socket: { data() {} } });
    socket.end();
    return true;
  } catch {
    return false;
  }
}

/** Whether `port` accepted a connection at any point before `until` settled. */
async function acceptedBefore(port: number, until: Promise<unknown>): Promise<boolean> {
  let settled = false;
  until.then(
    () => {
      settled = true;
    },
    () => {
      settled = true;
    }
  );
  while (!settled) {
    if (await accepts(port)) {
      return true;
    }
    await Bun.sleep(10);
  }
  return false;
}

/**
 * Start a CLI that must exit before becoming ready, and return what it reported. `startCli`
 * rejects with the exit code and the CLI's output when that happens; a CLI that becomes ready
 * instead is stopped and fails the test.
 */
async function startupFailure(attempt: Promise<CliApp>): Promise<string> {
  let app: CliApp;
  try {
    app = await attempt;
  } catch (error) {
    return (error as Error).message;
  }
  await app.stop();
  throw new Error(`expected startup to fail, but the CLI is listening on ${app.url}:\n${app.output}`);
}

interface RunResult {
  code: number;
  output: string;
  /** The project directory's real path (removed by the time the result is returned). */
  dir: string;
  /** Every file in the project after the run, relative and sorted. */
  files: string[];
}

/**
 * Run `fn` in a fresh project containing `files`, then remove it. `fn` gets the project's real
 * path. With `linkFramework`, project files can import `vector-framework` (this repo).
 */
async function inProject<T>(
  files: Record<string, string>,
  fn: (dir: string) => Promise<T>,
  { linkFramework = false } = {}
): Promise<T> {
  const dir = realpathSync(await makeTempDir('vec-config-cli-'));
  try {
    for (const [file, contents] of Object.entries(files)) {
      await mkdir(dirname(join(dir, file)), { recursive: true });
      await writeFile(join(dir, file), contents);
    }
    if (linkFramework) {
      await mkdir(join(dir, 'node_modules'));
      await symlink(REPO_ROOT, join(dir, 'node_modules', 'vector-framework'), 'dir');
    }
    return await fn(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

/** Run `argv` to completion in `dir` and return its exit code and output. */
async function run(dir: string, argv: string[]): Promise<{ code: number; output: string }> {
  const proc = Bun.spawn(argv, {
    cwd: dir,
    stdin: 'ignore',
    stdout: 'pipe',
    stderr: 'pipe',
    // Guard only: a command that hangs instead of failing would otherwise never exit.
    timeout: STARTUP_MS,
  });
  const [stdout, stderr, code] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  return { code, output: stripVTControlCharacters(stdout + stderr) };
}

/** Run the built CLI to completion in a fresh project containing `files`. */
async function runVector(args: string[], files: Record<string, string>): Promise<RunResult> {
  return inProject(files, async (dir) => {
    const { code, output } = await run(dir, [process.execPath, CLI_PATH, ...args]);
    const after = await readdir(dir, { recursive: true, withFileTypes: true });
    const projectFiles = after
      .filter((entry) => entry.isFile())
      .map((entry) => relative(dir, join(entry.parentPath, entry.name)))
      .sort();
    return { code, output, dir, files: projectFiles };
  });
}

describe('vector start / vector dev --no-watch with a config that cannot be loaded', () => {
  for (const { name: commandName, command, args } of COMMANDS) {
    for (const broken of BROKEN_CONFIGS) {
      // @behaviour CFG-LOAD-005
      test(
        `${commandName}: a config that ${broken.name} exits 1 with the path and cause, never binding the port`,
        async () => {
          const port = freePort();
          const attempt = startCli(command, {
            files: { 'vector.config.ts': broken.source, 'routes/hello.ts': helloRoute },
            args: [...args, '--port', String(port)],
          });

          const bound = await acceptedBefore(port, attempt);
          const report = await startupFailure(attempt);

          expect(report).toMatch(/exited \(1\) before a new readiness line/);
          expect(report).toMatch(loadFailure('/\\S+/vector\\.config\\.ts', broken.cause));
          expect(report).not.toContain('Listening on');
          expect(bound).toBe(false);
        },
        TEST_TIMEOUT_MS
      );
    }

    for (const config of NO_CONFIG_OBJECT) {
      // @behaviour CFG-LOAD-012
      test(
        `${commandName}: a config that ${config.name} exits 1 naming the path, never binding the port`,
        async () => {
          const port = freePort();
          const attempt = startCli(command, {
            files: { 'vector.config.ts': config.source, 'routes/hello.ts': helloRoute },
            args: [...args, '--port', String(port)],
          });

          const bound = await acceptedBefore(port, attempt);
          const report = await startupFailure(attempt);

          expect(report).toMatch(/exited \(1\) before a new readiness line/);
          expect(report).toMatch(
            new RegExp(`^Error: ${noConfigObject('/\\S+/vector\\.config\\.ts', config.detail).source}$`, 'm')
          );
          expect(report).not.toContain('Listening on');
          expect(bound).toBe(false);
        },
        TEST_TIMEOUT_MS
      );
    }

    // @behaviour CFG-LOAD-006
    test(
      `${commandName}: --config naming a missing file exits 1 with "Config file not found", never binding the port`,
      async () => {
        const port = freePort();
        // A working vector.config.ts sits next to the missing one: it must not be used instead.
        const attempt = startCli(command, {
          files: { 'vector.config.ts': WORKING_CONFIG, 'routes/hello.ts': helloRoute },
          args: [...args, '--port', String(port), '--config', './missing.config.ts'],
        });

        const bound = await acceptedBefore(port, attempt);
        const report = await startupFailure(attempt);

        expect(report).toMatch(/exited \(1\) before a new readiness line/);
        expect(report).toMatch(notFound('/\\S+/missing\\.config\\.ts'));
        expect(report).not.toContain('Listening on');
        expect(bound).toBe(false);
      },
      TEST_TIMEOUT_MS
    );
  }
});

describe('vector dev (watching) with a config that cannot be loaded', () => {
  const cases = [
    ...BROKEN_CONFIGS.map((broken) => ({
      name: `a config that ${broken.name}`,
      configFile: 'vector.config.ts',
      files: { 'vector.config.ts': broken.source } as Record<string, string>,
      args: [] as string[],
      error: (dir: string) => loadFailure(escapeRegExp(reportedPath(dir, 'vector.config.ts')), broken.cause),
    })),
    {
      name: 'a --config file that does not exist',
      configFile: 'missing.config.ts',
      files: {} as Record<string, string>,
      args: ['--config', './missing.config.ts'],
      error: (dir: string) => notFound(escapeRegExp(reportedPath(dir, 'missing.config.ts'))),
    },
  ];

  for (const scenario of cases) {
    // @behaviour CFG-LOAD-008
    test(
      `${scenario.name}: reports the error, serves nothing, and starts once a file change fixes it`,
      async () => {
        const port = freePort();
        await using cli = await startCli('dev', {
          files: { ...scenario.files, 'routes/hello.ts': helloRoute },
          args: ['--port', String(port), ...scenario.args],
          waitForReady: false,
        });
        const firstReady = cli.nextReady();
        // Awaited below; if an assertion fails first, stopping the CLI rejects it unobserved.
        firstReady.catch(() => {});
        const expectedError = scenario.error(cli.dir);

        await waitFor(() => expectedError.test(cli.output) || cli.output.includes('Listening on'), {
          timeoutMs: STARTUP_MS,
          intervalMs: 20,
        });
        expect(cli.output).toMatch(expectedError);
        expect(cli.output).not.toContain('Listening on');
        expect(await accepts(port)).toBe(false);

        await writeFile(join(cli.dir, scenario.configFile), WORKING_CONFIG);
        const url = await firstReady;

        // The error is reported once before the server starts. This cannot catch a supervisor that
        // restarts on a timer (the fix lands before a restarted child could print); the unit test
        // in tests/unit/cli/dev-supervisor.test.ts covers that.
        const beforeReady = cli.output.slice(0, cli.output.indexOf('Listening on'));
        expect(beforeReady.match(new RegExp(expectedError.source, 'gm'))).toHaveLength(1);
        expect(url).toBe(`http://127.0.0.1:${port}`);
        const res = await fetch(`${url}/hello`);
        expect(res.status).toBe(200);
        expect(await res.json()).toEqual({ hello: 'world' });
        expect(res.headers.get('x-config')).toBe('loaded');
      },
      TEST_TIMEOUT_MS
    );
  }
});

describe('vector start / vector dev without any config file', () => {
  for (const command of ['start', 'dev'] as const) {
    // @behaviour CFG-LOAD-009
    test(
      `${command}: starts on the built-in defaults and says so once`,
      async () => {
        await using cli = await startCli(command, {
          files: { 'routes/hello.ts': helloRoute },
          env: { VECTOR_LOG_LEVEL: 'info' },
        });

        const res = await fetch(`${cli.url}/hello`);
        expect(res.status).toBe(200);
        expect(await res.json()).toEqual({ hello: 'world' });
        expect(cli.output.match(/No config file found at .*; using defaults/g)).toEqual([
          `No config file found at ${reportedPath(cli.dir, 'vector.config.ts')}; using defaults`,
        ]);
      },
      TEST_TIMEOUT_MS
    );
  }
});

describe('vector checkpoint without --experimental', () => {
  const SUBCOMMANDS = [
    ['publish', '--version', '1.0.0'],
    ['list'],
    ['activate', '1.0.0'],
    ['rollback', '1.0.0'],
    ['remove', '1.0.0'],
  ];

  for (const broken of BROKEN_CONFIGS) {
    // @behaviour CKPT-OPTIN-017
    test(
      `a config that ${broken.name}: every subcommand prints the load error instead of the opt-in error and exits 1`,
      async () => {
        for (const argv of SUBCOMMANDS) {
          const result = await runVector(['checkpoint', ...argv], { 'vector.config.ts': broken.source });

          expect(result.code).toBe(1);
          expect(result.output).toMatch(loadFailure(escapeRegExp(join(result.dir, 'vector.config.ts')), broken.cause));
          expect(result.output).not.toContain('--experimental');
          expect(result.files).toEqual(['vector.config.ts']);
        }
      },
      TEST_TIMEOUT_MS
    );
  }

  // Controls for the cases above: a project whose config is absent, or loads without the flag,
  // still gets the opt-in error.
  const PROJECTS = [
    { name: 'no config', files: {} as Record<string, string> },
    { name: 'a config without the flag', files: { 'vector.config.ts': 'export default { port: 4000 };\n' } },
  ];
  for (const project of PROJECTS) {
    // @behaviour CKPT-OPTIN-009
    test(
      `${project.name}: every subcommand prints the opt-in error and exits 1 without touching storage`,
      async () => {
        for (const argv of SUBCOMMANDS) {
          const result = await runVector(['checkpoint', ...argv], project.files);

          expect(result.code).toBe(1);
          expect(result.output).toMatch(/^Error: .*--experimental/m);
          expect(result.output).not.toContain('Failed to load config');
          expect(result.files).toEqual(Object.keys(project.files));
        }
      },
      TEST_TIMEOUT_MS
    );
  }
});

describe('vector generate / build / compile with a config that cannot be loaded', () => {
  // `routesDir` is computed at runtime, so the command has to import the config to learn it.
  const dynamicThrowingConfig = `const routesDir = ['.', 'routes'].join('/');
throw new Error(${JSON.stringify(THROWN_CAUSE)});
export default { routesDir };
`;

  for (const command of ['generate', 'build', 'compile']) {
    // @behaviour CFG-LOAD-011
    test(
      `${command}: --config naming a missing file exits 1 with "Config file not found"`,
      async () => {
        const result = await runVector([command, '--config', './missing.config.ts'], {
          'vector.config.ts': WORKING_CONFIG,
          'routes/hello.ts': helloRoute,
        });

        expect(result.code).toBe(1);
        expect(result.output).toMatch(notFound(escapeRegExp(join(result.dir, 'missing.config.ts'))));
      },
      TEST_TIMEOUT_MS
    );

    // @behaviour CFG-LOAD-011
    test(
      `${command}: a config it must import that throws exits 1 with the path and cause`,
      async () => {
        const result = await runVector([command], {
          'vector.config.ts': dynamicThrowingConfig,
          'routes/hello.ts': helloRoute,
        });

        expect(result.code).toBe(1);
        expect(result.output).toMatch(
          loadFailure(escapeRegExp(join(result.dir, 'vector.config.ts')), escapeRegExp(THROWN_CAUSE))
        );
      },
      TEST_TIMEOUT_MS
    );
  }
});

describe('vector generate --entry / vector build with a config that has no default-exported object', () => {
  const BUILDS = [
    { name: 'generate --entry', args: ['generate', '--entry'], output: '.vector/entry.generated.ts' },
    {
      name: 'build --no-compile',
      args: ['build', '--no-compile', '--outfile', 'dist/server.js'],
      output: 'dist/server.js',
    },
  ];
  // `-e/--exclude` adds to the config's `routeExcludePatterns`, so even with `--routes` the command
  // still has to import the config to learn them (VEC-101, docs/cli-and-discovery.md).
  const FLAG_SETS = [
    { name: '', args: [] as string[] },
    { name: ' --routes --exclude', args: ['--routes', './routes', '--exclude', '*.skip.ts'] },
  ];

  for (const build of BUILDS) {
    for (const config of NO_CONFIG_OBJECT) {
      for (const flags of FLAG_SETS) {
        // Without a static default-exported object the command imports the config, and fails there.
        // @behaviour CFG-LOAD-014
        test(
          `${build.name}${flags.name}: a config that ${config.name} fails the command, naming the config file`,
          async () => {
            const files = { 'vector.config.ts': config.source, 'routes/hello.ts': helloRoute };
            await inProject(
              files,
              async (dir) => {
                const generated = await run(dir, [process.execPath, CLI_PATH, ...build.args, ...flags.args]);

                expect(generated.code).toBe(1);
                expect(generated.output).toMatch(
                  new RegExp(
                    `^Error: ${noConfigObject(escapeRegExp(join(dir, 'vector.config.ts')), config.detail).source}`,
                    'm'
                  )
                );
                expect(existsSync(join(dir, build.output))).toBe(false);
              },
              { linkFramework: true }
            );
          },
          TEST_TIMEOUT_MS
        );
      }
    }
  }

  for (const config of NO_CONFIG_OBJECT) {
    // The entry imports the config when it starts, so it checks the default export again there.
    // @behaviour CFG-LOAD-014
    test(
      `generate --entry: when the config is changed to one that ${config.name}, the entry exits 1 at startup naming the config file`,
      async () => {
        const files = { 'vector.config.ts': WORKING_CONFIG, 'routes/hello.ts': helloRoute };
        await inProject(
          files,
          async (dir) => {
            const generated = await run(dir, [process.execPath, CLI_PATH, 'generate', '--entry']);
            expect(generated.code).toBe(0);
            await writeFile(join(dir, 'vector.config.ts'), config.source);

            const started = await run(dir, [process.execPath, '.vector/entry.generated.ts']);

            expect(started.code).toBe(1);
            expect(started.output).toMatch(noConfigObject(escapeRegExp('vector.config.ts'), config.detail));
            expect(started.output).not.toContain('Listening on');
          },
          { linkFramework: true }
        );
      },
      TEST_TIMEOUT_MS
    );
  }
});
