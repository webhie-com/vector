// Regression tests for VEC-98 (audit GQLX-1), driven through a real server started by Vector.
// Before the fix, a short query of nested list fields that passed the depth, alias and selection limits
// (they count selections, not response size) ran every resolver: 42 bytes produced a 62.6 MB response.
// Documented contract (docs/graphql.md, "Query Limits" and "Query Cost"): after validation the selected
// operation is costed (each field 1, times the list sizes of the list fields it is nested in, each list
// item at least 1; a list's size is its largest `first`/`last`/`limit` argument, else the field's
// `listSize`, else `limits.defaultListSize`, default 10) and rejected above `limits.maxCost` (default 10000) with
// `COST_LIMIT_EXCEEDED` and the status of a validation error, before any resolver or `context` factory
// runs. The CI graphql@16 job runs this file too.
import { describe, expect, test } from 'bun:test';
import * as fc from 'fast-check';
import {
  GraphQLID,
  GraphQLInt,
  GraphQLInterfaceType,
  GraphQLList,
  GraphQLNonNull,
  GraphQLObjectType,
  type GraphQLOutputType,
  GraphQLSchema,
  GraphQLString,
  GraphQLUnionType,
  getIntrospectionQuery,
} from 'graphql';
import { z } from 'zod';
import { createSchema, type GraphQLLimits, graphql, listOf, mutation, object, query } from '../../../src/graphql/index';
import { startApp } from '../../harness';
import { expectElapsedBelow } from '../../helpers/timing';

// Default ~100 runs in PR CI; nightly sets FC_NUM_RUNS (e.g. 2000).
const numRuns = Number(process.env.FC_NUM_RUNS ?? 100);

interface GraphQLBody {
  data?: Record<string, unknown> | null;
  errors?: { message: string; extensions?: Record<string, unknown> }[];
}

/** Resolver and `context` factory calls, so a test can tell that a rejected request ran none. */
const calls = { resolvers: 0, context: 0 };

/**
 * List resolvers return at most two items, whatever the arguments ask for: the cost is an estimate
 * from the query, not a count of what resolvers return, and accepted queries stay cheap to run.
 */
const items = (count: number) =>
  Array.from({ length: Math.max(0, Math.min(count, 2)) }, (_, i) => ({ id: String(i + 1) }));
const two = () => {
  calls.resolvers += 1;
  return items(2);
};
const sized = (_source: unknown, args: { first?: number | null; last?: number | null; limit?: number | null }) => {
  calls.resolvers += 1;
  return items(args.first ?? args.last ?? args.limit ?? 2);
};
/** Always empty, so a query that costs a lot on paper does almost nothing when it runs. */
const none = () => {
  calls.resolvers += 1;
  return [];
};
const one = () => {
  calls.resolvers += 1;
  return { id: '1' };
};
const leaf = (value: unknown) => () => {
  calls.resolvers += 1;
  return value;
};

const listArgs = { first: { type: GraphQLInt }, last: { type: GraphQLInt }, limit: { type: GraphQLInt } };
const listOfType = (type: GraphQLOutputType) => new GraphQLList(type);

const Node: GraphQLObjectType = new GraphQLObjectType({
  name: 'Node',
  fields: () => ({
    id: { type: GraphQLID, resolve: (node: { id: string }) => node.id },
    children: { type: listOfType(Node), resolve: two },
    page: { type: listOfType(Node), args: listArgs, resolve: sized },
    none: { type: listOfType(Node), resolve: none },
    child: { type: Node, resolve: one },
    free: { type: GraphQLString, resolve: leaf('free'), extensions: { cost: 0 } },
  }),
});

const Edge = new GraphQLObjectType({ name: 'Edge', fields: { node: { type: Node, resolve: one } } });
const Connection = new GraphQLObjectType({
  name: 'Connection',
  fields: { edges: { type: listOfType(Edge), resolve: two } },
});

const Feedable = new GraphQLInterfaceType({ name: 'Feedable', fields: { id: { type: GraphQLID } } });
const Post = new GraphQLObjectType({
  name: 'Post',
  interfaces: [Feedable],
  isTypeOf: () => true,
  fields: () => ({
    id: { type: GraphQLID, resolve: (post: { id: string }) => post.id },
    comments: { type: listOfType(Node), args: { limit: { type: GraphQLInt } }, resolve: sized },
  }),
});
const SearchResult = new GraphQLUnionType({ name: 'SearchResult', types: [Node, Post], resolveType: () => 'Node' });

