import { afterEach, describe, expect, it, spyOn } from 'bun:test';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { expectTypeOf } from 'expect-type';
import { createCheckpointGateway } from '../../../src/checkpoint';
import {
  createCheckpointRouteHandler,
  parseCheckpointDevelopmentEnv,
  readCheckpointDevelopmentMode,
  resetCheckpointDevelopmentModeCache,
} from '../../../src/checkpoint/child-runtime';
import { buildCheckpointChildEnv, CheckpointProcessManager } from '../../../src/checkpoint/process-manager';
import { registerStaticRoutes } from '../../../src/core/static-routes';
import { ConfigurationError, isVectorError } from '../../../src/errors';
import {
  defineLoaders,
  GRAPHQL_EXPLORER_CONFIG_SYMBOL,
  type GraphQLExplorerConfig,
  type GraphQLExplorerOptions,
  type GraphQLResolverContext,
  type GraphQLRouteGroup,
  type GraphQLRouteOptions,
  type GraphQLSchemaInfo,
  graphql,
  requireGraphqlPeer,
  VECTOR_DEVELOPMENT_SYMBOL,
} from '../../../src/graphql';
import { generateOpenAPIDocument } from '../../../src/openapi/generator';
import { startVector } from '../../../src/start-vector';
import { startVector as startStaticVector } from '../../../src/static';
import {
  AuthKind,
  type DefaultAuthUser,
  isRouteGroup,
  ROUTE_GROUP_KIND,
  type StaticRouteInput,
  type VectorTypes,
} from '../../../src/types';
import { cleanupDir, createTestCheckpoint } from '../../helpers/checkpoint';
import { assertOpenAPISemantics, assertValidOpenAPIDocument } from '../../helpers/openapi-assert';
import { makeRouter } from '../../helpers/router';
import { makeTempDir } from '../../helpers/tmp';

const gql = requireGraphqlPeer();
const { GraphQLObjectType, GraphQLSchema, GraphQLString } = gql;

const EXPECTED_VECTOR_CONTEXT_KEYS = [
  'request',
  'metadata',
  'state',
  'params',
  'query',
  'cookies',
  'authUser',
  'content',
  'validatedInput',
] as const;

const repoRoot = join(import.meta.dir, '../../..');
const graphqlImport = JSON.stringify(join(repoRoot, 'src', 'graphql', 'index.ts'));
const graphqlPeerImport = JSON.stringify(require.resolve('graphql'));

function buildTestSchema() {
  return new GraphQLSchema({
    query: new GraphQLObjectType({
      name: 'Query',
      fields: {
        hello: {
          type: GraphQLString,
          args: { name: { type: GraphQLString } },
          resolve: (_parent, args: { name?: string }) => `Hello, ${args.name ?? 'world'}!`,
        },
        whoami: {
          type: GraphQLString,
          resolve: (_parent, _args, ctx: GraphQLResolverContext<{ roleTag?: string }>) =>
            `${(ctx.authUser === true ? undefined : ctx.authUser?.id) ?? 'anonymous'}:${ctx.roleTag ?? 'none'}:${String(ctx.vector.state.traceId ?? 'no-trace')}`,
        },
        secretFailure: {
          type: GraphQLString,
          resolve: () => {
            throw new Error('sensitive-database-secret');
          },
        },
        loaded: {
          type: GraphQLString,
          args: { id: { type: GraphQLString } },
          resolve: (_parent, args: { id?: string }, ctx: GraphQLResolverContext<{ roleTag?: string }, any, any>) =>
            ctx.loaders.item.load(args.id ?? '1'),
        },
      },
    }),
    mutation: new GraphQLObjectType({
      name: 'Mutation',
      fields: {
        echo: {
          type: GraphQLString,
          args: { message: { type: GraphQLString } },
          resolve: (_parent, args: { message?: string }) => args.message ?? '',
        },
      },
    }),
  });
}

function captureThrownError(fn: () => unknown): unknown {
  try {
    fn();
    return undefined;
  } catch (error) {
    return error;
  }
}

afterEach(() => {
  resetCheckpointDevelopmentModeCache();
});

