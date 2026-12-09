import { describe, expect, it, spyOn } from 'bun:test';
import { expectTypeOf } from 'expect-type';
import { createContext } from '../../../src/core/request-pipeline';
import { AuthenticationError } from '../../../src/errors';
import {
  buildGraphQLResolverContext,
  createGraphQLHandler,
  DefaultGraphQLResolverContext,
  defineLoaders,
  GRAPHQL_LOADERS_SYMBOL,
  type GraphQLResolverContext,
  type Loader,
  type Loaders,
  requireGraphqlPeer,
  resolveSchemaLoaderDefs,
  VECTOR_DEVELOPMENT_SYMBOL,
} from '../../../src/graphql';
import { APIError } from '../../../src/http';
import type { VectorContext, VectorContextCacheFn, VectorTypes } from '../../../src/types';
import { makeRouter } from '../../helpers/router';

const gql = requireGraphqlPeer();
const { GraphQLID, GraphQLNonNull, GraphQLObjectType, GraphQLSchema, GraphQLString } = gql;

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

describe('DefaultGraphQLResolverContext and buildGraphQLResolverContext', () => {
  // @behaviour GQL-ROUTE-009
  it('returns fixed-shape DefaultGraphQLResolverContext synchronously when options.context is omitted', () => {
    const request = new Request('http://localhost/graphql');
    const vectorCtx = createContext(request as any, { metadata: { tenant: 'acme' } });
    vectorCtx.authUser = { id: 'u-1', role: 'admin' };

    const built = buildGraphQLResolverContext(vectorCtx, {});
    expect(built).toBeInstanceOf(DefaultGraphQLResolverContext);
    const defaultCtx = built as DefaultGraphQLResolverContext;
    expect(Object.keys(defaultCtx)).toEqual(['vector', 'request', 'authUser', 'loaders']);
    expect(defaultCtx.vector).toBe(vectorCtx);
    expect(defaultCtx.request).toBe(request);
    expect(defaultCtx.authUser).toEqual({ id: 'u-1', role: 'admin' });
    expect(defaultCtx.loaders).toBeUndefined();
  });

  // @behaviour GQL-ROUTE-009
  it('merges sync and async context() without shadowing framework keys and handles null/undefined returns', async () => {
    const request = new Request('http://localhost/graphql', { headers: { 'x-tenant': 't-1' } });
    const vectorCtx = createContext(request as any);
    vectorCtx.authUser = { id: 'real-user' };

    const loaderDefs = defineLoaders({
      byId: async (keys: readonly string[]) => keys.map((k) => `val:${k}`),
    });

    // Sync context(): returns synchronously (not a Promise) and framework keys win over user shadowing attempts
    const syncBuilt = buildGraphQLResolverContext(
      vectorCtx,
      {
        context: (ctx) => ({
          tenantId: ctx.request.headers.get('x-tenant'),
          vector: 'spoofed-vector',
          request: 'spoofed-request',
          authUser: { id: 'spoofed-hacker' },
        }),
      },
      loaderDefs
    );
    expect(syncBuilt).not.toBeInstanceOf(Promise);
    const syncCtx = syncBuilt as Record<string, unknown>;
    expect(syncCtx.tenantId).toBe('t-1');
    expect(syncCtx.vector).toBe(vectorCtx);
    expect(syncCtx.request).toBe(request);
    expect(syncCtx.authUser).toEqual({ id: 'real-user' });
    expect(typeof (syncCtx.loaders as { byId: { load: unknown } }).byId.load).toBe('function');

    // Even when authUser is undefined on vectorCtx, user context() cannot spoof authUser
    const anonVectorCtx = createContext(request as any);
    const anonBuilt = buildGraphQLResolverContext(anonVectorCtx, {
      context: () => ({ authUser: { id: 'forged' }, note: 'ok' }),
    }) as Record<string, unknown>;
    expect(anonBuilt.authUser).toBeUndefined();
    expect(anonBuilt.note).toBe('ok');

    // Async context(): resolves and merges cleanly, with framework keys winning
    const asyncPromise = buildGraphQLResolverContext(
      vectorCtx,
      {
        context: async () => ({
          asyncFlag: true,
          request: 'spoofed',
          vector: 'spoofed',
          authUser: 'spoofed',
        }),
      },
      loaderDefs
    );
    expect(asyncPromise).toBeInstanceOf(Promise);
    const asyncCtx = (await asyncPromise) as Record<string, unknown>;
    expect(asyncCtx.asyncFlag).toBe(true);
    expect(asyncCtx.vector).toBe(vectorCtx);
    expect(asyncCtx.request).toBe(request);
    expect(asyncCtx.authUser).toEqual({ id: 'real-user' });
    expect(typeof (asyncCtx.loaders as { byId: { load: unknown } }).byId.load).toBe('function');

    // Returning null or undefined from context() falls back to DefaultGraphQLResolverContext without crashing
    const nullCtx = buildGraphQLResolverContext(
      vectorCtx,
      { context: () => null as unknown as Record<string, never> },
      loaderDefs
    );
    expect(nullCtx).toBeInstanceOf(DefaultGraphQLResolverContext);
    expect((nullCtx as DefaultGraphQLResolverContext).vector).toBe(vectorCtx);
    expect((nullCtx as DefaultGraphQLResolverContext).loaders).toBeDefined();

    const undefCtx = await buildGraphQLResolverContext(
      vectorCtx,
      { context: async () => undefined as unknown as Record<string, never> },
      loaderDefs
    );
    expect(undefCtx).toBeInstanceOf(DefaultGraphQLResolverContext);
    expect((undefCtx as DefaultGraphQLResolverContext).vector).toBe(vectorCtx);
  });

  // @behaviour GQL-ROUTE-009
  it('auto-wires per-request loaders from GRAPHQL_LOADERS_SYMBOL, options.loaders, and context() overrides with isolation', async () => {
    const symbolBatches: string[][] = [];
    const optionBatches: string[][] = [];

    const symbolLoaders = defineLoaders({
      user: async (keys: readonly string[]) => {
        symbolBatches.push([...keys]);
        return keys.map((id) => `sym:${id}`);
      },
    });
    const optionLoaders = defineLoaders({
      user: async (keys: readonly string[]) => {
        optionBatches.push([...keys]);
        return keys.map((id) => `opt:${id}`);
      },
    });

    const schema = new GraphQLSchema({
      query: new GraphQLObjectType({
        name: 'Query',
        fields: {
          user: {
            type: GraphQLString,
            args: { id: { type: new GraphQLNonNull(GraphQLID) } },
            resolve: (_p, args, ctx: GraphQLResolverContext<Record<string, never>, any, any>) =>
              ctx.loaders.user.load(String(args.id)),
          },
          ctxCheck: {
            type: GraphQLString,
            resolve: (_p, _a, ctx: GraphQLResolverContext) =>
              `${ctx instanceof DefaultGraphQLResolverContext}:${ctx.request.method}:${(ctx.authUser === true ? undefined : ctx.authUser?.id) ?? 'none'}`,
          },
        },
      }),
    });

    // 1. Invalid GRAPHQL_LOADERS_SYMBOL value (missing .create) is safely ignored
    (schema as unknown as Record<symbol, unknown>)[GRAPHQL_LOADERS_SYMBOL] = { invalid: true };
    expect(resolveSchemaLoaderDefs(schema)).toBeUndefined();

    // 2. Attach valid loaders via Symbol.for('vector-framework.graphql.loaders')
    (schema as unknown as Record<symbol, unknown>)[GRAPHQL_LOADERS_SYMBOL] = symbolLoaders;
    expect(resolveSchemaLoaderDefs(schema)).toBe(symbolLoaders);
    expect(resolveSchemaLoaderDefs(schema, optionLoaders)).toBe(optionLoaders);

    const symbolHandler = createGraphQLHandler({ schema });
    const req1 = await symbolHandler({
      request: new Request('http://localhost/graphql', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ query: '{ ctxCheck a: user(id: "1") b: user(id: "2") a2: user(id: "1") }' }),
      }),
      authUser: { id: 'u-9' },
      metadata: {},
      state: {},
      params: {},
      query: {},
      cookies: {},
    });
    expect(req1.status).toBe(200);
    expect(await req1.json()).toEqual({
      data: {
        ctxCheck: 'true:POST:u-9',
        a: 'sym:1',
        b: 'sym:2',
        a2: 'sym:1',
      },
    });
    expect(symbolBatches).toEqual([['1', '2']]);

    // Second request gets a fresh loader instance (cross-request isolation: '1' triggers a new batch)
    const req2 = await symbolHandler({
      request: new Request('http://localhost/graphql', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ query: '{ a: user(id: "1") }' }),
      }),
    });
    expect(await req2.json()).toEqual({ data: { a: 'sym:1' } });
    expect(symbolBatches).toEqual([['1', '2'], ['1']]);

    // 3. Explicit options.loaders overrides schema[GRAPHQL_LOADERS_SYMBOL]
    const optionsHandler = createGraphQLHandler({ schema, loaders: optionLoaders });
    const optRes = await optionsHandler({
      request: new Request('http://localhost/graphql', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ query: '{ a: user(id: "7") }' }),
      }),
    });
    expect(await optRes.json()).toEqual({ data: { a: 'opt:7' } });
    expect(optionBatches).toEqual([['7']]);

    // 4. context() explicitly supplying own `loaders` overrides auto-wired loaders;
    //    `loaders: undefined` falls back to auto-wired loaders.
    const customOverrideHandler = createGraphQLHandler({
      schema,
      loaders: optionLoaders,
      context: () => ({
        loaders: {
          user: {
            load: async (id: string) => `custom:${id}`,
          },
        },
      }),
    });
    const customRes = await customOverrideHandler({
      request: new Request('http://localhost/graphql', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ query: '{ a: user(id: "5") }' }),
      }),
    });
    expect(await customRes.json()).toEqual({ data: { a: 'custom:5' } });

    const undefinedLoadersHandler = createGraphQLHandler({
      schema,
      loaders: optionLoaders,
      context: () => ({ loaders: undefined }),
    });
    const fallbackRes = await undefinedLoadersHandler({
      request: new Request('http://localhost/graphql', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ query: '{ a: user(id: "8") }' }),
      }),
    });
    expect(await fallbackRes.json()).toEqual({ data: { a: 'opt:8' } });
  });

  it('maps sync throws and async rejections from context() through toGraphQLError (HTTP 500 unless the error has a status)', async () => {
    const schema = new GraphQLSchema({
      query: new GraphQLObjectType({
        name: 'Query',
        fields: { hello: { type: GraphQLString, resolve: () => 'hi' } },
      }),
    });
    const errorSpy = spyOn(console, 'error').mockImplementation(() => {});

    try {
      const post = () =>
        new Request('http://localhost/graphql', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ query: '{ hello }' }),
        });

      // 1. Sync throw masked in prod, unmasked in dev
      const syncMasked = createGraphQLHandler({
        schema,
        maskErrors: true,
        context: () => {
          throw new Error('sync secret');
        },
      });
      const r1 = await syncMasked({ request: post() });
      expect(r1.status).toBe(500);
      expect(await r1.json()).toEqual({
        errors: [{ message: 'Unexpected error.', extensions: { code: 'INTERNAL_SERVER_ERROR' } }],
      });

      const syncDev = createGraphQLHandler({
        schema,
        maskErrors: 'development',
        context: () => {
          throw new Error('sync secret');
        },
      });
      const r2 = await syncDev({
        request: post(),
        [VECTOR_DEVELOPMENT_SYMBOL]: true,
      } as any);
      expect(r2.status).toBe(500);
      expect(await r2.json()).toEqual({
        errors: [{ message: 'sync secret', extensions: { code: 'INTERNAL_SERVER_ERROR' } }],
      });

      // 2. Async rejection masked in prod, unmasked in dev
      const asyncMasked = createGraphQLHandler({
        schema,
        maskErrors: true,
        context: async () => {
          throw new Error('async secret');
        },
      });
      const r3 = await asyncMasked({ request: post() });
      expect(r3.status).toBe(500);
      expect(await r3.json()).toEqual({
        errors: [{ message: 'Unexpected error.', extensions: { code: 'INTERNAL_SERVER_ERROR' } }],
      });

      const asyncUnmasked = createGraphQLHandler({
        schema,
        maskErrors: false,
        context: async () => {
          throw new Error('async secret');
        },
      });
      const r4 = await asyncUnmasked({ request: post() });
      expect(r4.status).toBe(500);
      expect(await r4.json()).toEqual({
        errors: [{ message: 'async secret', extensions: { code: 'INTERNAL_SERVER_ERROR' } }],
      });

      // 3. APIError & VectorError thrown in context() preserve mapped code/message and their HTTP status
      //    (VEC-104) + formatError runs last
      const apiErrHandler = createGraphQLHandler({
        schema,
        maskErrors: true,
        context: async () => {
          throw APIError.unauthorized('JWT missing');
        },
        formatError: (err, ctx) => ({
          message: `ctx-err: ${err.message} (${ctx.request.method})`,
          extensions: err.extensions,
        }),
      });
      const r5 = await apiErrHandler({ request: post() });
      expect(r5.status).toBe(401);
      expect(await r5.json()).toEqual({
        errors: [
          {
            message: 'ctx-err: JWT missing (POST)',
            extensions: { code: 'UNAUTHENTICATED', http: { status: 401 } },
          },
        ],
      });

      const vecErrHandler = createGraphQLHandler({
        schema,
        maskErrors: true,
        context: () => {
          throw new AuthenticationError('Session revoked');
        },
      });
      const r6 = await vecErrHandler({ request: post() });
      expect(r6.status).toBe(401);
      expect(await r6.json()).toEqual({
        errors: [{ message: 'Session revoked', extensions: { code: 'AUTH_ERROR' } }],
      });

      // 4. Throwing formatError during context error falls back safely to HTTP 500
      const brokenFormatCtx = createGraphQLHandler({
        schema,
        context: () => {
          throw new Error('ctx boom');
        },
        formatError: () => {
          throw new Error('format boom');
        },
      });
      const r7 = await brokenFormatCtx({ request: post() });
      expect(r7.status).toBe(500);
      expect(await r7.json()).toEqual({ errors: [{ message: 'Internal server error' }] });
    } finally {
      errorSpy.mockRestore();
    }
  });

  it('provides accurate compile-time types for TExtra, authUser, Loaders<S>, and ctx.cache', () => {
    interface AppAuth {
      id: string;
      orgId: string;
    }
    interface AppTypes extends VectorTypes {
      auth: AppAuth;
      state: { traceId: string };
    }
    interface UserRecord {
      id: string;
      email: string;
    }

    const defs = defineLoaders({
      users: async (keys: readonly string[]): Promise<(UserRecord | null)[]> =>
        keys.map((id) => ({ id, email: `${id}@example.com` })),
      counts: async (keys: readonly number[]): Promise<number[]> => keys.map((k) => k * 2),
    });

    type AppLoaders = Loaders<typeof defs.defs>;
    type AppResolverCtx = GraphQLResolverContext<{ tenantId: string; requestId: number }, AppTypes, AppLoaders>;

    expectTypeOf<AppResolverCtx['tenantId']>().toEqualTypeOf<string>();
    expectTypeOf<AppResolverCtx['requestId']>().toEqualTypeOf<number>();
    expectTypeOf<AppResolverCtx['authUser']>().toEqualTypeOf<AppAuth | true | undefined>();
    expectTypeOf<AppResolverCtx['request']>().toEqualTypeOf<Request>();
    expectTypeOf<AppResolverCtx['vector']>().toEqualTypeOf<VectorContext<AppTypes>>();
    expectTypeOf<AppResolverCtx['vector']['cache']>().toEqualTypeOf<VectorContextCacheFn | undefined>();
    expectTypeOf<AppResolverCtx['loaders']>().toEqualTypeOf<AppLoaders>();
    expectTypeOf<AppResolverCtx['loaders']['users']>().toEqualTypeOf<Loader<string, UserRecord>>();
    expectTypeOf<AppResolverCtx['loaders']['counts']>().toEqualTypeOf<Loader<number, number>>();

    type DefaultCtx = DefaultGraphQLResolverContext<AppTypes, AppLoaders>;
    expectTypeOf<DefaultCtx['authUser']>().toEqualTypeOf<AppAuth | true | undefined>();
    expectTypeOf<DefaultCtx['loaders']>().toEqualTypeOf<AppLoaders>();

    expect(typeof defs.create).toBe('function');
  });
});

