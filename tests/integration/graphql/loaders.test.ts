// Request-scoped loaders and cross-request caching in GraphQL resolvers, through a real server.
// Written from docs/graphql.md ("Loaders and Caching"): loaders attached with
// `createSchema({ loaders })` are created fresh for every request and batch the loads of one tick
// into one call; `graphql({ loaders })` replaces them for that endpoint; `ctx.vector.cache()` caches
// through the app's cache handler. The CI graphql@16 job runs this file too.
import { describe, expect, test } from 'bun:test';
import { z } from 'zod';
import { createRedisCache } from '../../../src/cache/redis';
import {
  createSchema,
  type DefaultGraphQLSchemaContext,
  defineLoaders,
  gqlId,
  graphql,
  type Loaders,
  listOf,
  nullable,
  object,
  query,
} from '../../../src/graphql/index';
import { fakeRedis, startApp } from '../../harness';

const ENGINES = [
  { engine: 'compiled plan', compiledExecution: true },
  { engine: 'graphql-js execute()', compiledExecution: false },
] as const;

interface GraphQLBody {
  data?: Record<string, unknown> | null;
  errors?: { message: string; path?: (string | number)[]; extensions?: Record<string, unknown> }[];
}

const USERS = [
  { id: 'u1', name: 'Ada' },
  { id: 'u2', name: 'Grace' },
];
const POSTS = [
  { id: 'p1', authorId: 'u1' },
  { id: 'p2', authorId: 'u2' },
  { id: 'p3', authorId: 'u1' },
  { id: 'p4', authorId: 'u2' },
];

/** A blog whose `Post.author` goes through `ctx.loaders.userById`, with every batch recorded. */
function blog() {
  const batches: string[][] = [];
  const overrideBatches: string[][] = [];
  const failures = { throwSync: 0, reject: 0 };

  const loaders = defineLoaders({
    userById: async (ids: readonly string[]) => {
      batches.push([...ids]);
      return ids.map((id) => USERS.find((user) => user.id === id) ?? null);
    },
    /** Throws before returning a promise. */
    throwsSync: (_ids: readonly string[]): Promise<{ id: string; name: string }[]> => {
      failures.throwSync += 1;
      throw new Error('batch exploded synchronously');
    },
    /** Rejects the first time it is called in a request, then succeeds. */
    rejectsOnce: async (ids: readonly string[]) => {
      failures.reject += 1;
      if (failures.reject % 2 === 1) throw new Error('batch rejected');
      return ids.map((id) => USERS.find((user) => user.id === id) ?? null);
    },
    /** Resolves to something that is not an array. */
    notAnArray: async (_ids: readonly string[]) => ({ rows: [] }) as unknown as { id: string; name: string }[],
  });
  type AppContext = DefaultGraphQLSchemaContext<Loaders<typeof loaders.defs>>;

  const UserSchema = z.object({ id: gqlId(z.string()), name: z.string() });
  const PostSchema = z.object({ id: gqlId(z.string()), authorId: z.string() });
  const User = object<typeof UserSchema, AppContext>({ name: 'User', schema: UserSchema });
  const Post = object<typeof PostSchema, AppContext>({
    name: 'Post',
    schema: PostSchema,
    fields: {
      authorId: { expose: false },
      author: {
        schema: { output: nullable(User) },
        handler: ({ parent, ctx }) => ctx.loaders.userById.load(parent.authorId),
      },
    },
  });

  const schema = createSchema<Loaders<typeof loaders.defs>, AppContext>({
    loaders,
    objects: [User, Post],
    query: {
      posts: query({ output: listOf(Post), handler: () => POSTS }),
      user: query({
        schema: { input: z.object({ id: z.string() }), output: nullable(User) },
        handler: ({ args, ctx }) => ctx.loaders.userById.load(args.id),
      }),
      usersByIds: query({
        schema: { input: z.object({ ids: z.array(z.string()) }), output: z.array(UserSchema.nullable()) },
        handler: ({ args, ctx }) => ctx.loaders.userById.loadMany(args.ids),
      }),
      sameUserTwice: query({
        schema: { output: z.array(z.string()) },
        handler: async ({ ctx }) => {
          const [first, second] = await Promise.all([ctx.loaders.userById.load('u2'), ctx.loaders.userById.load('u2')]);
          return [String(first === second), first?.name ?? 'none'];
        },
      }),
      throwsSync: query({ output: nullable(User), handler: ({ ctx }) => ctx.loaders.throwsSync.load('u1') }),
      retriedAfterRejection: query({
        schema: { output: z.string() },
        handler: async ({ ctx }) => {
          const first = await ctx.loaders.rejectsOnce.load('u1').then(
            (user) => user?.name ?? 'none',
            (error: Error) => `first failed: ${error.message}`
          );
          // The failed key was evicted, so this load calls the batch function again.
          const second = await ctx.loaders.rejectsOnce.load('u1');
          return `${first}; then ${second?.name ?? 'none'}`;
        },
      }),
      notAnArray: query({ output: nullable(User), handler: ({ ctx }) => ctx.loaders.notAnArray.load('u1') }),
    },
  });

  /** Loaders an endpoint passes to `graphql({ loaders })` instead of the schema's. */
  const overrideLoaders = defineLoaders({
    userById: async (ids: readonly string[]) => {
      overrideBatches.push([...ids]);
      return ids.map((id) => ({ id, name: `override ${id}` }));
    },
  });

  return { schema, batches, overrideBatches, overrideLoaders, failures };
}

