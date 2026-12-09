// Regression tests for VEC-140, through a real server started by Vector. The document cache was
// bounded by its number of documents only: a unique document at the default selection or token
// limit, or padded with comments or string escapes to the 32 KB cache limit, keeps 0.9 to 2 MB,
// so junk traffic filled the default 1000-document cache with 0.85 to 2 GB.
// Documented contract (`documentCache` row of docs/graphql.md's options table): each cached
// document weighs its tokens, plus the compile steps of its plans, plus one per 8 characters of
// its text; the cache keeps at most 1000 per document it can hold, about 0.4 GB at the default
// size; and ordinary documents still fill it. The bound grows with `documentCache`, so these tests
// fill a 200-document cache instead of the default one. The CI graphql@16 job runs this file too.
import { describe, expect, test } from 'bun:test';
import { GraphQLInt, GraphQLObjectType, GraphQLSchema, GraphQLString, parse, print } from 'graphql';
import { graphql } from '../../../src/graphql/index';
import { startApp, type TestApp } from '../../harness';
import { measureRequest } from '../../helpers/recursive-abstract';

const MB = 1024 * 1024;
const range = (n: number) => Array.from({ length: n }, (_, i) => i);
/** `{ f0: "v0", ... }`: the data of `o` for its first `count` fields. */
const values = (count: number) => Object.fromEntries(range(count).map((i) => [`f${i}`, `v${i}`]));
/** `item(0) ... item(count - 1)`, space-separated. */
const list = (count: number, item: (i: number) => string) => range(count).map(item).join(' ');

/** `type Query { s: String, o: O }`, `type O { f0(x: Int, s: String): String ... f999(...): String }`. */
const O = new GraphQLObjectType({
  name: 'O',
  fields: Object.fromEntries(
    range(1000).map((i) => [
      `f${i}`,
      { type: GraphQLString, args: { x: { type: GraphQLInt }, s: { type: GraphQLString } } },
    ])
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
/** `query` followed by empty comment lines up to 32 700 characters, under the 32 KB cache limit. */
const commented = (query: string) => `${query}\n${'#\n'.repeat(Math.floor((32_700 - query.length) / 2))}`;
const FIELDS_998 = `{ o { ${list(998, (i) => `f${i}`)} } }`;

// Documents at the default limits (1000 selections, 5000 tokens, 32 KB), each keeping a different part.
const MAXIMUM_SIZE: { name: string; query: string; operationName?: string; data: unknown }[] = [
  // About 1000 tokens and a plan of 1000 compile steps.
  { name: '998 fields (the selection limit)', query: FIELDS_998, data: { o: values(998) } },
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
  // Comments are not counted as tokens, but the syntax tree keeps every comment token.
  { name: 'three tokens and 16 000 comments', query: commented('{ s }'), data: { s: 's' } },
  { name: '998 fields and 14 000 comments', query: commented(FIELDS_998), data: { o: values(998) } },
  {
    // One string token whose value is built from 16 000 escapes.
    name: 'a string of 16 000 escapes',
    query: `{ o { f0(s: "${'\\n'.repeat(16_300)}") } }`,
    data: { o: values(1) },
  },
];

const SLOTS = 200;
// Over the documented bound of about 0.4 MB per document the cache can hold (at most 0.33 MB with
// graphql 17 and 0.38 MB with graphql 16, for the 998 fields), and under what it kept for each of
// them before VEC-140: 0.83 to 2 MB per document it can hold.
const CEILING_MB_PER_SLOT = 0.55;

describe('the document cache bounds the memory it keeps (VEC-140)', () => {
  // @behaviour GQL-HANDLER-004
  test.each(
    MAXIMUM_SIZE
  )('filled with unique documents of $name, it keeps under 0.55 MB per document it can hold', async ({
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
  test('ordinary documents still fill the cache: 200 pretty-printed operations of 1.4 KB are each parsed once', async () => {
    let parsed = 0;
    await using app = await startApp({
      routes: [
        graphql({
          path: '/graphql',
          schema,
          documentCache: SLOTS,
          // Runs on document-cache misses only.
          preValidate: () => {
            parsed += 1;
            return null;
          },
        }),
      ],
    });
    // A fragment of 140 fields and 30 fields with a variable argument, pretty-printed: about 370
    // tokens, 200 compile steps and 1400 characters, so it weighs about 750 of the 1000 a
    // document may.
    const operation = (n: number) =>
      print(
        parse(
          `query Page${n}($x: Int) { o { ...Card ${list(30, (i) => `f${500 + i}(x: $x)`)} } } fragment Card on O { ${list(140, (i) => `f${i}`)} }`
        )
      );
    const expected = {
      status: 200,
      body: {
        data: { o: { ...values(140), ...Object.fromEntries(range(30).map((i) => [`f${500 + i}`, `v${500 + i}`])) } },
      },
    };
    for (const round of [1, 2]) {
      for (let n = 0; n < SLOTS; n += 1) {
        const result = await ask(app, operation(n), `Page${n}`);
        if (result.status !== 200 || JSON.stringify(result.body) !== JSON.stringify(expected.body)) {
          expect({ round, n, ...result }).toEqual({ round, n, ...expected });
        }
      }
      expect({ round, parsed }).toEqual({ round, parsed: SLOTS });
    }
  }, 30_000);
});