/** The overrides sit on the implementations' fields, not on the interface's. */
const Shape = new GraphQLInterfaceType({
  name: 'Shape',
  fields: () => ({ id: { type: GraphQLID }, heavy: { type: GraphQLString }, parts: { type: listOfType(Node) } }),
});
const shapeFields = (heavy: Record<string, unknown>, parts: Record<string, unknown>) => () => ({
  id: { type: GraphQLID, resolve: (shape: { id: string }) => shape.id },
  heavy: { type: GraphQLString, resolve: leaf('heavy'), extensions: heavy },
  parts: { type: listOfType(Node), resolve: two, extensions: parts },
});
const Square = new GraphQLObjectType({
  name: 'Square',
  interfaces: [Shape],
  isTypeOf: () => true,
  fields: shapeFields({ cost: 99 }, { listSize: 49 }),
});
const Circle = new GraphQLObjectType({
  name: 'Circle',
  interfaces: [Shape],
  isTypeOf: () => false,
  fields: shapeFields({}, { listSize: 9 }),
});

const schema = new GraphQLSchema({
  types: [Post, Square, Circle],
  query: new GraphQLObjectType({
    name: 'Query',
    fields: {
      ping: { type: GraphQLString, resolve: leaf('pong') },
      node: { type: Node, resolve: one },
      nodes: { type: listOfType(Node), resolve: two },
      page: { type: listOfType(Node), args: listArgs, resolve: sized },
      pageDefault: { type: listOfType(Node), args: { first: { type: GraphQLInt, defaultValue: 99 } }, resolve: sized },
      required: { type: listOfType(Node), args: { first: { type: new GraphQLNonNull(GraphQLInt) } }, resolve: sized },
      bounded: {
        type: listOfType(Node),
        args: { first: { type: GraphQLInt } },
        resolve: sized,
        extensions: { listSize: 99 },
      },
      costly: { type: Node, resolve: one, extensions: { cost: 99 } },
      tags: { type: listOfType(GraphQLString), args: { first: { type: GraphQLInt } }, resolve: leaf(['a']) },
      connection: { type: Connection, args: { first: { type: GraphQLInt } }, resolve: one },
      search: { type: listOfType(SearchResult), args: { limit: { type: GraphQLInt } }, resolve: sized },
      feed: { type: listOfType(Feedable), resolve: two },
      shape: { type: Shape, resolve: one },
      matrix: { type: listOfType(listOfType(Node)), args: listArgs, resolve: leaf([[{ id: '1' }]]) },
      grid: {
        type: listOfType(listOfType(GraphQLString)),
        args: { first: { type: GraphQLInt } },
        resolve: leaf([['a']]),
        extensions: { listSize: 3 },
      },
      taken: { type: listOfType(Node), args: { take: { type: GraphQLInt } }, resolve: two },
    },
  }),
  mutation: new GraphQLObjectType({
    name: 'Mutation',
    fields: { makeNodes: { type: listOfType(Node), args: { limit: { type: GraphQLInt } }, resolve: sized } },
  }),
});

const ENGINES = [
  { engine: 'compiled executor', compiledExecution: true },
  { engine: 'graphql-js execute()', compiledExecution: false },
] as const;

const GQL_RESPONSE = 'application/graphql-response+json';

interface Sent {
  status: number;
  body: GraphQLBody;
}

type App = { fetch(path: string, init?: RequestInit): Promise<Response> };

async function post(
  app: App,
  queryText: string,
  variables?: Record<string, unknown>,
  accept = GQL_RESPONSE
): Promise<Sent> {
  const res = await app.fetch('/graphql', {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept },
    body: JSON.stringify({ query: queryText, variables }),
  });
  return { status: res.status, body: (await res.json()) as GraphQLBody };
}

async function get(app: App, queryText: string, accept = GQL_RESPONSE): Promise<Sent> {
  const res = await app.fetch(`/graphql?query=${encodeURIComponent(queryText)}`, { headers: { accept } });
  return { status: res.status, body: (await res.json()) as GraphQLBody };
}

function costApp(options: { compiledExecution: boolean; limits?: GraphQLLimits; introspection?: boolean }) {
  return startApp({
    routes: [
      graphql({
        schema,
        explorer: false,
        context: () => {
          calls.context += 1;
          return {};
        },
        ...options,
      }),
    ],
  });
}