describe('graphql() route group shape, defaults immunity, and VEC-65 fast path', () => {
  it('returns a frozen RouteGroupDefinition sharing one handler across GET & POST and immune to defaults.route', async () => {
    const schema = buildTestSchema();
    const api = graphql({
      schema,
      path: '/api/graphql/',
      metadata: { feature: 'gql-api' },
      deprecated: true,
    });

    expect(isRouteGroup(api)).toBe(true);
    expect(api.kind).toBe(ROUTE_GROUP_KIND);
    expect(Object.isFrozen(api)).toBe(true);
    expect(Object.isFrozen(api.routes)).toBe(true);
    expect(api.routes).toHaveLength(3);
    expect(Object.keys(api)).toEqual(['kind', 'routes']);

    const [getRoute, postRoute, assetRoute] = api.routes;
    expect(getRoute).toBeDefined();
    expect(postRoute).toBeDefined();
    expect(assetRoute).toBeDefined();
    expect(Object.isFrozen(getRoute)).toBe(true);
    expect(Object.isFrozen(postRoute)).toBe(true);
    expect(Object.isFrozen(assetRoute)).toBe(true);
    expect(Object.isFrozen(getRoute!.options)).toBe(true);
    expect(Object.isFrozen(postRoute!.options)).toBe(true);
    expect(Object.isFrozen(assetRoute!.options)).toBe(true);

    // Normalized path without trailing slash, shared handler across GET & POST, plus endpoint-scoped Explorer asset route.
    expect(getRoute!.entry).toEqual({ method: 'GET', path: '/api/graphql' });
    expect(postRoute!.entry).toEqual({ method: 'POST', path: '/api/graphql' });
    expect(assetRoute!.entry).toEqual({ method: 'GET', path: '/api/graphql/_explorer/:hash/:file' });
    expect(assetRoute!.options.auth).toBe(false);
    expect(assetRoute!.options.openapi).toBe(false);
    expect(getRoute!.handler).toBe(postRoute!.handler);

    // Explicit transport invariants prevent defaults.route from breaking GraphQL or Explorer routes.
    for (const member of api.routes) {
      expect(member.options.rawRequest).toBe(true);
      expect(member.options.rawResponse).toBe(true);
      expect(member.options.validate).toBe(false);
    }
    for (const member of [getRoute!, postRoute!]) {
      expect(member.options.deprecated).toBe(true);
      expect(member.options.metadata).toEqual({ feature: 'gql-api' });
    }

    // Disabling Explorer omits the asset route completely.
    const noExplorerApi = graphql({ schema, path: '/no-explorer', explorer: false });
    expect(noExplorerApi.routes).toHaveLength(2);

    // Hostile defaults.route cannot flip rawRequest/rawResponse/validate back on.
    const { router } = makeRouter();
    router.setRouteBooleanDefaults({
      rawRequest: false,
      rawResponse: false,
      validate: true,
      expose: true,
    });
    registerStaticRoutes(router, [api]);

    const defs = router.getRouteDefinitions();
    expect(defs).toHaveLength(3);
    for (const def of defs) {
      expect(def.options.rawRequest).toBe(true);
      expect(def.options.rawResponse).toBe(true);
      expect(def.options.validate).toBe(false);
    }

    const postRes = await router.handle(
      new Request('http://localhost/api/graphql', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ query: '{ hello(name: "Vector") }' }),
      })
    );
    expect(postRes.status).toBe(200);
    expect(await postRes.json()).toEqual({ data: { hello: 'Hello, Vector!' } });

    const getRes = await router.handle(new Request('http://localhost/api/graphql?query=%7Bhello%7D'));
    expect(getRes.status).toBe(200);
    expect(await getRes.json()).toEqual({ data: { hello: 'Hello, world!' } });
  });

  it('preserves VEC-65 router fast path for unauthenticated GET and POST GraphQL routes', async () => {
    const schema = buildTestSchema();
    const { router, middleware } = makeRouter();
    const beforeSpy = spyOn(middleware, 'executeBefore');
    const finallySpy = spyOn(middleware, 'executeFinally');

    try {
      router.setCorsHeaders([['access-control-allow-origin', '*']]);
      const schemaApi = graphql({ schema, path: '/graphql' });
      const syncEscapeApi = graphql({
        path: '/graphql-sync',
        handler: (req) => Response.json({ method: req.method, rawBodyUnused: !req.bodyUsed }),
      });
      registerStaticRoutes(router, [schemaApi, syncEscapeApi]);

      const native = router.getNativeRoutes({ corsEnabled: true });
      const gqlGet = (native['/graphql'] as Record<string, (req: Request) => Response | Promise<Response>>).GET!;
      const gqlPost = (native['/graphql'] as Record<string, (req: Request) => Response | Promise<Response>>).POST!;
      const syncPost = (native['/graphql-sync'] as Record<string, (req: Request) => Response | Promise<Response>>)
        .POST!;

      // Sync compiled GraphQL GET executes synchronously through the VEC-65 fast path (returns Response, not Promise).
      const getResult = gqlGet(new Request('http://localhost/graphql?query=%7Bhello%7D'));
      expect(getResult).toBeInstanceOf(Response);
      const getRes = getResult as Response;
      expect(getRes.status).toBe(200);
      expect(getRes.headers.get('access-control-allow-origin')).toBe('*');
      expect(await getRes.json()).toEqual({ data: { hello: 'Hello, world!' } });

      // Sync escape-hatch POST also takes VEC-65 fast path (rawRequest: true, validate: false, no auth/bodyLimit/cache).
      const syncPostResult = syncPost(
        new Request('http://localhost/graphql-sync', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: '{"query":"{ hello }"}',
        })
      );
      expect(syncPostResult).toBeInstanceOf(Response);
      expect(await (syncPostResult as Response).json()).toEqual({ method: 'POST', rawBodyUnused: true });

      // Async POST on schema handler executes through the fast path without invoking empty middleware hooks.
      const postRes = await gqlPost(
        new Request('http://localhost/graphql', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ query: '{ hello(name: "Fast") }' }),
        })
      );
      expect(postRes.status).toBe(200);
      expect(postRes.headers.get('access-control-allow-origin')).toBe('*');
      expect(await postRes.json()).toEqual({ data: { hello: 'Hello, Fast!' } });

      expect(beforeSpy).not.toHaveBeenCalled();
      expect(finallySpy).not.toHaveBeenCalled();
    } finally {
      beforeSpy.mockRestore();
      finallySpy.mockRestore();
    }
  });

  it('enforces auth: true before GraphQL execution, passes ctx.authUser to resolvers, and runs before/after middleware & CORS', async () => {
    const schema = buildTestSchema();
    let resolverExecuted = 0;
    const guardedSchema = new GraphQLSchema({
      query: new GraphQLObjectType({
        name: 'Query',
        fields: {
          secret: {
            type: GraphQLString,
            resolve: (_p, _a, ctx: GraphQLResolverContext<{ roleTag: string }>) => {
              resolverExecuted += 1;
              return `${(ctx.authUser === true ? undefined : ctx.authUser?.id) ?? 'none'}:${ctx.roleTag}:${String(ctx.vector.state.traceId ?? '')}`;
            },
          },
        },
      }),
    });

    const api = graphql({
      schema: guardedSchema,
      auth: true,
      context: (ctx) => ({ roleTag: (ctx.authUser === true ? undefined : ctx.authUser.role) ?? 'member' }),
    });
    const publicApi = graphql({ schema, path: '/public-graphql' });

    const app = await startVector({
      config: {
        port: 0,
        hostname: '127.0.0.1',
        openapi: false,
        cors: { origin: 'https://studio.example.com', credentials: true },
        before: [
          (ctx) => {
            ctx.state.traceId = 'trace-99';
          },
        ],
        after: [
          (res) => {
            res.headers.set('x-after-middleware', 'applied');
            return res;
          },
        ],
        auth: async (ctx) => {
          if (ctx.request.headers.get('authorization') !== 'Bearer good-token') {
            throw new Error('invalid token');
          }
          return { id: 'user-7', role: 'admin' };
        },
      },
      routes: [api, publicApi],
    });

    const baseUrl = `http://127.0.0.1:${app.config.port}`;
    try {
      // 1. Unauthenticated request receives router's 401 BEFORE GraphQL executes.
      const unauthRes = await fetch(`${baseUrl}/graphql`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', origin: 'https://studio.example.com' },
        body: JSON.stringify({ query: '{ secret }' }),
      });
      expect(unauthRes.status).toBe(401);
      expect(resolverExecuted).toBe(0);
      expect(unauthRes.headers.get('x-after-middleware')).toBe('applied');
      expect(unauthRes.headers.get('access-control-allow-origin')).toBe('https://studio.example.com');

      // 2. Authenticated request passes ctx.authUser & before state into context() + resolvers + after middleware + CORS.
      const authedRes = await fetch(`${baseUrl}/graphql`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: 'Bearer good-token',
          origin: 'https://studio.example.com',
        },
        body: JSON.stringify({ query: '{ secret }' }),
      });
      expect(authedRes.status).toBe(200);
      expect(resolverExecuted).toBe(1);
      expect(authedRes.headers.get('x-after-middleware')).toBe('applied');
      expect(authedRes.headers.get('access-control-allow-origin')).toBe('https://studio.example.com');
      expect(authedRes.headers.get('access-control-allow-credentials')).toBe('true');
      expect(await authedRes.json()).toEqual({ data: { secret: 'user-7:admin:trace-99' } });

      // 3. CORS preflight OPTIONS works identically to plain Vector routes.
      const preflightRes = await fetch(`${baseUrl}/graphql`, {
        method: 'OPTIONS',
        headers: {
          origin: 'https://studio.example.com',
          'access-control-request-method': 'POST',
          'access-control-request-headers': 'content-type, authorization',
        },
      });
      expect(preflightRes.status).toBe(204);
      expect(preflightRes.headers.get('access-control-allow-origin')).toBe('https://studio.example.com');
      expect(preflightRes.headers.get('access-control-allow-credentials')).toBe('true');

      // 4. Unauthenticated route still receives middleware and CORS.
      const publicRes = await fetch(`${baseUrl}/public-graphql?query=%7Bhello%7D`, {
        headers: { origin: 'https://studio.example.com' },
      });
      expect(publicRes.status).toBe(200);
      expect(publicRes.headers.get('x-after-middleware')).toBe('applied');
      expect(publicRes.headers.get('access-control-allow-origin')).toBe('https://studio.example.com');
      expect(await publicRes.json()).toEqual({ data: { hello: 'Hello, world!' } });
    } finally {
      await app.shutdown();
    }
  });
});

