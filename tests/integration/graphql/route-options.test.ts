// `graphql()` route groups through Vector's pipeline (router, auth, middleware, CORS, OpenAPI,
// route-file discovery, graceful shutdown), through real servers started by Vector. Written from
// docs/graphql.md (Options Reference), docs/openapi.md (GraphQL routes) and docs/configuration.md
// (Route Defaults). The Explorer options are in explorer.test.ts.
import { describe, expect, test } from 'bun:test';
import { join } from 'node:path';
import { GraphQLObjectType, GraphQLSchema, GraphQLString } from 'graphql';
import { z } from 'zod';
import { ConfigurationError } from '../../../src/errors/index';
import { createSchema, graphql, mutation, query } from '../../../src/graphql/index';
import { startVector } from '../../../src/static';
import { startApp, type TestApp } from '../../harness';

const FIXTURE_ROUTES_DIR = join(import.meta.dir, '..', '..', 'fixtures', 'graphql-routes');
const TOKEN = 'Bearer route-options-token';
const ORIGIN = 'https://client.example';

const authConfig = {
  auth: (ctx: { request: Request }) => {
    if (ctx.request.headers.get('authorization') !== TOKEN) throw new Error('no credentials');
    return { id: 'user-42', role: 'member' };
  },
};

const helloSchema = createSchema({
  query: { hello: query({ schema: { output: z.string() }, handler: () => 'hi' }) },
  mutation: { touch: mutation({ schema: { output: z.string() }, handler: () => 'touched' }) },
});

interface GraphQLBody {
  data?: Record<string, unknown> | null;
  errors?: { message: string; extensions?: Record<string, unknown> }[];
}

function post(app: TestApp, path: string, query: string, headers: Record<string, string> = {}, variables?: object) {
  return app.fetch(path, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...headers },
    body: JSON.stringify({ query, variables }),
  });
}

function get(app: TestApp, path: string, query: string, headers: Record<string, string> = {}) {
  return app.fetch(`${path}?query=${encodeURIComponent(query)}`, { headers });
}

async function postJson(
  app: TestApp,
  path: string,
  query: string,
  headers?: Record<string, string>,
  variables?: object
) {
  const res = await post(app, path, query, headers, variables);
  return { status: res.status, body: (await res.json()) as GraphQLBody };
}

interface Operation {
  tags?: string[];
  summary?: string;
  description?: string;
  deprecated?: boolean;
  parameters?: { name: string; in: string }[];
  requestBody?: { content?: Record<string, unknown> };
  security?: unknown[];
}

async function openapiPaths(app: TestApp): Promise<Record<string, { get?: Operation; post?: Operation }>> {
  const res = await app.fetch('/openapi.json');
  expect(res.status).toBe(200);
  return ((await res.json()) as { paths: Record<string, { get?: Operation; post?: Operation }> }).paths;
}

