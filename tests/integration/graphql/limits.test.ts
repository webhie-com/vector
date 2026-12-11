// GraphQL query limits through a real server started by Vector: depth, tokens, aliases, directives
// per field, selections, fragment bombs and cycles, the request body cap, and the server's
// `maxRequestBodySize` in front of it. Written from docs/graphql.md ("Query Limits", "Request Body
// Limits vs Server Max Body Size", "Options Reference") and docs/configuration.md. The query cost
// limit (`maxCost`) has its own file, cost-limit.test.ts. The CI graphql@16 job runs this file too.
//
// The document limits are checked before graphql-js validation, on the document as written: a
// document over a limit is rejected with the limit's code even when validation would reject it too,
// and no resolver runs. Limits count the whole document (every operation, every fragment), with
// fragments counted where they are spread.
import { describe, expect, test } from 'bun:test';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import {
  DirectiveLocation,
  GraphQLDirective,
  GraphQLID,
  GraphQLInt,
  GraphQLList,
  GraphQLNonNull,
  GraphQLObjectType,
  GraphQLSchema,
  GraphQLString,
  specifiedDirectives,
} from 'graphql';
import {
  aliasLimitRule,
  depthLimitRule,
  type GraphQLLimits,
  graphql,
  selectionLimitRule,
} from '../../../src/graphql/index';
import { startApp, type TestApp, tempDir } from '../../harness';
import { expectElapsedBelow } from '../../helpers/timing';

interface GraphQLBody {
  data?: Record<string, unknown> | null;
  errors?: { message: string; extensions?: Record<string, unknown> }[];
}

interface Sent {
  status: number;
  body: GraphQLBody;
}

/** Resolver calls, so a test can tell that a rejected request ran none. */
let resolverCalls = 0;
const counted =
  <A extends unknown[], R>(resolve: (...args: A) => R) =>
  (...args: A): R => {
    resolverCalls += 1;
    return resolve(...args);
  };

interface NodeValue {
  id: number;
}

const Node: GraphQLObjectType = new GraphQLObjectType({
  name: 'Node',
  fields: () => ({
    id: { type: GraphQLID, resolve: counted((node: NodeValue) => node.id) },
    child: { type: Node, resolve: counted((node: NodeValue): NodeValue => ({ id: node.id + 1 })) },
  }),
});

/** A repeatable field directive, so a field can carry any number of directives and still validate. */
const tagDirective = new GraphQLDirective({ name: 'tag', locations: [DirectiveLocation.FIELD], isRepeatable: true });

/** Distinct scalar fields `f0` to `f1499` (each answers its own name), for documents of many selections. */
const MANY = 1500;
const manyFields = Object.fromEntries(
  Array.from({ length: MANY }, (_, i) => [`f${i}`, { type: GraphQLString, resolve: counted(() => `f${i}`) }])
);

const schema = new GraphQLSchema({
  query: new GraphQLObjectType({
    name: 'Query',
    fields: {
      ...manyFields,
      hello: { type: GraphQLString, resolve: counted(() => 'world') },
      node: { type: Node, resolve: counted((): NodeValue => ({ id: 1 })) },
      sum: {
        type: GraphQLInt,
        args: { values: { type: new GraphQLNonNull(new GraphQLList(new GraphQLNonNull(GraphQLInt))) } },
        resolve: counted((_root: unknown, args: { values: number[] }) => args.values.reduce((a, b) => a + b, 0)),
      },
    },
  }),
  directives: [...specifiedDirectives, tagDirective],
});

const GQL_RESPONSE = 'application/graphql-response+json';
const LIMIT_CODES = [
  'DEPTH_LIMIT_EXCEEDED',
  'TOKEN_LIMIT_EXCEEDED',
  'ALIAS_LIMIT_EXCEEDED',
  'DIRECTIVE_LIMIT_EXCEEDED',
  'SELECTION_LIMIT_EXCEEDED',
];

function limitsApp(limits?: GraphQLLimits, options: { introspection?: boolean } = {}) {
  return startApp({ routes: [graphql({ schema, explorer: false, limits, ...options })] });
}

async function post(app: TestApp, query: string, extra: Record<string, unknown> = {}): Promise<Sent> {
  const res = await app.fetch('/graphql', {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: GQL_RESPONSE },
    body: JSON.stringify({ query, ...extra }),
  });
  return { status: res.status, body: (await res.json()) as GraphQLBody };
}

const codes = (body: GraphQLBody) => (body.errors ?? []).map((error) => error.extensions?.code);