describe('graphql() startup ConfigurationError validation (including C4 safety)', () => {
  const schema = buildTestSchema();

  function expectConfigError(fn: () => unknown, pattern: RegExp): void {
    const err = captureThrownError(fn);
    expect(err).toBeInstanceOf(ConfigurationError);
    expect(isVectorError(err)).toBe(true);
    expect((err as Error).message).toMatch(pattern);
  }

  // @behaviour GQL-ROUTE-005 GQL-ROUTE-006 GQL-ROUTE-030
  it('rejects route-level cache, missing or duplicate schema/handler, invalid schema, and invalid path', () => {
    expectConfigError(() => graphql(null as unknown as GraphQLRouteOptions), /options object/i);
    expectConfigError(
      () => graphql({ schema, cache: 60 as unknown as never }),
      /does not support route-level "cache"/i
    );
    expectConfigError(() => graphql({}), /requires either "schema" or "handler"/i);
    expectConfigError(() => graphql({ schema, handler: () => new Response('ok') }), /not both/i);
    expectConfigError(() => graphql({ handler: 'not-a-fn' as unknown as () => Response }), /must be a function/i);
    expectConfigError(() => graphql({ schema: {} as unknown as typeof schema }), /valid GraphQLSchema/i);

    // Invalid GraphQLSchema (empty query type with no fields) fails assertValidSchema with ConfigurationError.
    const invalidSchema = new GraphQLSchema({
      query: new GraphQLObjectType({ name: 'Query', fields: {} }),
    });
    expectConfigError(() => graphql({ schema: invalidSchema }), /Invalid GraphQL schema/i);

    // Invalid paths (missing leading slash, query/hash, backslash, whitespace, control chars, null)
    for (const badPath of [
      '',
      'graphql',
      'api/graphql',
      '/graphql?query=1',
      '/graphql#section',
      '/graphql\\x',
      '/graphql ',
      '/graph ql',
      '/graphql\n',
      '/graphql\t',
      '/graphql\x00',
      '/graphql\x7f',
      null as unknown as string,
    ]) {
      expectConfigError(() => graphql({ schema, path: badPath }), /option "path"/i);
    }

    // Root path '/' and repeated slashes normalize cleanly.
    const rootApi = graphql({ schema, path: '/' });
    expect(rootApi.routes[0]!.entry.path).toBe('/');
    const multiSlashRoot = graphql({ schema, path: '///' });
    expect(multiSlashRoot.routes[0]!.entry.path).toBe('/');
    const collapsedApi = graphql({ schema, path: '//api///graphql/' });
    expect(collapsedApi.routes[0]!.entry.path).toBe('/api/graphql');
    expect(collapsedApi.routes[1]!.entry.path).toBe('/api/graphql');
  });

  it('enforces C4 explorer path and auth safety rules while accepting distinct explorer paths', () => {
    // Invalid explorer option type (only a boolean, "development" or an object) and invalid explorer.enabled values
    for (const badExplorer of [null, 'always', []]) {
      expectConfigError(
        () => graphql({ schema, explorer: badExplorer as unknown as GraphQLExplorerOptions }),
        /option "explorer"/i
      );
    }
    for (const badEnabled of ['bogus', 1, null]) {
      expectConfigError(
        () => graphql({ schema, explorer: { enabled: badEnabled as unknown as boolean } }),
        /option "explorer\.enabled"/i
      );
    }
    for (const badHeaders of [['x-a'], null, 'invalid', { 'x-num': 123 }]) {
      expectConfigError(
        () => graphql({ schema, explorer: { headers: badHeaders as unknown as Record<string, string> } }),
        /option "explorer\.headers/i
      );
    }

    // explorer.path matching endpoint path (exact, trailing slash, and repeated-slash variants)
    expectConfigError(() => graphql({ schema, path: '/graphql', explorer: { path: '/graphql' } }), /same path/i);
    expectConfigError(() => graphql({ schema, path: '/graphql', explorer: { path: '/graphql/' } }), /same path/i);
    expectConfigError(() => graphql({ schema, path: '/graphql/', explorer: { path: '/graphql' } }), /same path/i);
    expectConfigError(
      () => graphql({ schema, path: '/graphql', auth: true, explorer: { path: '//graphql', auth: false } }),
      /same path/i
    );
    expectConfigError(
      () => graphql({ schema, path: '/api/graphql', explorer: { path: '/api//graphql' } }),
      /same path/i
    );
    expectConfigError(() => graphql({ schema, path: '/', explorer: { path: '/' } }), /same path/i);

    // Invalid explorer.path syntax (missing slash, query/hash, backslash, whitespace, control chars, null)
    for (const badExplorerPath of [
      '',
      'explorer',
      '/explorer?x=1',
      '/explorer#frag',
      '/explorer\\x',
      '/explorer ',
      '/exp lorer',
      '/explorer\n',
      '/explorer\x00',
      null as unknown as string,
    ]) {
      expectConfigError(() => graphql({ schema, explorer: { path: badExplorerPath } }), /option "explorer\.path"/i);
    }

    // Mismatched explorer.auth without distinct explorer.path
    expectConfigError(
      () => graphql({ schema, auth: true, explorer: { auth: false } }),
      /distinct "explorer\.path".*\/graphql\/explorer/i
    );
    expectConfigError(() => graphql({ schema, auth: false, explorer: { auth: true } }), /distinct "explorer\.path"/i);
    expectConfigError(() => graphql({ schema, explorer: { auth: false } }), /distinct "explorer\.path"/i);
    expectConfigError(
      () => graphql({ schema, auth: AuthKind.HttpBearer, explorer: { auth: true } }),
      /distinct "explorer\.path"/i
    );
    // For an endpoint at `/`, the suggested distinct path is `/explorer`.
    expectConfigError(
      () => graphql({ schema, path: '/', auth: true, explorer: { auth: false } }),
      /explorer: \{ path: "\/explorer"/
    );

    // Same auth without explorer.path is accepted.
    const sameAuthApi = graphql({ schema, auth: true, explorer: { auth: true, title: '  My Studio  ' } });
    const sameMeta = (sameAuthApi as unknown as Record<symbol, GraphQLExplorerConfig>)[GRAPHQL_EXPLORER_CONFIG_SYMBOL];
    expect(sameMeta?.auth).toBe(true);
    expect(sameMeta?.samePathAsEndpoint).toBe(true);
    expect(sameMeta?.title).toBe('My Studio');

    // Distinct explorer.path WITH different explorer.auth is accepted and normalized.
    const distinctHeaders = { 'x-env': 'dev' };
    const distinctApi = graphql({
      schema,
      auth: true,
      explorer: {
        enabled: true,
        path: '/graphql/explorer/',
        auth: false,
        headers: distinctHeaders,
      },
    });
    distinctHeaders['x-env'] = 'mutated';
    const distinctMeta = (distinctApi as unknown as Record<symbol, GraphQLExplorerConfig>)[
      GRAPHQL_EXPLORER_CONFIG_SYMBOL
    ];
    expect(distinctMeta).toEqual({
      enabled: true,
      endpointPath: '/graphql',
      path: '/graphql/explorer',
      samePathAsEndpoint: false,
      title: 'GraphQL Explorer',
      auth: false,
      headers: { 'x-env': 'dev' },
    });
  });
});

describe('graphql() escape hatch handler', () => {
  it('receives the raw unconsumed Request (await req.text() reads full body) and enforces allowGet: false', async () => {
    const seen: Array<{ method: string; bodyUsedBeforeRead: boolean; rawBody: string; userId: string | null }> = [];
    const escapeApi = graphql({
      path: '/yoga',
      handler: async (req, ctx) => {
        const bodyUsedBeforeRead = req.bodyUsed;
        const rawBody = req.method === 'POST' ? await req.text() : new URL(req.url).search;
        seen.push({
          method: req.method,
          bodyUsedBeforeRead,
          rawBody,
          userId: (ctx.authUser === true ? undefined : ctx.authUser?.id) ?? null,
        });
        return Response.json({ ok: true, rawBody });
      },
    });

    const noGetEscapeApi = graphql({
      path: '/yoga-post-only',
      allowGet: false,
      handler: async (req) => Response.json({ body: await req.text() }),
    });

    const { router } = makeRouter();
    registerStaticRoutes(router, [escapeApi, noGetEscapeApi]);

    const payload = '{"query":"{ hello }","variables":{"a":1}}';
    const postRes = await router.handle(
      new Request('http://localhost/yoga', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: payload,
      })
    );
    expect(postRes.status).toBe(200);
    expect(await postRes.json()).toEqual({ ok: true, rawBody: payload });
    expect(seen[0]).toEqual({
      method: 'POST',
      bodyUsedBeforeRead: false,
      rawBody: payload,
      userId: null,
    });

    const getRes = await router.handle(new Request('http://localhost/yoga?query=%7Bhello%7D'));
    expect(getRes.status).toBe(200);
    expect(await getRes.json()).toEqual({ ok: true, rawBody: '?query=%7Bhello%7D' });

    // allowGet: false returns 405 with Allow: POST on GET and HEAD, while POST succeeds.
    const blockedGet = await router.handle(new Request('http://localhost/yoga-post-only?query=%7Bhello%7D'));
    expect(blockedGet.status).toBe(405);
    expect(blockedGet.headers.get('allow')).toBe('POST');
    expect(await blockedGet.json()).toEqual({ errors: [{ message: 'GET requests are not allowed' }] });

    const blockedHead = await router.handle(
      new Request('http://localhost/yoga-post-only?query=%7Bhello%7D', { method: 'HEAD' })
    );
    expect(blockedHead.status).toBe(405);
    expect(blockedHead.headers.get('allow')).toBe('POST');
    expect(blockedHead.headers.get('content-type')).toBe('application/json; charset=utf-8');

    const allowedPost = await router.handle(
      new Request('http://localhost/yoga-post-only', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: '{"query":"{ ok }"}',
      })
    );
    expect(allowedPost.status).toBe(200);
    expect(await allowedPost.json()).toEqual({ body: '{"query":"{ ok }"}' });
  });
});