describe('graphql() groups exported from route files', () => {
  // tests/fixtures/graphql-routes: graphql.ts exports `/graphql` (auth: true, federation, loaders);
  // public.ts exports `/graphql-public`, `/graphql-raw` (a graphql-js schema) and `/graphql-hidden`
  // (openapi: false). The root entry discovers them from routesDir. Root apps share one runtime per
  // process (VEC-128), so each test starts its app alone.
  const discoveredApp = () =>
    startApp({
      entry: 'root',
      config: { routesDir: FIXTURE_ROUTES_DIR, development: false, openapi: true, ...authConfig },
    });

  // @behaviour GQL-ROUTE-002 GQL-HTTP-003
  test('every graphql() export under routesDir is served at its path', async () => {
    await using app = await discoveredApp();
    expect(await postJson(app, '/graphql-public', '{ ping }')).toEqual({
      status: 200,
      body: { data: { ping: 'pong' } },
    });
    expect(await postJson(app, '/graphql-raw', '{ rawHello(name: "vector") rawRealm }')).toEqual({
      status: 200,
      body: { data: { rawHello: 'raw:vector', rawRealm: 'raw-graphql-schema-ok' } },
    });
    expect(await postJson(app, '/graphql-hidden', '{ status }')).toEqual({
      status: 200,
      body: { data: { status: 'hidden-ok' } },
    });
    // The auth: true group keeps its route options.
    expect((await post(app, '/graphql', '{ me }')).status).toBe(401);
    expect(await postJson(app, '/graphql', '{ me }', { authorization: TOKEN })).toEqual({
      status: 200,
      body: { data: { me: 'user-42' } },
    });
    expect(await (await get(app, '/graphql', '{ me }', { authorization: TOKEN })).json()).toEqual({
      data: { me: 'user-42' },
    });
    const viaGet = await get(
      app,
      '/graphql',
      'mutation { createPost(title: "abc", body: "b", authorId: "u1") { id } }',
      {
        authorization: TOKEN,
      }
    );
    expect(viaGet.status).toBe(405);
    expect(viaGet.headers.get('allow')).toBe('POST');
    const paths = await openapiPaths(app);
    expect(Object.keys(paths).sort()).toEqual(['/graphql', '/graphql-public', '/graphql-raw']);
  });

  // The discovered federation endpoint keeps its schema loaders: the batch log of the fixture's loaders
  // is read over HTTP through its `loaderStats` query.
  // @behaviour GQL-ROUTE-002 GQL-LOADER-008 GQL-FED-009 GQL-FED-012
  test('a discovered endpoint batches its loaders, resolves entities and serves its subgraph SDL', async () => {
    await using app = await discoveredApp();
    const auth = { authorization: TOKEN };
    const stats = async () =>
      (
        await postJson(
          app,
          '/graphql',
          '{ loaderStats { userBatches postBatches lastUserBatch lastPostBatch lastPostsByAuthorBatch } }',
          auth
        )
      ).body.data?.loaderStats as {
        userBatches: number;
        postBatches: number;
        lastUserBatch: string[];
        lastPostBatch: string[];
        lastPostsByAuthorBatch: string[];
      };

    const before = await stats();
    const posts = await postJson(app, '/graphql', '{ posts { id author { id name } } }', auth);
    expect(posts.body).toEqual({
      data: {
        posts: [
          { id: 'p1', author: { id: 'u1', name: 'Alice' } },
          { id: 'p2', author: { id: 'u2', name: 'Bob' } },
          { id: 'p3', author: { id: 'u1', name: 'Alice' } },
        ],
      },
    });
    // Three authors (u1 twice) in one batch call.
    const afterPosts = await stats();
    expect(afterPosts.userBatches - before.userBatches).toBe(1);
    expect(afterPosts.lastUserBatch).toEqual(['u1', 'u2']);

    const entities = await postJson(
      app,
      '/graphql',
      `query($reps: [_Any!]!) {
        _entities(representations: $reps) {
          __typename
          ... on Post { id title author { name } }
          ... on User { id name posts { id } }
        }
      }`,
      auth,
      {
        reps: [
          { __typename: 'Post', id: 'p1' },
          { __typename: 'Post', id: 'p2' },
          { __typename: 'User', id: 'u1' },
          { __typename: 'User', id: 'u2' },
        ],
      }
    );
    expect(entities.body).toEqual({
      data: {
        _entities: [
          { __typename: 'Post', id: 'p1', title: 'First Post', author: { name: 'Alice' } },
          { __typename: 'Post', id: 'p2', title: 'Second Post', author: { name: 'Bob' } },
          { __typename: 'User', id: 'u1', name: 'Alice', posts: [{ id: 'p1' }, { id: 'p3' }] },
          { __typename: 'User', id: 'u2', name: 'Bob', posts: [{ id: 'p2' }] },
        ],
      },
    });
    // Both Post references resolved in one postById call, both users' posts in one postsByAuthorId call.
    const afterEntities = await stats();
    expect(afterEntities.postBatches - afterPosts.postBatches).toBe(1);
    expect(afterEntities.lastPostBatch).toEqual(['p1', 'p2']);
    expect(afterEntities.lastPostsByAuthorBatch).toEqual(['u1', 'u2']);

    // Introspection is off (development: false), and `_service { sdl }` still answers.
    const sdl = (await postJson(app, '/graphql', '{ _service { sdl } }', auth)).body.data?._service as { sdl: string };
    expect(sdl.sdl).toContain('type Post @key(fields: "id")');
    expect(sdl.sdl).toContain('type User @key(fields: "id")');
    expect(sdl.sdl).toContain('id: ID! @external');
    const introspection = await postJson(app, '/graphql', '{ __schema { queryType { name } } }', {
      ...auth,
      accept: 'application/graphql-response+json',
    });
    expect(introspection.status).toBe(400);
    expect(introspection.body.errors?.[0]?.extensions?.code).toBe('INTROSPECTION_DISABLED');
  });

  // @behaviour GQL-ROUTE-002 GQL-SEC-003 GQL-ARGS-001
  test('a discovered endpoint masks unexpected errors in production and validates its arguments', async () => {
    await using app = await discoveredApp();
    const boom = await postJson(app, '/graphql', '{ boom }', { authorization: TOKEN });
    expect(boom.status).toBe(200);
    expect(boom.body.errors?.[0]?.message).toBe('Unexpected error.');
    expect((await postJson(app, '/graphql-public', '{ boom }')).body.errors?.[0]?.message).toBe('Unexpected error.');

    const invalid = await postJson(
      app,
      '/graphql',
      'mutation($t: String!, $b: String!, $a: ID!) { createPost(title: $t, body: $b, authorId: $a) { id } }',
      { authorization: TOKEN },
      { t: 'hi', b: '', a: 'u1' }
    );
    expect(invalid.status).toBe(200);
    expect(invalid.body.errors?.[0]?.extensions?.code).toBe('BAD_USER_INPUT');
    const issues = invalid.body.errors?.[0]?.extensions?.issues as { path?: unknown[]; message?: string }[];
    expect(issues.map((issue) => issue.message).sort()).toEqual([
      'Body is required',
      'Title must be at least 3 characters',
    ]);
  });
});