/** Rejected before validation by the limit `code`: `400`, that code alone, no `data`, no resolver run. */
async function expectRejected(app: TestApp, query: string, code: string, extra?: Record<string, unknown>) {
  const before = resolverCalls;
  const sent = await post(app, query, extra);
  expect({ status: sent.status, codes: codes(sent.body), hasData: 'data' in sent.body }).toEqual({
    status: 400,
    codes: [code],
    hasData: false,
  });
  expect(resolverCalls).toBe(before);
  return sent;
}

/** Executed: `200` with `data` and no errors. */
async function expectExecuted(app: TestApp, query: string, extra?: Record<string, unknown>) {
  const sent = await post(app, query, extra);
  expect({ status: sent.status, errors: sent.body.errors }).toEqual({ status: 200, errors: undefined });
  return sent.body.data;
}

/** Past the limits and rejected by graphql-js validation instead: `400`, no limit code, no resolver run. */
async function expectPastLimits(app: TestApp, query: string) {
  const before = resolverCalls;
  const sent = await post(app, query);
  expect(sent.status).toBe(400);
  expect(sent.body.errors?.length).toBeGreaterThan(0);
  expect(codes(sent.body).filter((code) => LIMIT_CODES.includes(String(code)))).toEqual([]);
  expect(resolverCalls).toBe(before);
}

/** `{ node { child { ... { id } } } }` with `depth` levels of fields: `node`, `child` x (depth - 2), `id`. */
function chainQuery(depth: number): string {
  let inner = 'id';
  for (let i = 2; i < depth; i += 1) inner = `child { ${inner} }`;
  return `{ node { ${inner} } }`;
}

/** The data `chainQuery(depth)` answers with: `node` has id 1 and each `child` one more. */
function chainData(depth: number): Record<string, unknown> {
  const build = (id: number, children: number): Record<string, unknown> =>
    children === 0 ? { id: String(id) } : { child: build(id + 1, children - 1) };
  return { node: build(1, depth - 2) };
}

const repeat = (text: string, times: number, separator = ' ') =>
  Array.from({ length: times }, () => text).join(separator);
/** `f0 f1 ... f(count - 1)`: distinct fields, so graphql-js validation has no repeated field to merge. */
const fields = (count: number) => Array.from({ length: count }, (_, i) => `f${i}`).join(' ');
const fieldsData = (count: number) => Object.fromEntries(Array.from({ length: count }, (_, i) => [`f${i}`, `f${i}`]));
const aliased = (count: number, prefix = 'a') =>
  Array.from({ length: count }, (_, i) => `${prefix}${i}: hello`).join(' ');

