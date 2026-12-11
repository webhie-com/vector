import { afterAll, beforeAll, describe, expect, it } from 'bun:test';
import { existsSync } from 'node:fs';
import { chmod, copyFile, mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DIST_DIR, getConsumer, PACKAGE_ROOT, type PackedConsumer, releaseConsumer, SPAWN_TIMEOUT_MS } from './setup';

const EXPECTED_MISSING_PEER_MESSAGE = 'vector-framework/graphql requires the "graphql" package: bun add graphql';
const MAX_GRAPHQL_BUNDLE_BYTES = 200 * 1024;

let consumer: PackedConsumer;
let tarballEntries: string[];
let isolatedRoot: string;
let withGraphqlDir: string;
let withoutGraphqlDir: string;

async function extractTarballConsumer(targetDir: string, options: { withGraphql: boolean }): Promise<void> {
  const nodeModules = join(targetDir, 'node_modules');
  const packageDir = join(nodeModules, 'vector-framework');
  await mkdir(packageDir, { recursive: true });

  const extract = Bun.spawnSync(['tar', '-xzf', consumer.tarball, '--strip-components=1', '-C', packageDir], {
    timeout: SPAWN_TIMEOUT_MS,
  });
  if (extract.exitCode !== 0) {
    throw new Error(`tar extraction failed: ${extract.stderr.toString()}`);
  }

  await writeFile(
    join(targetDir, 'package.json'),
    JSON.stringify({ name: options.withGraphql ? 'consumer-with-graphql' : 'consumer-without-graphql', private: true })
  );

  if (options.withGraphql) {
    const repoGraphql = join(PACKAGE_ROOT, 'node_modules', 'graphql');
    if (!existsSync(repoGraphql)) {
      throw new Error(`Expected devDependency graphql in ${repoGraphql}; run bun install first`);
    }
    await symlink(repoGraphql, join(nodeModules, 'graphql'));
    for (const dep of ['typescript', '@types/bun', 'bun-types']) {
      const source = join(PACKAGE_ROOT, 'node_modules', dep);
      if (!existsSync(source)) {
        continue;
      }
      const dest = join(nodeModules, dep);
      await mkdir(join(dest, '..'), { recursive: true });
      await symlink(source, dest);
    }
  }
}

beforeAll(async () => {
  if (!existsSync(DIST_DIR)) {
    throw new Error('run bun run build first');
  }

  consumer = await getConsumer();
  const list = Bun.spawnSync(['tar', '-tzf', consumer.tarball], { timeout: SPAWN_TIMEOUT_MS });
  expect(list.exitCode).toBe(0);
  tarballEntries = list.stdout
    .toString()
    .split('\n')
    .filter((entry) => entry.length > 0);

  isolatedRoot = await mkdtemp(join(tmpdir(), 'vector-graphql-contract-'));
  withGraphqlDir = join(isolatedRoot, 'with-graphql');
  withoutGraphqlDir = join(isolatedRoot, 'without-graphql');
  await extractTarballConsumer(withGraphqlDir, { withGraphql: true });
  await extractTarballConsumer(withoutGraphqlDir, { withGraphql: false });
}, SPAWN_TIMEOUT_MS);

afterAll(async () => {
  if (isolatedRoot) {
    await rm(isolatedRoot, { recursive: true, force: true });
  }
  await releaseConsumer();
}, SPAWN_TIMEOUT_MS);