describe('custom handler groups', () => {
  /** An app with `/yoga` (auth: true) and `/yoga-post` (allowGet: false), both answered by `handler`. */
  async function handlerApp() {
    const calls: { method: string; user: unknown; body: unknown }[] = [];
    const order: string[] = [];
    const handler = async (req: Request, ctx: { authUser?: unknown }) => {
      order.push('handler');
      calls.push({ method: req.method, user: ctx.authUser, body: req.method === 'POST' ? await req.json() : null });
      return new Response(JSON.stringify({ data: { engine: 'custom' } }), {
        headers: { 'content-type': 'application/json', vary: 'Accept' },
      });
    };
    const app = await startApp({
      routes: [
        graphql({ path: '/yoga', handler, auth: true }),
        graphql({ path: '/yoga-post', handler, allowGet: false }),
      ],
      config: {
        development: false,
        openapi: true,
        auth: (ctx: { request: Request }) => {
          order.push('auth');
          return authConfig.auth(ctx);
        },
        cors: { origin: [ORIGIN], credentials: true, allowMethods: ['GET', 'POST'], allowHeaders: ['authorization'] },
        before: [
          () => {
            order.push('before');
          },
        ],
        after: [
          (res: Response) => {
            order.push('after');
            const next = new Response(res.body, res);
            next.headers.set('x-after', 'ran');
            return next;
          },
        ],
      },
    });
    return Object.assign(app, { calls, order });
  }

  // @behaviour GQL-ROUTE-007 MW-001 CORS-005 CORS-009
  test('a handler group answers through Vector auth, middleware, CORS and OpenAPI', async () => {
    await using app = await handlerApp();

    const denied = await post(app, '/yoga', '{ a }', { origin: ORIGIN });
    expect(denied.status).toBe(401);
    expect(denied.headers.get('x-after')).toBe('ran');
    expect(app.calls).toEqual([]);
    expect(app.order).toEqual(['before', 'auth', 'after']);

    app.order.length = 0;
    const res = await post(app, '/yoga', '{ a }', { origin: ORIGIN, authorization: TOKEN });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ data: { engine: 'custom' } });
    expect(app.order).toEqual(['before', 'auth', 'handler', 'after']);
    expect(app.calls).toEqual([{ method: 'POST', user: { id: 'user-42', role: 'member' }, body: { query: '{ a }' } }]);
    expect(res.headers.get('access-control-allow-origin')).toBe(ORIGIN);
    expect(res.headers.get('access-control-allow-credentials')).toBe('true');
    // CORS adds Origin to the Vary the handler set.
    expect(res.headers.get('vary')?.split(/,\s*/)).toEqual(['Accept', 'Origin']);

    const viaGet = await app.fetch('/yoga?query=%7Ba%7D', { headers: { authorization: TOKEN } });
    expect(viaGet.status).toBe(200);
    expect(app.calls.at(-1)?.method).toBe('GET');

    const preflight = await app.fetch('/yoga', {
      method: 'OPTIONS',
      headers: {
        origin: ORIGIN,
        'access-control-request-method': 'POST',
        'access-control-request-headers': 'authorization',
      },
    });
    expect(preflight.status).toBe(204);
    expect(preflight.headers.get('access-control-allow-origin')).toBe(ORIGIN);
    expect(app.calls).toHaveLength(2);

    const paths = await openapiPaths(app);
    expect(paths['/yoga']?.get?.tags).toEqual(['GraphQL']);
    expect(paths['/yoga']?.post?.tags).toEqual(['GraphQL']);
  });

  // @behaviour GQL-ROUTE-007 GQL-ROUTE-018
  test('allowGet: false answers GET and HEAD with 405 and Allow: POST before the handler runs', async () => {
    await using app = await handlerApp();
    const viaGet = await app.fetch('/yoga-post?query=%7Ba%7D');
    expect(viaGet.status).toBe(405);
    expect(viaGet.headers.get('allow')).toBe('POST');
    expect(await viaGet.json()).toEqual({ errors: [{ message: 'GET requests are not allowed' }] });
    const viaHead = await app.fetch('/yoga-post?query=%7Ba%7D', { method: 'HEAD' });
    expect(viaHead.status).toBe(405);
    expect(viaHead.headers.get('allow')).toBe('POST');
    expect(await viaHead.text()).toBe('');
    expect(app.calls).toEqual([]);

    expect((await post(app, '/yoga-post', '{ a }')).status).toBe(200);
    expect(app.calls).toHaveLength(1);
    const paths = await openapiPaths(app);
    expect(paths['/yoga-post']?.get).toBeUndefined();
    expect(paths['/yoga-post']?.post).toBeDefined();
  });
});