describe('graphql() OpenAPI schema envelopes', () => {
  it('emits valid OpenAPI 3.1 and 3.0 GET parameters, POST requestBody, 200 response schema, custom tags, and respects allowGet: false and openapi: false', async () => {
    const schema = buildTestSchema();
    const defaultApi = graphql({ schema, path: '/graphql', auth: AuthKind.HttpBearer });
    const taggedApi = graphql({
      schema,
      path: '/custom-graphql',
      schemaInfo: { tag: 'CustomGQL', summary: 'Custom summary', description: 'Custom description' },
    });
    const openapiObjApi = graphql({
      schema,
      path: '/obj-graphql',
      openapi: { tag: 'ObjectTag', summary: 'Obj summary', description: 'Obj desc' },
    });
    const postOnlyApi = graphql({ schema, path: '/post-only-graphql', allowGet: false });
    const hiddenApi = graphql({ schema, path: '/hidden-graphql', openapi: false });

    const { router } = makeRouter();
    registerStaticRoutes(router, [defaultApi, taggedApi, openapiObjApi, postOnlyApi, hiddenApi]);
    const defs = router.getRouteDefinitions();

    // Validate both OpenAPI 3.1.0 (draft-2020-12) and OpenAPI 3.0.3 (openapi-3.0) with zero warnings.
    for (const target of ['draft-2020-12', 'openapi-3.0'] as const) {
      const { document, warnings } = generateOpenAPIDocument(defs, { target });
      expect(warnings).toEqual([]);
      await assertValidOpenAPIDocument(document as Record<string, unknown>);
      assertOpenAPISemantics(document as Record<string, unknown>);

      // 1. Default /graphql GET & POST under tag 'GraphQL' with security scheme.
      const gqlPath = document.paths['/graphql']!;
      expect(gqlPath).toBeDefined();
      expect(gqlPath.get).toBeDefined();
      expect(gqlPath.post).toBeDefined();
      expect(gqlPath.get!.tags).toEqual(['GraphQL']);
      expect(gqlPath.post!.tags).toEqual(['GraphQL']);
      expect(gqlPath.get!.security).toEqual([{ bearerAuth: [] }]);
      expect(gqlPath.post!.security).toEqual([{ bearerAuth: [] }]);

      // GET has query parameters: query (required), variables, operationName, extensions.
      const getParams = gqlPath.get!.parameters as Array<{
        name: string;
        in: string;
        required: boolean;
        schema: { type: string };
      }>;
      expect(getParams.map((p) => p.name)).toEqual(['query', 'variables', 'operationName', 'extensions']);
      expect(getParams.every((p) => p.in === 'query')).toBe(true);
      expect(getParams.find((p) => p.name === 'query')?.required).toBe(true);
      expect(getParams.find((p) => p.name === 'variables')?.required).toBe(false);
      expect(getParams.find((p) => p.name === 'operationName')?.required).toBe(false);
      expect(getParams.find((p) => p.name === 'extensions')?.required).toBe(false);
      expect(gqlPath.get!.requestBody).toBeUndefined();

      // POST has JSON requestBody with query (required), variables, operationName, extensions.
      const postBody = gqlPath.post!.requestBody as {
        required: boolean;
        content: {
          'application/json': {
            schema: {
              type: string;
              required: string[];
              properties: Record<string, { type: string }>;
            };
          };
        };
      };
      expect(postBody.required).toBe(true);
      const bodySchema = postBody.content['application/json'].schema;
      expect(bodySchema.type).toBe('object');
      expect(bodySchema.required).toEqual(['query']);
      expect(Object.keys(bodySchema.properties)).toEqual(['query', 'variables', 'operationName', 'extensions']);
      expect(bodySchema.properties.query!.type).toBe('string');
      expect(bodySchema.properties.variables!.type).toBe('object');

      // Both GET and POST declare 200 response schema with data, errors, extensions.
      for (const method of ['get', 'post'] as const) {
        const resp200 = gqlPath[method]!.responses!['200'] as {
          content: {
            'application/json': {
              schema: { properties: Record<string, unknown> };
            };
          };
        };
        expect(Object.keys(resp200.content['application/json'].schema.properties)).toEqual([
          'data',
          'errors',
          'extensions',
        ]);
      }

      // 2. Custom schemaInfo overrides tag, summary, description.
      expect(document.paths['/custom-graphql']!.post!.tags).toEqual(['CustomGQL']);
      expect(document.paths['/custom-graphql']!.post!.summary).toBe('Custom summary');
      expect(document.paths['/custom-graphql']!.post!.description).toBe('Custom description');

      // 3. openapi object overrides tag, summary, description.
      expect(document.paths['/obj-graphql']!.get!.tags).toEqual(['ObjectTag']);
      expect(document.paths['/obj-graphql']!.get!.summary).toBe('Obj summary');
      expect(document.paths['/obj-graphql']!.get!.description).toBe('Obj desc');

      // 4. allowGet: false omits GET from OpenAPI while keeping POST.
      expect(document.paths['/post-only-graphql']!.get).toBeUndefined();
      expect(document.paths['/post-only-graphql']!.post).toBeDefined();

      // 5. openapi: false omits path completely.
      expect(document.paths['/hidden-graphql']).toBeUndefined();
    }

    // Live /openapi.json endpoint check + hidden-graphql still serves 200 + post-only GET returns 405 Allow: POST.
    const app = await startVector({
      config: {
        port: 0,
        hostname: '127.0.0.1',
        openapi: { enabled: true },
        auth: async () => ({ id: 'u-1' }),
      },
      routes: [defaultApi, taggedApi, postOnlyApi, hiddenApi],
    });
    const baseUrl = `http://127.0.0.1:${app.config.port}`;
    try {
      const specRes = await fetch(`${baseUrl}/openapi.json`);
      expect(specRes.status).toBe(200);
      const spec = (await specRes.json()) as { paths: Record<string, Record<string, unknown>> };
      expect(spec.paths['/graphql']?.get).toBeDefined();
      expect(spec.paths['/graphql']?.post).toBeDefined();
      expect(spec.paths['/custom-graphql']?.post).toBeDefined();
      expect(spec.paths['/post-only-graphql']?.get).toBeUndefined();
      expect(spec.paths['/post-only-graphql']?.post).toBeDefined();
      expect(spec.paths['/hidden-graphql']).toBeUndefined();

      // Hidden endpoint still serves 200 on GET and POST!
      const hiddenGet = await fetch(`${baseUrl}/hidden-graphql?query=%7Bhello%7D`);
      expect(hiddenGet.status).toBe(200);
      expect(await hiddenGet.json()).toEqual({ data: { hello: 'Hello, world!' } });

      const hiddenPost = await fetch(`${baseUrl}/hidden-graphql`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ query: '{ hello(name: "Hidden") }' }),
      });
      expect(hiddenPost.status).toBe(200);
      expect(await hiddenPost.json()).toEqual({ data: { hello: 'Hello, Hidden!' } });

      // allowGet: false still returns 405 with Allow: POST.
      const postOnlyGet = await fetch(`${baseUrl}/post-only-graphql?query=%7Bhello%7D`);
      expect(postOnlyGet.status).toBe(405);
      expect(postOnlyGet.headers.get('allow')).toBe('POST');
    } finally {
      await app.shutdown();
    }
  });
});