describe('depth (limits.depth)', () => {
  // @behaviour GQL-LIMIT-001
  test('by default a query 12 levels deep executes and one 13 levels deep fails with DEPTH_LIMIT_EXCEEDED', async () => {
    await using app = await limitsApp();
    expect(await expectExecuted(app, chainQuery(12))).toEqual(chainData(12));
    await expectRejected(app, chainQuery(13), 'DEPTH_LIMIT_EXCEEDED');
  });

  // @behaviour GQL-LIMIT-001
  test('a custom depth moves the boundary, and false (or 0) turns the limit off', async () => {
    await using three = await limitsApp({ depth: 3 });
    expect(await expectExecuted(three, chainQuery(3))).toEqual(chainData(3));
    await expectRejected(three, chainQuery(4), 'DEPTH_LIMIT_EXCEEDED');

    for (const depth of [false, 0] as const) {
      await using unlimited = await limitsApp({ depth });
      expect(await expectExecuted(unlimited, chainQuery(40))).toEqual(chainData(40));
    }
  });

  // @behaviour GQL-LIMIT-001
  test('inline fragments add no depth, and a named fragment adds its depth where it is spread', async () => {
    await using app = await limitsApp({ depth: 3 });
    // node, child, id: three levels, however many inline fragments sit between them.
    expect(await expectExecuted(app, '{ node { ... on Node { child { ... on Node { ... { id } } } } } }')).toEqual({
      node: { child: { id: '2' } },
    });
    // The fragment is two levels deep (child, id) on its own and three where it is spread under `node`.
    expect(await expectExecuted(app, '{ node { ...Two } } fragment Two on Node { child { id } }')).toEqual({
      node: { child: { id: '2' } },
    });
    await expectRejected(
      app,
      '{ node { ...Three } } fragment Three on Node { child { child { id } } }',
      'DEPTH_LIMIT_EXCEEDED'
    );
    // A chain of fragments, each spread under a field of the previous one: node, child, child, id.
    await expectRejected(
      app,
      '{ node { ...A } } fragment A on Node { child { ...B } } fragment B on Node { child { id } }',
      'DEPTH_LIMIT_EXCEEDED'
    );
  });

  // @behaviour GQL-LIMIT-001
  test('__schema and __type subtrees do not count toward depth, but a fragment spread under a normal field does', async () => {
    await using app = await limitsApp({ depth: 2 }, { introspection: true });
    const types = (await expectExecuted(app, '{ __schema { types { fields { type { ofType { name } } } } } }')) as {
      __schema: { types: unknown[] };
    };
    expect(types.__schema.types.length).toBeGreaterThan(0);
    expect(
      await expectExecuted(
        app,
        '{ node { id } __type(name: "Node") { fields { name type { name ofType { name } } } } }'
      )
    ).toEqual({
      node: { id: '1' },
      __type: {
        fields: [
          { name: 'id', type: { name: 'ID', ofType: null } },
          { name: 'child', type: { name: 'Node', ofType: null } },
        ],
      },
    });
    // The same fragment under `__schema` is exempt; under `node` it is three levels deep.
    await expectRejected(
      app,
      '{ __schema { ...Deep } node { ...Deep } } fragment Deep on Node { child { child { id } } }',
      'DEPTH_LIMIT_EXCEEDED'
    );
  });

  test('rejects deeply nested cyclic introspection with DEPTH_LIMIT_EXCEEDED before execution', async () => {
    await using app = await limitsApp(undefined, { introspection: true });
    for (const query of [
      '{ __schema { types { fields { type { fields { type { fields { name } } } } } } } }',
      '{ __type(name: "Node") { interfaces { possibleTypes { inputFields { name } } } } }',
      'query { __schema { types { ...A } } } fragment A on __Type { fields { type { ...B } } } fragment B on __Type { fields { type { ...C } } } fragment C on __Type { fields { name } }',
      'query { __schema { types { ...A } } } fragment A on __Type { fields { type { ...A } } }',
      'query { ...C1 } fragment C1 on Query { __schema { types { ...C2 } } } fragment C2 on __Type { fields { type { ...C1 } } }',
      'query { __schema { types { ...S1 } } } fragment S1 on __Type { ...S2 ...Leaf } fragment S2 on __Type { ...S1 } fragment Leaf on __Type { fields { type { fields { type { fields { name } } } } } }',
      'query { ...T1 } fragment T1 on Query { __schema { types { fields { type { fields { type { fields { name } } } } } } } ...T2 } fragment T2 on Query { ...T1 }',
    ]) {
      await expectRejected(app, query, 'DEPTH_LIMIT_EXCEEDED');
    }
  });
});

describe('tokens (limits.tokens)', () => {
  /** `{ sum(values: [1 1 ... 1]) }`: nine tokens around the list, plus one per value. */
  const sumQuery = (tokens: number) => `{ sum(values: [${repeat('1', tokens - 9)}]) }`;

  // @behaviour GQL-LIMIT-002
  test('by default a 5000-token query executes and a 5001-token one is rejected while parsing', async () => {
    await using app = await limitsApp();
    expect(await expectExecuted(app, sumQuery(5000))).toEqual({ sum: 4991 });
    await expectRejected(app, sumQuery(5001), 'TOKEN_LIMIT_EXCEEDED');
  });

  // @behaviour GQL-LIMIT-002
  test('a custom token count moves the boundary, and false turns the limit off', async () => {
    await using ten = await limitsApp({ tokens: 10 });
    expect(await expectExecuted(ten, sumQuery(10))).toEqual({ sum: 1 });
    await expectRejected(ten, sumQuery(11), 'TOKEN_LIMIT_EXCEEDED');

    await using unlimited = await limitsApp({ tokens: false });
    expect(await expectExecuted(unlimited, sumQuery(6009))).toEqual({ sum: 6000 });
  });
});

