// VEC-119: the package as a user gets it. The built package is packed with `bun pm pack
// --ignore-scripts` (the same files as the `npm publish --ignore-scripts` the release workflow runs,
// and Bun is the one tool every e2e environment has, the Docker test image included) and installed
// with `bun install` into clean projects outside the repo, which then import every documented
// subpath through ESM and CJS, type-check against the published declarations, run the `vector` bin
// and bundle an app. Written from package.json (`exports`, `bin`,
// `dependencies`, `peerDependencies`, `engines`), the published declarations, README.md,
// docs/graphql.md (Install and Compatibility) and docs/performance.md.
//
// tests/contract checks the extracted tarball's layout and tooling verdicts (attw, publint); this file
// checks what an installed copy does.
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { existsSync, readdirSync, readFileSync, realpathSync } from 'node:fs';
import { mkdir, rm, symlink, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { stripVTControlCharacters } from 'node:util';
import { startBinary } from '../harness';
import { makeTempDir } from '../helpers/tmp';

const REPO_ROOT = join(import.meta.dir, '..', '..');
const SETUP_TIMEOUT_MS = 120_000;
const TEST_TIMEOUT_MS = 90_000;
const PACKAGE = JSON.parse(readFileSync(join(REPO_ROOT, 'package.json'), 'utf8')) as { version: string };

/** The runtime values each documented subpath exports (the spec's lists, from the published declarations). */
const RUNTIME_EXPORTS: Record<string, string[]> = {
  'vector-framework': [
    'route',
    'depRoute',
    'routeGroup',
    'isRouteGroup',
    'ROUTE_GROUP_KIND',
    'APIError',
    'createResponse',
    'startVector',
    'UncacheableResult',
    'AuthKind',
    'HttpAuthScheme',
    'OpenApiSecuritySchemeType',
  ],
  'vector-framework/types': [
    'AuthKind',
    'HttpAuthScheme',
    'OpenApiSecuritySchemeType',
    'ROUTE_GROUP_KIND',
    'isRouteGroup',
    'routeGroup',
  ],
  'vector-framework/errors': [
    'VectorError',
    'AuthenticationError',
    'ValidationError',
    'RouteNotFoundError',
    'ConfigurationError',
    'ServerError',
    'isVectorError',
    'mapErrorToResponse',
    'handleError',
  ],
  'vector-framework/cache/redis': ['createRedisCache'],
  'vector-framework/graphql': [
    'graphql',
    'createSchema',
    'object',
    'query',
    'mutation',
    'listOf',
    'nullable',
    'gqlId',
    'gqlScalar',
    'defineLoaders',
    'withArgs',
    'createGraphQLHandler',
    'printSchemaWithDirectives',
    'renderGraphQLExplorer',
    'toGraphQLError',
    'stripStackFromExtensions',
    'resolveDevFlag',
    'resolveMaskErrors',
    'resolveGraphQLLimits',
    'analyzeDocumentLimits',
    'depthLimitRule',
    'aliasLimitRule',
    'selectionLimitRule',
    'noIntrospectionRule',
    'requireGraphqlPeer',
    'importGraphqlPeer',
    'isMissingGraphqlPeerError',
    'buildGraphQLResolverContext',
    'resolveSchemaLoaderDefs',
    'DefaultGraphQLResolverContext',
    'GRAPHQL_EXPLORER_CONFIG_SYMBOL',
    'GRAPHQL_LIST_REF_SYMBOL',
    'GRAPHQL_LOADERS_SYMBOL',
    'GRAPHQL_MUTATION_DEF_SYMBOL',
    'GRAPHQL_NULLABLE_REF_SYMBOL',
    'GRAPHQL_OBJECT_DEF_SYMBOL',
    'GRAPHQL_QUERY_DEF_SYMBOL',
    'GRAPHQL_SCALAR_SYMBOL',
    'VECTOR_DEVELOPMENT_SYMBOL',
    'MISSING_GRAPHQL_PEER_MESSAGE',
    'GRAPHQL_SUPPORT_VERSION',
  ],
  'vector-framework/checkpoint': ['createCheckpointGateway'],
};
// `vector-framework/static` exports the same runtime values as the root entry.
RUNTIME_EXPORTS['vector-framework/static'] = RUNTIME_EXPORTS['vector-framework'] ?? [];
const SUBPATHS = Object.keys(RUNTIME_EXPORTS);

const HELLO_ROUTE = `import { route } from 'vector-framework';
export const hello = route({ method: 'GET', path: '/hello', expose: true }, () => ({ hello: 'installed' }));
`;

let root: string;
let tarball: string;
/** Only `vector-framework` installed, as `bun add vector-framework` leaves it. */
let bare: string;
/** An app on the installed package (routes and config) for the `vector` bin. */
let app: string;
/** The package plus the optional `graphql` peer, TypeScript and `@types/bun`. */
let full: string;

interface Run {
  code: number;
  stdout: string;
  stderr: string;
}

async function run(argv: string[], cwd: string): Promise<Run> {
  const proc = Bun.spawn(argv, { cwd, stdin: 'ignore', stdout: 'pipe', stderr: 'pipe', timeout: TEST_TIMEOUT_MS });
  const [stdout, stderr, code] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  return { code, stdout: stripVTControlCharacters(stdout), stderr: stripVTControlCharacters(stderr) };
}

async function mustRun(argv: string[], cwd: string): Promise<Run> {
  const result = await run(argv, cwd);
  if (result.code !== 0) {
    throw new Error(`${argv.join(' ')} exited ${result.code}:\n${result.stdout}\n${result.stderr}`);
  }
  return result;
}

/** A clean project depending on the packed tarball, installed with `bun install`. */
async function installedProject(name: string, files: Record<string, string> = {}): Promise<string> {
  const dir = join(root, name);
  await mkdir(dir);
  await writeFile(
    join(dir, 'package.json'),
    JSON.stringify({ name: `consumer-${name}`, private: true, dependencies: { 'vector-framework': `file:${tarball}` } })
  );
  for (const [file, contents] of Object.entries(files)) {
    await mkdir(dirname(join(dir, file)), { recursive: true });
    await writeFile(join(dir, file), contents);
  }
  await mustRun([process.execPath, 'install'], dir);
  return dir;
}

/** Link a package from this repo's node_modules into `dir` (offline stand-in for installing it). */
async function linkFromRepo(dir: string, name: string): Promise<void> {
  await mkdir(dirname(join(dir, 'node_modules', name)), { recursive: true });
  await symlink(join(REPO_ROOT, 'node_modules', name), join(dir, 'node_modules', name), 'dir');
}

/** Run `source` as an ES module in `dir` and parse the JSON it prints. */
async function evaluate(dir: string, file: string, source: string): Promise<unknown> {
  await writeFile(join(dir, file), source);
  const result = await mustRun([process.execPath, file], dir);
  return JSON.parse(result.stdout.trim().split('\n').at(-1) ?? 'null');
}

beforeAll(async () => {
  if (!existsSync(join(REPO_ROOT, 'dist', 'cli.js'))) {
    throw new Error('packed-install: run `bun run build` first');
  }
  root = realpathSync(await makeTempDir('vec-packed-'));
  await mkdir(join(root, 'pack'));
  await mustRun(
    [process.execPath, 'pm', 'pack', '--ignore-scripts', '--quiet', '--destination', join(root, 'pack')],
    REPO_ROOT
  );
  const packed = readdirSync(join(root, 'pack')).filter((name) => name.endsWith('.tgz'));
  if (packed.length !== 1) {
    throw new Error(`bun pm pack produced ${packed.length} tarballs`);
  }
  tarball = join(root, 'pack', packed[0] ?? '');

  bare = await installedProject('bare');
  app = await installedProject('app', {
    'vector.config.ts': `export default { port: 0, hostname: '127.0.0.1' };\n`,
    'routes/hello.ts': HELLO_ROUTE,
  });
  full = await installedProject('full');
  // `@types/bun` with what it depends on (`bun-types`, `@types/node`), as `bun add -d @types/bun` installs it.
  for (const name of ['graphql', 'typescript', '@types/bun', 'bun-types', '@types/node']) {
    await linkFromRepo(full, name);
  }
}, SETUP_TIMEOUT_MS);

afterAll(async () => {
  if (root) {
    await rm(root, { recursive: true, force: true });
  }
});

describe('installing the packed tarball', () => {
  // @behaviour PKG-INSTALL-001 PKG-INSTALL-002 PKG-INSTALL-003
  test('installs vector-framework alone: no runtime dependencies, graphql an optional peer that is left out', async () => {
    const installed = JSON.parse(readFileSync(join(bare, 'node_modules', 'vector-framework', 'package.json'), 'utf8'));

    expect(installed.version).toBe(PACKAGE.version);
    expect(installed.dependencies ?? {}).toEqual({});
    expect(installed.engines?.bun).toBe('>=1.4.0');
    expect(installed.peerDependencies?.graphql).toBe('^16.9.0 || ^17.0.0');
    expect(installed.peerDependenciesMeta?.graphql?.optional).toBe(true);
    // Nothing else was installed alongside it.
    expect(readdirSync(join(bare, 'node_modules')).filter((name) => !name.startsWith('.'))).toEqual([
      'vector-framework',
    ]);
    expect(existsSync(join(bare, 'node_modules', 'graphql'))).toBe(false);
  });

  // @behaviour PKG-INSTALL-003 PKG-BUNDLE-001
  test(
    'without graphql installed, the root and static entries import cleanly (ESM and CJS) and serve requests',
    async () => {
      const result = await evaluate(
        bare,
        'no-graphql.mjs',
        `import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
let graphqlResolvable = true;
try { require.resolve('graphql'); } catch { graphqlResolvable = false; }
const out = { graphqlResolvable, served: {} };
for (const entry of ['vector-framework', 'vector-framework/static']) {
  for (const [kind, mod] of [['esm', await import(entry)], ['cjs', require(entry)]]) {
    const hello = mod.route({ method: 'GET', path: '/hello', expose: true }, () => ({ entry, kind }));
    const app = await mod.startVector({ config: { port: 0, hostname: '127.0.0.1' }, routes: [hello], autoDiscover: false });
    const res = await fetch('http://127.0.0.1:' + app.config.port + '/hello');
    out.served[entry + ' ' + kind] = await res.json();
    await app.shutdown();
  }
}
console.log(JSON.stringify(out));
`
      );

      expect(result).toEqual({
        graphqlResolvable: false,
        served: {
          'vector-framework esm': { entry: 'vector-framework', kind: 'esm' },
          'vector-framework cjs': { entry: 'vector-framework', kind: 'cjs' },
          'vector-framework/static esm': { entry: 'vector-framework/static', kind: 'esm' },
          'vector-framework/static cjs': { entry: 'vector-framework/static', kind: 'cjs' },
        },
      });
    },
    TEST_TIMEOUT_MS
  );
});

describe('every documented subpath resolves for ESM import and CJS require', () => {
  // @behaviour PKG-EXPORT-001 PKG-EXPORT-002 PKG-EXPORT-003 PKG-EXPORT-004 PKG-EXPORT-005 PKG-EXPORT-006
  // @behaviour PKG-EXPORT-007 PKG-EXPORT-010 PKG-EXPORT-011 PKG-EXPORT-012 PKG-EXPORT-013 PKG-EXPORT-014
  // @behaviour PKG-EXPORT-015 PKG-EXPORT-016
  test(
    'each subpath exports its documented runtime values through both import and require',
    async () => {
      const exported = (await evaluate(
        full,
        'exports.mjs',
        `import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const out = {};
for (const subpath of ${JSON.stringify(SUBPATHS)}) {
  out[subpath] = { esm: Object.keys(await import(subpath)), cjs: Object.keys(require(subpath)) };
}
console.log(JSON.stringify(out));
`
      )) as Record<string, { esm: string[]; cjs: string[] }>;

      for (const [subpath, names] of Object.entries(RUNTIME_EXPORTS)) {
        const keys = exported[subpath];
        expect(
          names.filter((name) => !keys?.esm.includes(name)),
          `${subpath} (import) is missing`
        ).toEqual([]);
        expect(
          names.filter((name) => !keys?.cjs.includes(name)),
          `${subpath} (require) is missing`
        ).toEqual([]);
      }
    },
    TEST_TIMEOUT_MS
  );

  // @behaviour PKG-EXPORT-008
  test(
    'vector-framework/package.json is importable and is the installed package manifest',
    async () => {
      const result = await evaluate(
        bare,
        'manifest.mjs',
        `import { createRequire } from 'node:module';
import esm from 'vector-framework/package.json' with { type: 'json' };
const require = createRequire(import.meta.url);
console.log(JSON.stringify({ esm: esm.version, cjs: require('vector-framework/package.json').version }));
`
      );

      expect(result).toEqual({ esm: PACKAGE.version, cjs: PACKAGE.version });
    },
    TEST_TIMEOUT_MS
  );
});

describe('the published type declarations', () => {
  // One typed value per subpath. Assigning it to an unrelated literal type is an error only when the
  // value has a real type: if a subpath had no declarations, `strict` reports TS7016; if it were
  // `any`, the `@ts-expect-error` would go unused (TS2578). Either fails the check.
  const PROBES: [string, string][] = [
    ['vector-framework', 'route'],
    ['vector-framework/static', 'startVector'],
    ['vector-framework/types', 'routeGroup'],
    ['vector-framework/errors', 'VectorError'],
    ['vector-framework/cache/redis', 'createRedisCache'],
    ['vector-framework/graphql', 'graphql'],
    ['vector-framework/checkpoint', 'createCheckpointGateway'],
  ];
  const probeLines = (ref: (index: number) => string) =>
    PROBES.map(
      ([, name], index) =>
        `// @ts-expect-error ${name} has a real type, not 'typed'\nexport const probe${index}: 'typed' = ${ref(index)};`
    ).join('\n');
  const ESM = `${PROBES.map(([subpath, name], index) => `import { ${name} as value${index} } from '${subpath}';`).join('\n')}
import { createCheckpointGateway } from 'vector-framework/checkpoint';
import { startVector } from 'vector-framework/static';
${probeLines((index) => `value${index}`)}
// vector-framework/static's startVector accepts an explicit checkpointGateway.
export const start = () =>
  startVector({ config: { port: 0 }, routes: [], checkpointGateway: createCheckpointGateway({ storageDir: './.vector/checkpoints' }) });
`;
  const CJS = `${PROBES.map(([subpath], index) => `import module${index} = require('${subpath}');`).join('\n')}
${probeLines((index) => `module${index}.${PROBES[index]?.[1]}`)}
`;

  async function tsc(module: 'node16' | 'nodenext', files: string[]): Promise<{ code: number; output: string }> {
    const name = `tsconfig.${module}.json`;
    await writeFile(
      join(full, name),
      JSON.stringify({
        // skipLibCheck: the repo's bun-types and @types/node don't check cleanly against each other,
        // and the declarations' own consistency is attw's job (tests/contract). This checks that
        // consumers resolve them and get real types.
        compilerOptions: {
          target: 'esnext',
          module,
          moduleResolution: module,
          strict: true,
          noEmit: true,
          skipLibCheck: true,
          types: ['bun'],
        },
        files,
      })
    );
    // tsc ends with process.exit(), which can cut off what is still buffered for a pipe (it did under
    // CPU load), so its output goes to a file.
    const log = join(full, `${name}.log`);
    const proc = Bun.spawn(
      [process.execPath, join(full, 'node_modules', 'typescript', 'bin', 'tsc'), '-p', name, '--listFiles'],
      { cwd: full, stdin: 'ignore', stdout: Bun.file(log), stderr: 'pipe', timeout: TEST_TIMEOUT_MS }
    );
    const [stderr, code] = await Promise.all([new Response(proc.stderr).text(), proc.exited]);
    return { code, output: `${readFileSync(log, 'utf8')}\n${stderr}` };
  }

  // @behaviour PKG-INSTALL-004 PKG-EXPORT-001 PKG-EXPORT-002 PKG-EXPORT-003 PKG-EXPORT-004 PKG-EXPORT-005
  // @behaviour PKG-EXPORT-006 PKG-EXPORT-007 PKG-EXPORT-011
  test(
    'with @types/bun installed, .mts imports and .cts requires of every subpath type-check under node16 and nodenext, each against its own declarations',
    async () => {
      await writeFile(join(full, 'consumer.mts'), ESM);
      await writeFile(join(full, 'consumer.cts'), CJS);

      const node16 = await tsc('node16', ['consumer.mts', 'consumer.cts']);
      const nodenext = await tsc('nodenext', ['consumer.mts', 'consumer.cts']);

      expect(node16.code, node16.output).toBe(0);
      expect(nodenext.code, nodenext.output).toBe(0);
      // Both the import and the require declarations of every subpath were loaded (package.json
      // `exports`): neither condition fell back to the other's file.
      const exportsMap = JSON.parse(
        readFileSync(join(full, 'node_modules', 'vector-framework', 'package.json'), 'utf8')
      ).exports as Record<string, { import: { types: string }; require: { types: string } }>;
      const declarations = PROBES.flatMap(([subpath]) => {
        const entry = exportsMap[subpath.replace('vector-framework', '.')];
        return [entry?.import.types, entry?.require.types].map((file) =>
          join(full, 'node_modules', 'vector-framework', file ?? `(no types for ${subpath})`)
        );
      });
      const listed = node16.output.split('\n').map((line) => line.trim());
      expect(declarations.filter((file) => !listed.includes(file))).toEqual([]);
    },
    TEST_TIMEOUT_MS
  );
});

describe('the vector bin', () => {
  const BIN = () => join(app, 'node_modules', '.bin', 'vector');

  // @behaviour PKG-EXPORT-009 CLI-002
  test(
    'node_modules/.bin/vector runs the installed CLI: --version prints the installed version',
    async () => {
      const result = await mustRun([BIN(), '--version'], app);

      expect(result.stdout.trim()).toBe(PACKAGE.version);
    },
    TEST_TIMEOUT_MS
  );

  // @behaviour PKG-EXPORT-009
  test(
    'node_modules/.bin/vector start serves the routes of an app on the installed package',
    async () => {
      await using server = await startBinary(BIN(), {
        args: ['start', '--host', '127.0.0.1', '--port', '0'],
        cwd: app,
      });

      expect(await (await fetch(`${server.url}/hello`)).json()).toEqual({ hello: 'installed' });
    },
    TEST_TIMEOUT_MS
  );
});

describe('bundles of apps on the installed package', () => {
  /** `bun build` an entry that imports `entry`, from a project with the package installed. */
  async function bundle(entry: string, name: string): Promise<string> {
    const dir = join(full, 'bundles', name);
    await mkdir(dir, { recursive: true });
    const source = entry.endsWith('/cache/redis')
      ? `import { createRedisCache } from '${entry}';\nexport const cache = createRedisCache({ url: 'redis://127.0.0.1:6379' });\n`
      : `import { route, startVector } from '${entry}';\nexport const app = () => startVector({ routes: [route({ method: 'GET', path: '/' }, () => 'ok')] });\n`;
    await writeFile(join(dir, 'app.ts'), source);
    const built = await Bun.build({ entrypoints: [join(dir, 'app.ts')], target: 'bun', minify: true });
    if (!built.success) {
      throw new Error(`bundling ${entry} failed:\n${built.logs.join('\n')}`);
    }
    return (await Promise.all(built.outputs.map((output) => output.text()))).join('\n');
  }

  // The Redis adapter is built on Bun's `RedisClient` (docs/performance.md).
  // @behaviour PKG-BUNDLE-005
  test(
    'an app that never imports vector-framework/cache/redis bundles none of the Redis adapter',
    async () => {
      // Control: importing the adapter does bring it in.
      expect(await bundle('vector-framework/cache/redis', 'with-redis')).toContain('RedisClient');
      for (const entry of ['vector-framework', 'vector-framework/static']) {
        expect(await bundle(entry, entry.replace(/\W/g, '-'))).not.toContain('RedisClient');
      }
    },
    TEST_TIMEOUT_MS
  );
});