const codes = (body: GraphQLBody) => (body.errors ?? []).map((error) => error.extensions?.code);

/** The request was rejected by the cost limit: no data, and nothing of the application ran. */
function expectCostRejection(sent: Sent, before: { resolvers: number; context: number }, status = 400): void {
  expect(sent.status).toBe(status);
  expect(codes(sent.body)).toEqual(['COST_LIMIT_EXCEEDED']);
  expect(sent.body).not.toHaveProperty('data');
  expect(calls).toEqual(before);
}

function expectExecuted(sent: Sent): void {
  expect(sent.body.errors).toBeUndefined();
  expect(sent.status).toBe(200);
  expect(sent.body.data).toBeDefined();
}

/** `{ nodes { children { ... { id } } } }`: `nodes` plus `children` nested `depth - 1` times, then `id`. */
function nestedLists(depth: number): string {
  let inner = 'id';
  for (let i = 1; i < depth; i += 1) {
    inner = `children { ${inner} }`;
  }
  return `{ nodes { ${inner} } }`;
}

const snapshot = () => ({ ...calls });

describe.each(ENGINES)('$engine', ({ compiledExecution }) => {
  // @behaviour GQL-LIMIT-015
  test('rejects the audit repro (a list field nested 8 deep, no arguments) before any resolver runs', async () => {
    await using app = await costApp({ compiledExecution });
    // 9 fields deep, no aliases, 9 selections: within the default depth (12), alias (30) and selection (1000) limits.
    const repro = nestedLists(8);

    for (let attempt = 0; attempt < 2; attempt += 1) {
      // The second attempt is served from the document cache.
      const before = snapshot();
      expectCostRejection(await post(app, repro), before);
    }
    const before = snapshot();
    expectCostRejection(await post(app, repro, undefined, 'application/json'), before, 200);
    expectCostRejection(await get(app, repro), before);
    expectCostRejection(await get(app, repro, 'application/json'), before, 200);

    // The same shape nested 3 deep costs 1 + 10 + 100 + 1000 and runs.
    expectExecuted(await post(app, nestedLists(3)));
    expect(calls.resolvers).toBeGreaterThan(before.resolvers);
  });

  // @behaviour GQL-LIMIT-015 GQL-LIMIT-016 GQL-LIMIT-019
  test('a list whose items select only __typename or scalars still multiplies, under the default config', async () => {
    await using app = await costApp({ compiledExecution });
    for (const query of [
      '{ page(first: 1000000000) { __typename } }',
      // 1 + 99 * (1 + 100 * (1 + 1e9 items)) with no floor per item was 1 + 99 + 9900 = 10000 (accepted).
      '{ page(first: 99) { page(first: 100) { page(first: 1000000000) { __typename } } } }',
      '{ tags(first: 1000000000) }',
    ]) {
      const before = snapshot();
      expectCostRejection(await post(app, query), before);
    }
    // 1 + 9999 items.
    expectExecuted(await post(app, '{ page(first: 9999) { __typename } }'));
    expectExecuted(await post(app, '{ tags(first: 9999) }'));
  });

  // @behaviour GQL-LIMIT-015
  test('the error names nothing from the schema in production', async () => {
    await using app = await costApp({ compiledExecution });
    const sent = await post(app, '{ search(limit: 1000) { ... on Post { comments(limit: 1000) { id } } } }');
    expect(codes(sent.body)).toEqual(['COST_LIMIT_EXCEEDED']);
    const text = JSON.stringify(sent.body);
    for (const name of ['search', 'Post', 'comments', 'Node', 'SearchResult']) {
      expect(text).not.toContain(name);
    }
  });

  // @behaviour GQL-LIMIT-015 GQL-LIMIT-016
  test('the default limit is 10000: a cost of exactly 10000 runs and 10001 is rejected', async () => {
    await using app = await costApp({ compiledExecution });
    expectExecuted(await post(app, '{ page(first: 9999) { id } }'));
    const before = snapshot();
    expectCostRejection(await post(app, '{ page(first: 10000) { id } }'), before);
  });

  // @behaviour GQL-LIMIT-016
  test('mutations are costed and a rejected mutation runs no resolver', async () => {
    await using app = await costApp({ compiledExecution, limits: { maxCost: 100 } });
    expectExecuted(await post(app, 'mutation { makeNodes(limit: 99) { id } }'));
    const before = snapshot();
    expectCostRejection(await post(app, 'mutation { makeNodes(limit: 100) { id } }'), before);
  });

  // @behaviour GQL-LIMIT-016
  test('huge multipliers saturate instead of overflowing: 0 times an overflowing subtree does not hide a costly sibling', async () => {
    const max = 2147483647;
    let deep = 'id';
    for (let i = 0; i < 40; i += 1) {
      deep = `page(first: ${max}) { ${deep} }`; // max^40 is far beyond Number.MAX_VALUE
    }
    await using app = await costApp({
      compiledExecution,
      limits: { depth: false, selections: false },
    });
    // An empty list above the overflowing subtree costs only itself...
    expectExecuted(await post(app, `{ page(first: 0) { ${deep} } }`));
    // ...but its NaN-free total must still add up with a sibling that is over the limit.
    const before = snapshot();
    expectCostRejection(
      await post(app, `{ empty: page(first: 0) { ${deep} } big: page(first: ${max}) { page(first: ${max}) { id } } }`),
      before
    );
    expectCostRejection(await post(app, `{ ${deep} }`), before);
    expectCostRejection(
      await post(app, 'query ($n: Int) { page(first: $n) { page(first: $n) { id } } }', { n: max }),
      before
    );
  });

  // @behaviour GQL-LIMIT-021
  test.each([
    { label: 'maxCost: false', maxCost: false as const },
    { label: 'maxCost: 0', maxCost: 0 },
  ])('$label turns the limit off', async ({ maxCost }) => {
    await using app = await costApp({ compiledExecution, limits: { maxCost } });
    const sent = await post(app, nestedLists(8));
    expectExecuted(sent);
    expect(JSON.stringify(sent.body.data)).toContain('"id":"1"');
  });

  // @behaviour GQL-LIMIT-018
  test('a diamond of aliased fragments is rejected quickly without running a resolver', async () => {
    // 2^16 paths through the fragments; on paper it costs about 20^16. `none` is always empty, so
    // graphql-js would run it in no time (the compiled executor's plan does expand every path).
    // The check itself is timed on a much deeper diamond in tests/unit/graphql/cost.test.ts.
    const levels = 16;
    const fragments: string[] = [];
    for (let i = 0; i < levels; i += 1) {
      fragments.push(`fragment F${i} on Node { a: none { ...F${i + 1} } b: none { ...F${i + 1} } }`);
    }
    fragments.push(`fragment F${levels} on Node { id }`);
    const diamond = `{ node { ...F0 } } ${fragments.join(' ')}`;
    await using app = await costApp({
      compiledExecution,
      limits: { depth: false, aliases: false, selections: false },
    });
    const before = snapshot();
    const started = performance.now();
    expectCostRejection(await post(app, diamond), before);
    expectElapsedBelow(performance.now() - started, 2000);
  });

  // @behaviour GQL-LIMIT-018
  test('cyclic fragments are rejected without hanging or running a resolver', async () => {
    await using app = await costApp({
      compiledExecution,
      limits: { depth: false, aliases: false, selections: false },
    });
    const before = snapshot();
    const sent = await post(
      app,
      '{ nodes { ...A } } fragment A on Node { children { ...B } } fragment B on Node { children { ...A } }'
    );
    expect(sent.status).toBe(400);
    expect(sent.body.errors?.length).toBeGreaterThan(0);
    expect(sent.body).not.toHaveProperty('data');
    expect(calls).toEqual(before);
  });

  // @behaviour GQL-LIMIT-019
  test('non-cyclic introspection costs nothing while cyclic and aliased cyclic introspection hit COST_LIMIT_EXCEEDED', async () => {
    await using app = await costApp({ compiledExecution, introspection: true });
    const sent = await post(app, getIntrospectionQuery());
    expectExecuted(sent);
    expect((sent.body.data as { __schema: { types: unknown[] } }).__schema.types.length).toBeGreaterThan(10);
    expectExecuted(await post(app, '{ __type(name: "Node") { fields { args { name } } } }'));

    // Cyclic introspection with nested lists (5 lists across cycle depth 2) is rejected before execution.
    const before = snapshot();
    expectCostRejection(
      await post(app, '{ __schema { types { fields { args { type { fields { args { name } } } } } } } }'),
      before
    );

    // Aliased shallow cyclic introspection is also rejected before execution.
    const aliasedCyclic = `{ ${Array.from(
      { length: 10 },
      (_, i) => `a${i}: __schema { types { fields { type { fields { name } } } } }`
    ).join(' ')} }`;
    expectCostRejection(await post(app, aliasedCyclic), before);
  });

  // @behaviour GQL-LIMIT-023
  test('a cached document whose multiplier comes from a variable is costed per request', async () => {
    await using app = await costApp({ compiledExecution, limits: { maxCost: 100 } });
    const document = 'query ($n: Int) { page(first: $n) { id } }';
    for (const n of [99, 100, 5, 1000, 99]) {
      const before = snapshot();
      const sent = await post(app, document, { n });
      if (1 + n <= 100) {
        expectExecuted(sent);
      } else {
        expectCostRejection(sent, before);
      }
    }
  });

  // A variable that fails coercion counts as missing, so the list falls back to its default size, and
  // execution then rejects the request for its variables before any resolver runs (the `context`
  // factory does run: only a request rejected by its cost skips it).
  // @behaviour GQL-LIMIT-017
  test.each([
    ['nullable', 'query ($n: Int) { page(first: $n) { id } }'],
    ['non-null', 'query ($n: Int!) { required(first: $n) { id } }'],
  ])('a %s sizing variable that cannot be coerced is rejected for its variables, not for its cost', async (_kind, document) => {
    await using app = await costApp({ compiledExecution, limits: { maxCost: 100 } });
    const beforeValid = snapshot();
    expectCostRejection(await post(app, document, { n: 1000 }), beforeValid);
    const before = snapshot();
    const sent = await post(app, document, { n: '1000' });
    expect(sent.status).toBe(400);
    expect(sent.body.errors?.length).toBeGreaterThan(0);
    expect(codes(sent.body)).not.toContain('COST_LIMIT_EXCEEDED');
    expect(sent.body).not.toHaveProperty('data');
    expect(calls.resolvers).toBe(before.resolvers);
  });

  // @behaviour GQL-LIMIT-016 GQL-LIMIT-017
  test('property: accepted exactly when 1 + a * (2 + b) <= maxCost, and a rejected query runs no resolver', async () => {
    const maxCost = 1000;
    await using app = await costApp({ compiledExecution, limits: { maxCost } });
    await fc.assert(
      fc.asyncProperty(
        fc.integer({ min: 0, max: 80 }),
        fc.integer({ min: 0, max: 80 }),
        fc.constantFrom('first', 'last', 'limit'),
        fc.boolean(),
        async (a, b, argument, useVariables) => {
          const sent = useVariables
            ? await post(app, `query ($a: Int, $b: Int) { page(${argument}: $a) { id page(first: $b) { id } } }`, {
                a,
                b,
              })
            : await post(app, `{ page(${argument}: ${a}) { id page(first: ${b}) { id } } }`);
          const before = snapshot();
          if (1 + a * (2 + b) <= maxCost) {
            expectExecuted(sent);
          } else {
            expect(codes(sent.body)).toEqual(['COST_LIMIT_EXCEEDED']);
            // Nothing ran for this request: a second identical request leaves the counters alone too.
            const again = useVariables
              ? await post(app, `query ($a: Int, $b: Int) { page(${argument}: $a) { id page(first: $b) { id } } }`, {
                  a,
                  b,
                })
              : await post(app, `{ page(${argument}: ${a}) { id page(first: ${b}) { id } } }`);
            expectCostRejection(again, before);
          }
        }
      ),
      { numRuns }
    );
  });
});