describe('aliases (limits.aliases)', () => {
  // @behaviour GQL-LIMIT-003
  test('by default 30 aliases execute and 31 fail with ALIAS_LIMIT_EXCEEDED', async () => {
    await using app = await limitsApp();
    const data = await expectExecuted(app, `{ ${aliased(30)} }`);
    expect(Object.keys(data ?? {})).toHaveLength(30);
    await expectRejected(app, `{ ${aliased(31)} }`, 'ALIAS_LIMIT_EXCEEDED');
  });

  // @behaviour GQL-LIMIT-003
  test('aliases count once per fragment spread and across every operation of the document', async () => {
    await using app = await limitsApp();
    const pair = 'fragment Pair on Query { x: hello y: hello }';
    expect(await expectExecuted(app, `{ ${repeat('...Pair', 15)} } ${pair}`)).toEqual({ x: 'world', y: 'world' });
    await expectRejected(app, `{ ${repeat('...Pair', 16)} } ${pair}`, 'ALIAS_LIMIT_EXCEEDED');
    // Each operation has 16 aliases; the one selected would pass on its own.
    await expectRejected(app, `query A { ${aliased(16)} } query B { ${aliased(16, 'b')} }`, 'ALIAS_LIMIT_EXCEEDED', {
      operationName: 'A',
    });
  });

  // @behaviour GQL-LIMIT-003
  test('a custom alias count moves the boundary, and false turns the limit off', async () => {
    await using two = await limitsApp({ aliases: 2 });
    await expectExecuted(two, `{ ${aliased(2)} }`);
    await expectRejected(two, `{ ${aliased(3)} }`, 'ALIAS_LIMIT_EXCEEDED');

    await using unlimited = await limitsApp({ aliases: false });
    expect(Object.keys((await expectExecuted(unlimited, `{ ${aliased(100)} }`)) ?? {})).toHaveLength(100);
  });
});

describe('directives per field (limits.directives)', () => {
  const tags = (count: number) => repeat('@tag', count);

  // @behaviour GQL-LIMIT-004
  test('by default a field with 50 directives executes and one with 51 fails with DIRECTIVE_LIMIT_EXCEEDED naming it', async () => {
    await using app = await limitsApp();
    expect(await expectExecuted(app, `{ hello ${tags(50)} }`)).toEqual({ hello: 'world' });
    const sent = await expectRejected(app, `{ hello ${tags(51)} }`, 'DIRECTIVE_LIMIT_EXCEEDED');
    expect(sent.body.errors?.[0]?.message).toContain('"hello"');
  });

  // @behaviour GQL-LIMIT-004
  test('the limit is per field: three fields with 50 directives each execute', async () => {
    await using app = await limitsApp();
    expect(await expectExecuted(app, `{ hello ${tags(50)} node ${tags(50)} { id ${tags(50)} } }`)).toEqual({
      hello: 'world',
      node: { id: '1' },
    });
  });

  // @behaviour GQL-LIMIT-004 GQL-LIMIT-010
  test.each([
    ['in a fragment spread by the operation', `{ ...F } fragment F on Query { hello ${tags(51)} }`],
    [
      'in a fragment spread by another fragment',
      `{ ...Outer } fragment Outer on Query { ...F } fragment F on Query { hello ${tags(51)} }`,
    ],
    [
      'in a fragment cycle',
      `{ ...A } fragment A on Query { hello ${tags(51)} ...B } fragment B on Query { hello ...A }`,
    ],
    [
      'in a fragment spread from a fragment cycle',
      `{ ...A } fragment A on Query { ...B ...F } fragment B on Query { ...A } fragment F on Query { hello ${tags(51)} }`,
    ],
  ])('an over-directive field %s is found', async (_where, query) => {
    await using app = await limitsApp();
    await expectRejected(app, query, 'DIRECTIVE_LIMIT_EXCEEDED');
  });

  // @behaviour GQL-LIMIT-004
  test('a custom directive count moves the boundary, and false turns the limit off', async () => {
    await using two = await limitsApp({ directives: 2 });
    await expectExecuted(two, `{ hello ${tags(2)} }`);
    await expectRejected(two, `{ hello ${tags(3)} }`, 'DIRECTIVE_LIMIT_EXCEEDED');

    await using unlimited = await limitsApp({ directives: false });
    expect(await expectExecuted(unlimited, `{ hello ${tags(100)} }`)).toEqual({ hello: 'world' });
  });

  test('enforces limits.directives across all 6 executable directive locations before validation', async () => {
    await using app = await limitsApp({ directives: 2 });
    const d3 = tags(3);
    for (const query of [
      `query ${d3} { hello }`,
      `query NamedOp ${d3} { hello }`,
      `query ($x: Int ${d3}) { hello }`,
      `{ hello ${d3} }`,
      `{ ... on Query ${d3} { hello } }`,
      `{ ...F ${d3} } fragment F on Query { hello }`,
      `{ ...F } fragment F on Query ${d3} { hello }`,
      `{ ...F } fragment F on Query { hello } fragment F on Query ${d3} { hello }`,
    ]) {
      await expectRejected(app, query, 'DIRECTIVE_LIMIT_EXCEEDED');
    }
  });
});

