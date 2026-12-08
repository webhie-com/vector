// VEC-101: the manifest `generate`, `build` and `compile` write leaves out every file the running
// app would leave out (the config's `routeExcludePatterns`, however the config builds that list)
// plus every `-e/--exclude` pattern ("Additional exclude glob pattern" in `--help`).
import { afterAll, describe, expect, it } from 'bun:test';
import { existsSync } from 'node:fs';
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { runBuildCli, runCompileCli, runGenerateCli } from '../../../src/cli/generate-build';
import type { BunCompilerCapabilities } from '../../../src/utils/bun-compiler';
import { makeTempDir } from '../../helpers/tmp';

const STABLE_BUN: BunCompilerCapabilities = {
  hasAotCompile: false,
  hasCompileSubcommand: false,
  hasBytecodeOrder: true,
  recordOrderFlag: '--aot-record-order',
  aotOrderFlag: '--order',
};

const ROUTE_FILES = ['public', 'internal/admin', 'other', 'another', 'more/deep', 'last', 'attached'];

/**
 * Config files whose runtime `routeExcludePatterns` is `['internal/**']`, written in the ways a
 * config can build that list. `literal` is the control the static reader always handled.
 */
const CONFIG_SHAPES: Array<{ name: string; file: string; source: string }> = [
  { name: 'literal', file: 'vector.config.ts', source: `export default { routeExcludePatterns: ['internal/**'] };` },
  {
    name: 'spread of a variable',
    file: 'vector.config.ts',
    source: `const base = ['internal/**'];\nexport default { routeExcludePatterns: [...base] };`,
  },
  {
    name: 'a variable',
    file: 'vector.config.ts',
    source: `const base = ['internal/**'];\nexport default { routeExcludePatterns: base };`,
  },
  {
    name: 'pushed after definition',
    file: 'vector.config.ts',
    source: `const cfg = { routeExcludePatterns: [] as string[] };\ncfg.routeExcludePatterns.push('internal/**');\nexport default cfg;`,
  },
  {
    name: 'mutated through an alias',
    file: 'vector.config.ts',
    source: `const cfg = { routeExcludePatterns: ['placeholder.ts'] };\nconst list = cfg.routeExcludePatterns;\nlist[0] = 'internal/**';\nexport default cfg;`,
  },
  {
    name: 'mutated by a function it is passed to',
    file: 'vector.config.ts',
    source: `function lockDown(config: { routeExcludePatterns: string[] }) {\n  config.routeExcludePatterns.push('internal/**');\n}\nconst cfg = { routeExcludePatterns: [] as string[] };\nlockDown(cfg);\nexport default cfg;`,
  },
  {
    name: 'an escaped string value',
    file: 'vector.config.ts',
    source: `export default { routeExcludePatterns: ['\\x69nternal/\\u{2a}\\u002a'] };`,
  },
  {
    name: 'an escaped key',
    file: 'vector.config.ts',
    source: `export default { routeExcludePatterns: [], 'routeExcludePattern\\x73': ['internal/**'] };`,
  },
  {
    name: 'a computed key',
    file: 'vector.config.ts',
    source: `const key = 'routeExcludePatterns';\nexport default { routeExcludePatterns: [], [key]: ['internal/**'] };`,
  },
  {
    name: 'CommonJS, mutated after export',
    file: 'vector.config.cjs',
    source: `module.exports = { routeExcludePatterns: [] };\nmodule.exports.routeExcludePatterns.push('internal/**');`,
  },
  {
    name: 'CommonJS, changed through this',
    file: 'vector.config.cjs',
    source: `exports.routeExcludePatterns = [];\nthis.routeExcludePatterns.push('internal/**');`,
  },
  {
    name: 'changed by eval',
    file: 'vector.config.ts',
    source: `const cfg = { routeExcludePatterns: [] as string[] };\neval("cfg.routeExcludePatterns.push('internal/**')");\nexport default cfg;`,
  },
  { name: 'JSON', file: 'vector.config.json', source: `{"routeExcludePatterns":["internal/**"]}` },
];

/** `-e/--exclude` argument sets and the route files each one adds to the exclusions. */
const CLI_EXCLUDES: Array<{ name: string; args: string[]; excludes: string[] }> = [
  { name: 'no -e', args: [], excludes: [] },
  { name: 'one -e', args: ['-e', 'other.ts'], excludes: ['other'] },
  {
    name: 'repeated -e in every form',
    args: ['-e', 'other.ts', '-e=another.ts', '--exclude', 'more/**', '--exclude=last.ts', '-eattached.ts'],
    excludes: ['other', 'another', 'more/deep', 'last', 'attached'],
  },
];

const dirs: string[] = [];
afterAll(async () => {
  await Promise.all(dirs.map((dir) => rm(dir, { recursive: true, force: true })));
});

async function project(files: Record<string, string>): Promise<string> {
  const dir = await makeTempDir('vec-gen-excludes-');
  dirs.push(dir);
  for (const [file, contents] of Object.entries(files)) {
    await mkdir(dirname(join(dir, file)), { recursive: true });
    await writeFile(join(dir, file), contents);
  }
  return dir;
}