describe('VectorRouter ctx.cache(key, factory, ttl) integration (VEC-64 & VEC-65 safe)', () => {
  it('supports cache hits, structuredClone isolation, ctx prefix, checkpoint-version namespacing, and exact 9-key layout', async () => {
    const { router, cache } = makeRouter();
    const seenKeys: string[] = [];
    const seenTtls: number[] = [];

    // Spy on CacheManager.get while preserving the real in-memory cache + structuredClone behavior
    const originalGet = cache.get.bind(cache);
    const getSpy = spyOn(cache, 'get').mockImplementation((key, factory, ttl) => {
      seenKeys.push(key);
      if (ttl !== undefined) {
        seenTtls.push(ttl);
      }
      return originalGet(key, factory, ttl);
    });

    try {
      let factoryRuns = 0;
      let keysBeforeCache: string[] = [];
      let keysAfterCache: string[] = [];
      let sameBoundReference = false;

      // Fast-path route (GET, no auth/middleware/schema/route-cache)
      router.route({ method: 'GET', path: '/ctx-cache-fast', expose: true }, async (ctx) => {
        keysBeforeCache = Object.keys(ctx);
        const firstCacheRef = ctx.cache;
        const secondCacheRef = ctx.cache;
        sameBoundReference = firstCacheRef === secondCacheRef;
        const data = await ctx.cache!(
          'profile:42',
          async () => {
            factoryRuns += 1;
            return { id: 42, tags: ['initial'], run: factoryRuns };
          },
          120
        );
        keysAfterCache = Object.keys(ctx);
        // Mutating returned object must NOT corrupt the cached entry (VEC-10 structuredClone)
        data.tags.push('mutated');
        return data;
      });

      const res1 = await router.handle(new Request('http://localhost/ctx-cache-fast'));
      const res2 = await router.handle(new Request('http://localhost/ctx-cache-fast'));

      expect(await res1.json()).toEqual({ id: 42, tags: ['initial', 'mutated'], run: 1 });
      expect(await res2.json()).toEqual({ id: 42, tags: ['initial', 'mutated'], run: 1 });
      expect(factoryRuns).toBe(1);
      expect(sameBoundReference).toBe(true);

      // Exact VEC-64 9-key own property layout preserved before AND after reading/calling ctx.cache
      expect(keysBeforeCache).toEqual([...EXPECTED_VECTOR_CONTEXT_KEYS]);
      expect(keysAfterCache).toEqual([...EXPECTED_VECTOR_CONTEXT_KEYS]);

      // Uses VEC-9 JSON-array part encoding with 'ctx' prefix (never 'gql' or 'graphql')
      expect(seenKeys[0]).toBe(JSON.stringify(['ctx', 'profile:42']));
      expect(seenKeys[1]).toBe(JSON.stringify(['ctx', 'profile:42']));
      expect(seenTtls).toEqual([120, 120]);

      // Configure checkpoint gateway: requests with x-vector-checkpoint-version get namespaced cache keys
      router.setCheckpointGateway({
        handle: async () => null,
        getRequestedVersion: (req: Request) => req.headers.get('x-vector-checkpoint-version'),
      });

      const v1First = await router.handle(
        new Request('http://localhost/ctx-cache-fast', {
          headers: { 'x-vector-checkpoint-version': '1.0.0' },
        })
      );
      const v1Second = await router.handle(
        new Request('http://localhost/ctx-cache-fast', {
          headers: { 'x-vector-checkpoint-version': '1.0.0' },
        })
      );
      const v2First = await router.handle(
        new Request('http://localhost/ctx-cache-fast', {
          headers: { 'x-vector-checkpoint-version': '2.0.0' },
        })
      );

      expect(await v1First.json()).toEqual({ id: 42, tags: ['initial', 'mutated'], run: 2 });
      expect(await v1Second.json()).toEqual({ id: 42, tags: ['initial', 'mutated'], run: 2 });
      expect(await v2First.json()).toEqual({ id: 42, tags: ['initial', 'mutated'], run: 3 });
      expect(factoryRuns).toBe(3);

      expect(seenKeys[2]).toBe(`${JSON.stringify(['ctx', 'profile:42'])}:checkpoint=1.0.0`);
      expect(seenKeys[3]).toBe(`${JSON.stringify(['ctx', 'profile:42'])}:checkpoint=1.0.0`);
      expect(seenKeys[4]).toBe(`${JSON.stringify(['ctx', 'profile:42'])}:checkpoint=2.0.0`);

      // Standalone createContext without cacheRuntime (as in checkpoint child processes) leaves ctx.cache undefined
      const childLikeCtx = createContext(new Request('http://localhost/child') as any, {});
      expect(childLikeCtx.cache).toBeUndefined();
      expect(Object.keys(childLikeCtx)).toEqual([...EXPECTED_VECTOR_CONTEXT_KEYS]);
    } finally {
      getSpy.mockRestore();
    }
  });

  it('exposes ctx.vector.cache inside a GraphQL resolver mounted on VectorRouter', async () => {
    const { router } = makeRouter();
    let resolverCacheMisses = 0;

    const schema = new GraphQLSchema({
      query: new GraphQLObjectType({
        name: 'Query',
        fields: {
          expensive: {
            type: GraphQLString,
            resolve: async (_p, _a, ctx: GraphQLResolverContext) =>
              ctx.vector.cache!(
                'expensive-field',
                async () => {
                  resolverCacheMisses += 1;
                  return `computed:${resolverCacheMisses}`;
                },
                60
              ),
          },
        },
      }),
    });

    router.route(
      { method: 'POST', path: '/graphql', expose: true, rawRequest: true },
      createGraphQLHandler({ schema })
    );

    const req = () =>
      new Request('http://localhost/graphql', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ query: '{ expensive }' }),
      });

    const r1 = await router.handle(req());
    const r2 = await router.handle(req());

    expect(r1.status).toBe(200);
    expect(r2.status).toBe(200);
    expect(await r1.json()).toEqual({ data: { expensive: 'computed:1' } });
    expect(await r2.json()).toEqual({ data: { expensive: 'computed:1' } });
    expect(resolverCacheMisses).toBe(1);
  });
});