describe('VEC-64-safe development propagation across startVector and checkpoints', () => {
  it('propagates config.development (true, false, undefined) via Symbol.for("vector-framework.development") while preserving exact 9 VEC-64 keys and zero own symbols', async () => {
    const prevNodeEnv = process.env.NODE_ENV;
    const errorSpy = spyOn(console, 'error').mockImplementation(() => {});

    try {
      const runScenario = async (
        configDevelopment: boolean | undefined,
        nodeEnv: string | undefined,
        useStaticEntrypoint = false
      ) => {
        if (nodeEnv === undefined) {
          delete process.env.NODE_ENV;
        } else {
          process.env.NODE_ENV = nodeEnv;
        }

        let keysBeforeSymbol: string[] = [];
        let keysAfterSymbol: string[] = [];
        let ownSymbolsBefore: symbol[] = [];
        let ownSymbolsAfter: symbol[] = [];
        let seenSymbolValue: unknown = 'UNSET';

        const schema = buildTestSchema();
        const api = graphql({
          schema,
          introspection: 'development',
          maskErrors: 'development',
          context: (ctx) => {
            keysBeforeSymbol = Object.keys(ctx);
            ownSymbolsBefore = Object.getOwnPropertySymbols(ctx);
            seenSymbolValue = (ctx as unknown as Record<symbol, unknown>)[VECTOR_DEVELOPMENT_SYMBOL];
            keysAfterSymbol = Object.keys(ctx);
            ownSymbolsAfter = Object.getOwnPropertySymbols(ctx);
            return {};
          },
        });

        const starter = useStaticEntrypoint ? startStaticVector : startVector;
        const app = await starter({
          config: {
            port: 0,
            hostname: '127.0.0.1',
            openapi: false,
            ...(configDevelopment !== undefined ? { development: configDevelopment } : {}),
          },
          routes: [api],
        });

        const baseUrl = `http://127.0.0.1:${app.config.port}`;
        try {
          const introRes = await fetch(`${baseUrl}/graphql`, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ query: '{ __schema { queryType { name } } }' }),
          });
          const introBody = (await introRes.json()) as { data?: unknown; errors?: Array<{ message: string }> };

          const errRes = await fetch(`${baseUrl}/graphql`, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ query: '{ secretFailure }' }),
          });
          const errBody = (await errRes.json()) as { errors?: Array<{ message: string }> };

          return {
            keysBeforeSymbol,
            keysAfterSymbol,
            ownSymbolsBefore,
            ownSymbolsAfter,
            seenSymbolValue,
            introspectionAllowed: Boolean(introBody.data),
            errorMessage: errBody.errors?.[0]?.message,
          };
        } finally {
          await app.shutdown();
        }
      };

      // 1. Explicit development: true wins even when NODE_ENV=production
      const devTrue = await runScenario(true, 'production');
      expect(devTrue.seenSymbolValue).toBe(true);
      expect(devTrue.introspectionAllowed).toBe(true);
      expect(devTrue.errorMessage).toBe('sensitive-database-secret');
      expect(devTrue.keysBeforeSymbol).toEqual([...EXPECTED_VECTOR_CONTEXT_KEYS]);
      expect(devTrue.keysAfterSymbol).toEqual([...EXPECTED_VECTOR_CONTEXT_KEYS]);
      expect(devTrue.ownSymbolsBefore).toEqual([]);
      expect(devTrue.ownSymbolsAfter).toEqual([]);

      // 2. Explicit development: false wins even when NODE_ENV=development
      const devFalse = await runScenario(false, 'development');
      expect(devFalse.seenSymbolValue).toBe(false);
      expect(devFalse.introspectionAllowed).toBe(false);
      expect(devFalse.errorMessage).toBe('Unexpected error.');
      expect(devFalse.keysBeforeSymbol).toEqual([...EXPECTED_VECTOR_CONTEXT_KEYS]);
      expect(devFalse.keysAfterSymbol).toEqual([...EXPECTED_VECTOR_CONTEXT_KEYS]);
      expect(devFalse.ownSymbolsBefore).toEqual([]);
      expect(devFalse.ownSymbolsAfter).toEqual([]);

      // 3. Omitted development (undefined) falls back to resolveDevelopmentMode() (NODE_ENV=development -> true)
      const devUndefinedInDevEnv = await runScenario(undefined, 'development');
      expect(devUndefinedInDevEnv.seenSymbolValue).toBeUndefined();
      expect(devUndefinedInDevEnv.introspectionAllowed).toBe(true);
      expect(devUndefinedInDevEnv.errorMessage).toBe('sensitive-database-secret');

      // 4. Omitted development (undefined) with NODE_ENV=production -> false (fail-safe)
      const devUndefinedInProdEnv = await runScenario(undefined, 'production');
      expect(devUndefinedInProdEnv.seenSymbolValue).toBeUndefined();
      expect(devUndefinedInProdEnv.introspectionAllowed).toBe(false);
      expect(devUndefinedInProdEnv.errorMessage).toBe('Unexpected error.');

      // 5. Static entrypoint (vector-framework/static) propagates development: false identically.
      const staticDevFalse = await runScenario(false, 'development', true);
      expect(staticDevFalse.seenSymbolValue).toBe(false);
      expect(staticDevFalse.introspectionAllowed).toBe(false);
      expect(staticDevFalse.errorMessage).toBe('Unexpected error.');
    } finally {
      errorSpy.mockRestore();
      if (prevNodeEnv === undefined) {
        delete process.env.NODE_ENV;
      } else {
        process.env.NODE_ENV = prevNodeEnv;
      }
    }
  });

  it('forwards VECTOR_CHECKPOINT_DEVELOPMENT in CheckpointProcessManager env and caches it once in child-runtime (explicit false beats NODE_ENV=development)', async () => {
    const prevNodeEnv = process.env.NODE_ENV;
    const prevCkptDev = process.env.VECTOR_CHECKPOINT_DEVELOPMENT;
    const errorSpy = spyOn(console, 'error').mockImplementation(() => {});

    try {
      // 1. buildCheckpointChildEnv: explicit true / false / undefined (must strip stale inherited value!)
      const base = { NODE_ENV: 'development', VECTOR_CHECKPOINT_DEVELOPMENT: 'true' };
      const envTrue = buildCheckpointChildEnv({
        socketPath: '/tmp/a.sock',
        version: '1.0.0',
        readyNonce: 'n1',
        secret: 's1',
        assetsDir: '/tmp/assets',
        development: true,
        baseEnv: base,
      });
      expect(envTrue.VECTOR_CHECKPOINT_DEVELOPMENT).toBe('true');

      const envFalse = buildCheckpointChildEnv({
        socketPath: '/tmp/a.sock',
        version: '1.0.0',
        readyNonce: 'n1',
        secret: 's1',
        assetsDir: '/tmp/assets',
        development: false,
        baseEnv: base,
      });
      expect(envFalse.VECTOR_CHECKPOINT_DEVELOPMENT).toBe('false');

      const envUndefined = buildCheckpointChildEnv({
        socketPath: '/tmp/a.sock',
        version: '1.0.0',
        readyNonce: 'n1',
        secret: 's1',
        assetsDir: '/tmp/assets',
        development: undefined,
        baseEnv: base,
      });
      expect('VECTOR_CHECKPOINT_DEVELOPMENT' in envUndefined).toBe(false);
      expect(envUndefined.VECTOR_CHECKPOINT_DEVELOPMENT).toBeUndefined();

      // 2. child-runtime parseCheckpointDevelopmentEnv + readCheckpointDevelopmentMode caches ONCE
      expect(parseCheckpointDevelopmentEnv('true')).toBe(true);
      expect(parseCheckpointDevelopmentEnv('false')).toBe(false);
      expect(parseCheckpointDevelopmentEnv(undefined)).toBeUndefined();
      expect(parseCheckpointDevelopmentEnv('1')).toBeUndefined();
      expect(parseCheckpointDevelopmentEnv('')).toBeUndefined();

      process.env.NODE_ENV = 'development';
      process.env.VECTOR_CHECKPOINT_DEVELOPMENT = 'false';
      resetCheckpointDevelopmentModeCache();
      expect(readCheckpointDevelopmentMode()).toBe(false);
      // Mutating env after startup read must NOT alter the cached value.
      process.env.VECTOR_CHECKPOINT_DEVELOPMENT = 'true';
      expect(readCheckpointDevelopmentMode()).toBe(false);

      // 3. child-runtime route handler executing a graphql() route with development: false under NODE_ENV=development
      let childKeys: string[] = [];
      let childOwnSymbols: symbol[] = [];
      let childDevSym: unknown = 'UNSET';

      const schema = buildTestSchema();
      const api = graphql({
        schema,
        introspection: 'development',
        maskErrors: 'development',
        context: (ctx) => {
          childKeys = Object.keys(ctx);
          childOwnSymbols = Object.getOwnPropertySymbols(ctx);
          childDevSym = (ctx as unknown as Record<symbol, unknown>)[VECTOR_DEVELOPMENT_SYMBOL];
          return {};
        },
      });
      const postDef = api.routes[1]!;

      const childPostHandler = createCheckpointRouteHandler(
        { ...postDef.options },
        postDef.handler as (ctx: any) => unknown
      );

      // Introspection MUST be blocked even though NODE_ENV=development!
      const introRes = await childPostHandler(
        new Request('http://localhost/graphql', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ query: '{ __schema { queryType { name } } }' }),
        })
      );
      const introJson = (await introRes.json()) as { data?: unknown; errors?: Array<{ message: string }> };
      expect(introJson.data).toBeUndefined();
      expect(introJson.errors?.[0]?.message).toMatch(/introspection/i);

      // Unexpected resolver error MUST be masked even though NODE_ENV=development!
      const errRes = await childPostHandler(
        new Request('http://localhost/graphql', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ query: '{ secretFailure }' }),
        })
      );
      const errJson = (await errRes.json()) as { errors?: Array<{ message: string }> };
      expect(errJson.errors?.[0]?.message).toBe('Unexpected error.');
      expect(childDevSym).toBe(false);
      expect(childKeys).toEqual([...EXPECTED_VECTOR_CONTEXT_KEYS]);
      expect(childOwnSymbols).toEqual([]);

      // Unhandled thrown error in a plain child route is also redacted when VECTOR_CHECKPOINT_DEVELOPMENT='false'.
      const throwingChild = createCheckpointRouteHandler({ method: 'GET', path: '/boom' }, () => {
        throw new Error('child-internal-secret');
      });
      const boomRes = await throwingChild(new Request('http://localhost/boom'));
      expect(boomRes.status).toBe(500);
      expect(await boomRes.json()).toMatchObject({ message: 'Internal Server Error' });

      // 4. Explicit VECTOR_CHECKPOINT_DEVELOPMENT='true' overrides NODE_ENV=production
      process.env.NODE_ENV = 'production';
      process.env.VECTOR_CHECKPOINT_DEVELOPMENT = 'true';
      resetCheckpointDevelopmentModeCache();
      const childDevHandler = createCheckpointRouteHandler(
        { ...postDef.options },
        postDef.handler as (ctx: any) => unknown
      );
      const devErrRes = await childDevHandler(
        new Request('http://localhost/graphql', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ query: '{ secretFailure }' }),
        })
      );
      const devErrJson = (await devErrRes.json()) as { errors?: Array<{ message: string }> };
      expect(devErrJson.errors?.[0]?.message).toBe('sensitive-database-secret');
      expect(childDevSym).toBe(true);

      // 5. Real CheckpointProcessManager + createCheckpointGateway forwards host config.development to spawned child!
      const storageDir = await makeTempDir('vec-ckpt-dev-prop-');
      const pm = new CheckpointProcessManager({ readyTimeoutMs: 5000, development: false });
      try {
        process.env.NODE_ENV = 'development';
        process.env.VECTOR_CHECKPOINT_DEVELOPMENT = 'true';
        const inspectBundle = `
const socketPath = process.env.VECTOR_CHECKPOINT_SOCKET;
const nonce = process.env.VECTOR_CHECKPOINT_READY_NONCE;
const server = Bun.serve({
  unix: socketPath,
  routes: {
    '/env': {
      GET: () => Response.json({
        hasKey: 'VECTOR_CHECKPOINT_DEVELOPMENT' in process.env,
        value: process.env.VECTOR_CHECKPOINT_DEVELOPMENT ?? null,
        nodeEnv: process.env.NODE_ENV ?? null,
      }),
    },
  },
  fetch: () => new Response('not found', { status: 404 }),
});
process.stdout.write(JSON.stringify({ type: 'ready', nonce }) + '\\n');
process.on('SIGTERM', () => { server.stop(); process.exit(0); });
`;
        const manifest = await createTestCheckpoint(storageDir, '1.0.0', {
          bundle: inspectBundle,
          readyProtocol: 4,
        });
        const spawnedFalse = await pm.spawn(manifest, storageDir);
        const resFalse = await fetch('http://localhost/env', { unix: spawnedFalse.socketPath } as any);
        expect(await resFalse.json()).toEqual({
          hasKey: true,
          value: 'false',
          nodeEnv: 'development',
        });

        await pm.stop('1.0.0');
        pm.setDevelopmentMode(undefined);
        const spawnedUndef = await pm.spawn(manifest, storageDir);
        const resUndef = await fetch('http://localhost/env', { unix: spawnedUndef.socketPath } as any);
        expect(await resUndef.json()).toEqual({
          hasKey: false,
          value: null,
          nodeEnv: 'development',
        });

        // Also verify startVector propagates config.development through createCheckpointGateway.setDevelopmentMode!
        const gateway = createCheckpointGateway({ storageDir, idleTimeoutMs: 60_000 });
        const setDevSpy = spyOn(gateway, 'setDevelopmentMode');
        const hostApp = await startStaticVector({
          config: {
            port: 0,
            hostname: '127.0.0.1',
            openapi: false,
            development: false,
            experimental: { checkpoints: true },
          },
          routes: [api],
          checkpointGateway: gateway,
        });
        try {
          expect(setDevSpy).toHaveBeenCalledWith(false);
        } finally {
          setDevSpy.mockRestore();
          await hostApp.shutdown();
        }
      } finally {
        await pm.stopAll();
        await cleanupDir(storageDir);
      }
    } finally {
      errorSpy.mockRestore();
      resetCheckpointDevelopmentModeCache();
      if (prevNodeEnv === undefined) {
        delete process.env.NODE_ENV;
      } else {
        process.env.NODE_ENV = prevNodeEnv;
      }
      if (prevCkptDev === undefined) {
        delete process.env.VECTOR_CHECKPOINT_DEVELOPMENT;
      } else {
        process.env.VECTOR_CHECKPOINT_DEVELOPMENT = prevCkptDev;
      }
    }
  });
});