describe('vector-framework/graphql subpath contract', () => {
  it('declares graphql only as an optional peerDependency and devDependency while keeping dependencies empty', async () => {
    const pkg = await Bun.file(join(consumer.packageDir, 'package.json')).json();

    expect(pkg.dependencies).toEqual({});
    expect(pkg.peerDependencies?.graphql).toBe('^16.9.0 || ^17.0.0');
    expect(pkg.peerDependenciesMeta?.graphql).toEqual({ optional: true });
    expect(pkg.devDependencies?.graphql).toBe('17.1.0');
    expect(pkg.devDependencies?.['graphql-http']).toBe('1.23.1');
    expect(pkg.exports?.['./graphql']).toEqual({
      aot: './dist/graphql/index.aot.ts',
      import: {
        types: './dist/graphql/index.d.ts',
        default: './dist/graphql/index.mjs',
      },
      require: {
        types: './dist/graphql/index.d.cts',
        default: './dist/graphql/index.cjs',
      },
      default: './dist/graphql/index.mjs',
    });
  });

  it('packs dist/graphql artifacts and lazy Explorer UI assets in the tarball within strict size budgets', async () => {
    expect(tarballEntries).toContain('package/dist/graphql/index.mjs');
    expect(tarballEntries).toContain('package/dist/graphql/index.cjs');
    expect(tarballEntries).toContain('package/dist/graphql/index.d.ts');
    expect(tarballEntries).toContain('package/dist/graphql/index.d.cts');
    expect(tarballEntries).toContain('package/dist/graphql/assets/explorer.js');
    expect(tarballEntries).toContain('package/dist/graphql/assets/explorer.css');
    expect(tarballEntries).toContain('package/dist/graphql/ui/explorer.html');

    const jsFile = Bun.file(join(consumer.packageDir, 'dist', 'graphql', 'assets', 'explorer.js'));
    const cssFile = Bun.file(join(consumer.packageDir, 'dist', 'graphql', 'assets', 'explorer.css'));
    const htmlFile = Bun.file(join(consumer.packageDir, 'dist', 'graphql', 'ui', 'explorer.html'));
    expect(jsFile.size).toBeGreaterThan(0);
    expect(cssFile.size).toBeGreaterThan(0);
    expect(htmlFile.size).toBeGreaterThan(0);
    expect(jsFile.size).toBeLessThan(80 * 1024);
    expect(jsFile.size + cssFile.size).toBeLessThan(100 * 1024);
  });

  it('keeps main, static, and CLI bundles completely free of graphql references', async () => {
    const nonGraphqlBundles = ['index.mjs', 'index.cjs', 'static.js', 'cli.js'];
    const forbiddenPatterns = [
      /graphql/i,
      /from\s*["']graphql["']/,
      /require\s*\(\s*["']graphql["']\s*\)/,
      /import\s*\(\s*["']graphql["']\s*\)/,
    ];

    for (const relPath of nonGraphqlBundles) {
      const content = await Bun.file(join(consumer.packageDir, 'dist', relPath)).text();
      for (const pattern of forbiddenPatterns) {
        expect(pattern.test(content)).toBe(false);
      }
    }
  });

  it('keeps graphql external without static runtime imports in dist/graphql/index.mjs and keeps bundle size well under 200 KB', async () => {
    const file = Bun.file(join(consumer.packageDir, 'dist', 'graphql', 'index.mjs'));
    const content = await file.text();

    expect(file.size).toBeGreaterThan(0);
    expect(file.size).toBeLessThan(MAX_GRAPHQL_BUNDLE_BYTES);
    expect(/from\s*["']graphql["']/.test(content)).toBe(false);
    expect(content).toContain('require("graphql")');
    expect(content).toContain('import("graphql")');
    expect(content).not.toContain('import.meta.require');
    expect(content).not.toContain('class GraphQLSchema');
    expect(content).not.toContain('buildASTSchema');
    expect(content).not.toContain('GraphQLSchema cannot be');
    // Explorer HTML/UI must never be inlined into dist/graphql/index.mjs (kept strictly on disk for dev-only lazy loading).
    expect(content).not.toContain('<!DOCTYPE html>');
    expect(content).not.toContain('data-endpoint');
    expect(content).not.toContain('explorer-root');
    expect(content).not.toContain('IntrospectionQuery');
  });

  // @behaviour PKG-BUNDLE-003
  it('ESM import of vector-framework/graphql succeeds and shares a single GraphQLSchema realm when graphql@17.1.0 is installed', () => {
    const script = `import { GraphQLObjectType, GraphQLSchema, GraphQLString } from 'graphql';
import * as gql from 'vector-framework/graphql';
const peer = gql.requireGraphqlPeer();
const asyncPeer = await gql.importGraphqlPeer();
const schema = new GraphQLSchema({
  query: new GraphQLObjectType({
    name: 'Query',
    fields: {
      hello: {
        type: GraphQLString,
        resolve: () => 'world',
      },
    },
  }),
});
console.log(JSON.stringify({
  version: gql.GRAPHQL_SUPPORT_VERSION,
  graphqlVersion: peer.version,
  sameSyncCtor: GraphQLSchema === peer.GraphQLSchema,
  sameAsyncCtor: GraphQLSchema === asyncPeer.GraphQLSchema,
  instanceofSync: schema instanceof peer.GraphQLSchema,
  instanceofAsync: schema instanceof asyncPeer.GraphQLSchema,
}));`;

    const result = Bun.spawnSync(['bun', '-e', script], { cwd: withGraphqlDir, timeout: SPAWN_TIMEOUT_MS });
    expect(result.stderr.toString()).toBe('');
    expect(result.exitCode).toBe(0);
    expect(JSON.parse(result.stdout.toString().trim())).toEqual({
      version: 1,
      graphqlVersion: '17.1.0',
      sameSyncCtor: true,
      sameAsyncCtor: true,
      instanceofSync: true,
      instanceofAsync: true,
    });
  });

  // @behaviour PKG-BUNDLE-003
  it('CJS require of vector-framework/graphql succeeds and shares a single GraphQLSchema realm when graphql@17.1.0 is installed', () => {
    const script = `const { GraphQLObjectType, GraphQLSchema, GraphQLString } = require('graphql');
const gql = require('vector-framework/graphql');
const peer = gql.requireGraphqlPeer();
const schema = new GraphQLSchema({
  query: new GraphQLObjectType({
    name: 'Query',
    fields: {
      hello: {
        type: GraphQLString,
        resolve: () => 'world',
      },
    },
  }),
});
console.log(JSON.stringify({
  version: gql.GRAPHQL_SUPPORT_VERSION,
  graphqlVersion: peer.version,
  sameCtor: GraphQLSchema === peer.GraphQLSchema,
  instanceofPeer: schema instanceof peer.GraphQLSchema,
}));`;

    const result = Bun.spawnSync(['bun', '-e', script], { cwd: withGraphqlDir, timeout: SPAWN_TIMEOUT_MS });
    expect(result.stderr.toString()).toBe('');
    expect(result.exitCode).toBe(0);
    expect(JSON.parse(result.stdout.toString().trim())).toEqual({
      version: 1,
      graphqlVersion: '17.1.0',
      sameCtor: true,
      instanceofPeer: true,
    });
  });

  it('exports working defineLoaders in both ESM and CJS from the packed tarball', () => {
    const esmScript = `import { defineLoaders } from 'vector-framework/graphql';
const batches = [];
const defs = defineLoaders({
  userById: async (keys) => {
    batches.push([...keys]);
    return keys.map((id) => (id === 'missing' ? null : { id }));
  },
});
const req1 = defs.create();
const req2 = defs.create();
const p1 = req1.userById.load('u1');
const p2 = req1.userById.load('u1');
const many = await req1.userById.loadMany(['u1', 'u2', 'missing']);
const req2Val = await req2.userById.load('u1');
console.log(JSON.stringify({
  samePromise: p1 === p2,
  many,
  req2Val,
  batches,
}));`;

    const esmResult = Bun.spawnSync(['bun', '-e', esmScript], { cwd: withGraphqlDir, timeout: SPAWN_TIMEOUT_MS });
    expect(esmResult.stderr.toString()).toBe('');
    expect(esmResult.exitCode).toBe(0);
    expect(JSON.parse(esmResult.stdout.toString().trim())).toEqual({
      samePromise: true,
      many: [{ id: 'u1' }, { id: 'u2' }, null],
      req2Val: { id: 'u1' },
      batches: [['u1', 'u2', 'missing'], ['u1']],
    });

    const cjsScript = `const { defineLoaders } = require('vector-framework/graphql');
(async () => {
  const batches = [];
  const defs = defineLoaders({
    itemById: async (keys) => {
      batches.push([...keys]);
      return keys.map((id) => id * 10);
    },
  });
  const loaders = defs.create();
  const [a, b, aAgain] = await Promise.all([
    loaders.itemById.load(1),
    loaders.itemById.load(2),
    loaders.itemById.load(1),
  ]);
  console.log(JSON.stringify({ values: [a, b, aAgain], batches }));
})();`;

    const cjsResult = Bun.spawnSync(['bun', '-e', cjsScript], { cwd: withGraphqlDir, timeout: SPAWN_TIMEOUT_MS });
    expect(cjsResult.stderr.toString()).toBe('');
    expect(cjsResult.exitCode).toBe(0);
    expect(JSON.parse(cjsResult.stdout.toString().trim())).toEqual({
      values: [10, 20, 10],
      batches: [[1, 2]],
    });
  });

  // @behaviour PKG-BUNDLE-002
  it('ESM import of vector-framework/graphql fails with ConfigurationError when graphql is not installed', () => {
    const script = `import { isVectorError } from 'vector-framework/errors';
try {
  await import('vector-framework/graphql');
  console.log(JSON.stringify({ threw: false }));
} catch (error) {
  console.log(JSON.stringify({
    threw: true,
    name: error?.name,
    code: error?.code,
    message: error?.message,
    isVectorError: isVectorError(error),
  }));
}`;

    const result = Bun.spawnSync(['bun', '-e', script], { cwd: withoutGraphqlDir, timeout: SPAWN_TIMEOUT_MS });
    expect(result.stderr.toString()).toBe('');
    expect(result.exitCode).toBe(0);
    expect(JSON.parse(result.stdout.toString().trim())).toEqual({
      threw: true,
      name: 'ConfigurationError',
      code: 'CONFIG_ERROR',
      message: EXPECTED_MISSING_PEER_MESSAGE,
      isVectorError: true,
    });
  });

  // @behaviour PKG-BUNDLE-002
  it('static ESM import of vector-framework/graphql fails with ConfigurationError when graphql is not installed', () => {
    const script = `import { GRAPHQL_SUPPORT_VERSION } from 'vector-framework/graphql';
console.log(GRAPHQL_SUPPORT_VERSION);`;

    const result = Bun.spawnSync(['bun', '-e', script], { cwd: withoutGraphqlDir, timeout: SPAWN_TIMEOUT_MS });
    const output = `${result.stdout.toString()}\n${result.stderr.toString()}`;
    expect(result.exitCode).not.toBe(0);
    expect(output).toContain('ConfigurationError');
    expect(output).toContain(EXPECTED_MISSING_PEER_MESSAGE);
  });

  // @behaviour PKG-BUNDLE-002
  it('CJS require of vector-framework/graphql fails with ConfigurationError when graphql is not installed', () => {
    const script = `const { isVectorError } = require('vector-framework/errors');
try {
  require('vector-framework/graphql');
  console.log(JSON.stringify({ threw: false }));
} catch (error) {
  console.log(JSON.stringify({
    threw: true,
    name: error?.name,
    code: error?.code,
    message: error?.message,
    isVectorError: isVectorError(error),
  }));
}`;

    const result = Bun.spawnSync(['bun', '-e', script], { cwd: withoutGraphqlDir, timeout: SPAWN_TIMEOUT_MS });
    expect(result.stderr.toString()).toBe('');
    expect(result.exitCode).toBe(0);
    expect(JSON.parse(result.stdout.toString().trim())).toEqual({
      threw: true,
      name: 'ConfigurationError',
      code: 'CONFIG_ERROR',
      message: EXPECTED_MISSING_PEER_MESSAGE,
      isVectorError: true,
    });
  });

  it('typechecks vector-framework/graphql under node16 (.mts + .cts) and bundler declaration emit when graphql is installed', async () => {
    const tscScript = join(withGraphqlDir, 'node_modules', 'typescript', 'bin', 'tsc');

    const node16Dir = join(withGraphqlDir, 'typings-node16');
    await mkdir(node16Dir, { recursive: true });
    await writeFile(
      join(node16Dir, 'consumer.mts'),
      `import { GraphQLObjectType, GraphQLSchema, GraphQLString, parse } from 'graphql';
import {
  type AliasLimitRuleOptions,
  aliasLimitRule,
  analyzeDocumentLimits,
  buildGraphQLResolverContext,
  type CreateSchemaOptions,
  createGraphQLHandler,
  createSchema,
  DefaultGraphQLResolverContext,
  defineLoaders,
  depthLimitRule,
  type DirectiveApplication,
  type DirectiveDef,
  type FederationOptions,
  GRAPHQL_LOADERS_SYMBOL,
  GRAPHQL_SUPPORT_VERSION,
  gqlId,
  gqlScalar,
  type GraphQLErrorMappingOptions,
  type GraphQLExplorerOptions,
  type GraphQLHandlerOptions,
  type GraphQLLimits,
  type GraphQLPeerModule,
  type GraphQLRequestHandler,
  type GraphQLResolverContext,
  type GraphQLRouteGroup,
  type GraphQLRouteOptions,
  type GraphQLSchemaInfo,
  graphql,
  importGraphqlPeer,
  type Loader,
  type LoaderDefinitions,
  type LoaderDefinitionSet,
  type Loaders,
  listOf,
  mutation,
  noIntrospectionRule,
  nullable,
  object,
  printSchemaWithDirectives,
  query,
  type RenderGraphQLExplorerOptions,
  renderGraphQLExplorer,
  requireGraphqlPeer,
  type ResolvedGraphQLLimits,
  type ResolvedValidationLimits,
  resolveDevFlag,
  resolveGraphQLLimits,
  resolveMaskErrors,
  selectionLimitRule,
  toGraphQLError,
  VECTOR_DEVELOPMENT_SYMBOL,
  withArgs,
} from 'vector-framework/graphql';
export const version: 1 = GRAPHQL_SUPPORT_VERSION;
export const peer: GraphQLPeerModule = requireGraphqlPeer();
export const load = (): Promise<GraphQLPeerModule> => importGraphqlPeer();
export const userLoaders = defineLoaders({
  userById: async (keys: readonly string[]) => keys.map((id) => ({ id })),
  postById: async (keys: readonly number[]) => keys.map((id) => (id > 0 ? { id } : null)),
});
export const schema = new GraphQLSchema({
  query: new GraphQLObjectType({
    name: 'Query',
    fields: { hello: { type: GraphQLString, resolve: () => 'world' } },
  }),
});
export const limits: GraphQLLimits = { bodyBytes: 1_000_000, tokens: 5000, executionMs: 5000 };
export const resolvedLimits: ResolvedGraphQLLimits = resolveGraphQLLimits(limits);
export const validationLimits: ResolvedValidationLimits = resolvedLimits;
export const aliasOpts: AliasLimitRuleOptions = { maxDirectivesPerField: 50 };
export const analyzedErrors = analyzeDocumentLimits(parse('{ hello }'), validationLimits);
export const rulesList = [depthLimitRule(12), aliasLimitRule(30, aliasOpts), selectionLimitRule(1000), noIntrospectionRule];
export const handlerOptions: GraphQLHandlerOptions<{ traceId: string }> = {
  schema,
  loaders: userLoaders,
  limits,
  introspection: 'development',
  maskErrors: 'development',
  formatError: (err, ctx) => ({ message: err.message + ctx.request.method }),
  context: () => ({ traceId: 't1' }),
};
export const handler: GraphQLRequestHandler = createGraphQLHandler(handlerOptions);
export const explorerOptions: GraphQLExplorerOptions = { enabled: 'development', path: '/graphql/explorer', auth: false };
export const schemaInfo: GraphQLSchemaInfo = { tag: 'API', summary: 'GraphQL' };
export const routeOptions: GraphQLRouteOptions = { schema, loaders: userLoaders, explorer: explorerOptions, schemaInfo };
export const routeGroupExport: GraphQLRouteGroup = graphql(routeOptions);
export const authedRouteGroup: GraphQLRouteGroup = graphql({ schema, auth: true, context: (ctx) => ({ id: ctx.authUser === true ? undefined : ctx.authUser.id }) });
export const devFlag: boolean = resolveDevFlag('development');
export const masked: boolean = resolveMaskErrors('development');
export const mapOpts: GraphQLErrorMappingOptions = { maskErrors: true };
export const mapErr = (e: unknown) => toGraphQLError(e, mapOpts);
export const loadersSym: symbol = GRAPHQL_LOADERS_SYMBOL;
export const devSym: symbol = VECTOR_DEVELOPMENT_SYMBOL;
export const defaultCtxCtor = DefaultGraphQLResolverContext;
export const buildCtx = buildGraphQLResolverContext;
export type AppLoaders = Loaders<typeof userLoaders.defs>;
export type AppResolverContext = GraphQLResolverContext<{ traceId: string }, import('vector-framework/graphql').DefaultVectorTypes, AppLoaders>;
export type UserLoader = Loader<string, { id: string }>;
export type DefsConstraint = LoaderDefinitions;
export type DefsSet = LoaderDefinitionSet<typeof userLoaders.defs>;
export const codeFirstExports = {
  createSchema,
  gqlId,
  gqlScalar,
  listOf,
  mutation,
  nullable,
  object,
  printSchemaWithDirectives,
  query,
  withArgs,
};
export const printedSdl: string = printSchemaWithDirectives(schema);
export const renderExplorerOpts: RenderGraphQLExplorerOptions = { endpoint: '/graphql', title: 'Studio' };
export const renderedExplorerHtml: string = renderGraphQLExplorer(renderExplorerOpts);
export type CodeFirstTypes = [CreateSchemaOptions, DirectiveApplication, DirectiveDef, FederationOptions];
`
    );
    await writeFile(
      join(node16Dir, 'consumer.cts'),
      `import { GraphQLObjectType, GraphQLSchema, GraphQLString } from 'graphql';
import {
  createGraphQLHandler,
  createSchema,
  defineLoaders,
  GRAPHQL_SUPPORT_VERSION,
  gqlId,
  gqlScalar,
  graphql,
  listOf,
  mutation,
  nullable,
  object,
  printSchemaWithDirectives,
  query,
  type RenderGraphQLExplorerOptions,
  renderGraphQLExplorer,
  requireGraphqlPeer,
  withArgs,
} from 'vector-framework/graphql';
const version: 1 = GRAPHQL_SUPPORT_VERSION;
const peer = requireGraphqlPeer();
const defs = defineLoaders({
  byId: async (keys: readonly string[]) => keys.map((id) => ({ id })),
});
const loaders = defs.create();
const schema = new GraphQLSchema({
  query: new GraphQLObjectType({
    name: 'Query',
    fields: { ok: { type: GraphQLString, resolve: () => 'yes' } },
  }),
});
const handler = createGraphQLHandler({ schema, loaders: defs });
const sdl: string = printSchemaWithDirectives(schema);
const explorerOpts: RenderGraphQLExplorerOptions = { endpoint: '/graphql' };
const explorerHtml: string = renderGraphQLExplorer(explorerOpts);
const helpers = { createSchema, gqlId, gqlScalar, listOf, mutation, nullable, object, query, withArgs };
const routeGroup = graphql({ schema, loaders: defs });
export { defs, explorerHtml, handler, helpers, loaders, peer, routeGroup, schema, sdl, version };
`
    );
    await writeFile(
      join(node16Dir, 'tsconfig.json'),
      JSON.stringify(
        {
          compilerOptions: {
            target: 'esnext',
            module: 'node16',
            moduleResolution: 'node16',
            strict: true,
            noEmit: true,
            skipLibCheck: true,
            types: ['bun'],
          },
          include: ['consumer.mts', 'consumer.cts'],
        },
        null,
        2
      )
    );

    const node16Result = Bun.spawnSync(['node', tscScript, '--noEmit', '--project', node16Dir], {
      cwd: withGraphqlDir,
      timeout: SPAWN_TIMEOUT_MS,
    });
    expect(
      node16Result.exitCode,
      `tsc (node16) failed:\n${node16Result.stdout.toString()}\n${node16Result.stderr.toString()}`
    ).toBe(0);

    const declDir = join(withGraphqlDir, 'typings-declaration');
    await mkdir(declDir, { recursive: true });
    await writeFile(
      join(declDir, 'consumer.ts'),
      `import { GraphQLObjectType, GraphQLSchema, GraphQLString } from 'graphql';
import { createGraphQLHandler, defineLoaders, GRAPHQL_SUPPORT_VERSION, graphql, importGraphqlPeer, renderGraphQLExplorer, requireGraphqlPeer } from 'vector-framework/graphql';
export const version = GRAPHQL_SUPPORT_VERSION;
export const renderExplorer = () => renderGraphQLExplorer({ endpoint: '/graphql' });
export const getPeer = () => requireGraphqlPeer();
export const loadPeer = () => importGraphqlPeer();
export const loaderDefs = defineLoaders({
  users: async (keys: readonly string[]) => keys.map((id) => ({ id })),
  posts: async (keys: readonly number[]) => keys.map((id) => (id > 0 ? { id } : null)),
});
export const createLoaders = () => loaderDefs.create();
export const schema = new GraphQLSchema({
  query: new GraphQLObjectType({
    name: 'Query',
    fields: { ok: { type: GraphQLString, resolve: () => 'ok' } },
  }),
});
export const graphqlHandler = createGraphQLHandler({ schema, loaders: loaderDefs });
export const graphqlRoutes = graphql({ schema, loaders: loaderDefs, auth: true, context: (ctx) => ({ userId: ctx.authUser === true ? undefined : ctx.authUser.id }) });
`
    );
    await writeFile(
      join(declDir, 'tsconfig.json'),
      JSON.stringify(
        {
          compilerOptions: {
            target: 'esnext',
            module: 'esnext',
            moduleResolution: 'bundler',
            strict: true,
            declaration: true,
            emitDeclarationOnly: true,
            outDir: './types-out',
            skipLibCheck: true,
            types: ['bun'],
          },
          include: ['consumer.ts'],
        },
        null,
        2
      )
    );

    const declResult = Bun.spawnSync(['node', tscScript, '--project', declDir], {
      cwd: withGraphqlDir,
      timeout: SPAWN_TIMEOUT_MS,
    });
    const declOutput = `${declResult.stdout.toString()}\n${declResult.stderr.toString()}`;
    expect(declResult.exitCode, `tsc (declaration) failed:\n${declOutput}`).toBe(0);
    expect(declOutput).not.toContain('TS4023');
  });

  it('preserves a single GraphQLSchema realm and executes AOT compiled plans in an isolated bun build --compile --disallow-code-generation-from-strings binary', async () => {
    const workDir = await mkdtemp(join(tmpdir(), 'vector-graphql-compile-'));
    const isolatedExecDir = await mkdtemp(join(tmpdir(), 'vector-graphql-bin-isolated-'));
    try {
      const entryFile = join(withGraphqlDir, 'compile-entry.ts');
      const compiledOut = join(workDir, 'graphql-app');
      await writeFile(
        entryFile,
        `import { GraphQLObjectType, GraphQLSchema, GraphQLString } from 'graphql';
import { createGraphQLHandler, defineLoaders, requireGraphqlPeer } from 'vector-framework/graphql';

const peer = requireGraphqlPeer();

const rawSchema = new GraphQLSchema({
  query: new GraphQLObjectType({
    name: 'Query',
    fields: {
      hello: {
        type: GraphQLString,
        args: { name: { type: GraphQLString } },
        resolve: (_p, args) => 'Hello, ' + (args.name ?? 'compiled') + '!',
      },
      loaded: {
        type: GraphQLString,
        resolve: (_p, _a, ctx: { loaders: { items: { load: (k: string) => Promise<string | null> } } }) =>
          ctx.loaders.items.load('k1'),
      },
    },
  }),
});

// Simulate a code-first schema built through the peer module (as createSchema does)
const peerSchema = new peer.GraphQLSchema({
  query: new peer.GraphQLObjectType({
    name: 'Query',
    fields: {
      ping: { type: peer.GraphQLString, resolve: () => 'pong' },
    },
  }),
});

const loaders = defineLoaders({
  items: async (keys: readonly string[]) => keys.map((k) => 'item:' + k),
});

const rawHandler = createGraphQLHandler({ schema: rawSchema, loaders });
const peerHandler = createGraphQLHandler({ schema: peerSchema });

const postRes = await rawHandler({
  request: new Request('http://localhost/graphql', {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'application/graphql-response+json' },
    body: JSON.stringify({ query: 'query ($n: String) { hello(name: $n) loaded }', variables: { n: 'AOT' } }),
  }),
});
const peerRes = await peerHandler({
  request: new Request('http://localhost/graphql?query=%7Bping%7D'),
});

console.log(
  JSON.stringify({
    sameCtor: GraphQLSchema === peer.GraphQLSchema,
    rawInstanceofPeer: rawSchema instanceof peer.GraphQLSchema,
    peerInstanceofDirect: peerSchema instanceof GraphQLSchema,
    postStatus: postRes.status,
    postBody: await postRes.json(),
    peerStatus: peerRes.status,
    peerBody: await peerRes.json(),
  })
);
`
      );

      const buildRes = Bun.spawnSync(
        ['bun', 'build', '--compile', '--disallow-code-generation-from-strings', entryFile, '--outfile', compiledOut],
        { cwd: withGraphqlDir, timeout: 30_000 }
      );
      expect(
        buildRes.exitCode,
        `bun build --compile failed:\n${buildRes.stdout.toString()}\n${buildRes.stderr.toString()}`
      ).toBe(0);

      // Move the compiled binary completely away from any node_modules directory.
      const isolatedBin = join(isolatedExecDir, 'graphql-app');
      await copyFile(compiledOut, isolatedBin);
      await chmod(isolatedBin, 0o755);

      const runRes = Bun.spawnSync([isolatedBin], { cwd: isolatedExecDir, timeout: 30_000 });
      expect(runRes.stderr.toString()).toBe('');
      expect(runRes.exitCode).toBe(0);
      expect(JSON.parse(runRes.stdout.toString().trim())).toEqual({
        sameCtor: true,
        rawInstanceofPeer: true,
        peerInstanceofDirect: true,
        postStatus: 200,
        postBody: { data: { hello: 'Hello, AOT!', loaded: 'item:k1' } },
        peerStatus: 200,
        peerBody: { data: { ping: 'pong' } },
      });
    } finally {
      await rm(workDir, { recursive: true, force: true });
      await rm(isolatedExecDir, { recursive: true, force: true });
    }
  }, 30_000);

  it('preserves a single GraphQLSchema realm in a Bun.build JS checkpoint-style bundle', async () => {
    const bundleOutDir = await mkdtemp(join(tmpdir(), 'vector-graphql-js-bundle-'));
    try {
      const entryFile = join(withGraphqlDir, 'checkpoint-js-entry.ts');
      await writeFile(
        entryFile,
        `import { GraphQLObjectType, GraphQLSchema, GraphQLString } from 'graphql';
import { createGraphQLHandler, requireGraphqlPeer } from 'vector-framework/graphql';

const peer = requireGraphqlPeer();
const schema = new GraphQLSchema({
  query: new GraphQLObjectType({
    name: 'Query',
    fields: {
      greeting: { type: GraphQLString, resolve: () => 'hello-from-js-checkpoint' },
    },
  }),
});

const handler = createGraphQLHandler({ schema });
const res = await handler({
  request: new Request('http://localhost/graphql', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ query: '{ greeting }' }),
  }),
});

console.log(
  JSON.stringify({
    sameCtor: GraphQLSchema === peer.GraphQLSchema,
    instanceofPeer: schema instanceof peer.GraphQLSchema,
    status: res.status,
    body: await res.json(),
  })
);
`
      );

      const buildRes = await Bun.build({
        entrypoints: [entryFile],
        target: 'bun',
        format: 'esm',
        outdir: bundleOutDir,
        naming: 'bundle.mjs',
      });
      expect(buildRes.success, buildRes.logs.map((l) => l.message).join('\n')).toBe(true);

      const bundleFile = join(bundleOutDir, 'bundle.mjs');
      const runRes = Bun.spawnSync(['bun', bundleFile], { cwd: bundleOutDir, timeout: 30_000 });
      expect(runRes.stderr.toString()).toBe('');
      expect(runRes.exitCode).toBe(0);
      expect(JSON.parse(runRes.stdout.toString().trim())).toEqual({
        sameCtor: true,
        instanceofPeer: true,
        status: 200,
        body: { data: { greeting: 'hello-from-js-checkpoint' } },
      });
    } finally {
      await rm(bundleOutDir, { recursive: true, force: true });
    }
  }, 30_000);

  it('never constant-folds NODE_ENV in built dist/ bundles or two-pass Bun.build bundles (production/unset stay fail-safe)', async () => {
    // 1. Live runtime check against packed dist/index.mjs + dist/graphql/index.mjs under NODE_ENV=production, unset, and development.
    const runtimeScript = `import { GraphQLObjectType, GraphQLSchema, GraphQLString } from 'graphql';
import { startVector } from 'vector-framework';
import { graphql, resolveDevFlag, resolveMaskErrors } from 'vector-framework/graphql';

const schema = new GraphQLSchema({
  query: new GraphQLObjectType({
    name: 'Query',
    fields: {
      secretBoom: {
        type: GraphQLString,
        resolve: () => {
          throw new Error('internal-db-password');
        },
      },
    },
  }),
});

const api = graphql({
  schema,
  introspection: 'development',
  maskErrors: 'development',
});

const app = await startVector({
  config: { port: 0, hostname: '127.0.0.1', openapi: false },
  routes: [api],
});

const baseUrl = 'http://127.0.0.1:' + app.config.port;
try {
  const introRes = await fetch(baseUrl + '/graphql', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ query: '{ __schema { queryType { name } } }' }),
  });
  const introBody = await introRes.json();

  const errRes = await fetch(baseUrl + '/graphql', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ query: '{ secretBoom }' }),
  });
  const errBody = await errRes.json();

  console.log(JSON.stringify({
    devFlag: resolveDevFlag('development'),
    maskErrors: resolveMaskErrors('development'),
    introspectionAllowed: Boolean(introBody.data),
    errorMessage: errBody.errors?.[0]?.message ?? null,
  }));
} finally {
  await app.shutdown();
}`;

    const baseEnvWithoutNodeEnv = Object.fromEntries(Object.entries(process.env).filter(([key]) => key !== 'NODE_ENV'));

    const runWithEnv = (nodeEnv: string | undefined) => {
      const env = nodeEnv === undefined ? baseEnvWithoutNodeEnv : { ...baseEnvWithoutNodeEnv, NODE_ENV: nodeEnv };
      const res = Bun.spawnSync(['bun', '-e', runtimeScript], {
        cwd: withGraphqlDir,
        env,
        timeout: SPAWN_TIMEOUT_MS,
      });
      expect(res.exitCode, `stderr:\n${res.stderr.toString()}`).toBe(0);
      return JSON.parse(res.stdout.toString().trim());
    };

    expect(runWithEnv('production')).toEqual({
      devFlag: false,
      maskErrors: true,
      introspectionAllowed: false,
      errorMessage: 'Unexpected error.',
    });
    expect(runWithEnv(undefined)).toEqual({
      devFlag: false,
      maskErrors: true,
      introspectionAllowed: false,
      errorMessage: 'Unexpected error.',
    });
    expect(runWithEnv('development')).toEqual({
      devFlag: true,
      maskErrors: false,
      introspectionAllowed: true,
      errorMessage: 'internal-db-password',
    });

    // 2. Two-pass Bun.build (checkpoint-style re-bundle of packed dist/graphql/index.mjs with minify: true)
    //    must STILL read NODE_ENV dynamically at runtime rather than constant-folding it!
    const twoPassDir = await mkdtemp(join(tmpdir(), 'vector-graphql-twopass-env-'));
    try {
      const entryFile = join(withGraphqlDir, 'twopass-env-entry.ts');
      await writeFile(
        entryFile,
        `import { GraphQLObjectType, GraphQLSchema, GraphQLString } from 'graphql';
import { createGraphQLHandler, resolveDevFlag, resolveMaskErrors } from 'vector-framework/graphql';

const schema = new GraphQLSchema({
  query: new GraphQLObjectType({
    name: 'Query',
    fields: {
      boom: {
        type: GraphQLString,
        resolve: () => {
          throw new Error('two-pass-secret');
        },
      },
    },
  }),
});

const handler = createGraphQLHandler({ schema, introspection: 'development', maskErrors: 'development' });
const introRes = await handler({
  request: new Request('http://localhost/graphql', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ query: '{ __schema { queryType { name } } }' }),
  }),
});
const introBody = await introRes.json();
const errRes = await handler({
  request: new Request('http://localhost/graphql', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ query: '{ boom }' }),
  }),
});
const errBody = await errRes.json();
console.log(JSON.stringify({
  devFlag: resolveDevFlag('development'),
  maskErrors: resolveMaskErrors('development'),
  introspectionAllowed: Boolean(introBody.data),
  errorMessage: errBody.errors?.[0]?.message ?? null,
}));
`
      );

      const buildRes = await Bun.build({
        entrypoints: [entryFile],
        target: 'bun',
        format: 'esm',
        minify: true,
        outdir: twoPassDir,
        naming: 'twopass.mjs',
      });
      expect(buildRes.success, buildRes.logs.map((l) => l.message).join('\n')).toBe(true);

      const bundleFile = join(twoPassDir, 'twopass.mjs');
      const runTwoPass = (nodeEnv: string | undefined) => {
        const env = nodeEnv === undefined ? baseEnvWithoutNodeEnv : { ...baseEnvWithoutNodeEnv, NODE_ENV: nodeEnv };
        const res = Bun.spawnSync(['bun', bundleFile], {
          cwd: twoPassDir,
          env,
          timeout: SPAWN_TIMEOUT_MS,
        });
        expect(res.exitCode, `stderr:\n${res.stderr.toString()}`).toBe(0);
        return JSON.parse(res.stdout.toString().trim());
      };

      expect(runTwoPass('production')).toEqual({
        devFlag: false,
        maskErrors: true,
        introspectionAllowed: false,
        errorMessage: 'Unexpected error.',
      });
      expect(runTwoPass(undefined)).toEqual({
        devFlag: false,
        maskErrors: true,
        introspectionAllowed: false,
        errorMessage: 'Unexpected error.',
      });
      expect(runTwoPass('development')).toEqual({
        devFlag: true,
        maskErrors: false,
        introspectionAllowed: true,
        errorMessage: 'two-pass-secret',
      });
    } finally {
      await rm(twoPassDir, { recursive: true, force: true });
    }
  }, 30_000);

  it('serves packed Explorer HTML and lazy content-hashed assets in dev mode and blocks them in production', () => {
    const script = `import { GraphQLObjectType, GraphQLSchema, GraphQLString } from 'graphql';
import { startVector } from 'vector-framework';
import { graphql } from 'vector-framework/graphql';

const schema = new GraphQLSchema({
  query: new GraphQLObjectType({
    name: 'Query',
    fields: { ok: { type: GraphQLString, resolve: () => 'ok' } },
  }),
});

const devApp = await startVector({
  config: { port: 0, hostname: '127.0.0.1', openapi: false, development: true },
  routes: [graphql({ schema })],
});
const devBase = 'http://127.0.0.1:' + devApp.config.port;
let devHtmlStatus = 0;
let devJsStatus = 0;
let devCssStatus = 0;
let hasCdn = true;
try {
  const htmlRes = await fetch(devBase + '/graphql', { headers: { accept: 'text/html' } });
  devHtmlStatus = htmlRes.status;
  const html = await htmlRes.text();
  hasCdn = /https?:\\/\\//i.test(html);
  const jsUrl = html.match(/src="([^"]+explorer\\.js)"/)?.[1];
  const cssUrl = html.match(/href="([^"]+explorer\\.css)"/)?.[1];
  devJsStatus = jsUrl ? (await fetch(devBase + jsUrl)).status : 0;
  devCssStatus = cssUrl ? (await fetch(devBase + cssUrl)).status : 0;
} finally {
  await devApp.shutdown();
}

const prodApp = await startVector({
  config: { port: 0, hostname: '127.0.0.1', openapi: false, development: false },
  routes: [graphql({ schema })],
});
const prodBase = 'http://127.0.0.1:' + prodApp.config.port;
let prodHtmlStatus = 0;
let prodAssetStatus = 0;
try {
  prodHtmlStatus = (await fetch(prodBase + '/graphql', { headers: { accept: 'text/html' } })).status;
  prodAssetStatus = (await fetch(prodBase + '/graphql/_explorer/0123456789abcdef/explorer.js')).status;
} finally {
  await prodApp.shutdown();
}

console.log(JSON.stringify({ devHtmlStatus, devJsStatus, devCssStatus, hasCdn, prodHtmlStatus, prodAssetStatus }));`;

    const res = Bun.spawnSync(['bun', '-e', script], { cwd: withGraphqlDir, timeout: SPAWN_TIMEOUT_MS });
    expect(res.stderr.toString()).toBe('');
    expect(res.exitCode).toBe(0);
    expect(JSON.parse(res.stdout.toString().trim())).toEqual({
      devHtmlStatus: 200,
      devJsStatus: 200,
      devCssStatus: 200,
      hasCdn: false,
      prodHtmlStatus: 406,
      prodAssetStatus: 404,
    });
  });
});
