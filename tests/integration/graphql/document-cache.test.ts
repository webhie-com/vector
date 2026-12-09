// The GraphQL document cache (`documentCache`), error cache (`errorCache`) and the size above which a
// query bypasses both (`documentCacheMaxQueryBytes`), through a real server started by Vector. Written
// from docs/graphql.md ("Options Reference"). The CI graphql@16 job runs this file too.
//
// The caches are observed through two documented hooks: `preValidate` runs after validation on a
// document-cache miss only, and a `validationRules` rule runs each time a document is validated, so
// a request answered from either cache calls neither. What the caches promise is that a cached answer
// is the same as a fresh one.
import { describe, expect, test } from 'bun:test';
import {
  type DocumentNode,
  GraphQLError,
  GraphQLObjectType,
  GraphQLSchema,
  GraphQLString,
  type ValidationRule,
} from 'graphql';
import { graphql } from '../../../src/graphql/index';
import { startApp, type TestApp } from '../../harness';

const schema = new GraphQLSchema({
  query: new GraphQLObjectType({
    name: 'Query',
    fields: {
      hello: {
        type: GraphQLString,
        args: { name: { type: GraphQLString } },
        resolve: (_root, args: { name?: string | null }) => `Hello, ${args.name ?? 'world'}!`,
      },
    },
  }),
});

const ENGINES = [
  { engine: 'compiled executor', compiledExecution: true },
  { engine: 'graphql-js execute()', compiledExecution: false },
] as const;

const GQL_RESPONSE = 'application/graphql-response+json';

/** The `operationName` that `preValidate` rejects. */
const REJECTED = 'RejectedByHook';

interface Counted {
  app: TestApp;
  /** `preValidate` calls: document-cache misses that passed validation. */
  preValidated: () => number;
  /** Validation runs: requests answered from neither cache. */
  validated: () => number;
}

interface CacheOptions {
  compiledExecution?: boolean;
  documentCache?: number;
  errorCache?: number;
  documentCacheMaxQueryBytes?: number;
}

/** An app whose `preValidate` and an extra validation rule count their calls; `preValidate` rejects `REJECTED`. */
async function countedApp(options: CacheOptions = {}, development = false): Promise<Counted> {
  let preValidated = 0;
  let validated = 0;
  const countValidations: ValidationRule = () => {
    validated += 1;
    return {};
  };
  const app = await startApp({
    routes: [
      graphql({
        schema,
        explorer: false,
        validationRules: [countValidations],
        preValidate: (document: DocumentNode) => {
          preValidated += 1;
          const named = document.definitions.some(
            (definition) => definition.kind === 'OperationDefinition' && definition.name?.value === REJECTED
          );
          return named
            ? [new GraphQLError('Rejected by preValidate.', { extensions: { code: 'HOOK_REJECTED' } })]
            : null;
        },
        ...options,
      }),
    ],
    config: { development },
  });
  return { app, preValidated: () => preValidated, validated: () => validated };
}

async function post(app: TestApp, query: string, extra: Record<string, unknown> = {}) {
  const res = await app.fetch('/graphql', {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: GQL_RESPONSE },
    body: JSON.stringify({ query, ...extra }),
  });
  return { status: res.status, body: (await res.json()) as unknown };
}

const hello = (name: string) => ({ status: 200, body: { data: { hello: `Hello, ${name}!` } } });

/** `query` padded with trailing spaces to exactly `bytes` UTF-8 bytes. */
const padded = (query: string, bytes: number) => `${query}${' '.repeat(bytes - Buffer.byteLength(query))}`;

