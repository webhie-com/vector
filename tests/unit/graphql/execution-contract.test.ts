// Unit tests for parts of the execution contract the compiled executor implements itself, checked
// through createGraphQLHandler: the resolver info helpers graphql-js 17 provides (`getAbortSignal`,
// `getAsyncHelpers`), list fields that resolve to async iterables, serial mutations that stop once
// the request is aborted, and abstract types whose `isTypeOf` checks fail part-way. On graphql-js 17
// the same requests through `compiledExecution: false` must give the same responses.
import { afterAll, beforeAll, describe, expect, spyOn, test } from 'bun:test';
import type { GraphQLResolveInfo } from 'graphql';
import { createGraphQLHandler, requireGraphqlPeer } from '../../../src/graphql';

const gql = requireGraphqlPeer();
// One abort reason, referenced for the whole file. Bun 1.4 can drop a Request signal's `reason`
// once nothing else references it (then `reason` reads `undefined`), and the handler tells a client
// disconnect from a timeout by that reason, so an inline `new Error()` makes these tests flaky.
const CLIENT_WENT_AWAY = new Error('client went away');
const {
  GraphQLInt,
  GraphQLInterfaceType,
  GraphQLList,
  GraphQLNonNull,
  GraphQLObjectType,
  GraphQLSchema,
  GraphQLString,
  versionInfo,
} = gql;
/** graphql-js 17 shares these contracts; 16 has no info helpers or async iterable lists. */
const executors = versionInfo.major >= 17 ? [true, false] : [true];

type Info = GraphQLResolveInfo & {
  getAbortSignal?: () => AbortSignal | undefined;
  getAsyncHelpers?: () => {
    promiseAll: <T>(values: readonly (T | PromiseLike<T>)[]) => Promise<T[]>;
    track: (values: readonly unknown[]) => void;
  };
};