async function post(
  app: { fetch(path: string, init?: RequestInit): Promise<Response> },
  source: string,
  path = '/graphql'
) {
  const res = await app.fetch(path, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ query: source }),
  });
  return (await res.json()) as GraphQLBody;
}

describe('GraphQL loaders over HTTP', () => {
  // @behaviour GQL-LOADER-008 GQL-LOADER-007
  test.each(ENGINES)('$engine: Post.author for every post is one batch call, with each id once', async ({
    compiledExecution,
  }) => {
    const { schema, batches } = blog();
    await using app = await startApp({ routes: [graphql({ schema, compiledExecution })] });
    expect(await post(app, '{ posts { id author { name } } }')).toEqual({
      data: {
        posts: [
          { id: 'p1', author: { name: 'Ada' } },
          { id: 'p2', author: { name: 'Grace' } },
          { id: 'p3', author: { name: 'Ada' } },
          { id: 'p4', author: { name: 'Grace' } },
        ],
      },
    });
    expect(batches).toEqual([['u1', 'u2']]);
  });

  // @behaviour GQL-LOADER-007
  test('loaders are created per request: a second request loads again, and loads within a request are shared', async () => {
    const { schema, batches } = blog();
    await using app = await startApp({ routes: [graphql({ schema })] });
    expect(await post(app, '{ user(id: "u1") { name } }')).toEqual({ data: { user: { name: 'Ada' } } });
    expect(await post(app, '{ user(id: "u1") { name } }')).toEqual({ data: { user: { name: 'Ada' } } });
    expect(batches).toEqual([['u1'], ['u1']]);

    batches.length = 0;
    expect(
      await post(
        app,
        '{ sameUserTwice usersByIds(ids: ["u2", "nobody", "u1"]) { name } empty: usersByIds(ids: []) { name } }'
      )
    ).toEqual({
      data: { sameUserTwice: ['true', 'Grace'], usersByIds: [{ name: 'Grace' }, null, { name: 'Ada' }], empty: [] },
    });
    // One tick, one batch: the three distinct ids of both fields, each once.
    expect(batches).toEqual([['u2', 'nobody', 'u1']]);
  });

  // @behaviour GQL-ROUTE-011
  test.each(ENGINES)('$engine: graphql({ loaders }) replaces the schema loaders for that endpoint only', async ({
    compiledExecution,
  }) => {
    const { schema, batches, overrideBatches, overrideLoaders } = blog();
    await using app = await startApp({
      routes: [
        graphql({ path: '/graphql', schema, compiledExecution }),
        graphql({ path: '/override/graphql', schema, compiledExecution, loaders: overrideLoaders, explorer: false }),
      ],
    });
    expect(await post(app, '{ user(id: "u1") { name } }', '/override/graphql')).toEqual({
      data: { user: { name: 'override u1' } },
    });
    expect(overrideBatches).toEqual([['u1']]);
    expect(batches).toEqual([]);

    expect(await post(app, '{ user(id: "u1") { name } }')).toEqual({ data: { user: { name: 'Ada' } } });
    expect(batches).toEqual([['u1']]);
    expect(overrideBatches).toEqual([['u1']]);
  });

  // @behaviour GQL-ERR-007 GQL-SEC-003
  test.each(
    ENGINES
  )('$engine: a batch function that throws, rejects or returns a non-array fails its loads, masked', async ({
    compiledExecution,
  }) => {
    const { schema, failures } = blog();
    await using app = await startApp({ routes: [graphql({ schema, compiledExecution })] });
    const body = await post(app, '{ throwsSync { name } notAnArray { name } hello: sameUserTwice }');
    expect(body.data).toEqual({ throwsSync: null, notAnArray: null, hello: ['true', 'Grace'] });
    expect(body.errors?.map((error) => [error.path?.join('.'), error.message, error.extensions?.code])).toEqual([
      ['throwsSync', 'Unexpected error.', 'INTERNAL_SERVER_ERROR'],
      ['notAnArray', 'Unexpected error.', 'INTERNAL_SERVER_ERROR'],
    ]);
    expect(failures.throwSync).toBe(1);
  });

  // docs/graphql.md:684: a failed batch's pending keys are evicted, so a retry is not stuck on the rejection.
  test('after a rejected batch its keys are evicted, so loading again in the same request retries', async () => {
    const { schema, failures } = blog();
    await using app = await startApp({ routes: [graphql({ schema })] });
    expect(await post(app, '{ retriedAfterRejection }')).toEqual({
      data: { retriedAfterRejection: 'first failed: batch rejected; then Ada' },
    });
    expect(failures.reject).toBe(2);
  });

  // In development the batch error's message is shown, so a client can tell the failures apart.
  // @behaviour GQL-SEC-003
  test('in development the batch failures keep their messages', async () => {
    const { schema } = blog();
    await using app = await startApp({ routes: [graphql({ schema })], config: { development: true } });
    const body = await post(app, '{ throwsSync { name } notAnArray { name } }');
    expect(body.errors?.map((error) => error.message)).toEqual([
      'batch exploded synchronously',
      'Loader "notAnArray" batch function must resolve to an array, received object',
    ]);
  });
});