describe.each(ENGINES)('document cache ($engine)', ({ compiledExecution }) => {
  // @behaviour GQL-ROUTE-019
  test('a repeated document is validated once and answers each request with its own variables', async () => {
    const counted = await countedApp({ compiledExecution });
    await using _app = counted.app;
    const document = 'query Greet($name: String) { hello(name: $name) }';
    for (const name of ['Ada', 'Linus', 'Ada', 'Grace']) {
      expect(await post(counted.app, document, { variables: { name } })).toEqual(hello(name));
    }
    expect({ preValidated: counted.preValidated(), validated: counted.validated() }).toEqual({
      preValidated: 1,
      validated: 1,
    });
  });

  // @behaviour GQL-ROUTE-019
  test('with documentCache: 1, a document evicted by another is parsed again and answers the same', async () => {
    const counted = await countedApp({ compiledExecution, documentCache: 1 });
    await using _app = counted.app;
    const first = '{ hello(name: "first") }';
    const second = '{ hello(name: "second") }';
    for (const [document, name] of [
      [first, 'first'],
      [second, 'second'],
      [first, 'first'],
      [second, 'second'],
      [second, 'second'],
    ] as const) {
      expect(await post(counted.app, document)).toEqual(hello(name));
    }
    // Each switch evicts the other document; the repeated `second` is a hit.
    expect(counted.preValidated()).toBe(4);
  });

  // @behaviour GQL-ROUTE-019
  test('with documentCache: 2, a hit keeps a document: the least recently used one is evicted', async () => {
    const counted = await countedApp({ compiledExecution, documentCache: 2 });
    await using _app = counted.app;
    const [a, b, c] = ['a', 'b', 'c'].map((name) => `{ hello(name: "${name}") }`) as [string, string, string];
    // Cache a then b, hit a, then c evicts the least recently used: b, although a was cached first.
    for (const [document, name] of [
      [a, 'a'],
      [b, 'b'],
      [a, 'a'],
      [c, 'c'],
    ] as const) {
      expect(await post(counted.app, document)).toEqual(hello(name));
    }
    expect(counted.preValidated()).toBe(3);
    expect(await post(counted.app, a)).toEqual(hello('a'));
    expect(counted.preValidated()).toBe(3);
    expect(await post(counted.app, b)).toEqual(hello('b'));
    expect(counted.preValidated()).toBe(4);
  });

  // @behaviour GQL-ROUTE-019
  test('documentCache: 0 caches nothing, and every request is answered the same', async () => {
    const counted = await countedApp({ compiledExecution, documentCache: 0 });
    await using _app = counted.app;
    for (let i = 0; i < 3; i += 1) expect(await post(counted.app, '{ hello }')).toEqual(hello('world'));
    expect(counted.preValidated()).toBe(3);
  });

  // @behaviour GQL-ROUTE-019
  test('a cached document with several operations runs the operation each request names', async () => {
    const counted = await countedApp({ compiledExecution });
    await using _app = counted.app;
    const document = 'query A { hello(name: "a") } query B { hello(name: "b") }';
    expect(await post(counted.app, document, { operationName: 'A' })).toEqual(hello('a'));
    expect(await post(counted.app, document, { operationName: 'B' })).toEqual(hello('b'));
    expect(await post(counted.app, document, { operationName: 'A' })).toEqual(hello('a'));
    const unnamed = await post(counted.app, document);
    expect(unnamed.status).toBe(400);
    const unknown = await post(counted.app, document, { operationName: 'C' });
    expect(unknown.status).toBe(400);
    expect(counted.preValidated()).toBe(1);
  });
});

describe('default cache sizes', () => {
  // Distinct documents: the same query behind a different comment.
  const numbered = (query: string, n: number) => `# ${n}\n${query}`;

  // @behaviour GQL-ROUTE-019
  test('the document cache keeps 1000 documents: the first is parsed again only after 1000 others', async () => {
    const counted = await countedApp();
    await using _app = counted.app;
    for (let n = 0; n <= 1000; n += 1) {
      expect((await post(counted.app, numbered('{ hello }', n))).status).toBe(200);
    }
    // Documents 1 to 1000 are cached; document 0 was the least recently used and is gone.
    expect(await post(counted.app, numbered('{ hello }', 1000))).toEqual(hello('world'));
    expect(counted.preValidated()).toBe(1001);
    expect(await post(counted.app, numbered('{ hello }', 0))).toEqual(hello('world'));
    expect(counted.preValidated()).toBe(1002);
  });

  // @behaviour GQL-ROUTE-020
  test('the error cache keeps 128 invalid documents: the first is checked again only after 128 others', async () => {
    const counted = await countedApp();
    await using _app = counted.app;
    const first = await post(counted.app, numbered('{ unknownField }', 0));
    for (let n = 1; n <= 128; n += 1) {
      expect((await post(counted.app, numbered('{ unknownField }', n))).status).toBe(400);
    }
    expect(await post(counted.app, numbered('{ unknownField }', 128))).toEqual(
      await post(counted.app, numbered('{ unknownField }', 128))
    );
    expect(counted.validated()).toBe(129);
    expect(await post(counted.app, numbered('{ unknownField }', 0))).toEqual(first);
    expect(counted.validated()).toBe(130);
  });
});