describe('selections (limits.selections)', () => {
  // @behaviour GQL-LIMIT-005
  test('by default 1000 field selections execute and 1001 fail with SELECTION_LIMIT_EXCEEDED', async () => {
    await using app = await limitsApp();
    expect(await expectExecuted(app, `{ ${fields(1000)} }`)).toEqual(fieldsData(1000));
    await expectRejected(app, `{ ${fields(1001)} }`, 'SELECTION_LIMIT_EXCEEDED');
  });

  // @behaviour GQL-LIMIT-005
  test('selections are counted after expanding fragment spreads, across every operation of the document', async () => {
    await using app = await limitsApp();
    const ten = `fragment Ten on Query { ${fields(10)} }`;
    expect(await expectExecuted(app, `{ ${repeat('...Ten', 100)} } ${ten}`)).toEqual(fieldsData(10));
    // 101 spreads of a 10-field fragment: 112 nodes in the document, 1010 selections once expanded.
    await expectRejected(app, `{ ${repeat('...Ten', 101)} } ${ten}`, 'SELECTION_LIMIT_EXCEEDED');
    await expectRejected(
      app,
      `query A { ${repeat('hello', 600)} } query B { ${repeat('hello', 600)} }`,
      'SELECTION_LIMIT_EXCEEDED',
      { operationName: 'A' }
    );
  });

  // @behaviour GQL-LIMIT-005
  test('a custom selection count moves the boundary, and false turns the limit off', async () => {
    await using five = await limitsApp({ selections: 5 });
    expect(await expectExecuted(five, `{ ${fields(5)} }`)).toEqual(fieldsData(5));
    await expectRejected(five, `{ ${fields(6)} }`, 'SELECTION_LIMIT_EXCEEDED');

    await using unlimited = await limitsApp({ selections: false });
    expect(await expectExecuted(unlimited, `{ ${fields(MANY)} }`)).toEqual(fieldsData(MANY));
  });

  // @behaviour GQL-LIMIT-005 GQL-LIMIT-010
  test('a fragment no operation spreads is counted too', async () => {
    await using app = await limitsApp();
    // An unused fragment that would expand to 2^20 selections.
    const bomb = ['fragment B1 on Query { hello }'];
    for (let i = 2; i <= 20; i += 1) bomb.push(`fragment B${i} on Query { ...B${i - 1} ...B${i - 1} }`);
    await expectRejected(app, `{ hello } ${bomb.join(' ')}`, 'SELECTION_LIMIT_EXCEEDED');
    // With no operation at all, the fragments alone are counted.
    await expectRejected(app, bomb.join(' '), 'SELECTION_LIMIT_EXCEEDED');
  });

  // The operation spreads the first, harmless `F`; the later definitions of `F` spread `G`.
  // @behaviour GQL-LIMIT-003 GQL-LIMIT-004 GQL-LIMIT-005 GQL-LIMIT-010
  test.each([
    ['600 fields, spread three times', `fragment G on Query { ${repeat('hello', 600)} }`, 'SELECTION_LIMIT_EXCEEDED'],
    ['11 aliases, spread three times', `fragment G on Query { ${aliased(11)} }`, 'ALIAS_LIMIT_EXCEEDED'],
    ['a field with 51 directives', `fragment G on Query { hello ${repeat('@tag', 51)} }`, 'DIRECTIVE_LIMIT_EXCEEDED'],
  ])('a second definition of a fragment name cannot hide a fragment of %s', async (_what, g, code) => {
    await using app = await limitsApp();
    await expectRejected(
      app,
      `{ ...F } fragment F on Query { hello } fragment F on Query { ...G ...G } fragment F on Query { ...G } ${g}`,
      code
    );
  });

  // @behaviour GQL-LIMIT-010
  test('a document with no operation and no fragment passes the limits and is rejected by validation', async () => {
    await using app = await limitsApp();
    await expectPastLimits(app, 'type Extra { name: String }');
  });
});