describe('the context factory', () => {
  const probeSchema = createSchema({
    query: {
      probe: query({
        schema: { output: z.string() },
        handler: ({ ctx }) => {
          const c = ctx as unknown as Record<string, unknown> & { request: Request; vector: { request: Request } };
          return JSON.stringify({
            tenant: c.tenant ?? null,
            call: c.call ?? null,
            requestHeader: c.request.headers.get('x-tenant'),
            vectorIsTheRouteContext: c.vector.request === c.request,
            authUser: c.authUser ?? null,
          });
        },
      }),
    },
    mutation: {
      // Async, so the second root field of a mutation starts only after the first one settles.
      record: mutation({
        schema: { output: z.string() },
        handler: async ({ ctx }) => {
          await Promise.resolve();
          return String((ctx as unknown as { call?: number }).call ?? null);
        },
      }),
    },
  });

  /** Each factory adds `tenant` and `call`, and tries to replace the framework keys. */
  function contextFactories() {
    let syncCalls = 0;
    let asyncCalls = 0;
    const extra = (ctx: { request: Request }, call: number) => ({
      tenant: ctx.request.headers.get('x-tenant'),
      call,
      vector: 'user vector',
      request: 'user request',
      authUser: 'user authUser',
    });
    return [
      graphql({ path: '/sync', schema: probeSchema, auth: true, context: (ctx) => extra(ctx, ++syncCalls) }),
      graphql({
        path: '/async',
        schema: probeSchema,
        auth: true,
        context: async (ctx) => {
          await Promise.resolve();
          return extra(ctx, ++asyncCalls);
        },
      }),
      graphql({ path: '/none', schema: probeSchema, auth: true, context: () => undefined }),
    ];
  }

  // @behaviour GQL-ROUTE-008
  test.each([
    '/sync',
    '/async',
  ])('%s: runs once per request; its keys reach resolvers, but vector, request and authUser come from the framework', async (path) => {
    await using app = await startApp({ routes: contextFactories(), config: authConfig });
    const probe = async (tenant: string) => {
      const { body } = await postJson(app, path, '{ a: probe b: probe }', { authorization: TOKEN, 'x-tenant': tenant });
      const data = body.data as { a: string; b: string };
      expect(data.a).toBe(data.b);
      return JSON.parse(data.a);
    };
    expect(await probe('acme')).toEqual({
      tenant: 'acme',
      call: 1,
      requestHeader: 'acme',
      vectorIsTheRouteContext: true,
      authUser: { id: 'user-42', role: 'member' },
    });
    expect(await probe('globex')).toMatchObject({ tenant: 'globex', call: 2, requestHeader: 'globex' });
    // A mutation is one request too, whatever its root fields do.
    const mutated = await postJson(app, path, 'mutation { a: record b: record }', { authorization: TOKEN });
    expect(mutated.body).toEqual({ data: { a: '3', b: '3' } });
  });

  // @behaviour GQL-ROUTE-008
  test('a factory that returns nothing still gives resolvers the framework keys', async () => {
    await using app = await startApp({ routes: contextFactories(), config: authConfig });
    const { body } = await postJson(app, '/none', '{ probe }', { authorization: TOKEN, 'x-tenant': 'acme' });
    expect(JSON.parse((body.data as { probe: string }).probe)).toEqual({
      tenant: null,
      call: null,
      requestHeader: 'acme',
      vectorIsTheRouteContext: true,
      authUser: { id: 'user-42', role: 'member' },
    });
  });
});