interface BoundaryCase {
  readonly label: string;
  readonly limits?: GraphQLLimits;
  /** Costs exactly `maxCost` (100 unless `limits` says otherwise). */
  readonly accept: string;
  /** Costs more than `maxCost`. */
  readonly reject: string;
  readonly acceptVariables?: Record<string, unknown>;
  readonly rejectVariables?: Record<string, unknown>;
}

// Each case costs exactly the limit in `accept` and just over it in `reject`.
const BOUNDARY_CASES: readonly BoundaryCase[] = [
  // List sizes from arguments.
  { label: 'literal first', accept: '{ page(first: 99) { id } }', reject: '{ page(first: 100) { id } }' },
  { label: 'literal last', accept: '{ page(last: 99) { id } }', reject: '{ page(last: 100) { id } }' },
  { label: 'literal limit', accept: '{ page(limit: 99) { id } }', reject: '{ page(limit: 100) { id } }' },
  {
    label: 'largest of first, last and limit',
    accept: '{ page(first: 1, last: 99, limit: 2) { id } }',
    reject: '{ page(first: 2, last: 1, limit: 100) { id } }',
  },
  {
    label: 'variable',
    accept: 'query ($n: Int) { page(first: $n) { id } }',
    acceptVariables: { n: 99 },
    reject: 'query ($n: Int) { page(first: $n) { id } }',
    rejectVariables: { n: 100 },
  },
  {
    label: "variable's default",
    accept: 'query ($n: Int = 99) { page(limit: $n) { id } }',
    reject: 'query ($n: Int = 100) { page(limit: $n) { id } }',
  },
  {
    label: "argument's default",
    accept: '{ pageDefault { id } }',
    reject: '{ pageDefault { id } ping }',
  },
  // Fallbacks to defaultListSize.
  {
    label: 'missing argument uses defaultListSize',
    limits: { maxCost: 100, defaultListSize: 99 },
    accept: '{ page { id } }',
    reject: '{ page { id } ping }',
  },
  {
    label: 'list field without sizing arguments uses defaultListSize',
    limits: { maxCost: 100, defaultListSize: 99 },
    accept: '{ nodes { id } }',
    reject: '{ nodes { id } ping }',
  },
  {
    label: 'defaultListSize is 10 by default',
    limits: { maxCost: 111 },
    accept: '{ nodes { children { id } } }',
    reject: '{ nodes { children { id } } ping }',
  },
  {
    label: 'negative literal falls back to defaultListSize',
    limits: { maxCost: 100, defaultListSize: 99 },
    accept: '{ page(first: -5) { id } }',
    reject: '{ page(first: -5) { id } ping }',
  },
  {
    label: 'negative variable falls back to defaultListSize',
    limits: { maxCost: 100, defaultListSize: 99 },
    accept: 'query ($n: Int) { page(first: $n) { id } }',
    acceptVariables: { n: -1 },
    reject: 'query ($n: Int) { page(first: $n) { id } ping }',
    rejectVariables: { n: -1 },
  },
  {
    label: 'null variable falls back to defaultListSize',
    limits: { maxCost: 100, defaultListSize: 99 },
    accept: 'query ($n: Int = 5) { page(first: $n) { id } }',
    acceptVariables: { n: null },
    reject: 'query ($n: Int = 5) { page(first: $n) { id } ping }',
    rejectVariables: { n: null },
  },
  // How fields add up.
  {
    label: 'nested multipliers multiply',
    accept: '{ page(first: 3) { page(first: 32) { id } } }',
    reject: '{ page(first: 3) { page(first: 33) { id } } }',
  },
  {
    label: 'a field that is not a list does not multiply',
    limits: { maxCost: 22 },
    accept: '{ connection(first: 1000) { edges { node { id } } } }',
    reject: '{ connection(first: 1000) { edges { node { id } } } ping }',
  },
  {
    label: 'each item of a list of scalars counts 1',
    accept: '{ tags(first: 99) }',
    reject: '{ tags(first: 100) }',
  },
  {
    label: 'each item of a list that selects only __typename counts 1',
    accept: '{ page(first: 99) { __typename } }',
    reject: '{ page(first: 100) { __typename } }',
  },
  {
    label: 'each item of a list whose fields cost 0 counts 1',
    accept: '{ page(first: 99) { free } }',
    reject: '{ page(first: 100) { free } }',
  },
  {
    label: 'a list of lists multiplies by defaultListSize for the inner list',
    limits: { maxCost: 100, defaultListSize: 11 },
    accept: '{ matrix(first: 9) { id } }',
    reject: '{ matrix(first: 10) { id } }',
  },
  {
    label: "a list of lists of scalars multiplies by the field's listSize for the inner list",
    accept: '{ grid(first: 33) }',
    reject: '{ grid(first: 34) }',
  },
  {
    label: 'other arguments do not size a list',
    limits: { maxCost: 100, defaultListSize: 99 },
    accept: '{ taken(take: 1000000) { id } }',
    reject: '{ taken(take: 1) { id } ping }',
  },
  {
    label: 'aliases count separately',
    accept: '{ a: page(first: 49) { id } b: page(first: 49) { id } }',
    reject: '{ a: page(first: 49) { id } b: page(first: 50) { id } }',
  },
  {
    label: '__typename is free',
    accept: '{ page(first: 99) { id __typename } __typename }',
    reject: '{ page(first: 100) { id __typename } }',
  },
  // Fragments.
  {
    label: 'named fragment',
    accept: '{ page(first: 99) { ...F } } fragment F on Node { id }',
    reject: '{ page(first: 100) { ...F } } fragment F on Node { id }',
  },
  {
    label: 'inline fragment',
    accept: '{ page(first: 99) { ... on Node { id } } }',
    reject: '{ page(first: 100) { ... on Node { id } } }',
  },
  {
    label: 'repeated fragment counts each time',
    accept: '{ page(first: 33) { ...F ...F ...F } } fragment F on Node { id }',
    reject: '{ page(first: 34) { ...F ...F ...F } } fragment F on Node { id }',
  },
  {
    label: 'fragment spread inside a fragment',
    accept: '{ page(first: 9) { ...A } } fragment A on Node { page(first: 10) { ...B } } fragment B on Node { id }',
    reject:
      '{ page(first: 9) { ...A } } fragment A on Node { page(first: 10) { ...B } } fragment B on Node { id other: id }',
  },
  {
    label: 'fragments on union members are added together',
    accept: '{ search(limit: 11) { ... on Node { id a: id b: id c: id d: id } ... on Post { id a: id b: id c: id } } }',
    reject: '{ search(limit: 12) { ... on Node { id a: id b: id c: id d: id } ... on Post { id a: id b: id c: id } } }',
  },
  {
    label: 'fields under @include(if: false) and @skip(if: true) still count',
    accept: '{ page(first: 49) { id } other: page(first: 49) @include(if: false) { id } }',
    reject: '{ page(first: 49) { id } other: page(first: 50) @skip(if: true) { id } }',
  },
  {
    label: 'fragments on interface implementations',
    limits: { maxCost: 111 },
    accept: '{ feed { id ... on Post { comments(limit: 9) { id } } } }',
    reject: '{ feed { id ... on Post { comments(limit: 9) { id } } } ping }',
  },
  // Per-field overrides on graphql-js fields.
  {
    label: 'extensions.cost replaces the field cost (children still count)',
    accept: '{ costly { id } }',
    reject: '{ costly { id } ping }',
  },
  {
    label: 'extensions.cost of 0',
    accept: '{ page(first: 99) { id free } }',
    reject: '{ page(first: 100) { id free } }',
  },
  {
    label: 'extensions.listSize replaces defaultListSize, and an argument wins over it',
    accept: '{ bounded { id } }',
    reject: '{ bounded(first: 100) { id } }',
  },
  {
    label: "a field selected on an interface uses the largest cost among its implementations' fields",
    accept: '{ shape { heavy } }',
    reject: '{ shape { heavy } ping }',
  },
  {
    label: "a field selected on an interface uses the largest listSize among its implementations' fields",
    accept: '{ shape { parts { id other: id } } }',
    reject: '{ shape { parts { id other: id } } ping }',
  },
];