describe('live startVector() integration with autoDiscover and static routes', () => {
  it('serves GET and POST GraphQL queries via startVector({ autoDiscover: true }) and static startVector({ routes: [api] })', async () => {
    // 1. Auto-discovered route file exporting graphql({ schema, loaders })
    const tempRoot = await makeTempDir('vec-graphql-autodiscover-');
    const routesDir = join(tempRoot, 'routes');
    await mkdir(routesDir, { recursive: true });
    await writeFile(
      join(routesDir, 'graphql.ts'),
      `
import { GraphQLObjectType, GraphQLSchema, GraphQLString } from ${graphqlPeerImport};
import { defineLoaders, graphql } from ${graphqlImport};

const loaders = defineLoaders({
  greeting: async (keys: readonly string[]) => keys.map((k) => 'Hi, ' + k + '!'),
});

const schema = new GraphQLSchema({
  query: new GraphQLObjectType({
    name: 'Query',
    fields: {
      greet: {
        type: GraphQLString,
        args: { name: { type: GraphQLString } },
        resolve: (_p, args, ctx: any) => ctx.loaders.greeting.load(args.name ?? 'World'),
      },
    },
  }),
});

export default graphql({
  path: '/graphql',
  schema,
  loaders,
  introspection: 'development',
});
`
    );

    const autoApp = await startVector({
      autoDiscover: true,
      config: {
        port: 0,
        hostname: '127.0.0.1',
        routesDir,
        development: true,
        openapi: { enabled: true },
      },
    });
    const autoUrl = `http://127.0.0.1:${autoApp.config.port}`;
    try {
      const getRes = await fetch(`${autoUrl}/graphql?query=${encodeURIComponent('{ greet(name: "AutoGET") }')}`);
      expect(getRes.status).toBe(200);
      expect(await getRes.json()).toEqual({ data: { greet: 'Hi, AutoGET!' } });

      const postRes = await fetch(`${autoUrl}/graphql`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ query: '{ greet(name: "AutoPOST") __schema { queryType { name } } }' }),
      });
      expect(postRes.status).toBe(200);
      expect(await postRes.json()).toEqual({
        data: { greet: 'Hi, AutoPOST!', __schema: { queryType: { name: 'Query' } } },
      });

      const specRes = await fetch(`${autoUrl}/openapi.json`);
      const spec = (await specRes.json()) as { paths: Record<string, { get?: unknown; post?: unknown }> };
      expect(spec.paths['/graphql']?.get).toBeDefined();
      expect(spec.paths['/graphql']?.post).toBeDefined();
    } finally {
      await autoApp.shutdown();
      await cleanupDir(tempRoot);
    }

    // 2. Static routes via startVector({ routes: [api] })
    const loaders = defineLoaders({
      item: async (keys: readonly string[]) => keys.map((id) => `item:${id}`),
    });
    const staticApi = graphql({
      schema: buildTestSchema(),
      loaders,
    });
    const staticApp = await startVector({
      config: { port: 0, hostname: '127.0.0.1', openapi: false, development: false },
      routes: [staticApi],
    });
    const staticUrl = `http://127.0.0.1:${staticApp.config.port}`;
    try {
      const getRes = await fetch(`${staticUrl}/graphql?query=${encodeURIComponent('{ loaded(id: "42") }')}`);
      expect(getRes.status).toBe(200);
      expect(await getRes.json()).toEqual({ data: { loaded: 'item:42' } });

      const postRes = await fetch(`${staticUrl}/graphql`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ query: 'mutation { echo(message: "static-ok") }' }),
      });
      expect(postRes.status).toBe(200);
      expect(await postRes.json()).toEqual({ data: { echo: 'static-ok' } });
    } finally {
      await staticApp.shutdown();
    }
  });
});