describe('route options mirrored onto GET and POST', () => {
  // @behaviour GQL-ROUTE-012
  test('auth applies to GET and POST and defaults to defaults.route.auth', async () => {
    await using app = await startApp({
      routes: [
        graphql({ path: '/explicit', schema: helloSchema, auth: true }),
        graphql({ path: '/inherited', schema: helloSchema }),
        graphql({ path: '/opted-out', schema: helloSchema, auth: false }),
      ],
      config: { ...authConfig, defaults: { route: { auth: true } } },
    });
    for (const path of ['/explicit', '/inherited']) {
      expect((await get(app, path, '{ hello }')).status).toBe(401);
      expect((await post(app, path, '{ hello }')).status).toBe(401);
      expect(await (await get(app, path, '{ hello }', { authorization: TOKEN })).json()).toEqual({
        data: { hello: 'hi' },
      });
      expect((await postJson(app, path, '{ hello }', { authorization: TOKEN })).body).toEqual({
        data: { hello: 'hi' },
      });
    }
    expect(await (await get(app, '/opted-out', '{ hello }')).json()).toEqual({ data: { hello: 'hi' } });
    expect((await postJson(app, '/opted-out', '{ hello }')).status).toBe(200);
  });

  // @behaviour GQL-ROUTE-013
  test('expose: false answers 403 and hides the endpoint from OpenAPI; it defaults to defaults.route.expose', async () => {
    await using app = await startApp({
      routes: [
        graphql({ path: '/internal', schema: helloSchema, expose: false }),
        graphql({ path: '/inherited', schema: helloSchema }),
        graphql({ path: '/public', schema: helloSchema, expose: true }),
      ],
      config: { openapi: true, defaults: { route: { expose: false } } },
    });
    for (const path of ['/internal', '/inherited']) {
      expect((await get(app, path, '{ hello }')).status).toBe(403);
      expect((await post(app, path, '{ hello }')).status).toBe(403);
    }
    expect((await postJson(app, '/public', '{ hello }')).body).toEqual({ data: { hello: 'hi' } });
    expect(Object.keys(await openapiPaths(app))).toEqual(['/public']);
  });

  // @behaviour GQL-ROUTE-015
  test('metadata is ctx.metadata on both the GET and the POST route', async () => {
    const seen: { method: string; metadata: unknown }[] = [];
    await using app = await startApp({
      routes: [
        graphql({
          schema: helloSchema,
          metadata: { feature: 'graphql', owner: 'team-a' },
          context: (ctx) => {
            seen.push({ method: ctx.request.method, metadata: ctx.metadata });
            return {};
          },
        }),
      ],
      config: {
        before: [
          (ctx: { request: Request; metadata: unknown }) => {
            seen.push({ method: `before ${ctx.request.method}`, metadata: ctx.metadata });
          },
        ],
      },
    });
    expect((await get(app, '/graphql', '{ hello }')).status).toBe(200);
    expect((await post(app, '/graphql', '{ hello }')).status).toBe(200);
    const metadata = { feature: 'graphql', owner: 'team-a' };
    expect(seen).toEqual([
      { method: 'before GET', metadata },
      { method: 'GET', metadata },
      { method: 'before POST', metadata },
      { method: 'POST', metadata },
    ]);
  });

  // @behaviour MW-001 MW-004 CORS-005 CORS-009 GQL-ROUTE-012
  test('a schema endpoint runs before, auth and after middleware and CORS like any route', async () => {
    const order: string[] = [];
    await using app = await startApp({
      routes: [graphql({ schema: helloSchema, auth: true })],
      config: {
        auth: (ctx: { request: Request }) => {
          order.push('auth');
          return authConfig.auth(ctx);
        },
        cors: { origin: [ORIGIN], credentials: true, allowMethods: ['GET', 'POST'] },
        before: [(ctx: { request: Request }) => void order.push(`before ${ctx.request.method}`)],
        after: [
          (res: Response) => {
            order.push('after');
            const next = new Response(res.body, res);
            next.headers.set('x-after', 'ran');
            return next;
          },
        ],
      },
    });
    const res = await post(app, '/graphql', '{ hello }', { authorization: TOKEN, origin: ORIGIN });
    expect(await res.json()).toEqual({ data: { hello: 'hi' } });
    expect(order).toEqual(['before POST', 'auth', 'after']);
    expect(res.headers.get('x-after')).toBe('ran');
    expect(res.headers.get('access-control-allow-origin')).toBe(ORIGIN);
    expect(res.headers.get('access-control-allow-credentials')).toBe('true');
    expect(res.headers.get('vary')).toBe('Origin');
    // GET responses vary on Accept; CORS adds Origin to that.
    const viaGet = await get(app, '/graphql', '{ hello }', { authorization: TOKEN, origin: ORIGIN });
    expect(await viaGet.json()).toEqual({ data: { hello: 'hi' } });
    expect(viaGet.headers.get('vary')?.split(/,\s*/)).toEqual(['Accept', 'Origin']);
    order.length = 0;

    const preflight = await app.fetch('/graphql', {
      method: 'OPTIONS',
      headers: { origin: ORIGIN, 'access-control-request-method': 'POST' },
    });
    expect(preflight.status).toBe(204);
    expect(preflight.headers.get('access-control-allow-origin')).toBe(ORIGIN);
    expect(order).toEqual([]);
  });
});

