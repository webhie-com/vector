// VEC-101: `vector build` and `vector compile` accept the same options, in the same forms
// (`vector build --help`, `vector compile --help`). Before the fix `build` passed `-e=secret.ts`
// on to `bun build` (excluding nothing) and took `--config --routes` as a config named `--routes`.
import { describe, expect, it } from 'bun:test';
import { existsSync } from 'node:fs';
import { readdir, rm } from 'node:fs/promises';
import {
  type GenerateBuildCliDeps,
  parseBuildCliArgs,
  parseCompileCliArgs,
  runBuildCli,
  runCompileCli,
  runGenerateCli,
} from '../../../src/cli/generate-build';
import type { BunCompilerCapabilities } from '../../../src/utils/bun-compiler';
import { makeTempDir } from '../../helpers/tmp';

const STABLE_BUN: BunCompilerCapabilities = {
  hasAotCompile: false,
  hasCompileSubcommand: false,
  hasBytecodeOrder: true,
  recordOrderFlag: '--aot-record-order',
  aotOrderFlag: '--order',
};

/** Every value option both commands document, with the parsed field it sets. */
const SHARED_OPTIONS = [
  { field: 'configPath', names: ['-c', '--config'], value: './config/app.config.ts' },
  { field: 'routesDir', names: ['-r', '--routes'], value: './api' },
  { field: 'outfile', names: ['-o', '--outfile'], value: 'out/server' },
  { field: 'routesOut', names: ['--out', '--routes-out'], value: 'gen/routes.ts' },
  { field: 'customEntry', names: ['--entry'], value: './src/api.ts' },
  { field: 'entryOut', names: ['--entry-out'], value: 'gen/entry.ts' },
  { field: 'exclude', names: ['-e', '--exclude'], value: 'secret.ts' },
  { field: 'vectorImport', names: ['--vector-import'], value: 'my-vector/static' },
] as const;

type ParseResult = { ok: true; args: object } | { ok: false; message: string };

const COMMANDS: Array<{ command: string; parse: (argv: string[]) => ParseResult }> = [
  { command: 'build', parse: parseBuildCliArgs },
  { command: 'compile', parse: parseCompileCliArgs },
];

/** The parsed options of a successful parse; fails the test with the parser's message otherwise. */
function argsOf(result: ParseResult): Record<string, unknown> {
  if (!result.ok) {
    throw new Error(`expected the arguments to parse, got: ${result.message}`);
  }
  return { ...result.args };
}

function parsedValue(field: string, value: string): unknown {
  return field === 'exclude' ? [value] : value;
}

