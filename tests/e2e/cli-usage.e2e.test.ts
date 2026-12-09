// VEC-119: what the `vector` CLI prints, and how it exits, for help, version and usage errors.
// Written from `vector --help`, the per-command `--help` texts, docs/cli-and-discovery.md
// (Flags), docs/checkpoints.md (CLI Reference, Exit Codes) and CHANGELOG.md, against the BUILT CLI
// (`bun run build`) run as a real process. None of these commands starts a server; the `dev` and
// `start` usage errors run through `startCli`, so one that starts a server fails at once instead of
// hanging the test.
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { type RunResult, startCli, type VectorProject, vectorProject } from '../harness';
import { startupFailure } from './support/cli';

const REPO_ROOT = join(import.meta.dir, '..', '..');
const TEST_TIMEOUT_MS = 60_000;
const VERSION = (JSON.parse(readFileSync(join(REPO_ROOT, 'package.json'), 'utf8')) as { version: string }).version;

const COMMANDS = ['dev', 'start', 'generate', 'build', 'compile', 'checkpoint'];
/** The global options, as `-short, --long` (or `--long` alone) in the usage text. */
const GLOBAL_OPTIONS = [
  /-p, --port\b/,
  /-H, --host\b/,
  /-r, --routes\b/,
  /-w, --watch\b/,
  /-c, --config\b/,
  /\s--cors\b/,
  /\s--no-cors\b/,
  /-h, --help\b/,
  /-v, --version\b/,
];
const STACK_FRAME = /^\s+at\s/m;

let project: VectorProject;

beforeAll(async () => {
  // An empty project: no vector.config.ts, no routes. Nothing here may need either.
  project = await vectorProject();
});

afterAll(async () => {
  await project?.remove();
});

const vector = (...args: string[]): Promise<RunResult> => project.vector(args);
/** A `test.each` row as argv. Bun's types add a `done` callback, which rest parameters never get. */
const argv = (row: unknown[]): string[] => row as string[];

/** The command names listed under `Commands:`, in order. */
function listedCommands(usage: string): string[] {
  const section = usage.split(/^Commands:$/m)[1]?.split(/^Options:$/m)[0] ?? '';
  return [...section.matchAll(/^ {2}(\S+)/gm)].map((match) => match[1] ?? '');
}

describe('vector --help', () => {
  // @behaviour CLI-001 CKPT-OPTIN-013
  test.each(['--help', '-h'])(
    'vector %s prints usage with every command and global option to stdout and exits 0',
    async (flag) => {
      const result = await vector(flag);

      expect(result.code).toBe(0);
      expect(result.stderr).toBe('');
      expect(result.stdout).toContain('Usage: vector');
      expect(listedCommands(result.stdout)).toEqual(COMMANDS);
      for (const option of GLOBAL_OPTIONS) {
        expect(result.stdout).toMatch(option);
      }
      expect(result.stdout).toMatch(/^ {2}checkpoint\s+\[experimental\]/m);
    },
    TEST_TIMEOUT_MS
  );

  // @behaviour CLI-030
  test.each([
    ['dev', '--help'],
    ['start', '--help'],
    ['dev', '-h'],
    ['start', '-h'],
  ])(
    'vector %s %s prints the global usage and exits 0',
    async (command, flag) => {
      const global = await vector('--help');
      const result = await vector(command, flag);

      expect(result.code).toBe(0);
      expect(result.stdout.trim()).toBe(global.stdout.trim());
    },
    TEST_TIMEOUT_MS
  );

  // VEC-125: a `-h` with no value after it is help, wherever the command is: before a flag, before
  // `--`, or before the command itself. (`-h <value>` is a usage error; see CLI-004 below.)
  // @behaviour CLI-004 CLI-030
  test.each([
    ['start', '-h', '--port', '3000'],
    ['dev', '-h', '--', '0.0.0.0'],
    ['-h', 'start'],
    // VEC-147: short flags grouped after `-h` are flags, not an attached host.
    ['start', '-hw'],
  ])(
    'vector %s %s ... prints the global usage and exits 0',
    async (...row) => {
      const global = await vector('--help');
      const result = await vector(...argv(row));

      expect(result.code).toBe(0);
      expect(result.stdout.trim()).toBe(global.stdout.trim());
    },
    TEST_TIMEOUT_MS
  );

  // VEC-147: `--help` never meant `--host`, so it prints the usage whatever follows it; only `-h`
  // gives the hint.
  // @behaviour CLI-036
  test.each([
    ['--help', '0.0.0.0', 'start'],
    ['--help', 'bogus'],
    ['bogus', '--help'],
    ['start', '0.0.0.0', '--help'],
  ])(
    'vector %s %s ... prints the global usage and exits 0',
    async (...row) => {
      const global = await vector('--help');
      const result = await vector(...argv(row));

      expect(result.code).toBe(0);
      expect(result.stderr).toBe('');
      expect(result.stdout.trim()).toBe(global.stdout.trim());
    },
    TEST_TIMEOUT_MS
  );
});

