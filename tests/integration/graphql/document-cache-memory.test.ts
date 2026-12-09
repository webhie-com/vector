// Regression tests for VEC-140, through a real server started by Vector. The document cache was
// bounded by its number of documents only: a unique document at the default selection or token
// limit keeps 0.9 to 1.6 MB, so junk traffic filled the default 1000-document cache with 0.85 to
// 1.6 GB.
// Documented contract (`documentCache` row of docs/graphql.md's options table): each cached
// document weighs its tokens plus the compile steps of its plans, the cache keeps at most 1000 per
// document it can hold, about 0.5 GB at the default size, and ordinary documents still fill it.
// The bound grows with `documentCache`, so these tests fill a 200-document cache (about 0.1 GB)
// instead of the default one. The CI graphql@16 job runs this file too.
import { describe, expect, test } from 'bun:test';
import { GraphQLInt, GraphQLObjectType, GraphQLSchema, GraphQLString } from 'graphql';
import { graphql } from '../../../src/graphql/index';
import { startApp, type TestApp } from '../../harness';
import { measureRequest } from '../../helpers/recursive-abstract';

const MB = 1024 * 1024;
const range = (n: number) => Array.from({ length: n }, (_, i) => i);
/** `{ f0: "v0", ... }`: the data of `o` for its first `count` fields. */
const values = (count: number) => Object.fromEntries(range(count).map((i) => [`f${i}`, `v${i}`]));
/** `item(0) ... item(count - 1)`, space-separated. */
const list = (count: number, item: (i: number) => string) => range(count).map(item).join(' ');

/** `type Query { s: String, o: O }` and `type O { f0(x: Int): String ... f999(x: Int): String }`. */
const O = new GraphQLObjectType({
  name: 'O',
  fields: Object.fromEntries(
    range(1000).map((i) => [`f${i}`, { type: GraphQLString, args: { x: { type: GraphQLInt } } }])
  ),
});
const schema = new GraphQLSchema({
  query: new GraphQLObjectType({
    name: 'Query',
    fields: { s: { type: GraphQLString, resolve: () => 's' }, o: { type: O, resolve: () => values(1000) } },
  }),
});

async function ask(app: TestApp, query: string, operationName?: string) {
  const res = await app.fetch('/graphql', {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'application/graphql-response+json' },
    body: JSON.stringify({ query, operationName }),
  });
  return { status: res.status, body: (await res.json()) as unknown };
}

// Unique documents of the same shape: the same query behind a different comment.
const numbered = (query: string, n: number) => `# ${n}\n${query}`;

// Documents at the default limits (1000 selections, 5000 tokens), each keeping a different part.
const MAXIMUM_SIZE: { name: string; query: string; operationName?: string; data: unknown }[] = [
  {
    // About 1000 tokens and a plan of 1000 compile steps: the most memory per token or step.
    name: '998 fields (the selection limit)',
    query: `{ o { ${list(998, (i) => `f${i}`)} } }`,
    data: { o: values(998) },
  },
  {
    // About 5000 tokens and 1700 steps.
    name: '830 fields with an argument (the token limit)',
    query: `{ o { ${list(830, (i) => `f${i}(x: ${i})`)} } }`,
    data: { o: values(830) },
  },
  {
    // About 5000 tokens, and a plan of one step for the operation each request runs.
    name: '999 operations (the token limit)',
    query: list(999, (i) => `query Q${i} { s }`),
    operationName: 'Q0',
    data: { s: 's' },
  },
];

const SLOTS = 200;
// Over the documented bound of about 0.5 MB per document the cache can hold (0.43 MB with graphql
// 17 and 0.49 MB with graphql 16 for the 998 fields), and under the 0.83 to 1.6 MB per document it
// can hold that it kept for these documents before VEC-140.
const CEILING_MB_PER_SLOT = 0.65;

describe('the document cache bounds the memory it keeps (VEC-140)', () => {
  // @behaviour GQL-HANDLER-004
  test.each(
    MAXIMUM_SIZE
  )('filled with unique documents of $name, it keeps under 0.65 MB per document it can hold', async ({
    query,
    operationName,
    data,
  }) => {
    await using app = await startApp({ routes: [graphql({ path: '/graphql', schema, documentCache: SLOTS })] });
    const expected = { status: 200, body: { data } };
    // Warm up outside the measurement.
    expect(await ask(app, numbered(query, -1), operationName)).toEqual(expected);

    const fill = await measureRequest(async () => {
      const wrong: number[] = [];
      for (let n = 0; n < 2 * SLOTS; n += 1) {
        const result = await ask(app, numbered(query, n), operationName);
        if (result.status !== 200 || JSON.stringify(result.body) !== JSON.stringify(expected.body)) wrong.push(n);
      }
      return wrong;
    });
    expect(fill.result).toHaveLength(0);
    expect(fill.retainedBytes / MB).toBeLessThan(SLOTS * CEILING_MB_PER_SLOT);
    // A dropped document and the latest one are answered the same.
    expect(await ask(app, numbered(query, 0), operationName)).toEqual(expected);
    expect(await ask(app, numbered(query, 2 * SLOTS - 1), operationName)).toEqual(expected);
  }, 30_000);

  // @behaviour GQL-HANDLER-004 GQL-ROUTE-019
  test('ordinary documents still fill the default cache: 1000 documents of 100 fields are each parsed once', async () => {
    let parsed = 0;
    await using app = await startApp({
      routes: [
        graphql({
          path: '/graphql',
          schema,
          // Runs on document-cache misses only.
          preValidate: () => {
            parsed += 1;
            return null;
          },
        }),
      ],
    });
    const query = `{ o { ${list(100, (i) => `f${i}`)} } }`;
    const expected = { status: 200, body: { data: { o: values(100) } } };
    for (const round of [1, 2]) {
      for (let n = 0; n < 1000; n += 1) {
        const result = await ask(app, numbered(query, n));
        if (result.status !== 200 || JSON.stringify(result.body) !== JSON.stringify(expected.body)) {
          expect({ round, n, ...result }).toEqual({ round, n, ...expected });
        }
      }
      expect({ round, parsed }).toEqual({ round, parsed: 1000 });
    }
  }, 30_000);
});