describe('fragment bombs and cycles are rejected without hanging', () => {
  /** `F1 { hello }` and each `Fi` spreading `F(i-1)` twice: 2^(levels - 1) selections once expanded. */
  function exponentialBomb(levels: number, leaf: string): string {
    const lines = [`query { ...F${levels} }`, `fragment F1 on Query { ${leaf} }`];
    for (let i = 2; i <= levels; i += 1) lines.push(`fragment F${i} on Query { ...F${i - 1} ...F${i - 1} }`);
    return lines.join('\n');
  }

  // @behaviour GQL-LIMIT-010 GQL-LIMIT-005 GQL-LIMIT-003
  test.each([
    ['plain', 'hello', ['SELECTION_LIMIT_EXCEEDED']],
    ['aliased', 'x: hello', ['ALIAS_LIMIT_EXCEEDED', 'SELECTION_LIMIT_EXCEEDED']],
  ] as const)('a %s 40-level exponential fragment bomb is rejected by the limits, quickly', async (_kind, leaf, expected) => {
    await using app = await limitsApp();
    const before = resolverCalls;
    const started = performance.now();
    const sent = await post(app, exponentialBomb(40, leaf));
    expectElapsedBelow(performance.now() - started, 2000);
    expect({ status: sent.status, codes: codes(sent.body) }).toEqual({ status: 400, codes: [...expected] });
    expect(resolverCalls).toBe(before);
  });

  const ten = repeat('hello', 10);
  /** Fragment cycles: each is answered quickly, by a limit when its expansion is counted over it, else by validation. */
  const CYCLES: readonly { name: string; query: string; limits?: GraphQLLimits; code?: string }[] = [
    { name: 'a fragment that spreads itself', query: '{ ...A } fragment A on Query { hello ...A }' },
    {
      name: 'two fragments spreading each other',
      query: '{ ...A } fragment A on Query { a: hello ...B } fragment B on Query { b: hello ...A }',
    },
    {
      name: 'a cycle through three fragments',
      query:
        '{ ...A } fragment A on Query { hello ...B } fragment B on Query { hello ...C } fragment C on Query { hello ...A }',
    },
    {
      name: 'a cycle whose fragments hold more fields than the limit',
      query: `{ ...A } fragment A on Query { ${repeat('hello', 6)} ...B } fragment B on Query { hello ...A }`,
      limits: { selections: 5 },
      code: 'SELECTION_LIMIT_EXCEEDED',
    },
    {
      name: 'a fragment spreading itself twice, under the limit',
      query: '{ ...A } fragment A on Query { hello hello ...A ...A }',
    },
    {
      name: 'a fragment spreading itself twice, over a small limit',
      query: '{ ...A } fragment A on Query { hello hello ...A ...A }',
      limits: { selections: 5 },
      code: 'SELECTION_LIMIT_EXCEEDED',
    },
    {
      // A spreads B twice; B and C carry one field each and lead back to A; A also spreads E, outside the cycle.
      name: 'a branching cycle through three fragments, under the limit',
      query: `{ ...A } fragment A on Query { ${ten} ...B ...B ...E } fragment B on Query { hello ...C } fragment C on Query { hello ...A } fragment E on Query { hello }`,
      limits: { selections: 60 },
    },
    {
      name: 'a branching cycle through three fragments, over the limit',
      query: `{ ...A } fragment A on Query { ${ten} ...B ...B ...E } fragment B on Query { hello ...C } fragment C on Query { hello ...A } fragment E on Query { hello }`,
      limits: { selections: 30 },
      code: 'SELECTION_LIMIT_EXCEEDED',
    },
    {
      // X holds the fields; between X and back to X, four diamonds of empty fragments double the paths.
      name: 'a cycle through four diamonds of fragments',
      query: `{ ...X } fragment X on Query { ${ten} ...Z1 }
        fragment Z1 on Query { ...Z2a ...Z2b } fragment Z2a on Query { ...Z3 } fragment Z2b on Query { ...Z3 }
        fragment Z3 on Query { ...Z4a ...Z4b } fragment Z4a on Query { ...Z5 } fragment Z4b on Query { ...Z5 }
        fragment Z5 on Query { ...Z6a ...Z6b } fragment Z6a on Query { ...Z7 } fragment Z6b on Query { ...Z7 }
        fragment Z7 on Query { ...Z8a ...Z8b } fragment Z8a on Query { ...X } fragment Z8b on Query { ...X }`,
      limits: { selections: 100 },
      code: 'SELECTION_LIMIT_EXCEEDED',
    },
    {
      name: 'a cycle that nests each spread under a field (unbounded depth)',
      query: '{ node { ...A } } fragment A on Node { child { ...B } } fragment B on Node { child { ...A } }',
      code: 'DEPTH_LIMIT_EXCEEDED',
    },
    {
      name: 'a cycle that spreads a fragment of too many aliases',
      query: `{ ...A } fragment A on Query { ...B ...X } fragment B on Query { ...A } fragment X on Query { ${aliased(31)} }`,
      code: 'ALIAS_LIMIT_EXCEEDED',
    },
    {
      name: 'a branching cycle with the alias and depth limits off',
      query: '{ ...A } fragment A on Query { hello hello ...A ...A }',
      limits: { aliases: false, depth: false },
    },
  ];

  // @behaviour GQL-LIMIT-010
  test.each(CYCLES)('$name', async ({ query, limits, code }) => {
    await using app = await limitsApp(limits);
    const started = performance.now();
    if (code === undefined) await expectPastLimits(app, query);
    else await expectRejected(app, query, code);
    expectElapsedBelow(performance.now() - started, 2000);
  });
});