describe('vector --version', () => {
  // @behaviour CLI-002
  test.each(['--version', '-v'])(
    'vector %s prints the installed package version and exits 0',
    async (flag) => {
      const result = await vector(flag);

      expect(result.code).toBe(0);
      expect(result.stdout.trim()).toBe(VERSION);
      expect(result.stderr).toBe('');
    },
    TEST_TIMEOUT_MS
  );
});

describe('usage errors exit 2 with the error and usage on stderr', () => {
  /**
   * `-h <value>`, the old spelling of `--host <value>`, must fail with the hint (exit 2), printing
   * nothing on stdout: no usage, and no `Listening on`.
   */
  async function expectHostHint(args: string[]): Promise<void> {
    const result = await vector(...args);

    expect(result.code).toBe(2);
    expect(result.stderr).toContain('-h is now --help; use -H/--host');
    expect(result.stdout).toBe('');
    expect(result.stderr).not.toMatch(STACK_FRAME);
  }

  // @behaviour CLI-004
  test.each([
    ['-h', '0.0.0.0'],
    ['-h', 'localhost'],
    ['-h', '127.0.0.1', 'start'],
    ['-h', '0.0.0.0', 'dev'],
  ])(
    'vector %s %s ... exits 2 with the -h hint and serves nothing',
    (...row) => expectHostHint(argv(row)),
    TEST_TIMEOUT_MS
  );

  // VEC-125: after the command too, so `vector start -h 0.0.0.0` (the old way to set the host,
  // e.g. in a Dockerfile) fails with the hint instead of printing the usage and exiting 0.
  // @behaviour CLI-004
  test.each([
    ['start', '-h', '127.0.0.1'],
    ['dev', '-h', '0.0.0.0'],
  ])(
    'vector %s %s %s exits 2 with the -h hint and serves nothing',
    (...row) => expectHostHint(argv(row)),
    TEST_TIMEOUT_MS
  );

  // VEC-147: with the value attached too (`-h=<value>`, `-h<value>`), which exited 2 with a generic
  // `Unknown option '='` (or `'0'`) error instead.
  // @behaviour CLI-004
  test.each([
    [['start', '-h=1.2.3.4']],
    [['dev', '-h0.0.0.0']],
    [['start', '-hlocalhost']],
    [['-h=0.0.0.0']],
    [['-h0.0.0.0', 'start']],
  ])('vector %p exits 2 with the -h hint and serves nothing', (args) => expectHostHint(args), TEST_TIMEOUT_MS);

  // @behaviour CLI-005
  test.each([['--bogus'], ['start', '--bogus'], ['dev', '--no-such-flag'], ['start', '-x'], ['--port=0', '--verbose']])(
    'an unknown flag (vector %s ...) exits 2 naming it, with usage on stderr and nothing on stdout',
    async (...row) => {
      const args = argv(row);
      const result = await vector(...args);
      const flag = args.at(-1) ?? '';

      expect(result.code).toBe(2);
      expect(result.stderr).toContain(flag);
      expect(result.stderr).toContain('Usage: vector');
      expect(result.stdout).toBe('');
      expect(result.stderr).not.toMatch(STACK_FRAME);
    },
    TEST_TIMEOUT_MS
  );

  // @behaviour CLI-006
  test.each(['bogus', 'serve', 'deploy', 'Start'])(
    'an unknown command (vector %s) exits 2 naming it, with usage on stderr and nothing on stdout',
    async (command) => {
      const result = await vector(command);

      expect(result.code).toBe(2);
      expect(result.stderr).toContain(command);
      expect(result.stderr).toContain('Usage: vector');
      expect(result.stdout).toBe('');
      expect(result.stderr).not.toMatch(STACK_FRAME);
    },
    TEST_TIMEOUT_MS
  );
});

describe('dev and start take no argument after the command', () => {
  const HOST_HINT = '(use -H/--host to set the host)';
  const PORT_HINT = '(use -p/--port to set the port)';

  // VEC-147: `vector start 0.0.0.0` ignored the host and served on localhost, with no error.
  // `startCli` passes `--host 127.0.0.1 --port 0` before `args`, so a CLI that still ignores the
  // argument starts on a port of its own, and `startupFailure` fails the test with it.
  // @behaviour CLI-035
  test.each([
    ['start', ['0.0.0.0'], `0.0.0.0 ${HOST_HINT}`],
    ['dev', ['localhost'], `localhost ${HOST_HINT}`],
    ['start', ['::'], `:: ${HOST_HINT}`],
    ['start', ['8080'], `8080 ${PORT_HINT}`],
    ['dev', ['--no-watch', 'api'], 'api'],
    ['start', ['--', '0.0.0.0'], `0.0.0.0 ${HOST_HINT}`],
    ['start', ['--', '-h0.0.0.0'], '-h0.0.0.0'],
  ] as const)(
    'vector %s %p exits 2 naming the argument, with the usage, and serves nothing',
    async (command, args, named) => {
      const report = await startupFailure(startCli(command, { args: [...args] }));

      expect(report).toMatch(/exited \(2\) before a new readiness line/);
      expect(report.split('\n')).toContain(`Unexpected argument: ${named}`);
      expect(report).toContain('Usage: vector');
      expect(report).not.toContain('Listening on');
      expect(report).not.toMatch(STACK_FRAME);
    },
    TEST_TIMEOUT_MS
  );
});