describe('vector build and vector compile share one option parser', () => {
  for (const { command, parse } of COMMANDS) {
    for (const option of SHARED_OPTIONS) {
      for (const name of option.names) {
        // @behaviour BUILD-011
        it(`${command}: ${name} <value> and ${name}=<value> set ${option.field}`, () => {
          for (const argv of [[name, option.value], [`${name}=${option.value}`]]) {
            const args = argsOf(parse(argv));
            expect(args[option.field], argv.join(' ')).toEqual(parsedValue(option.field, option.value));
            expect(args.forwardedFlags, argv.join(' ')).toEqual([]);
          }
        });

        // @behaviour BUILD-011
        it(`${command}: ${name} without a value, with an empty value, or followed by another flag fails`, () => {
          const failure: ParseResult = { ok: false, message: `Option '${name}' requires a non-empty value` };
          for (const argv of [
            [name],
            [name, ''],
            [`${name}=`],
            [name, '--routes', 'api'],
            [name, '-r', 'api'],
            [name, '--minify'],
            [name, '-'],
          ]) {
            expect(parse(argv), JSON.stringify(argv)).toEqual(failure);
          }
        });

        // @behaviour BUILD-011
        it(`${command}: ${name}=<value> accepts a value that starts with -`, () => {
          expect(argsOf(parse([`${name}=-dashed`]))[option.field]).toEqual(parsedValue(option.field, '-dashed'));
        });

        if (name.length === 2) {
          // @behaviour BUILD-011
          it(`${command}: ${name}<value> (attached) sets ${option.field} instead of reaching Bun`, () => {
            for (const value of [option.value, '-dashed']) {
              const args = argsOf(parse([`${name}${value}`]));
              expect(args[option.field], `${name}${value}`).toEqual(parsedValue(option.field, value));
              expect(args.forwardedFlags, `${name}${value}`).toEqual([]);
            }
          });
        }
      }
    }

    // @behaviour BUILD-011
    it(`${command}: -e/--exclude is repeatable in every form`, () => {
      const args = argsOf(parse(['-e', 'a.ts', '-e=b.ts', '--exclude', 'c/**', '--exclude=d.ts', '-ee.ts']));
      expect(args.exclude).toEqual(['a.ts', 'b.ts', 'c/**', 'd.ts', 'e.ts']);
    });
  }

  // @behaviour BUILD-011
  it('build and compile read the same values from the same arguments', () => {
    const argv = [
      '-c=./config/app.config.ts',
      '--routes',
      './api',
      '-o=out/server',
      '--out=gen/routes.ts',
      '--entry-out',
      'gen/entry.ts',
      '-e=secret.ts',
      '--exclude',
      'internal/**',
      '--vector-import=my-vector/static',
      './src/api.ts',
    ];
    const pick = (args: Record<string, unknown>) =>
      Object.fromEntries(
        ['customEntry', 'forwardedFlags', ...SHARED_OPTIONS.map((o) => o.field)].map((f) => [f, args[f]])
      );
    const buildArgs = pick(argsOf(parseBuildCliArgs(argv)));
    expect(buildArgs).toEqual(pick(argsOf(parseCompileCliArgs(argv))));
    expect(buildArgs).toEqual({
      configPath: './config/app.config.ts',
      routesDir: './api',
      outfile: 'out/server',
      routesOut: 'gen/routes.ts',
      customEntry: './src/api.ts',
      entryOut: 'gen/entry.ts',
      exclude: ['secret.ts', 'internal/**'],
      vectorImport: 'my-vector/static',
      forwardedFlags: [],
    });
  });

  for (const [command, run] of [
    ['build', runBuildCli],
    ['compile', runCompileCli],
  ] as const) {
    // @behaviour BUILD-011
    it(`vector ${command} --config --routes api exits 2 without generating anything`, async () => {
      const dir = await makeTempDir(`vec-${command}-flag-value-`);
      try {
        const logs: string[] = [];
        let spawned = 0;
        const deps: GenerateBuildCliDeps = {
          cwd: dir,
          log: (message) => logs.push(message),
          spawn: () => {
            spawned += 1;
            return { exitCode: 0 };
          },
          capabilities: STABLE_BUN,
        };

        expect(await run(['--config', '--routes', 'api'], deps)).toBe(2);
        expect(logs[0]).toBe("Error: Option '--config' requires a non-empty value");
        expect(logs.join('\n')).toContain(`Usage: vector ${command}`);
        expect(spawned).toBe(0);
        expect(existsSync(dir) && (await readdir(dir))).toEqual([]);
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    });
  }
});

describe('vector generate checks option values by the same rules', () => {
  const GENERATE_VALUE_OPTIONS = [
    '-c',
    '--config',
    '-r',
    '--routes',
    '-o',
    '--out',
    '-e',
    '--exclude',
    '--entry-out',
    '--vector-import',
  ];

  for (const name of GENERATE_VALUE_OPTIONS) {
    // @behaviour GEN-012
    it(`generate: ${name} without a value, with an empty value, or followed by another flag exits 2`, async () => {
      const dir = await makeTempDir('vec-generate-flag-value-');
      try {
        for (const argv of [
          [name],
          [name, ''],
          [`${name}=`],
          [name, '--routes', 'api'],
          [name, '-r', 'api'],
          [name, '-'],
        ]) {
          const logs: string[] = [];
          const code = await runGenerateCli(argv, { cwd: dir, log: (message) => logs.push(message) });
          expect({ argv, code, error: logs[0] }).toEqual({
            argv,
            code: 2,
            error: `Error: Option '${name}' requires a non-empty value`,
          });
          expect(logs.join('\n')).toContain('Usage: vector generate');
        }
        expect(await readdir(dir)).toEqual([]);
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    });
  }
});