describe('OpenAPI metadata of GraphQL groups', () => {
  // @behaviour GQL-ROUTE-026 GQL-ROUTE-014 GQL-ROUTE-027
  test('GET and POST under the GraphQL tag; deprecated, openapi: false and metadata overrides', async () => {
    await using app = await startApp({
      routes: [
        graphql({ schema: helloSchema }),
        graphql({ path: '/old', schema: helloSchema, deprecated: true }),
        graphql({ path: '/hidden', schema: helloSchema, openapi: false }),
        graphql({
          path: '/custom',
          schema: helloSchema,
          openapi: { tag: 'Gateway', summary: 'Run a query', description: 'The gateway endpoint.' },
        }),
        graphql({
          path: '/both',
          schema: helloSchema,
          openapi: { tag: 'From openapi', summary: 'Openapi summary', description: 'Openapi description' },
          schemaInfo: { tag: 'From schemaInfo', summary: '   ' },
        }),
        graphql({ path: '/info', schema: helloSchema, schemaInfo: { description: 'Only a description' } }),
      ],
      config: { openapi: true },
    });
    const paths = await openapiPaths(app);
    expect(Object.keys(paths).sort()).toEqual(['/both', '/custom', '/graphql', '/info', '/old']);

    const plain = paths['/graphql'];
    expect(plain?.get?.tags).toEqual(['GraphQL']);
    expect(plain?.post?.tags).toEqual(['GraphQL']);
    expect(plain?.get?.summary).toBe('Execute GraphQL query');
    expect(plain?.post?.summary).toBe('Execute GraphQL operation');
    expect(plain?.get?.parameters?.some((p) => p.name === 'query' && p.in === 'query')).toBe(true);
    expect(plain?.post?.requestBody?.content?.['application/json']).toBeDefined();
    expect(plain?.get?.deprecated).toBeUndefined();
    expect(paths['/old']?.get?.deprecated).toBe(true);
    expect(paths['/old']?.post?.deprecated).toBe(true);

    for (const method of ['get', 'post'] as const) {
      expect(paths['/custom']?.[method]).toMatchObject({
        tags: ['Gateway'],
        summary: 'Run a query',
        description: 'The gateway endpoint.',
      });
      // schemaInfo wins; a blank schemaInfo value falls back to the openapi one.
      expect(paths['/both']?.[method]).toMatchObject({
        tags: ['From schemaInfo'],
        summary: 'Openapi summary',
        description: 'Openapi description',
      });
      expect(paths['/info']?.[method]).toMatchObject({ tags: ['GraphQL'], description: 'Only a description' });
    }
    // openapi: false keeps the endpoint live.
    expect((await postJson(app, '/hidden', '{ hello }')).body).toEqual({ data: { hello: 'hi' } });
  });
});