describe('compile-time TypeScript inference for graphql() authUser & options', () => {
  // @behaviour TYPES-GQL-001 TYPES-GQL-005
  it('narrows ctx.authUser based on auth option and preserves custom VectorTypes', () => {
    interface AppAuth {
      id: string;
      orgId: string;
      tier: 'pro' | 'free';
    }
    interface AppTypes extends VectorTypes {
      auth: AppAuth;
      metadata: { service: string };
      state: { requestId: string };
    }

    const schema = buildTestSchema();

    // 1. DefaultVectorTypes with auth: true -> ctx.authUser is DefaultAuthUser | true (non-undefined)
    const authedDefault = graphql({
      schema,
      auth: true,
      context: (ctx) => {
        expectTypeOf(ctx.authUser).toEqualTypeOf<DefaultAuthUser | true>();
        return { actorId: ctx.authUser === true ? undefined : ctx.authUser.id };
      },
      formatError: (err, ctx) => {
        expectTypeOf(ctx.authUser).toEqualTypeOf<DefaultAuthUser | true>();
        return { message: err.message };
      },
    });
    expectTypeOf(authedDefault).toEqualTypeOf<GraphQLRouteGroup>();
    expectTypeOf(authedDefault).toExtend<StaticRouteInput>();

    // 2. DefaultVectorTypes with auth: AuthKind.HttpBearer -> ctx.authUser is DefaultAuthUser | true (non-undefined)
    const authedKind = graphql({
      schema,
      auth: AuthKind.HttpBearer,
      context: (ctx) => {
        expectTypeOf(ctx.authUser).toEqualTypeOf<DefaultAuthUser | true>();
        return { actorId: ctx.authUser === true ? undefined : ctx.authUser.id };
      },
    });

    // 3. DefaultVectorTypes without auth / auth: false -> ctx.authUser is DefaultAuthUser | true | undefined
    const publicDefault = graphql({
      schema,
      context: (ctx) => {
        expectTypeOf(ctx.authUser).toEqualTypeOf<DefaultAuthUser | true | undefined>();
        return { actorId: (ctx.authUser === true ? undefined : ctx.authUser?.id) ?? null };
      },
    });
    const explicitFalseDefault = graphql({
      schema,
      auth: false,
      context: (ctx) => {
        expectTypeOf(ctx.authUser).toEqualTypeOf<DefaultAuthUser | true | undefined>();
        return { actorId: (ctx.authUser === true ? undefined : ctx.authUser?.id) ?? null };
      },
    });

    // 4. Custom VectorTypes <AppTypes> with auth: true -> ctx.authUser is AppAuth | true (non-undefined)
    const authedApp = graphql<AppTypes>({
      schema,
      auth: true,
      metadata: { service: 'billing' },
      context: (ctx) => {
        expectTypeOf(ctx.authUser).toEqualTypeOf<AppAuth | true>();
        expectTypeOf(ctx.metadata).toEqualTypeOf<{ service: string }>();
        expectTypeOf(ctx.state).toEqualTypeOf<{ requestId: string }>();
        return { orgId: ctx.authUser === true ? undefined : ctx.authUser.orgId };
      },
    });
    expectTypeOf(authedApp).toEqualTypeOf<GraphQLRouteGroup<AppTypes>>();
    expectTypeOf(authedApp).toExtend<StaticRouteInput<AppTypes>>();

    // 5. Custom VectorTypes <AppTypes> without auth -> ctx.authUser is AppAuth | true | undefined
    const publicApp = graphql<AppTypes>({
      schema,
      context: (ctx) => {
        expectTypeOf(ctx.authUser).toEqualTypeOf<AppAuth | true | undefined>();
        return { orgId: (ctx.authUser === true ? undefined : ctx.authUser?.orgId) ?? null };
      },
    });

    // 6. Escape hatch handler with custom VectorTypes and auth: true
    const escapeApp = graphql<AppTypes>({
      auth: true,
      handler: (req, ctx) => {
        expectTypeOf(req).toEqualTypeOf<Request>();
        expectTypeOf(ctx.authUser).toEqualTypeOf<AppAuth | true>();
        return new Response(ctx.authUser === true ? undefined : ctx.authUser.orgId);
      },
    });

    // 7. Exported option types
    const explorerOpts: GraphQLExplorerOptions = { enabled: 'development', path: '/gql/explorer', auth: false };
    const schemaInfo: GraphQLSchemaInfo = { tag: 'API', summary: 'GQL', description: 'Endpoint' };
    const routeOpts: GraphQLRouteOptions<AppTypes> = { schema, explorer: explorerOpts, schemaInfo };
    expectTypeOf(routeOpts.schemaInfo).toEqualTypeOf<GraphQLSchemaInfo | undefined>();

    // 8. `cache` is statically disallowed (`cache?: never`)
    const badCacheCheck = () =>
      graphql({
        schema,
        // @ts-expect-error — route-level cache is forbidden on graphql()
        cache: 60,
      });

    expect(isRouteGroup(authedDefault)).toBe(true);
    expect(isRouteGroup(authedKind)).toBe(true);
    expect(isRouteGroup(publicDefault)).toBe(true);
    expect(isRouteGroup(explicitFalseDefault)).toBe(true);
    expect(isRouteGroup(authedApp)).toBe(true);
    expect(isRouteGroup(publicApp)).toBe(true);
    expect(isRouteGroup(escapeApp)).toBe(true);
    expect(typeof badCacheCheck).toBe('function');
  });
});