async function post(
  schema: InstanceType<typeof GraphQLSchema>,
  query: string,
  options: { compiledExecution?: boolean; executionMs?: number; signal?: AbortSignal } = {}
) {
  const handler = createGraphQLHandler({
    schema,
    maskErrors: false,
    compiledExecution: options.compiledExecution ?? true,
    ...(options.executionMs ? { limits: { executionMs: options.executionMs } } : {}),
  });
  const response = await handler({
    request: new Request('http://localhost/graphql', {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/graphql-response+json' },
      body: JSON.stringify({ query }),
      signal: options.signal,
    }),
  });
  return { status: response.status, body: (await response.json()) as Record<string, unknown> };
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

let quiet: ReturnType<typeof spyOn>;
beforeAll(() => {
  quiet = spyOn(console, 'error').mockImplementation(() => {});
});
afterAll(() => quiet.mockRestore());

describe.each(executors)('execution contract (compiledExecution: %p)', (compiledExecution) => {
  test("resolvers get the request's abort signal and the async helpers through info", async () => {
    const seen: { aborted?: boolean; reason?: unknown } = {};
    const schema = new GraphQLSchema({
      query: new GraphQLObjectType({
        name: 'Query',
        fields: {
          signal: {
            type: GraphQLString,
            resolve: (_s, _a, _c, info: Info) => {
              const signal = info.getAbortSignal?.();
              return signal instanceof AbortSignal ? `aborted:${signal.aborted}` : 'none';
            },
          },
          sum: {
            type: GraphQLInt,
            resolve: async (_s, _a, _c, info: Info) => {
              const helpers = info.getAsyncHelpers?.();
              const values = await (helpers?.promiseAll([1, Promise.resolve(2), 3]) ?? Promise.resolve([]));
              return values.reduce((a, b) => a + b, 0);
            },
          },
          tracked: {
            type: GraphQLString,
            resolve: (_s, _a, _c, info: Info) => {
              info.getAsyncHelpers?.().track([Promise.resolve('side effect')]);
              return 'tracked';
            },
          },
          slow: {
            type: GraphQLString,
            resolve: (_s, _a, _c, info: Info) =>
              new Promise((resolve) => {
                const signal = info.getAbortSignal?.();
                signal?.addEventListener('abort', () => {
                  seen.aborted = true;
                  seen.reason = signal.reason;
                  resolve('stopped');
                });
              }),
          },
        },
      }),
    });

    expect(await post(schema, '{ signal sum tracked }', { compiledExecution, executionMs: 1000 })).toEqual({
      status: 200,
      body: { data: { signal: 'aborted:false', sum: 6, tracked: 'tracked' } },
    });
    const timedOut = await post(schema, '{ slow }', { compiledExecution, executionMs: 20 });
    expect(timedOut.status).toBe(504);
    expect(timedOut.body.errors).toEqual([
      expect.objectContaining({ extensions: expect.objectContaining({ code: 'TIMEOUT' }) }),
    ]);
    expect(seen.aborted).toBe(true);
    expect((seen.reason as Error).message).toBe('GraphQL execution timed out');
  });

  test('a list field may resolve to an async iterable, which is closed when an item fails or the request ends', async () => {
    let closed: string[] = [];
    function stream(name: string, items: readonly unknown[], options: { gapMs?: number; rejectReturn?: boolean } = {}) {
      return {
        [Symbol.asyncIterator]() {
          let i = 0;
          return {
            async next() {
              if (i > 0 && options.gapMs) await sleep(options.gapMs);
              return i < items.length ? { value: items[i++], done: false } : { value: undefined, done: true };
            },
            return() {
              closed.push(name);
              return options.rejectReturn
                ? Promise.reject(new Error('cannot close'))
                : Promise.resolve({ value: undefined, done: true });
            },
          };
        },
      };
    }
    const Item = new GraphQLObjectType({
      name: 'Item',
      fields: {
        id: { type: GraphQLString },
        later: { type: GraphQLString, resolve: async (item: { id: string }) => `later:${item.id}` },
      },
    });
    const schema = new GraphQLSchema({
      query: new GraphQLObjectType({
        name: 'Query',
        fields: {
          items: { type: new GraphQLList(Item), resolve: () => stream('items', [{ id: 'a' }, { id: 'b' }]) },
          strict: {
            type: new GraphQLList(new GraphQLNonNull(Item)),
            resolve: () => stream('strict', [{ id: 'a' }, null, { id: 'c' }], { rejectReturn: true }),
          },
          slow: {
            type: new GraphQLList(Item),
            resolve: () => stream('slow', [{ id: 'a' }, { id: 'b' }, { id: 'c' }], { gapMs: 250 }),
          },
        },
      }),
    });

    expect(await post(schema, '{ items { id later } }', { compiledExecution })).toEqual({
      status: 200,
      body: {
        data: {
          items: [
            { id: 'a', later: 'later:a' },
            { id: 'b', later: 'later:b' },
          ],
        },
      },
    });
    expect(closed).toEqual([]);

    const failed = await post(schema, '{ strict { id } }', { compiledExecution });
    expect(failed.body.data).toEqual({ strict: null });
    expect(failed.body.errors).toEqual([
      expect.objectContaining({
        message: 'Cannot return null for non-nullable field Query.strict.',
        path: ['strict', 1],
      }),
    ]);
    expect(closed).toEqual(['strict']);

    closed = [];
    // Wide margins: the timeout (50 ms) must fire in the first gap (250 ms) even on a loaded runner.
    const timedOut = await post(schema, '{ slow { id } }', { compiledExecution, executionMs: 50 });
    expect(timedOut.status).toBe(504);
    await sleep(300);
    expect(closed).toEqual(['slow']);
  });

  test('serial mutations stop starting once the request is aborted', async () => {
    const started: string[] = [];
    const controller = { current: new AbortController() };
    const step = (name: string, run: () => unknown) => ({
      type: GraphQLString,
      resolve: () => {
        started.push(name);
        return run();
      },
    });
    const schema = new GraphQLSchema({
      query: new GraphQLObjectType({ name: 'Query', fields: { ok: { type: GraphQLString } } }),
      mutation: new GraphQLObjectType({
        name: 'Mutation',
        fields: {
          sync: step('sync', () => 'sync'),
          async: step('async', () => sleep(1).then(() => 'async')),
          slow: step('slow', () => sleep(400).then(() => 'slow')),
          abortNow: step('abortNow', () => {
            controller.current.abort(CLIENT_WENT_AWAY);
            return 'aborted';
          }),
          abortLater: step('abortLater', () =>
            sleep(1).then(() => {
              controller.current.abort(CLIENT_WENT_AWAY);
              return 'aborted';
            })
          ),
        },
      }),
    });

    // The timeout answers 504 TIMEOUT; a client disconnect answers 499 CLIENT_CLOSED (GQL-LIMIT-024).
    const cases: [string, string[], number][] = [
      ['mutation { slow sync }', ['slow'], 504],
      ['mutation { sync slow async }', ['sync', 'slow'], 504],
      ['mutation { abortNow sync }', ['abortNow'], 499],
      ['mutation { async abortNow sync }', ['async', 'abortNow'], 499],
      ['mutation { async abortLater sync }', ['async', 'abortLater'], 499],
      ['mutation { abortLater sync }', ['abortLater'], 499],
    ];
    for (const [query, expected, status] of cases) {
      started.length = 0;
      controller.current = new AbortController();
      const response = await post(schema, query, {
        compiledExecution,
        // Wide margins: the 1 ms steps finish long before the 150 ms timeout, which fires long before
        // `slow` (400 ms) ends; then wait past its end to see nothing else started.
        executionMs: 150,
        signal: controller.current.signal,
      });
      await sleep(query.includes('slow') ? 350 : 50);
      expect({ query, status: response.status, started }).toEqual({ query, status, started: expected });
    }
  });

  test('a list field that resolves to an object without an iterator fails like graphql-js', async () => {
    const schema = new GraphQLSchema({
      query: new GraphQLObjectType({
        name: 'Query',
        fields: { items: { type: new GraphQLList(GraphQLString), resolve: () => ({ length: 2, 0: 'a', 1: 'b' }) } },
      }),
    });
    expect(await post(schema, '{ items }', { compiledExecution })).toEqual({
      status: 200,
      body: {
        data: { items: null },
        errors: [
          expect.objectContaining({
            message: 'Expected Iterable, but did not find one for field "Query.items".',
            path: ['items'],
          }),
        ],
      },
    });
  });

  test('an isTypeOf that throws after another returned a promise fails the field without a stray rejection', async () => {
    const Node = new GraphQLInterfaceType({ name: 'Node', fields: { id: { type: GraphQLString } } });
    const Pending = new GraphQLObjectType({
      name: 'Pending',
      interfaces: [Node],
      isTypeOf: () => Promise.reject(new Error('pending check failed')),
      fields: { id: { type: GraphQLString } },
    });
    const Broken = new GraphQLObjectType({
      name: 'Broken',
      interfaces: [Node],
      isTypeOf: () => {
        throw new Error('broken check');
      },
      fields: { id: { type: GraphQLString } },
    });
    const schema = new GraphQLSchema({
      query: new GraphQLObjectType({
        name: 'Query',
        fields: { node: { type: Node, resolve: () => ({ id: '1' }) } },
      }),
      types: [Pending, Broken],
    });
    const response = await post(schema, '{ node { id } }', { compiledExecution });
    expect(response.body).toEqual({
      data: { node: null },
      errors: [expect.objectContaining({ message: 'broken check', path: ['node'] })],
    });
    await sleep(5);
  });
});