describe('the exported limit rules as validationRules', () => {
  // @behaviour GQL-ROUTE-023
  test('depthLimitRule, aliasLimitRule and selectionLimitRule reject over-limit documents with the built-in limits off', async () => {
    await using app = await startApp({
      routes: [
        graphql({
          schema,
          explorer: false,
          limits: { depth: false, aliases: false, directives: false, selections: false },
          validationRules: [
            depthLimitRule(3),
            aliasLimitRule(2, { maxDirectivesPerField: 2 }),
            selectionLimitRule(5),
            // Disabled rules (0) reject nothing.
            depthLimitRule(0),
            aliasLimitRule(0, { maxDirectivesPerField: 0 }),
            selectionLimitRule(0),
          ],
        }),
      ],
    });
    expect(await expectExecuted(app, '{ a: hello node { child { id } } }')).toEqual({
      a: 'world',
      node: { child: { id: '2' } },
    });
    await expectRejected(app, chainQuery(4), 'DEPTH_LIMIT_EXCEEDED');
    await expectRejected(app, `{ ${aliased(3)} }`, 'ALIAS_LIMIT_EXCEEDED');
    await expectRejected(app, '{ hello @tag @tag @tag }', 'DIRECTIVE_LIMIT_EXCEEDED');
    await expectRejected(app, `{ ${repeat('hello', 6)} }`, 'SELECTION_LIMIT_EXCEEDED');
  });

  // @behaviour GQL-ROUTE-023
  test('aliasLimitRule allows 50 directives per field unless told otherwise', async () => {
    await using app = await startApp({
      routes: [
        graphql({
          schema,
          explorer: false,
          limits: { directives: false },
          validationRules: [aliasLimitRule(10)],
        }),
      ],
    });
    expect(await expectExecuted(app, `{ hello ${repeat('@tag', 50)} }`)).toEqual({ hello: 'world' });
    await expectRejected(app, `{ hello ${repeat('@tag', 51)} }`, 'DIRECTIVE_LIMIT_EXCEEDED');
  });
});

describe('invalid limits fail startup', () => {
  const REPO_ROOT = join(import.meta.dir, '..', '..', '..');
  const GRAPHQL_IMPORT = JSON.stringify(join(REPO_ROOT, 'src', 'graphql', 'index.ts'));
  const ZOD_IMPORT = JSON.stringify(Bun.resolveSync('zod', import.meta.dir));

  /** A route file exporting one `graphql()` endpoint with these options (source) and a field with `fieldOptions`. */
  const routeFile = (
    options: string,
    fieldOptions = ''
  ) => `import { createSchema, graphql, query } from ${GRAPHQL_IMPORT};
import { z } from ${ZOD_IMPORT};
const schema = createSchema({ query: { hello: query({ schema: { output: z.string() }, handler: () => 'world'${fieldOptions} }) } });
export const api = graphql({ schema, ${options} });
`;

  // Route files are imported at startup (root entry, `routesDir`), so a throwing `graphql()` call fails it.
  // @behaviour DISC-007 GQL-LIMIT-020
  test.each([
    [
      'limits.depth: -1',
      routeFile('limits: { depth: -1 }'),
      'GraphQL limits.depth must be a non-negative finite number or false',
    ],
    [
      'limits.bodyBytes: 0',
      routeFile('limits: { bodyBytes: 0 }'),
      'GraphQL limits.bodyBytes must be a positive finite number',
    ],
    [
      'limits.defaultListSize: 0.5',
      routeFile('limits: { defaultListSize: 0.5 }'),
      'GraphQL limits.defaultListSize must be a finite number of at least 1',
    ],
    [
      'a field cost of -1',
      routeFile('', ', cost: -1'),
      'GraphQL field "Query.hello": cost must be a non-negative finite number',
    ],
  ])('%s: startup fails with the ConfigurationError', async (_label, source, message) => {
    await using dir = await tempDir('vec-gql-limits-');
    await writeFile(join(dir.path, 'graphql.ts'), source);
    const error = await startApp({ entry: 'root', config: { routesDir: dir.path } }).then(
      async (app) => {
        await app.stop();
        return undefined;
      },
      (thrown: Error) => thrown
    );
    expect(error?.message).toContain(join(dir.path, 'graphql.ts'));
    expect(error?.message).toContain(message);
  });
});