describe('generate, build and compile --help', () => {
  /** Options each command's help documents (cli: vector <command> --help). */
  const COMMAND_OPTIONS: Record<string, RegExp[]> = {
    generate: [/-c, --config\b/, /-r, --routes\b/, /-o, --out\b/, /-e, --exclude\b/, /--entry\b/, /--vector-import\b/],
    build: [
      /-c, --config\b/,
      /-r, --routes\b/,
      /-o, --outfile\b/,
      /--out\b/,
      /--routes-out\b/,
      /--entry\b/,
      /--entry-out\b/,
      /-e, --exclude\b/,
      /--compile\b/,
      /--aot\b/,
      /--trim\b/,
      /--disallow-code-generation-from-strings\b/,
      /--vector-import\b/,
    ],
    compile: [
      /-c, --config\b/,
      /-r, --routes\b/,
      /-o, --outfile\b/,
      /--out\b/,
      /--routes-out\b/,
      /--entry\b/,
      /--entry-out\b/,
      /-e, --exclude\b/,
      /--aot \/ --no-aot\b/,
      /--record-order\b/,
      /--order\b/,
      /--explain\b/,
      /--vector-import\b/,
    ],
  };

  for (const [command, options] of Object.entries(COMMAND_OPTIONS)) {
    // @behaviour GEN-009 BUILD-010 COMPILE-011
    test.each(['--help', '-h'])(
      `vector ${command} %s prints its own usage and exits 0 without writing anything`,
      async (flag) => {
        const result = await vector(command, flag);

        expect(result.code).toBe(0);
        expect(result.stdout).toContain(`Usage: vector ${command}`);
        for (const option of options) {
          expect(result.stdout).toMatch(option);
        }
        expect(existsSync(join(project.dir, '.vector'))).toBe(false);
        expect(existsSync(join(project.dir, 'dist'))).toBe(false);
      },
      TEST_TIMEOUT_MS
    );
  }

  // VEC-125: these commands take no --host, and build and compile read a positional entry, so for
  // them `-h <value>` after the command is help, not the -h hint that dev and start give.
  // @behaviour CLI-004
  test.each(Object.keys(COMMAND_OPTIONS))(
    'vector %s -h 0.0.0.0 prints its own usage and exits 0 without writing anything',
    async (command) => {
      const result = await vector(command, '-h', '0.0.0.0');

      expect(result.code).toBe(0);
      expect(result.stdout).toContain(`Usage: vector ${command}`);
      expect(result.stderr).not.toContain('-h is now --help');
      expect(existsSync(join(project.dir, '.vector'))).toBe(false);
      expect(existsSync(join(project.dir, 'dist'))).toBe(false);
    },
    TEST_TIMEOUT_MS
  );
});

describe('vector checkpoint --help', () => {
  // @behaviour CKPT-OPTIN-014
  test('says checkpoints are experimental, how to opt in, and lists --experimental', async () => {
    const result = await vector('checkpoint', '--help');

    expect(result.code).toBe(0);
    expect(result.stdout).toContain('Checkpoints are experimental');
    expect(result.stdout).toContain('--experimental');
    expect(result.stdout).toContain('experimental: { checkpoints: true }');
    expect(result.stdout).toMatch(/^\s+--experimental\s+\S/m);
  });

  // @behaviour CKPT-OPTIN-012
  test.each([
    ['--help'],
    ['-h'],
    ['publish', '--help'],
    ['publish', '--version', '1.0.0', '-h'],
    ['list', '-h'],
    ['activate', '1.0.0', '--help'],
    ['activate', '-h', '1.0.0'],
    ['rollback', '--help'],
    ['remove', '1.0.0', '-h'],
  ])(
    'vector checkpoint %s ... prints the checkpoint usage and exits 0 without the opt-in or touching storage',
    async (...row) => {
      const result = await vector('checkpoint', ...argv(row));

      expect(result.code).toBe(0);
      expect(result.stdout).toContain('Usage: vector checkpoint');
      expect(result.output).not.toMatch(/^Error:/m);
      expect(existsSync(join(project.dir, '.vector'))).toBe(false);
    },
    TEST_TIMEOUT_MS
  );
});