describe.each(ENGINES)('$engine: cost at the limit runs, over it is rejected', ({ compiledExecution }) => {
  // @behaviour GQL-LIMIT-016 GQL-LIMIT-017 GQL-LIMIT-018 GQL-LIMIT-019 GQL-LIMIT-020
  test.each(BOUNDARY_CASES)('$label', async ({ limits, accept, reject, acceptVariables, rejectVariables }) => {
    await using app = await costApp({ compiledExecution, limits: limits ?? { maxCost: 100 } });
    expectExecuted(await post(app, accept, acceptVariables));
    const before = snapshot();
    expectCostRejection(await post(app, reject, rejectVariables), before);
  });
});

describe('code-first per-field overrides', () => {
  const runs = { report: 0, reset: 0 };
  const ItemSchema = z.object({ id: z.string() });
  const Item = object({
    name: 'Item',
    schema: ItemSchema,
    fields: {
      related: { schema: { output: z.array(ItemSchema) }, listSize: 49, handler: () => [{ id: 'r' }] },
      heavy: { schema: { output: z.string() }, cost: 98, handler: () => 'heavy' },
    },
  });
  const codeFirst = createSchema({
    objects: [Item],
    query: {
      items: query({
        schema: {
          input: z.object({ first: z.number().int().min(0).max(1_000_000).optional() }),
          output: listOf(Item),
        },
        handler: () => [{ id: 'i' }],
      }),
      report: query({
        schema: { output: z.string() },
        cost: 99,
        handler: () => {
          runs.report += 1;
          return 'ok';
        },
      }),
    },
    mutation: {
      reset: mutation({
        schema: { output: z.boolean() },
        cost: 100,
        handler: () => {
          runs.reset += 1;
          return true;
        },
      }),
    },
  });

  const CASES = [
    {
      label: 'query() cost',
      maxCost: 100,
      accept: '{ report items(first: 0) { id } }',
      reject: '{ report items(first: 1) { id } }',
    },
    {
      label: 'object() field listSize',
      maxCost: 51,
      accept: '{ items(first: 1) { related { id } } }',
      reject: '{ items(first: 1) { related { id other: id } } }',
    },
    {
      label: 'object() field cost',
      maxCost: 100,
      accept: '{ items(first: 1) { heavy id } }',
      reject: '{ items(first: 1) { heavy id other: id } }',
    },
    { label: 'mutation() cost', maxCost: 100, accept: 'mutation { reset }', reject: 'mutation { reset again: reset }' },
  ] as const;

  // @behaviour GQL-LIMIT-020
  test.each(ENGINES.flatMap((engine) => CASES.map((c) => ({ ...engine, ...c }))))('$engine: $label', async ({
    compiledExecution,
    maxCost,
    accept,
    reject,
  }) => {
    await using app = await startApp({
      routes: [graphql({ schema: codeFirst, explorer: false, compiledExecution, limits: { maxCost } })],
    });
    expectExecuted(await post(app, accept));
    const before = { ...runs };
    const sent = await post(app, reject);
    expect(sent.status).toBe(400);
    expect(codes(sent.body)).toEqual(['COST_LIMIT_EXCEEDED']);
    expect(runs).toEqual(before);
  });
});