describe('request body limits', () => {
  /** A POST body of exactly `bytes` bytes: `{ hello }`, padded with JSON whitespace. */
  function paddedBody(bytes: number): string {
    const json = JSON.stringify({ query: '{ hello }' });
    return `${json.slice(0, -1)}${' '.repeat(bytes - json.length)}}`;
  }
  const postRaw = (app: TestApp, body: RequestInit['body'], headers: Record<string, string> = {}) =>
    app.fetch('/graphql', {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: GQL_RESPONSE, ...headers },
      body,
    });
  /** The same bytes as a stream of two chunks, sent without a content-length (chunked). */
  function streamed(text: string): ReadableStream<Uint8Array> {
    const bytes = new TextEncoder().encode(text);
    const half = Math.floor(bytes.length / 2);
    return new ReadableStream({
      start(controller) {
        controller.enqueue(bytes.slice(0, half));
        controller.enqueue(bytes.slice(half));
        controller.close();
      },
    });
  }
  /** A GET whose raw query string is exactly `bytes` UTF-8 bytes (`query=%7Bhello%7D` padded with `+` spaces). */
  const getOfBytes = (app: TestApp, bytes: number) => {
    const base = 'query=%7Bhello%7D';
    return app.fetch(`/graphql?${base}${'+'.repeat(bytes - base.length)}`, {
      headers: { accept: GQL_RESPONSE },
    });
  };

  // @behaviour GQL-LIMIT-006
  test('a custom limits.bodyBytes answers 413 to a POST body or GET query one byte over it, and executes at it', async () => {
    await using app = await limitsApp({ bodyBytes: 256 });
    const atLimit = await postRaw(app, paddedBody(256));
    expect({ status: atLimit.status, body: await atLimit.json() }).toEqual({
      status: 200,
      body: { data: { hello: 'world' } },
    });
    // Declared up front by content-length, and found while reading a chunked body.
    for (const body of [paddedBody(257), streamed(paddedBody(257))]) {
      const res = await postRaw(app, body);
      expect(res.status).toBe(413);
      expect(((await res.json()) as GraphQLBody).errors?.[0]?.message).toContain('256 bytes');
    }
    const streamedAtLimit = await postRaw(app, streamed(paddedBody(256)));
    expect(await streamedAtLimit.json()).toEqual({ data: { hello: 'world' } });

    const getAtLimit = await getOfBytes(app, 256);
    expect({ status: getAtLimit.status, body: await getAtLimit.json() }).toEqual({
      status: 200,
      body: { data: { hello: 'world' } },
    });
    const getOver = await getOfBytes(app, 257);
    expect(getOver.status).toBe(413);
    expect(((await getOver.json()) as GraphQLBody).errors?.[0]?.message).toContain('256 bytes');

    // Extra or duplicate query params cannot bypass limits.bodyBytes on GET.
    const extraParamOver = await app.fetch(`/graphql?query=%7Bhello%7D&pad=${'x'.repeat(250)}`, {
      headers: { accept: GQL_RESPONSE },
    });
    expect(extraParamOver.status).toBe(413);
  });

  // @behaviour GQL-LIMIT-006
  test('by default a 1,000,000-byte POST body executes and a 1,000,001-byte one answers 413', async () => {
    await using app = await limitsApp();
    const atLimit = await postRaw(app, paddedBody(1_000_000));
    expect({ status: atLimit.status, body: await atLimit.json() }).toEqual({
      status: 200,
      body: { data: { hello: 'world' } },
    });
    const over = await postRaw(app, paddedBody(1_000_001));
    expect(over.status).toBe(413);
    expect(((await over.json()) as GraphQLBody).errors?.[0]?.message).toContain('1000000 bytes');
  });

  // @behaviour GQL-LIMIT-014
  test('a POST over the server maxRequestBodySize answers 413 from the transport, though limits.bodyBytes is higher', async () => {
    await using app = await startApp({
      routes: [graphql({ schema, explorer: false, limits: { bodyBytes: 1_000_000 } })],
      config: { maxRequestBodySize: 1024 },
    });
    const under = await postRaw(app, paddedBody(1024));
    expect({ status: under.status, body: await under.json() }).toEqual({
      status: 200,
      body: { data: { hello: 'world' } },
    });
    const over = await postRaw(app, paddedBody(4096));
    expect(over.status).toBe(413);
    // Not the GraphQL handler's own 413, which names its limit.
    expect(await over.text()).not.toContain('1000000');
  });
});
