// VEC-101: what `vector generate`, `vector build` and `vector compile` produce serves exactly the
// routes the config and `-e/--exclude` leave in, however the config builds its exclude list.
// Written from `vector <command> --help` and docs/cli-and-discovery.md, against the BUILT CLI
// (`bun run build`); each artifact is started and asked for its routes.
import { describe, expect, test } from 'bun:test';
import { existsSync, realpathSync } from 'node:fs';
import { mkdir, rm, symlink, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { stripVTControlCharacters } from 'node:util';
import { track } from '../harness/live';
import { makeTempDir } from '../helpers/tmp';
import { waitFor } from '../helpers/wait';

const REPO_ROOT = join(import.meta.dir, '..', '..');
const CLI_PATH = join(REPO_ROOT, 'dist', 'cli.js');
const COMMAND_TIMEOUT_MS = 60_000;
const TEST_TIMEOUT_MS = 120_000;

function routeFile(path: string): string {
  return `import { route } from 'vector-framework';
export const handler = route({ method: 'GET', path: '${path}', expose: true }, () => ({ path: '${path}' }));
`;
}

/**
 * The server settings every config shares: the test picks the port through `PORT`. The fallback keeps
 * the config loadable when the CLI imports it at build time.
 */
const SERVER = `port: Number(process.env.PORT ?? 3000), hostname: '127.0.0.1'`;

async function inProject<T>(files: Record<string, string>, fn: (dir: string) => Promise<T>): Promise<T> {
  const dir = realpathSync(await makeTempDir('vec-route-exclusion-'));
  try {
    for (const [file, contents] of Object.entries(files)) {
      await mkdir(dirname(join(dir, file)), { recursive: true });
      await writeFile(join(dir, file), contents);
    }
    await mkdir(join(dir, 'node_modules'));
    await symlink(REPO_ROOT, join(dir, 'node_modules', 'vector-framework'), 'dir');
    return await fn(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

async function run(dir: string, argv: string[]): Promise<{ code: number; output: string }> {
  const proc = Bun.spawn(argv, {
    cwd: dir,
    stdin: 'ignore',
    stdout: 'pipe',
    stderr: 'pipe',
    timeout: COMMAND_TIMEOUT_MS,
  });
  const [stdout, stderr, code] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  return { code, output: stripVTControlCharacters(stdout + stderr) };
}

async function vector(dir: string, args: string[]): Promise<string> {
  const result = await run(dir, [process.execPath, CLI_PATH, ...args]);
  if (result.code !== 0) {
    throw new Error(`vector ${args.join(' ')} exited ${result.code}:\n${result.output}`);
  }
  return result.output;
}

function freePort(): number {
  const listener = Bun.listen({ hostname: '127.0.0.1', port: 0, socket: { data() {} } });
  const { port } = listener;
  listener.stop(true);
  return port;
}

/**
 * Start a server artifact with `PORT` set, wait until it answers `GET <readyPath>`, and return the
 * status it gives each of `paths`. The artifact is always stopped before this returns.
 */
async function statusesServedBy(
  dir: string,
  argv: string[],
  readyPath: string,
  paths: readonly string[]
): Promise<Record<string, number>> {
  const port = freePort();
  const proc = Bun.spawn(argv, {
    cwd: dir,
    env: { ...process.env, PORT: String(port), NODE_ENV: 'production' },
    stdin: 'ignore',
    stdout: 'pipe',
    stderr: 'pipe',
  });
  const stop = async () => {
    proc.kill('SIGKILL');
    await proc.exited;
  };
  track(stop);
  const output = Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text()]);
  try {
    const base = `http://127.0.0.1:${port}`;
    await waitFor(
      async () => {
        if (proc.exitCode !== null) {
          throw new Error(`exited ${proc.exitCode}`);
        }
        return (await fetch(`${base}${readyPath}`)).status === 200;
      },
      { timeoutMs: 30_000, intervalMs: 50 }
    ).catch(async (error) => {
      await stop();
      throw new Error(`${argv.join(' ')} did not serve ${readyPath}: ${error}\n${(await output).join('')}`);
    });
    const statuses: Record<string, number> = {};
    for (const path of paths) {
      statuses[path] = (await fetch(`${base}${path}`)).status;
    }
    return statuses;
  } finally {
    await stop();
  }
}

/** Config files whose runtime `routeExcludePatterns` is `['internal/**']`. */
const CONFIG_SHAPES = [
  {
    name: 'spreads a variable ([...base])',
    source: `const base = ['internal/**'];\nexport default { ${SERVER}, routeExcludePatterns: [...base] };\n`,
  },
  {
    name: 'pushes to its list after defining it',
    source: `const cfg = { ${SERVER}, routeExcludePatterns: [] as string[] };\ncfg.routeExcludePatterns.push('internal/**');\nexport default cfg;\n`,
  },
  {
    name: 'passes itself to a function that adds to its list',
    source: `function lockDown(config: { routeExcludePatterns: string[] }) {\n  config.routeExcludePatterns.push('internal/**');\n}\nconst cfg = { ${SERVER}, routeExcludePatterns: [] as string[] };\nlockDown(cfg);\nexport default cfg;\n`,
  },
  {
    name: 'writes the pattern with string escapes',
    source: `export default { ${SERVER}, routeExcludePatterns: ['\\x69nternal/\\u{2a}\\u002a'] };\n`,
  },
];

const PROBED = ['/public', '/internal/admin', '/other', '/another'];

describe('vector generate --entry: the entry serves only routes neither the config nor -e excludes', () => {
  for (const shape of CONFIG_SHAPES) {
    // @behaviour GEN-006 GEN-010 GEN-011 GEN-012
    test(
      `a config that ${shape.name}, with -e other.ts -e=another.ts`,
      async () => {
        const files = {
          'vector.config.ts': shape.source,
          'routes/public.ts': routeFile('/public'),
          'routes/internal/admin.ts': routeFile('/internal/admin'),
          'routes/other.ts': routeFile('/other'),
          'routes/another.ts': routeFile('/another'),
        };
        await inProject(files, async (dir) => {
          await vector(dir, ['generate', '--entry', '-e', 'other.ts', '-e=another.ts']);

          const statuses = await statusesServedBy(
            dir,
            [process.execPath, '.vector/entry.generated.ts'],
            '/public',
            PROBED
          );

          expect(statuses).toEqual({ '/public': 200, '/internal/admin': 404, '/other': 404, '/another': 404 });
        });
      },
      TEST_TIMEOUT_MS
    );
  }
});

describe('vector build and vector compile accept the same option forms', () => {
  // The config lives outside the default path and points at a decoy routes directory, so the
  // artifact only serves the right routes if `-c=`, `-r=` and both `-e` forms were all honoured.
  const files = {
    'config/app.config.ts': `const base = ['internal/**'];\nexport default { ${SERVER}, routesDir: './routes', routeExcludePatterns: [...base] };\n`,
    'routes/decoy.ts': routeFile('/decoy'),
    'api/public.ts': routeFile('/public'),
    'api/internal/admin.ts': routeFile('/internal/admin'),
    'api/secret.ts': routeFile('/secret'),
    'api/other.ts': routeFile('/other'),
    'api/attached.ts': routeFile('/attached'),
  };
  const shared = [
    '-c=config/app.config.ts',
    '-r=api',
    '--out=gen/routes.ts',
    '-e=secret.ts',
    '-e',
    'other.ts',
    '-eattached.ts',
  ];
  const BUILDS = [
    {
      name: 'build --no-compile',
      args: ['build', '--no-compile', '-o=out/server.js', ...shared],
      start: (dir: string) => [process.execPath, join(dir, 'out', 'server.js')],
      output: 'out/server.js',
    },
    {
      name: 'compile',
      args: ['compile', '-o=out/server', ...shared],
      start: (dir: string) => [join(dir, 'out', 'server')],
      output: 'out/server',
    },
  ];

  for (const build of BUILDS) {
    // @behaviour BUILD-006 BUILD-011 COMPILE-009 GEN-010
    test(
      `${build.name} -c= -r= -o= --out= -e= -e -e<glob>: the artifact serves only the routes left in`,
      async () => {
        await inProject(files, async (dir) => {
          await vector(dir, build.args);

          expect(existsSync(join(dir, build.output))).toBe(true);
          expect(existsSync(join(dir, 'gen', 'routes.ts'))).toBe(true);
          expect(existsSync(join(dir, '.vector', 'routes.generated.ts'))).toBe(false);

          const statuses = await statusesServedBy(dir, build.start(dir), '/public', [
            '/public',
            '/internal/admin',
            '/secret',
            '/other',
            '/attached',
            '/decoy',
          ]);

          expect(statuses).toEqual({
            '/public': 200,
            '/internal/admin': 404,
            '/secret': 404,
            '/other': 404,
            '/attached': 404,
            '/decoy': 404,
          });
        });
      },
      TEST_TIMEOUT_MS
    );
  }

  for (const command of ['build', 'compile']) {
    // @behaviour BUILD-011
    test(
      `${command} --config --routes api: exits 2 naming --config, and builds nothing`,
      async () => {
        await inProject(files, async (dir) => {
          const result = await run(dir, [process.execPath, CLI_PATH, command, '--config', '--routes', 'api']);

          expect(result.code).toBe(2);
          expect(result.output).toMatch(/^Error: Option '--config' requires a non-empty value$/m);
          expect(existsSync(join(dir, '.vector'))).toBe(false);
          expect(existsSync(join(dir, 'dist'))).toBe(false);
        });
      },
      TEST_TIMEOUT_MS
    );
  }
});

describe('a config file the CLI cannot read is imported, so the command fails closed', () => {
  // A JSON config with a trailing comma: before the fix the CLI treated it as having no
  // `routeExcludePatterns`, built anyway, and shipped `/internal/admin`.
  const files = {
    'vector.config.json': `{"routeExcludePatterns":["internal/**"],}`,
    'src/api.ts': `import '../.vector/routes.generated';\n`,
    'routes/public.ts': routeFile('/public'),
    'routes/internal/admin.ts': routeFile('/internal/admin'),
  };

  for (const args of [
    ['build', '--no-compile', '--config', 'vector.config.json', '--entry', './src/api.ts'],
    ['generate', '--config', 'vector.config.json'],
  ]) {
    // @behaviour GEN-013
    test(
      `vector ${args.join(' ')} with malformed JSON exits 1 and writes nothing`,
      async () => {
        await inProject(files, async (dir) => {
          const result = await run(dir, [process.execPath, CLI_PATH, ...args]);

          expect(result.code, result.output).toBe(1);
          expect(result.output).toContain(
            `Error: Failed to load config from ${join(dir, 'vector.config.json')}: JSON Parse error`
          );
          expect(existsSync(join(dir, '.vector'))).toBe(false);
          expect(existsSync(join(dir, 'dist'))).toBe(false);
        });
      },
      TEST_TIMEOUT_MS
    );
  }
});