function routeFiles(routesDir = 'routes'): Record<string, string> {
  return Object.fromEntries(
    ROUTE_FILES.map((name) => [`${routesDir}/${name}.ts`, `export default () => '${name}';\n`])
  );
}

/** The route paths listed in a generated manifest, sorted. */
async function manifestRoutes(path: string): Promise<string[]> {
  const manifest = await readFile(path, 'utf8');
  return [...manifest.matchAll(/defaultPath: "\/([^"]+)"/g)].map((match) => match[1] ?? '').sort();
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function expectedRoutes(excluded: readonly string[]): string[] {
  return ROUTE_FILES.filter((name) => !excluded.includes(name)).sort();
}

async function failOnError(run: Promise<number>, logs: string[]): Promise<void> {
  const code = await run;
  if (code !== 0) {
    throw new Error(`exit ${code}:\n${logs.join('\n')}`);
  }
}

describe('generate: -e patterns are added to the config routeExcludePatterns', () => {
  for (const shape of CONFIG_SHAPES) {
    for (const cli of CLI_EXCLUDES) {
      // @behaviour GEN-010 GEN-011
      it(`config ${shape.name}, ${cli.name}`, async () => {
        const dir = await project({ [shape.file]: shape.source, ...routeFiles() });
        const logs: string[] = [];

        await failOnError(
          runGenerateCli(['--config', shape.file, ...cli.args], { cwd: dir, log: (m) => logs.push(m) }),
          logs
        );

        expect(await manifestRoutes(join(dir, '.vector', 'routes.generated.ts'))).toEqual(
          expectedRoutes(['internal/admin', ...cli.excludes])
        );
      });
    }
  }
});

describe('build and compile: -e patterns are added to the config routeExcludePatterns', () => {
  const spread = CONFIG_SHAPES.find((shape) => shape.name === 'spread of a variable');
  const repeated = CLI_EXCLUDES.at(-1);
  if (!spread || !repeated) throw new Error('fixture missing');

  for (const [command, run] of [
    ['build', runBuildCli],
    ['compile', runCompileCli],
  ] as const) {
    // @behaviour GEN-010
    it(`${command}: config ${spread.name}, ${repeated.name}`, async () => {
      const dir = await project({ [spread.file]: spread.source, ...routeFiles() });
      const logs: string[] = [];

      await failOnError(
        run(repeated.args, {
          cwd: dir,
          log: (m) => logs.push(m),
          spawn: () => ({ exitCode: 0 }),
          capabilities: STABLE_BUN,
        }),
        logs
      );

      expect(await manifestRoutes(join(dir, '.vector', 'routes.generated.ts'))).toEqual(
        expectedRoutes(['internal/admin', ...repeated.excludes])
      );
    });
  }
});

describe('generate and build: a config they cannot read, or a value of the wrong type, fails the command', () => {
  interface BadConfig {
    name: string;
    file: string;
    /** `null` puts a directory at the config path. */
    contents: string | null;
    error: (path: string) => RegExp;
  }
  const wrongType = (field: string, expected: string) => (path: string) =>
    new RegExp(`^Error: Config file ${escapeRegExp(path)}: ${field} must be ${expected}$`);

  /** Config files `ConfigLoader` refuses, with or without `--routes` and `-e`. */
  const UNREADABLE: BadConfig[] = [
    {
      name: 'malformed JSON',
      file: 'vector.config.json',
      contents: `{"routeExcludePatterns":["internal/**"],}`,
      error: (path) => new RegExp(`^Error: Failed to load config from ${escapeRegExp(path)}: JSON Parse error`),
    },
    {
      name: 'JSON that is not an object',
      file: 'vector.config.json',
      contents: `["internal/**"]`,
      error: (path) => new RegExp(`^Error: Config file ${escapeRegExp(path)} must default-export a config object$`),
    },
    {
      name: 'a directory at the config path',
      file: 'vector.config.ts',
      contents: null,
      error: (path) => new RegExp(`^Error: Failed to load config from ${escapeRegExp(path)}: `),
    },
  ];
  /** Configs that load but whose `routesDir` or `routeExcludePatterns` has the wrong type. */
  const WRONG_TYPE: BadConfig[] = [
    {
      name: 'JSON routeExcludePatterns that is a string',
      file: 'vector.config.json',
      contents: `{"routeExcludePatterns":"internal/**"}`,
      error: wrongType('routeExcludePatterns', 'an array of strings'),
    },
    {
      name: 'JSON routeExcludePatterns with a number in it',
      file: 'vector.config.json',
      contents: `{"routeExcludePatterns":["internal/**", 1]}`,
      error: wrongType('routeExcludePatterns', 'an array of strings'),
    },
    {
      name: 'JSON routeExcludePatterns that is null',
      file: 'vector.config.json',
      contents: `{"routeExcludePatterns":null}`,
      error: wrongType('routeExcludePatterns', 'an array of strings'),
    },
    {
      name: 'JSON routesDir that is a number',
      file: 'vector.config.json',
      contents: `{"routesDir":5}`,
      error: wrongType('routesDir', 'a string'),
    },
    {
      name: 'TypeScript routeExcludePatterns that is a string',
      file: 'vector.config.ts',
      contents: `export default { routeExcludePatterns: 'internal/**' as unknown as string[] };`,
      error: wrongType('routeExcludePatterns', 'an array of strings'),
    },
  ];
  const CASES = [
    ...UNREADABLE.flatMap((config) =>
      [[], ['--routes', 'routes', '-e', 'other.ts']].map((flags) => ({ config, flags }))
    ),
    ...WRONG_TYPE.map((config) => ({ config, flags: [] as string[] })),
  ];

  for (const { config, flags } of CASES) {
    for (const [command, run] of [
      ['generate', runGenerateCli],
      [
        'build --no-compile --entry ./src/api.ts',
        (argv: string[], deps: object) => runBuildCli(['--no-compile', '--entry', './src/api.ts', ...argv], deps),
      ],
    ] as const) {
      // @behaviour GEN-013
      it(`${command} ${['--config', config.file, ...flags].join(' ')}: ${config.name} exits 1 and writes no manifest`, async () => {
        const dir = await project({ ...routeFiles(), 'src/api.ts': `import '../.vector/routes.generated';\n` });
        if (config.contents === null) {
          await mkdir(join(dir, config.file));
        } else {
          await writeFile(join(dir, config.file), config.contents);
        }
        const logs: string[] = [];
        let spawned = false;

        const code = await run(['--config', config.file, ...flags], {
          cwd: dir,
          log: (m: string) => logs.push(m),
          spawn: () => {
            spawned = true;
            return { exitCode: 0 };
          },
          capabilities: STABLE_BUN,
        });

        expect(code, logs.join('\n')).toBe(1);
        expect(logs.join('\n')).toMatch(config.error(join(dir, config.file)));
        expect(spawned).toBe(false);
        expect(existsSync(join(dir, '.vector'))).toBe(false);
      });
    }
  }
});

describe('generate: once the config is imported, both values come from it', () => {
  // The source settles `routeExcludePatterns` as `[]` but not `routesDir`, so the config is imported
  // for `routesDir`; reading it adds `internal/**`, which only the loaded list has.
  // @behaviour GEN-011
  it('a routesDir getter that adds to routeExcludePatterns', async () => {
    const dir = await project({
      'vector.config.ts': `export default {
  routeExcludePatterns: [] as string[],
  get routesDir() {
    this.routeExcludePatterns.push('internal/**');
    return './routes';
  },
};`,
      ...routeFiles(),
    });
    const logs: string[] = [];

    await failOnError(runGenerateCli(['-e', 'other.ts'], { cwd: dir, log: (m) => logs.push(m) }), logs);

    expect(await manifestRoutes(join(dir, '.vector', 'routes.generated.ts'))).toEqual(
      expectedRoutes(['internal/admin', 'other'])
    );
  });
});

describe('generate: a routesDir the config changes after defining it', () => {
  for (const [name, statements] of [
    ['through an alias', `const alias = cfg;\nalias.routesDir = './api';`],
    [
      'in a function it is passed to',
      `function relocate(c: { routesDir: string }) { c.routesDir = './api'; }\nrelocate(cfg);`,
    ],
  ]) {
    // @behaviour GEN-011
    it(`is read from the config at runtime (${name})`, async () => {
      const dir = await project({
        'vector.config.ts': `const cfg = { routesDir: './routes' };\n${statements}\nexport default cfg;`,
        'routes/decoy.ts': `export default () => 'decoy';\n`,
        'api/public.ts': `export default () => 'public';\n`,
      });
      const logs: string[] = [];

      await failOnError(runGenerateCli([], { cwd: dir, log: (m) => logs.push(m) }), logs);

      expect(await manifestRoutes(join(dir, '.vector', 'routes.generated.ts'))).toEqual(['public']);
    });
  }
});

describe('generate: short options accept the = form', () => {
  // @behaviour GEN-012
  it('-c=, -r=, -o= and -e= behave like their long forms', async () => {
    const dir = await project({
      'config/app.config.ts': `export default { routesDir: './routes', routeExcludePatterns: ['internal/**'] };`,
      'routes/decoy.ts': `export default () => 'decoy';\n`,
      ...routeFiles('api'),
    });
    const logs: string[] = [];

    await failOnError(
      runGenerateCli(['-c=config/app.config.ts', '-r=api', '-o=gen/routes.ts', '-e=other.ts', '-e', 'another.ts'], {
        cwd: dir,
        log: (m) => logs.push(m),
      }),
      logs
    );

    expect(await manifestRoutes(join(dir, 'gen', 'routes.ts'))).toEqual(
      expectedRoutes(['internal/admin', 'other', 'another'])
    );
  });
});