describe('Federation _entities cost accounting', () => {
  test.each(
    ENGINES
  )('$engine: rejects 100 representations over maxCost before resolveReference runs while 5 succeed', async ({
    compiledExecution,
  }) => {
    let resolveReferenceCalls = 0;
    const EntitySchema = z.object({ id: z.string() });
    const Product = object({
      name: 'Product',
      schema: EntitySchema,
      keys: 'id',
      resolveReference: ({ ref }) => {
        resolveReferenceCalls += 1;
        return { id: String(ref.id) };
      },
      fields: {
        // id (1) + heavy (9) = 10 per entity
        heavy: { schema: { output: z.string() }, cost: 9, handler: () => 'v' },
      },
    });
    const fedSchema = createSchema({
      federation: { maxRepresentations: 100 },
      objects: [Product],
    });
    await using app = await startApp({
      routes: [graphql({ schema: fedSchema, explorer: false, compiledExecution, limits: { maxCost: 500 } })],
    });

    const makeReps = (n: number) => Array.from({ length: n }, (_, i) => ({ __typename: 'Product', id: String(i) }));
    const varQuery = 'query ($r: [_Any!]!) { _entities(representations: $r) { ... on Product { id heavy } } }';

    // 5 representations (cost 51 <= 500) succeeds.
    const smallVar = await post(app, varQuery, { r: makeReps(5) });
    expectExecuted(smallVar);
    expect(resolveReferenceCalls).toBe(5);

    // 100 representations via $r on the SAME cached document (cost 1001 > 500) fails BEFORE resolveReference.
    const beforeVar = resolveReferenceCalls;
    const bigVar = await post(app, varQuery, { r: makeReps(100) });
    expect(bigVar.status).toBe(400);
    expect(codes(bigVar.body)).toEqual(['COST_LIMIT_EXCEEDED']);
    expect(resolveReferenceCalls).toBe(beforeVar);

    // 100 representations as a literal list also fails BEFORE resolveReference.
    const literal100 = `[${Array.from({ length: 100 }, (_, i) => `{ __typename: "Product", id: "${i}" }`).join(', ')}]`;
    const bigLiteral = await post(app, `{ _entities(representations: ${literal100}) { ... on Product { id heavy } } }`);
    expect(bigLiteral.status).toBe(400);
    expect(codes(bigLiteral.body)).toEqual(['COST_LIMIT_EXCEEDED']);
    expect(resolveReferenceCalls).toBe(beforeVar);

    // Invalid variable falls back to extensions.listSize (100 -> cost 1001 > 500) without running resolveReference.
    const invalidVar = await post(app, varQuery, { r: null });
    expect(invalidVar.status).toBe(400);
    expect(resolveReferenceCalls).toBe(beforeVar);
  });
});
