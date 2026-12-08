// VEC-119: `vector build` and `vector compile` produce artifacts that run on their own, and their
// options choose the output paths, the entrypoint, its import and what reaches Bun's compiler.
// Written from `vector build --help`, `vector compile --help`, docs/cli-and-discovery.md,
// docs/configuration.md (Security Defaults) and docs/graphql.md (NODE_ENV), against the BUILT CLI
// (`bun run build`). Every artifact is started and asked over HTTP what it serves.
//
// The CI Bun is stable (no AOT compiler): AOT-only behaviour is checked where Bun supports it
// (`skipIf(!AOT)`), and the stable-Bun fallbacks the help documents are checked otherwise.
import { describe, expect, test } from 'bun:test';
import { existsSync, readFileSync } from 'node:fs';
import { rename, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { type CliApp, startBinary, type VectorProject, vectorProject } from '../harness';
import { makeTempDir } from '../helpers/tmp';

const TEST_TIMEOUT_MS = 120_000;
const COMMANDS = ['build', 'compile'] as const;
/** Whether this Bun has the AOT compiler (`bun build --compile --aot`). */
const AOT = Bun.spawnSync([process.execPath, 'build', '--help']).stdout.toString().includes('--aot');
const EXE = process.platform === 'win32' ? '.exe' : '';

const route = (path: string) => `import { route } from 'vector-framework';
export const handler = route({ method: 'GET', path: '${path}', expose: true }, () => ({ path: '${path}' }));
`;
const SIMPLE = {
  'vector.config.ts': `export default { port: 0, hostname: '127.0.0.1' };\n`,
  'routes/hello.ts': route('/hello'),
};
/** A wrapper around the static runtime that says when it is loaded, for `--vector-import`. */
const MY_VECTOR = {
  'node_modules/my-vector/package.json': JSON.stringify({ name: 'my-vector', type: 'module', main: 'index.ts' }),
  'node_modules/my-vector/index.ts': `console.log('[test] my-vector loaded');\nexport * from 'vector-framework/static';\n`,
};

async function vector(project: VectorProject, args: string[]): Promise<string> {
  const result = await project.vector(args);
  if (result.code !== 0) {
    throw new Error(`vector ${args.join(' ')} exited ${result.code}:\n${result.output}`);
  }
  return result.output;
}

async function json(url: string, path: string, init?: RequestInit): Promise<unknown> {
  const res = await fetch(`${url}${path}`, init);
  expect(res.status).toBe(200);
  return res.json();
}

async function status(url: string, path: string): Promise<number> {
  const res = await fetch(`${url}${path}`);
  await res.body?.cancel();
  return res.status;
}

/**
 * Move `artifact` into a fresh directory of its own, then remove the project, so what runs depends on
 * nothing the project had on disk (config, routes, node_modules). Resolves with the moved path.
 */
async function detach(project: VectorProject, artifact: string): Promise<{ path: string } & AsyncDisposable> {
  const dir = await makeTempDir('vec-artifact-');
  const path = join(dir, `artifact${artifact.endsWith('.js') ? '.js' : EXE}`);
  await rename(join(project.dir, artifact), path);
  await project.remove();
  return { path, [Symbol.asyncDispose]: () => rm(dir, { recursive: true, force: true }) };
}

describe('the artifact serves the project on its own', () => {
  // Function-valued config, route defaults, exclusions, legacy tuples and OpenAPI, all of which the
  // artifact must carry with it: it runs with no config, routes or node_modules on disk.
  const APP = {
    'vector.config.ts': `const cacheStore = new Map<string, unknown>();
export default {
  port: 0,
  hostname: '127.0.0.1',
  routesDir: './src/controllers',
  routeExcludePatterns: ['*.skip.ts'],
  defaults: { route: { auth: true, expose: true } },
  cors: { origin: 'https://compiled.example', credentials: true },
  auth: async (ctx: any) => {
    if (ctx.request.headers.get('authorization') !== 'Bearer compiled-secret') throw new Error('Unauthorized');
    return { id: 'compiled-user' };
  },
  cache: async (key: string, factory: () => Promise<unknown>) => {
    if (!cacheStore.has(key)) cacheStore.set(key, await factory());
    return cacheStore.get(key);
  },
  before: [(ctx: any) => { ctx.state.beforeMarker = 'before-ok'; }],
  after: [(res: Response) => { res.headers.set('x-compiled-after', 'after-ok'); return res; }],
  openapi: { enabled: true, info: { title: 'Compiled Binary API', version: '1.0.0' } },
};
`,
    // Two files export the same name, `list`.
    'src/controllers/alpha.ts': `import { route } from 'vector-framework';
export const list = route({ method: 'GET', path: '/alpha' }, (ctx) => ({ user: ctx.authUser?.id, before: ctx.state.beforeMarker }));
`,
    'src/controllers/beta.ts': `import { route } from 'vector-framework';
let count = 0;
export const list = route({ method: 'GET', path: '/beta', auth: false, cache: 60 }, () => ({ count: ++count }));
`,
    'src/controllers/ping.ts': `export default (ctx: any) => ({ pong: true, user: ctx.authUser?.id });\n`,
    'src/controllers/legacy.ts': `export const legacy = ['GET', /^\\/legacy$/, [() => new Response('legacy-binary')], '/legacy'];\n`,
    'src/controllers/excluded.skip.ts': `import { route } from 'vector-framework';
export const x = route({ method: 'GET', path: '/skipped', auth: false }, () => 'no');
`,
    'src/controllers/ignored.spec.ts': `import { route } from 'vector-framework';
export const x = route({ method: 'GET', path: '/spec', auth: false }, () => 'no');
`,
    // A stale manifest from an earlier run that knows no routes: the build must regenerate it.
    '.vector/routes.generated.ts': 'export const routes = [];\nexport default routes;\n',
  };
  const AUTH = { authorization: 'Bearer compiled-secret' };

  async function servesTheProject(url: string): Promise<void> {
    // auth from defaults.route, before, after and CORS
    const denied = await fetch(`${url}/alpha`, { headers: { origin: 'https://compiled.example' } });
    expect(denied.status).toBe(401);
    expect(denied.headers.get('access-control-allow-origin')).toBe('https://compiled.example');
    const alpha = await fetch(`${url}/alpha`, { headers: { ...AUTH, origin: 'https://compiled.example' } });
    expect(alpha.status).toBe(200);
    expect(alpha.headers.get('x-compiled-after')).toBe('after-ok');
    expect(alpha.headers.get('access-control-allow-credentials')).toBe('true');
    expect(await alpha.json()).toEqual({ user: 'compiled-user', before: 'before-ok' });
    // a default-export function route inherits defaults.route.auth
    expect(await status(url, '/ping')).toBe(401);
    expect(await json(url, '/ping', { headers: AUTH })).toEqual({ pong: true, user: 'compiled-user' });
    // the same export name in two files, and the config cache answering the second request
    expect(await json(url, '/beta')).toEqual({ count: 1 });
    expect(await json(url, '/beta')).toEqual({ count: 1 });
    // a legacy tuple route
    const legacy = await fetch(`${url}/legacy`);
    expect(await legacy.text()).toBe('legacy-binary');
    // a CORS preflight
    const preflight = await fetch(`${url}/alpha`, {
      method: 'OPTIONS',
      headers: { origin: 'https://compiled.example', 'access-control-request-method': 'GET' },
    });
    expect(preflight.status).toBe(204);
    // excluded files (config pattern and default patterns) were never registered
    expect(await status(url, '/skipped')).toBe(404);
    expect(await status(url, '/spec')).toBe(404);
    // OpenAPI generated inside the artifact
    const spec = (await json(url, '/openapi.json')) as { info: { title: string }; paths: Record<string, unknown> };
    expect(spec.info.title).toBe('Compiled Binary API');
    expect(Object.keys(spec.paths).sort()).toEqual(['/alpha', '/beta', '/legacy', '/ping']);
  }

  // @behaviour BUILD-001 COMPILE-001
  test.each(COMMANDS)(
    'vector %s regenerates the manifest and writes dist/server, an executable that serves the project from an empty directory',
    async (command) => {
      const project = await vectorProject({ files: APP });
      await vector(project, [command]);
      expect(existsSync(join(project.dir, 'dist', `server${EXE}`))).toBe(true);

      await using artifact = await detach(project, `dist/server${EXE}`);
      await using app = await startBinary(artifact.path);
      await servesTheProject(app.url);
    },
    TEST_TIMEOUT_MS
  );

  // @behaviour BUILD-002
  test(
    'vector build --no-compile writes a JavaScript bundle instead of an executable, which bun runs on its own',
    async () => {
      const project = await vectorProject({ files: APP });
      await vector(project, ['build', '--no-compile', '-o', 'out/server.js']);
      const bundle = readFileSync(join(project.dir, 'out', 'server.js'));
      // JavaScript source is text; a native executable is not valid UTF-8.
      expect(() => new TextDecoder('utf-8', { fatal: true }).decode(bundle)).not.toThrow();
      expect(bundle.length).toBeLessThan(10 * 1024 * 1024);

      await using artifact = await detach(project, 'out/server.js');
      await using app = await startBinary(process.execPath, { args: [artifact.path] });
      await servesTheProject(app.url);
    },
    TEST_TIMEOUT_MS
  );
});

describe('output paths', () => {
  for (const command of COMMANDS) {
    // @behaviour BUILD-003 COMPILE-002
    test.each([
      ['-o', 'out/app'],
      ['--outfile', 'out/nested/app'],
    ])(
      `vector ${command} %s %s writes the executable there instead of dist/server`,
      async (flag, path) => {
        await using project = await vectorProject({ files: SIMPLE });
        await vector(project, [command, flag, path]);

        expect(existsSync(join(project.dir, `dist/server${EXE}`))).toBe(false);
        await using app = await startBinary(join(project.dir, path));
        expect(await json(app.url, '/hello')).toEqual({ path: '/hello' });
      },
      TEST_TIMEOUT_MS
    );

    // @behaviour BUILD-004 COMPILE-003
    test.each(['--out', '--routes-out'])(
      `vector ${command} %s <path> writes the manifest there instead of .vector/routes.generated.ts`,
      async (flag) => {
        await using project = await vectorProject({ files: SIMPLE });
        await vector(project, [command, flag, 'gen/manifest.ts', '-o', 'out/app']);

        expect(existsSync(join(project.dir, 'gen', 'manifest.ts'))).toBe(true);
        expect(existsSync(join(project.dir, '.vector', 'routes.generated.ts'))).toBe(false);
        await using app = await startBinary(join(project.dir, 'out', 'app'));
        expect(await json(app.url, '/hello')).toEqual({ path: '/hello' });
      },
      TEST_TIMEOUT_MS
    );
  }
});

describe('the entrypoint', () => {
  // A custom entrypoint that starts the generated routes itself and says so.
  const CUSTOM = {
    ...SIMPLE,
    'src/api.ts': `import { startVector } from 'vector-framework/static';
import config from '../vector.config';
import { routes } from '../.vector/routes.generated';

const app = await startVector({ config, routes });
console.log('[test] custom entry');
console.log(\`Listening on http://\${app.config.hostname}:\${app.config.port}\`);
const stop = async () => {
  await app.shutdown();
  process.exit(0);
};
process.on('SIGINT', () => void stop());
process.on('SIGTERM', () => void stop());
`,
  };

  for (const command of COMMANDS) {
    // @behaviour BUILD-005 COMPILE-004
    test.each([[['./src/api.ts']], [['--entry', './src/api.ts']], [['--entry=src/api.ts']]])(
      `vector ${command} %j builds from the custom entrypoint`,
      async (entryArgs) => {
        await using project = await vectorProject({ files: CUSTOM });
        await vector(project, [command, ...entryArgs, '-o', 'out/app']);

        await using app = await startBinary(join(project.dir, 'out', 'app'));
        expect(app.output).toContain('[test] custom entry');
        expect(await json(app.url, '/hello')).toEqual({ path: '/hello' });
      },
      TEST_TIMEOUT_MS
    );

    // @behaviour BUILD-005 COMPILE-004
    test(
      `vector ${command} --entry-out <path> writes the generated entrypoint there`,
      async () => {
        await using project = await vectorProject({ files: SIMPLE });
        await vector(project, [command, '--entry-out', 'gen/entry.ts', '-o', 'out/app']);

        expect(existsSync(join(project.dir, 'gen', 'entry.ts'))).toBe(true);
        expect(existsSync(join(project.dir, '.vector', 'entry.generated.ts'))).toBe(false);
        await using app = await startBinary(join(project.dir, 'out', 'app'));
        expect(await json(app.url, '/hello')).toEqual({ path: '/hello' });
      },
      TEST_TIMEOUT_MS
    );

    // @behaviour BUILD-009 COMPILE-009
    test(
      `vector ${command} --vector-import <spec> builds the generated entrypoint on that import`,
      async () => {
        await using project = await vectorProject({ files: { ...SIMPLE, ...MY_VECTOR } });
        await vector(project, [command, '--vector-import', 'my-vector', '-o', 'out/app']);

        await using app = await startBinary(join(project.dir, 'out', 'app'));
        expect(app.output).toContain('[test] my-vector loaded');
        expect(await json(app.url, '/hello')).toEqual({ path: '/hello' });
      },
      TEST_TIMEOUT_MS
    );
  }
});

describe("flags for Bun's compiler", () => {
  // `BUILD_FLAG` exists only if a `--define` reached Bun.
  const DEFINE_PROBE = {
    ...SIMPLE,
    'routes/flag.ts': `declare const BUILD_FLAG: string | undefined;
export default async () => Response.json({ flag: typeof BUILD_FLAG === 'undefined' ? 'absent' : BUILD_FLAG });
`,
  };

  for (const command of COMMANDS) {
    // @behaviour BUILD-008 COMPILE-010
    test.each([
      ['after --', ['--', '--define', 'BUILD_FLAG="forwarded"']],
      ['without --', ['--define', 'BUILD_FLAG="forwarded"']],
    ])(
      `vector ${command} forwards extra flags to Bun unchanged (%s)`,
      async (_how, extra) => {
        await using project = await vectorProject({ files: DEFINE_PROBE });
        await vector(project, [command, '-o', 'out/app', ...extra]);

        await using app = await startBinary(join(project.dir, 'out', 'app'));
        expect(await json(app.url, '/flag')).toEqual({ flag: 'forwarded' });
      },
      TEST_TIMEOUT_MS
    );

    // Control for the cases above: without the flag the probe reports it absent.
    test(
      `vector ${command} without --define builds a binary where the probe is absent`,
      async () => {
        await using project = await vectorProject({ files: DEFINE_PROBE });
        await vector(project, [command, '-o', 'out/app']);

        await using app = await startBinary(join(project.dir, 'out', 'app'));
        expect(await json(app.url, '/flag')).toEqual({ flag: 'absent' });
      },
      TEST_TIMEOUT_MS
    );
  }

  // `new Function` succeeds unless code generation from strings is disallowed.
  const CODEGEN_PROBE = {
    ...SIMPLE,
    'routes/codegen.ts': `export default async () => {
  try {
    return Response.json({ evaluated: new Function('return 40 + 2')() });
  } catch (error) {
    return Response.json({ refused: (error as Error).name });
  }
};
`,
  };
  const HARDENING = ['--aot', '--trim', '--disallow-code-generation-from-strings'];

  // On stable Bun these flags have no effect on `bun build`, so all that shows is that the build
  // accepts them; on AOT Bun the binary must also refuse code generation from strings.
  // @behaviour BUILD-007
  test(
    'vector build accepts --aot, --trim and --disallow-code-generation-from-strings and builds a working binary',
    async () => {
      await using project = await vectorProject({ files: CODEGEN_PROBE });
      await vector(project, ['build', ...HARDENING, '-o', 'out/app']);

      await using app = await startBinary(join(project.dir, 'out', 'app'));
      expect(await json(app.url, '/hello')).toEqual({ path: '/hello' });
    },
    TEST_TIMEOUT_MS
  );

  // @behaviour BUILD-007
  test.skipIf(!AOT)(
    'vector build --disallow-code-generation-from-strings reaches bun build: the binary refuses new Function',
    async () => {
      await using project = await vectorProject({ files: CODEGEN_PROBE });
      await vector(project, ['build', ...HARDENING, '-o', 'out/app']);

      await using app = await startBinary(join(project.dir, 'out', 'app'));
      expect(await json(app.url, '/codegen')).toEqual({ refused: 'EvalError' });
    },
    TEST_TIMEOUT_MS
  );
});

describe('vector compile and the AOT compiler', () => {
  /** A compile option that needs AOT Bun fails on stable Bun, naming the option, and builds nothing. */
  async function refusedWithoutAot(args: string[], option: string): Promise<void> {
    await using project = await vectorProject({ files: SIMPLE });
    const result = await project.vector(['compile', ...args, '-o', 'out/app']);

    expect(result.code).toBe(1);
    expect(result.output).toMatch(new RegExp(`^Error: Option '${option}'.*AOT-capable Bun`, 'm'));
    expect(existsSync(join(project.dir, 'out', 'app'))).toBe(false);
  }

  // @behaviour COMPILE-005
  test.skipIf(AOT)(
    '--aot requires AOT Bun: on stable Bun it exits 1 with an error naming the option',
    () => refusedWithoutAot(['--aot'], '--aot'),
    TEST_TIMEOUT_MS
  );

  // @behaviour COMPILE-005
  test.skipIf(!AOT)(
    '--aot compiles with the AOT compiler into a working binary',
    async () => {
      await using project = await vectorProject({ files: SIMPLE });
      await vector(project, ['compile', '--aot', '-o', 'out/app']);

      await using app = await startBinary(join(project.dir, 'out', 'app'));
      expect(await json(app.url, '/hello')).toEqual({ path: '/hello' });
    },
    TEST_TIMEOUT_MS
  );

  // @behaviour COMPILE-005
  test(
    '--no-aot compiles with bun build --compile into a working binary',
    async () => {
      await using project = await vectorProject({ files: SIMPLE });
      await vector(project, ['compile', '--no-aot', '-o', 'out/app']);

      await using app = await startBinary(join(project.dir, 'out', 'app'));
      expect(await json(app.url, '/hello')).toEqual({ path: '/hello' });
    },
    TEST_TIMEOUT_MS
  );

  // @behaviour COMPILE-006 COMPILE-008
  test.skipIf(AOT).each([
    [['--record-order'], '--record-order'],
    [['--explain'], '--explain'],
    [['--explain=all'], '--explain'],
  ])(
    '%j needs AOT Bun: on stable Bun it exits 1 with an error naming the option',
    (args, option) => refusedWithoutAot(args, option),
    TEST_TIMEOUT_MS
  );

  // On stable Bun, `--order <file>` becomes `--bytecode --format esm --bytecode-order <file>`.
  // @behaviour COMPILE-007
  test.skipIf(AOT)(
    '--order <file> hands the file to Bun as a bytecode order profile',
    async () => {
      await using project = await vectorProject({ files: SIMPLE });
      const missing = join(project.dir, 'no-such-order.txt');

      // Bun itself reads the file as a bytecode order profile, so a missing one fails the compile.
      const failed = await project.vector(['compile', '--order', missing, '-o', 'out/missing']);
      expect(failed.code).not.toBe(0);
      expect(failed.output).toContain(`bytecode order file ${missing}`);

      // A profile recorded from a run of a bytecode build is applied without complaint.
      await vector(project, ['compile', '-o', 'out/recorder', '--', '--bytecode', '--format', 'esm']);
      const profile = join(project.dir, 'order.txt');
      {
        await using recorder = await startBinary(join(project.dir, 'out', 'recorder'), {
          env: { BUN_BYTECODE_ORDER_OUT: profile },
        });
        expect(await json(recorder.url, '/hello')).toEqual({ path: '/hello' });
      }
      expect(readFileSync(profile, 'utf8').length).toBeGreaterThan(0);
      const output = await vector(project, ['compile', '--order', profile, '-o', 'out/ordered']);
      expect(output).not.toMatch(/order file .* (?:lists nothing|is not a bytecode order file)/);

      await using app = await startBinary(join(project.dir, 'out', 'ordered'));
      expect(await json(app.url, '/hello')).toEqual({ path: '/hello' });
    },
    TEST_TIMEOUT_MS
  );
});

describe('NODE_ENV in a compiled server', () => {
  const FILES = {
    ...SIMPLE,
    'routes/boom.ts': `export default async () => { throw new Error('secret failure detail'); };\n`,
    'routes/env.ts': `export default async () => Response.json({ nodeEnv: process.env.NODE_ENV ?? null });\n`,
  };

  async function compiled(): Promise<{ path: string; project: VectorProject }> {
    const project = await vectorProject({ files: FILES });
    await vector(project, ['compile', '-o', 'out/app']);
    return { path: join(project.dir, 'out', 'app'), project };
  }

  async function startWithNodeEnv(path: string, nodeEnv: string | undefined): Promise<CliApp> {
    // Spawned processes inherit the runner's environment; replace NODE_ENV in it either way.
    const env: Record<string, string> = { NODE_ENV: nodeEnv ?? '' };
    return startBinary(path, { env });
  }

  // An empty NODE_ENV is neither "development" nor "production": the fail-safe treats it as production.
  // @behaviour COMPILE-012
  test(
    'the binary decides development mode from NODE_ENV when it runs, not when it was compiled',
    async () => {
      const { path, project } = await compiled();
      await using _project = project;

      for (const [nodeEnv, development] of [
        ['development', true],
        ['production', false],
        [undefined, false],
      ] as const) {
        await using app = await startWithNodeEnv(path, nodeEnv);
        const boom = await fetch(`${app.url}/boom`);
        expect(boom.status).toBe(500);
        expect((await boom.text()).includes('secret failure detail')).toBe(development);
        expect(await status(app.url, '/openapi.json')).toBe(development ? 200 : 404);
      }
    },
    TEST_TIMEOUT_MS
  );

  // New bug found by VEC-119 (ticket pending): Bun's compiler replaces `process.env.NODE_ENV` in
  // the project's own code with "development", so route code in a `vector build`/`vector compile`
  // binary reads "development" even when the binary runs with NODE_ENV=production. Vector's own
  // checks (the test above, the control) read the real value.
  // @behaviour COMPILE-012
  test.failing(
    'route code in the binary reads the NODE_ENV it runs with',
    async () => {
      const { path, project } = await compiled();
      await using _project = project;

      await using app = await startWithNodeEnv(path, 'production');
      expect(await json(app.url, '/env')).toEqual({ nodeEnv: 'production' });
    },
    TEST_TIMEOUT_MS
  );
});