describe('error cache', () => {
  const INVALID = [
    { kind: 'a syntax error', query: '{ hello(name: "unterminated) }', counter: 'none' },
    { kind: 'a validation error', query: '{ hello unknownField }', counter: 'validated' },
    { kind: 'a misspelled field (suggestions)', query: '{ helo }', counter: 'validated' },
    { kind: 'a preValidate rejection', query: `query ${REJECTED} { hello }`, counter: 'preValidated' },
  ] as const;

  const cases = INVALID.flatMap((invalid) =>
    [true, false].map((development) => ({ ...invalid, mode: development ? 'development' : 'production', development }))
  );

  // @behaviour GQL-ROUTE-020
  test.each(cases)('$kind ($mode): the same errors whether answered from the error cache or not', async ({
    query,
    counter,
    development,
  }) => {
    const cached = await countedApp({}, development);
    await using _cached = cached.app;
    const uncached = await countedApp({ errorCache: 0 }, development);
    await using _uncached = uncached.app;

    const first = await post(cached.app, query);
    expect(first.status).toBe(400);
    expect((first.body as { errors?: unknown[] }).errors?.length).toBeGreaterThan(0);
    for (let i = 0; i < 2; i += 1) {
      expect(await post(cached.app, query)).toEqual(first);
      expect(await post(uncached.app, query)).toEqual(first);
    }
    expect(await post(uncached.app, query)).toEqual(first);

    // The cached app checked the document once; the app without an error cache, on every request.
    if (counter !== 'none') {
      expect({ cached: cached[counter](), uncached: uncached[counter]() }).toEqual({ cached: 1, uncached: 3 });
    }
  });

  // @behaviour GQL-ROUTE-020
  test('with errorCache: 1, an invalid document evicted by another is checked again and gets the same errors', async () => {
    const counted = await countedApp({ errorCache: 1 });
    await using _app = counted.app;
    const first = await post(counted.app, '{ firstUnknown }');
    const second = await post(counted.app, '{ secondUnknown }');
    expect(first.body).not.toEqual(second.body);
    expect(await post(counted.app, '{ firstUnknown }')).toEqual(first);
    expect(await post(counted.app, '{ secondUnknown }')).toEqual(second);
    expect(await post(counted.app, '{ secondUnknown }')).toEqual(second);
    expect(counted.validated()).toBe(4);
  });
});

describe('documentCacheMaxQueryBytes', () => {
  // @behaviour GQL-ROUTE-021
  test.each(ENGINES)('$engine: a query over 32768 bytes bypasses the document cache and still executes', async ({
    compiledExecution,
  }) => {
    const counted = await countedApp({ compiledExecution });
    await using _app = counted.app;
    const atLimit = padded('{ hello(name: "at") }', 32_768);
    const over = padded('{ hello(name: "over") }', 32_769);
    for (let i = 0; i < 3; i += 1) {
      expect(await post(counted.app, atLimit)).toEqual(hello('at'));
      expect(await post(counted.app, over)).toEqual(hello('over'));
    }
    // One validation for the cached query, one per request for the query over the limit.
    expect(counted.preValidated()).toBe(1 + 3);
  });

  // @behaviour GQL-ROUTE-021
  test('the limit is in UTF-8 bytes, not characters', async () => {
    const counted = await countedApp();
    await using _app = counted.app;
    // 11 000 characters of three bytes each, in a comment: under 32768 characters, over 32768 bytes.
    const multibyte = `{ hello(name: "euro") } # ${'€'.repeat(11_000)}`;
    // 20 000 one-byte characters: cached.
    const ascii = padded('{ hello(name: "ascii") }', 20_000);
    for (let i = 0; i < 2; i += 1) {
      expect(await post(counted.app, multibyte)).toEqual(hello('euro'));
      expect(await post(counted.app, ascii)).toEqual(hello('ascii'));
    }
    expect(counted.preValidated()).toBe(2 + 1);
  });

  // @behaviour GQL-ROUTE-021 GQL-ROUTE-020
  test('an invalid query over the limit bypasses the error cache and gets the same errors each time', async () => {
    const counted = await countedApp();
    await using _app = counted.app;
    const over = padded('{ unknownField }', 40_000);
    const first = await post(counted.app, over);
    expect(first.status).toBe(400);
    expect(await post(counted.app, over)).toEqual(first);
    expect(await post(counted.app, over)).toEqual(first);
    expect(counted.validated()).toBe(3);
  });

  // @behaviour GQL-ROUTE-021
  test.each([
    ['64', 64, { cached: 1, bypassed: 2 }],
    ['0 (nothing is cached)', 0, { cached: 2, bypassed: 2 }],
  ] as const)('a custom documentCacheMaxQueryBytes of %s', async (_label, documentCacheMaxQueryBytes, expected) => {
    const counted = await countedApp({ documentCacheMaxQueryBytes });
    await using _app = counted.app;
    const small = '{ hello(name: "small") }';
    const large = padded('{ hello(name: "large") }', 65);
    for (let i = 0; i < 2; i += 1) expect(await post(counted.app, small)).toEqual(hello('small'));
    const afterSmall = counted.preValidated();
    for (let i = 0; i < 2; i += 1) expect(await post(counted.app, large)).toEqual(hello('large'));
    expect({ cached: afterSmall, bypassed: counted.preValidated() - afterSmall }).toEqual(expected);
  });
});