describe('graceful shutdown', () => {
  // @behaviour LIFE-009
  test('app.shutdown() lets an in-flight GraphQL query finish', async () => {
    let entered: () => void = () => {};
    const running = new Promise<void>((resolve) => {
      entered = resolve;
    });
    let release: () => void = () => {};
    const released = new Promise<void>((resolve) => {
      release = resolve;
    });
    const slowSchema = createSchema({
      query: {
        slow: query({
          schema: { output: z.string() },
          handler: async () => {
            entered();
            await released;
            return 'slow-complete';
          },
        }),
      },
    });
    const app = await startVector({
      routes: [graphql({ schema: slowSchema })],
      config: { port: 0, hostname: '127.0.0.1' },
    });
    let shutdown: Promise<void> | undefined;
    try {
      const pending = fetch(`http://127.0.0.1:${app.server.port}/graphql`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ query: '{ slow }' }),
      });
      await running;
      shutdown = app.shutdown();
      release();
      const res = await pending;
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ data: { slow: 'slow-complete' } });
    } finally {
      release();
      await (shutdown ?? app.shutdown());
    }
  });
});

describe('graphql() option errors', () => {
  // Options the Options Reference rules out fail when the route is defined, before any server starts.
  const rawSchema = new GraphQLSchema({
    query: new GraphQLObjectType({ name: 'Query', fields: { ok: { type: GraphQLString, resolve: () => 'ok' } } }),
  });
  test.each([
    ['no options', undefined, 'requires an options object'],
    ['a route-level cache', { schema: rawSchema, cache: { ttl: 60 } }, 'does not support route-level "cache"'],
    ['neither schema nor handler', { path: '/x' }, 'requires either "schema" or "handler"'],
    ['both schema and handler', { schema: rawSchema, handler: () => new Response() }, 'not both'],
    ['a handler that is not a function', { handler: 'yoga' }, '"handler" must be a function'],
    ['a schema that is not a GraphQLSchema', { schema: { query: 'Query' } }, 'must be a valid GraphQLSchema'],
    ['an invalid GraphQLSchema', { schema: new GraphQLSchema({}) }, 'Invalid GraphQL schema'],
    ['an empty path', { schema: rawSchema, path: '' }, 'must be a non-empty string'],
    ['a path without a leading /', { schema: rawSchema, path: 'graphql' }, 'must start with "/"'],
    ['a path with ?', { schema: rawSchema, path: '/graphql?x=1' }, 'must not contain "?" or "#"'],
    ['a path with #', { schema: rawSchema, path: '/graphql#x' }, 'must not contain "?" or "#"'],
    ['a path with a backslash', { schema: rawSchema, path: '/graph\\ql' }, 'backslashes, whitespace, or control'],
    ['a path with whitespace', { schema: rawSchema, path: '/graph ql' }, 'backslashes, whitespace, or control'],
    ['a path with a control character', { schema: rawSchema, path: '/graph\u0001ql' }, 'control characters'],
    [
      'explorer.auth unlike the auth of an endpoint at /',
      { schema: rawSchema, path: '/', auth: true, explorer: { auth: false } },
      'explorer: { path: "/explorer"',
    ],
  ])('%s throws a ConfigurationError', (_label, options, message) => {
    const define = () => graphql(options as Parameters<typeof graphql>[0]);
    expect(define).toThrow(ConfigurationError);
    expect(define).toThrow(message);
  });

  // The path is normalized: repeated and trailing slashes collapse.
  test('a path with repeated or trailing slashes is served at its normalized form, and / is a valid path', async () => {
    await using app = await startApp({
      routes: [graphql({ path: '//api//gql/', schema: rawSchema }), graphql({ path: '/', schema: rawSchema })],
    });
    expect((await postJson(app, '/api/gql', '{ ok }')).body).toEqual({ data: { ok: 'ok' } });
    expect((await postJson(app, '/', '{ ok }')).body).toEqual({ data: { ok: 'ok' } });
  });
});