/** A schema whose `metrics` resolver caches through `ctx.vector.cache()`, counting factory runs. */
function cachedMetrics() {
  const runs = { count: 0 };
  const schema = createSchema({
    query: {
      metrics: query({
        schema: { input: z.object({ tenant: z.string() }), output: z.object({ tenant: z.string(), run: z.int32() }) },
        handler: async ({ args, ctx }) => {
          const factory = async () => {
            runs.count += 1;
            return { tenant: args.tenant, run: runs.count };
          };
          return ctx.vector.cache ? ctx.vector.cache(`tenant:${args.tenant}:metrics`, factory, 60) : factory();
        },
      }),
    },
  });
  return { schema, runs };
}

describe('ctx.vector.cache() in resolvers', () => {
  // @behaviour GQL-CACHE-001
  test('caches through the app cache manager: the factory runs once per key', async () => {
    const { schema, runs } = cachedMetrics();
    await using app = await startApp({ routes: [graphql({ schema })] });
    const ask = (tenant: string) => post(app, `{ metrics(tenant: "${tenant}") { tenant run } }`);
    expect(await ask('acme')).toEqual({ data: { metrics: { tenant: 'acme', run: 1 } } });
    expect(await ask('acme')).toEqual({ data: { metrics: { tenant: 'acme', run: 1 } } });
    expect(await ask('globex')).toEqual({ data: { metrics: { tenant: 'globex', run: 2 } } });
    expect(runs.count).toBe(2);
  });

  // @behaviour GQL-CACHE-001
  test('with createRedisCache() as the app cache, resolver entries are stored in Redis', async () => {
    const { schema, runs } = cachedMetrics();
    await using redis = fakeRedis();
    const cache = createRedisCache({ url: `redis://${redis.address}`, keyPrefix: 'gql:' });
    try {
      await using app = await startApp({ routes: [graphql({ schema })], config: { cache } });
      const ask = () => post(app, '{ metrics(tenant: "acme") { run } }');
      expect(await ask()).toEqual({ data: { metrics: { run: 1 } } });
      expect(await ask()).toEqual({ data: { metrics: { run: 1 } } });
      expect(runs.count).toBe(1);
      // docs/graphql.md: ctx.cache keys are encoded as JSON.stringify(['ctx', key]).
      expect([...redis.store.keys()]).toEqual([`gql:${JSON.stringify(['ctx', 'tenant:acme:metrics'])}`]);
    } finally {
      await cache.close();
    }
  });
});
