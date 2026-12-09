// GraphQL-over-HTTP transport of a `graphql()` endpoint, through a real server started by Vector
// (docs/graphql.md: Options Reference, `graphql-http` Compliance, Production Security Checklist).
// Execution runs on both engines: the default precompiled plan and graphql-js `execute()`
// (`compiledExecution: false`), which the docs promise behave the same over HTTP.
// The CI graphql@16 job runs this file too, so nothing here depends on graphql-js message wording
// that differs between graphql 16 and 17.
import { describe, expect, test } from 'bun:test';
import {
  type ASTVisitor,
  GraphQLEnumType,
  GraphQLError,
  GraphQLInt,
  GraphQLNonNull,
  GraphQLObjectType,
  GraphQLScalarType,
  GraphQLSchema,
  GraphQLString,
  type ValidationContext,
} from 'graphql';
import { z } from 'zod';
import { createGraphQLHandler, createSchema, graphql, query } from '../../../src/graphql/index';
import { APIError, route } from '../../../src/index';
import { servedBy, startApp, type TestApp } from '../../harness';
import { expectWireHeadLikeGet, wireHeader } from '../../helpers/wire';

const GQL = 'application/graphql-response+json';
const JSON_TYPE = 'application/json';
const GQL_CONTENT_TYPE = `${GQL}; charset=utf-8`;
const JSON_CONTENT_TYPE = `${JSON_TYPE}; charset=utf-8`;

const ENGINES = [
  { engine: 'compiled plan', compiledExecution: true },
  { engine: 'graphql-js execute()', compiledExecution: false },
] as const;

interface GraphQLBody {
  data?: Record<string, unknown> | null;
  errors?: {
    message: string;
    locations?: { line: number; column: number }[];
    path?: (string | number)[];
    extensions?: Record<string, unknown>;
  }[];
}

let ticks = 0;
const schema = new GraphQLSchema({
  query: new GraphQLObjectType({
    name: 'Query',
    fields: {
      hello: {
        type: new GraphQLNonNull(GraphQLString),
        args: { name: { type: GraphQLString } },
        resolve: (_root, args: { name?: string | null }) => `Hello, ${args.name ?? 'world'}!`,
      },
      fromRoot: {
        type: GraphQLString,
        resolve: (root: { greeting?: string } | undefined) => root?.greeting ?? null,
      },
    },
  }),
  mutation: new GraphQLObjectType({
    name: 'Mutation',
    fields: {
      add: {
        type: new GraphQLNonNull(GraphQLInt),
        args: { a: { type: new GraphQLNonNull(GraphQLInt) }, b: { type: new GraphQLNonNull(GraphQLInt) } },
        resolve: (_root, args: { a: number; b: number }) => args.a + args.b,
      },
    },
  }),
  subscription: new GraphQLObjectType({
    name: 'Subscription',
    fields: {
      ticks: {
        type: GraphQLInt,
        subscribe: async function* () {
          ticks += 1;
          yield { ticks };
        },
      },
    },
  }),
});

/** A schema whose `servedBy` field names the router that matched the request. */
const routerSchema = new GraphQLSchema({
  query: new GraphQLObjectType({
    name: 'Query',
    fields: {
      servedBy: {
        type: new GraphQLNonNull(GraphQLString),
        resolve: (_root, _args, context: { request: Request }) => servedBy(context.request),
      },
    },
  }),
});

function post(app: TestApp, body: unknown, headers: Record<string, string> = {}, path = '/graphql') {
  return app.fetch(path, {
    method: 'POST',
    headers: { 'content-type': JSON_TYPE, ...headers },
    body: typeof body === 'string' || body instanceof Uint8Array ? body : JSON.stringify(body),
  });
}

function get(app: TestApp, params: Record<string, string>, init: RequestInit = {}, path = '/graphql') {
  return app.fetch(`${path}?${new URLSearchParams(params)}`, init);
}

async function bodyOf(res: Response): Promise<GraphQLBody> {
  return (await res.json()) as GraphQLBody;
}

describe.each(ENGINES)('GraphQL over HTTP ($engine)', ({ compiledExecution }) => {
  const start = (options: Partial<Parameters<typeof graphql>[0]> = {}) =>
    startApp({ routes: [graphql({ schema, compiledExecution, ...options } as Parameters<typeof graphql>[0])] });

  // @behaviour GQL-HTTP-001
  test('a POST with a JSON body executes the operation and answers { data }', async () => {
    await using app = await start();

    const res = await post(app, {
      query: 'query Greet($name: String) { hello(name: $name) }',
      variables: { name: 'V' },
    });

    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toBe(JSON_CONTENT_TYPE);
    expect(res.headers.get('x-content-type-options')).toBe('nosniff');
    expect(await bodyOf(res)).toEqual({ data: { hello: 'Hello, V!' } });
  });

  // @behaviour GQL-HTTP-001
  test('a POST runs mutations, picks the named operation, and accepts null optional fields', async () => {
    await using app = await start();
    const document = 'query Q { hello } mutation M { add(a: 2, b: 3) }';

    const named = await post(app, { query: document, operationName: 'M', variables: null, extensions: null });
    expect(await bodyOf(named)).toEqual({ data: { add: 5 } });
    // The second request for the same document and name reuses what the first one prepared.
    const again = await post(app, { query: document, operationName: 'Q' });
    expect(await bodyOf(again)).toEqual({ data: { hello: 'Hello, world!' } });
    expect(await bodyOf(await post(app, { query: document, operationName: 'M' }))).toEqual({ data: { add: 5 } });
  });

  // @behaviour GQL-HTTP-001
  test('a document with several operations needs a known operationName', async () => {
    await using app = await start();
    const document = 'query Q { hello } query R { fromRoot }';

    const unnamed = await post(app, { query: document }, { accept: GQL });
    expect(unnamed.status).toBe(400);
    expect((await bodyOf(unnamed)).errors?.[0]?.message).toBe(
      'Must provide operation name if query contains multiple operations.'
    );

    const unknown = await post(app, { query: document, operationName: 'Nope' }, { accept: GQL });
    expect(unknown.status).toBe(400);
    expect((await bodyOf(unknown)).errors?.[0]?.message).toBe('Unknown operation named "Nope".');
  });

  // @behaviour GQL-HTTP-001
  test('a body that arrives in several chunks is read whole', async () => {
    await using app = await start();
    const json = JSON.stringify({ query: '{ hello(name: "chunked") }' });
    const encoder = new TextEncoder();
    const parts = [json.slice(0, 5), json.slice(5, 12), json.slice(12)];
    const body = new ReadableStream<Uint8Array>({
      async pull(controller) {
        // Yield to the event loop between chunks so each one is written on its own.
        await new Promise((resolve) => setImmediate(resolve));
        const next = parts.shift();
        if (next === undefined) controller.close();
        else controller.enqueue(encoder.encode(next));
      },
    });

    const res = await app.fetch('/graphql', {
      method: 'POST',
      headers: { 'content-type': JSON_TYPE },
      body,
      duplex: 'half',
    } as RequestInit);

    expect(await bodyOf(res)).toEqual({ data: { hello: 'Hello, chunked!' } });
  });

  // @behaviour GQL-HTTP-002 GQL-ROUTE-017
  test('a GET executes a read-only query from the URL, with variables and an operation name', async () => {
    await using app = await start();

    const plain = await get(app, { query: '{ hello }' });
    expect(plain.status).toBe(200);
    expect(plain.headers.get('vary')).toBe('Accept');
    expect(await bodyOf(plain)).toEqual({ data: { hello: 'Hello, world!' } });

    const withVariables = await get(app, {
      query: 'query A { fromRoot } query B($name: String) { hello(name: $name) }',
      operationName: 'B',
      variables: JSON.stringify({ name: 'GET' }),
      extensions: '{}',
    });
    expect(await bodyOf(withVariables)).toEqual({ data: { hello: 'Hello, GET!' } });
  });

  // On the wire, on Bun's native router (/graphql) and Vector's JS router (/graphql/): HEAD sent
  // `content-length: 0` where GET sent the body's length (VEC-143).
  // @behaviour GQL-ROUTE-017 GQL-HTTP-010
  test('a HEAD answers the GET status, headers and Content-Length with no body, errors included, on both routers', async () => {
    await using app = await startApp({
      routes: [
        graphql({ schema, compiledExecution }),
        graphql({ schema, compiledExecution, path: '/post-only', allowGet: false }),
      ],
    });
    const cases = [
      ['a result', '/graphql', '{ hello }', GQL, 200, GQL_CONTENT_TYPE],
      ['a result as application/json', '/graphql', '{ hello }', JSON_TYPE, 200, JSON_CONTENT_TYPE],
      ['an invalid document', '/graphql', '{ nope }', GQL, 400, GQL_CONTENT_TYPE],
      ['a mutation', '/graphql', 'mutation { add(a: 1, b: 2) }', GQL, 405, GQL_CONTENT_TYPE],
      ['an Accept it cannot answer', '/graphql', '{ hello }', 'text/plain', 406, JSON_CONTENT_TYPE],
      ['allowGet: false', '/post-only', '{ hello }', GQL, 405, JSON_CONTENT_TYPE],
    ] as const;
    for (const [what, path, query, accept, status, contentType] of cases) {
      for (const target of [path, `${path}/`]) {
        for (const encoding of ['identity', 'gzip']) {
          const url = `${app.url}${target}?${new URLSearchParams({ query })}`;
          const { get } = await expectWireHeadLikeGet(url, { accept, 'accept-encoding': encoding });
          expect({ what, target, status: get.status }).toEqual({ what, target, status });
          expect(wireHeader(get, 'content-type')).toBe(contentType);
          expect(get.body.length).toBeGreaterThan(0);
        }
      }
    }
  });

  // @behaviour GQL-HTTP-001 GQL-HTTP-002 MATCH-008
  test('POST and GET /graphql/ are served by the JS router, /graphql by the native one', async () => {
    await using app = await startApp({ routes: [graphql({ schema: routerSchema, compiledExecution })] });
    const document = { query: '{ servedBy }' };

    for (const [res, router] of [
      [await post(app, document, {}, '/graphql/'), 'js'],
      [await get(app, document, {}, '/graphql/'), 'js'],
      [await post(app, document), 'native'],
      [await get(app, document), 'native'],
    ] as const) {
      expect({ status: res.status, body: await bodyOf(res) }).toEqual({
        status: 200,
        body: { data: { servedBy: router } },
      });
    }
  });

  // @behaviour GQL-HTTP-003
  test('a mutation over GET (or HEAD) is rejected with 405 and Allow: POST', async () => {
    await using app = await start();
    const params = { query: 'mutation { add(a: 1, b: 2) }' };

    const res = await get(app, params);
    expect(res.status).toBe(405);
    expect(res.headers.get('allow')).toBe('POST');
    expect((await bodyOf(res)).errors?.[0]?.message).toBe('Can only perform a query operation from a GET request');

    const head = await app.fetch(`/graphql?${new URLSearchParams(params)}`, { method: 'HEAD' });
    expect(head.status).toBe(405);
    expect(head.headers.get('allow')).toBe('POST');
  });

  // @behaviour GQL-HTTP-008
  test('a subscription operation answers 400 over POST and GET', async () => {
    await using app = await start();

    const res = await post(app, { query: 'subscription { ticks }' });
    expect(res.status).toBe(400);
    expect((await bodyOf(res)).errors?.[0]?.message).toBe('Subscriptions are not supported over this transport');
    expect((await get(app, { query: 'subscription { ticks }' })).status).toBe(400);
    expect(ticks).toBe(0);
  });

  // @behaviour GQL-ROUTE-025
  test('rootValue is the parent of the root fields', async () => {
    await using app = await start({ rootValue: { greeting: 'from the root' } });

    expect(await bodyOf(await post(app, { query: '{ fromRoot }' }))).toEqual({ data: { fromRoot: 'from the root' } });
  });
});

describe('request validation', () => {
  const start = () => startApp({ routes: [graphql({ schema })] });

  // @behaviour GQL-HTTP-004
  test.each([
    ['text/plain', '{"query":"{ hello }"}'],
    ['application/graphql', '{ hello }'],
    ['application/x-www-form-urlencoded', 'query=%7B%20hello%20%7D'],
    ['application/json; charset=iso-8859-1', '{"query":"{ hello }"}'],
    ['application/json; charset', '{"query":"{ hello }"}'],
    ['application/jsonx', '{"query":"{ hello }"}'],
  ])('a POST with content-type %p is rejected with 415', async (contentType, body) => {
    await using app = await start();

    const res = await app.fetch('/graphql', { method: 'POST', headers: { 'content-type': contentType }, body });

    expect(res.status).toBe(415);
    expect((await bodyOf(res)).errors?.[0]?.message).toBe(
      'Unsupported Media Type: expected application/json with UTF-8 charset'
    );
  });

  // @behaviour GQL-HTTP-004
  test('a multipart/form-data upload is rejected with 415', async () => {
    await using app = await start();
    const form = new FormData();
    form.set('operations', JSON.stringify({ query: 'mutation { add(a: 1, b: 2) }' }));
    form.set('0', new Blob(['file contents']), 'upload.txt');

    const res = await app.fetch('/graphql', { method: 'POST', body: form });

    expect(res.status).toBe(415);
  });

  // @behaviour GQL-HTTP-004
  test('a compressed body is rejected with 415, an identity one is read', async () => {
    await using app = await start();
    const body = JSON.stringify({ query: '{ hello }' });

    const gzip = await post(app, Bun.gzipSync(body), { 'content-encoding': 'gzip' });
    expect(gzip.status).toBe(415);
    expect((await bodyOf(gzip)).errors?.[0]?.message).toBe('Unsupported Content-Encoding: gzip');

    const identity = await post(app, body, { 'content-encoding': 'identity' });
    expect(await bodyOf(identity)).toEqual({ data: { hello: 'Hello, world!' } });
  });

  // @behaviour GQL-HTTP-001
  test.each([
    'application/json; charset=utf-8',
    'Application/JSON; Charset="UTF-8"',
    'application/json; charset=utf8',
    'application/json;; profile=graphql',
  ])('content-type %p is accepted', async (contentType) => {
    await using app = await start();

    const res = await post(app, { query: '{ hello }' }, { 'content-type': contentType });

    expect(await bodyOf(res)).toEqual({ data: { hello: 'Hello, world!' } });
  });

  // @behaviour GQL-HTTP-006
  test('a body that is not valid UTF-8 is rejected with 400', async () => {
    await using app = await start();
    const bytes = new Uint8Array([...new TextEncoder().encode('{"query":"{ hello(name: \\"'), 0xc3, 0x28, 0x22, 0x29]);

    const res = await post(app, bytes);

    expect(res.status).toBe(400);
    expect((await bodyOf(res)).errors?.[0]?.message).toBe('Request body contains invalid UTF-8');
  });

  // The GraphQL-over-HTTP spec answers a request it cannot read with 400, whatever the Accept.
  test.each([
    ['no body', '', 'Request body is missing'],
    ['malformed JSON', '{"query":', 'Invalid JSON in request body'],
    ['a JSON array (no batching)', '[{"query":"{ hello }"}]', 'Body must be a JSON object (batching disabled)'],
    ['no query', '{"variables":{}}', 'Missing or invalid "query" parameter'],
    ['an empty query', '{"query":""}', 'Missing or invalid "query" parameter'],
    [
      'a numeric operationName',
      '{"query":"{ hello }","operationName":1}',
      'Invalid "operationName" parameter: must be a string or null',
    ],
    [
      'array variables',
      '{"query":"{ hello }","variables":[]}',
      'Invalid "variables" parameter: must be a JSON object or null',
    ],
    [
      'string extensions',
      '{"query":"{ hello }","extensions":"x"}',
      'Invalid "extensions" parameter: must be a JSON object or null',
    ],
  ])('a POST with %s answers 400', async (_label, body, message) => {
    await using app = await start();

    for (const accept of [JSON_TYPE, GQL]) {
      const res = await post(app, body, { accept });
      expect(res.status).toBe(400);
      expect(res.headers.get('content-type')).toBe(accept === GQL ? GQL_CONTENT_TYPE : JSON_CONTENT_TYPE);
      expect(await bodyOf(res)).toEqual({ errors: [{ message }] });
    }
  });

  test('a POST whose body stream ends without a byte answers 400', async () => {
    await using app = await start();
    // One empty chunk: the request is sent chunked, so the server sees a body with no bytes.
    const empty = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new Uint8Array(0));
        controller.close();
      },
    });

    const res = await app.fetch('/graphql', {
      method: 'POST',
      headers: { 'content-type': JSON_TYPE },
      body: empty,
      duplex: 'half',
    } as RequestInit);

    expect(res.status).toBe(400);
    expect(await bodyOf(res)).toEqual({ errors: [{ message: 'Request body is empty' }] });
  });

  // @behaviour GQL-HTTP-002
  test.each([
    ['no query string', '', 'Missing or invalid "query" parameter'],
    ['no query parameter', '?operationName=A', 'Missing or invalid "query" parameter'],
    [
      'malformed variables',
      `?${new URLSearchParams({ query: '{ hello }', variables: '{' })}`,
      'Invalid JSON in "variables" query parameter',
    ],
    [
      'malformed extensions',
      `?${new URLSearchParams({ query: '{ hello }', extensions: '{' })}`,
      'Invalid JSON in "extensions" query parameter',
    ],
    [
      'array variables',
      `?${new URLSearchParams({ query: '{ hello }', variables: '[1]' })}`,
      'Invalid "variables" parameter: must be a JSON object or null',
    ],
  ])('a GET with %s answers 400', async (_label, search, message) => {
    await using app = await start();

    const res = await app.fetch(`/graphql${search}`);

    expect(res.status).toBe(400);
    expect(res.headers.get('vary')).toBe('Accept');
    expect(await bodyOf(res)).toEqual({ errors: [{ message }] });
  });

  // Request errors from graphql-js (parse and validation) are GraphQL errors: 200 under
  // application/json, 400 under application/graphql-response+json (GraphQL-over-HTTP spec).
  test.each([
    ['a syntax error', '{ hello('],
    ['an unknown field', '{ nope }'],
  ])('%s is a GraphQL error: 200 for application/json, 400 for application/graphql-response+json', async (_label, query) => {
    await using app = await start();

    const asJson = await post(app, { query }, { accept: JSON_TYPE });
    expect(asJson.status).toBe(200);
    const jsonBody = await bodyOf(asJson);
    expect(jsonBody.data).toBeUndefined();
    expect(jsonBody.errors?.length).toBeGreaterThan(0);

    const asGql = await post(app, { query }, { accept: GQL });
    expect(asGql.status).toBe(400);
    expect(await bodyOf(asGql)).toEqual(jsonBody);
  });
});

describe('Accept negotiation', () => {
  // @behaviour GQL-HTTP-005
  test.each([
    [JSON_TYPE, JSON_CONTENT_TYPE],
    [GQL, GQL_CONTENT_TYPE],
    ['*/*', JSON_CONTENT_TYPE],
    ['', JSON_CONTENT_TYPE],
    [`${GQL}, ${JSON_TYPE}`, GQL_CONTENT_TYPE],
    [`${JSON_TYPE},,${GQL}`, GQL_CONTENT_TYPE],
    [`${JSON_TYPE}, ${GQL}`, GQL_CONTENT_TYPE],
    [`${GQL};q=0.5, ${JSON_TYPE};q=0.9`, JSON_CONTENT_TYPE],
    [`${JSON_TYPE};q=0.5, ${GQL};q=0.9`, GQL_CONTENT_TYPE],
    [`${GQL}; charset=utf-8`, GQL_CONTENT_TYPE],
    [`${GQL}; charset="UTF8"`, GQL_CONTENT_TYPE],
    ['application/*', JSON_CONTENT_TYPE],
    [`application/*;q=0.5, ${GQL}`, GQL_CONTENT_TYPE],
    [`*/*;q=0.1, ${JSON_TYPE};q=0`, GQL_CONTENT_TYPE],
    [`text/html, , ${JSON_TYPE}`, JSON_CONTENT_TYPE],
    [`${JSON_TYPE};;q=1`, JSON_CONTENT_TYPE],
    [`nonsense, /json, application/, ${GQL}`, GQL_CONTENT_TYPE],
    [`${GQL};level=1, ${JSON_TYPE}`, JSON_CONTENT_TYPE],
  ])('Accept %p answers %p', async (accept, contentType) => {
    await using app = await startApp({ routes: [graphql({ schema })] });

    const res = await post(app, { query: '{ hello }' }, { accept });

    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toBe(contentType);
    expect(await bodyOf(res)).toEqual({ data: { hello: 'Hello, world!' } });
  });

  // @behaviour GQL-HTTP-005
  test.each([
    'text/html',
    `${JSON_TYPE};q=0`,
    `${JSON_TYPE};q=0, ${GQL};q=0`,
    `${JSON_TYPE};q=2`,
    `${JSON_TYPE};q=0.0001`,
    `${JSON_TYPE}; charset=latin1`,
    `${JSON_TYPE};=x`,
    `${JSON_TYPE};flag`,
    'image/*',
  ])('Accept %p answers 406', async (accept) => {
    await using app = await startApp({ routes: [graphql({ schema })] });

    const post406 = await post(app, { query: '{ hello }' }, { accept });
    expect(post406.status).toBe(406);
    expect(post406.headers.get('content-type')).toBe(JSON_CONTENT_TYPE);
    expect(await bodyOf(post406)).toEqual({ errors: [{ message: 'Not Acceptable' }] });

    const get406 = await get(app, { query: '{ hello }' }, { headers: { accept } });
    expect(get406.status).toBe(406);
    expect(get406.headers.get('vary')).toBe('Accept');
  });
});

describe('GraphQL routes ignore defaults.route', () => {
  // @behaviour GQL-ROUTE-004
  test('rawRequest: false, rawResponse: false and validate: true defaults leave the transport alone', async () => {
    const codeFirst = createSchema({
      query: {
        echo: query({
          schema: { input: z.object({ text: z.string() }), output: z.string() },
          handler: ({ args }) => args.text,
        }),
      },
    });
    await using app = await startApp({
      routes: [graphql({ schema: codeFirst })],
      config: { defaults: { route: { rawRequest: false, rawResponse: false, validate: true } } },
    });

    const res = await post(app, { query: '{ echo(text: "raw") }' }, { accept: GQL });

    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toBe(GQL_CONTENT_TYPE);
    // The body was not consumed by Vector's parser, and the Response was not wrapped.
    expect(await bodyOf(res)).toEqual({ data: { echo: 'raw' } });
    // An invalid body still gets the transport's own 400, not a framework validation error.
    const bad = await post(app, '{"query":', { accept: GQL });
    expect(bad.status).toBe(400);
    expect(await bodyOf(bad)).toEqual({ errors: [{ message: 'Invalid JSON in request body' }] });
  });
});

describe('allowGet', () => {
  // @behaviour GQL-ROUTE-018
  test('allowGet: false answers GET and HEAD with 405 and Allow: POST; POST still works', async () => {
    await using app = await startApp({ routes: [graphql({ schema, allowGet: false })] });

    const getRes = await get(app, { query: '{ hello }' });
    expect(getRes.status).toBe(405);
    expect(getRes.headers.get('allow')).toBe('POST');
    expect(await bodyOf(getRes)).toEqual({ errors: [{ message: 'GET requests are not allowed' }] });

    const head = await app.fetch(`/graphql?${new URLSearchParams({ query: '{ hello }' })}`, { method: 'HEAD' });
    expect(head.status).toBe(405);
    expect(head.headers.get('allow')).toBe('POST');
    expect(await head.text()).toBe('');

    expect(await bodyOf(await post(app, { query: '{ hello }' }))).toEqual({ data: { hello: 'Hello, world!' } });
  });

  // @behaviour GQL-ROUTE-018
  test('allowGet: false omits the GET operation from /openapi.json, the default lists both', async () => {
    await using app = await startApp({
      routes: [graphql({ schema, allowGet: false }), graphql({ schema, path: '/open' })],
      config: { openapi: true },
    });

    const doc = (await (await app.fetch('/openapi.json')).json()) as { paths: Record<string, Record<string, unknown>> };

    expect(Object.keys(doc.paths['/graphql'] ?? {})).toEqual(['post']);
    expect(Object.keys(doc.paths['/open'] ?? {}).sort()).toEqual(['get', 'post']);
  });

  // createGraphQLHandler() can be mounted on any route (docs/graphql.md, "Lower-level handler"); it
  // only answers GET, HEAD and POST. Untagged: GQL-HANDLER-001 is a unit-layer behaviour.
  test('a handler mounted on a route for another method answers 405 with the methods it allows', async () => {
    const handler = createGraphQLHandler({ schema });
    const noGet = createGraphQLHandler({ schema, allowGet: false });
    const flags = { rawRequest: true, rawResponse: true, validate: false, expose: true } as const;
    await using app = await startApp({
      routes: [
        route({ method: 'PUT', path: '/gql', ...flags }, (ctx) => handler(ctx)),
        route({ method: 'DELETE', path: '/gql', ...flags }, (ctx) => noGet(ctx)),
      ],
    });

    const put = await app.fetch('/gql', { method: 'PUT', body: '{}' });
    expect(put.status).toBe(405);
    expect(put.headers.get('allow')).toBe('GET, POST');
    expect(await bodyOf(put)).toEqual({ errors: [{ message: 'Method PUT not allowed' }] });

    const del = await app.fetch('/gql', { method: 'DELETE' });
    expect(del.status).toBe(405);
    expect(del.headers.get('allow')).toBe('POST');
  });
});

describe('formatError, validationRules and preValidate', () => {
  // @behaviour GQL-ROUTE-022
  test('formatError receives each sanitized error and the request context, and its return value is sent', async () => {
    const seen: { message: string; hasStack: boolean; path: unknown; header: string | null }[] = [];
    const failing = new GraphQLSchema({
      query: new GraphQLObjectType({
        name: 'Query',
        fields: {
          boom: {
            type: GraphQLString,
            resolve: () => {
              throw new GraphQLError('kaboom', { extensions: { code: 'BOOM', stack: 'at secret.ts:1' } });
            },
          },
        },
      }),
    });
    await using app = await startApp({
      routes: [
        graphql({
          schema: failing,
          formatError: (error, ctx) => {
            seen.push({
              message: error.message,
              hasStack: 'stack' in (error.extensions ?? {}),
              path: error.path,
              header: ctx.request.headers.get('x-tenant'),
            });
            return {
              message: `formatted: ${error.message}`,
              extensions: { tenant: ctx.request.headers.get('x-tenant') },
            };
          },
        }),
      ],
    });

    const res = await post(app, { query: '{ boom }' }, { 'x-tenant': 'acme' });
    expect(await bodyOf(res)).toEqual({
      data: { boom: null },
      errors: [{ message: 'formatted: kaboom', extensions: { tenant: 'acme' } }],
    });
    expect(seen).toEqual([{ message: 'kaboom', hasStack: false, path: ['boom'], header: 'acme' }]);

    // Validation errors go through formatError too.
    const invalid = await post(app, { query: '{ nope }' });
    expect((await bodyOf(invalid)).errors?.[0]?.message).toStartWith('formatted: ');
  });

  // Not a documented promise: what a formatError that throws gets, wherever it runs.
  test('a formatError that throws answers 500 Internal server error', async () => {
    const failing = new GraphQLSchema({
      query: new GraphQLObjectType({
        name: 'Query',
        fields: {
          boom: {
            type: GraphQLString,
            resolve: () => {
              throw new Error('resolver failed');
            },
          },
          needsArg: { type: GraphQLString, args: { n: { type: new GraphQLNonNull(GraphQLInt) } }, resolve: () => 'x' },
        },
      }),
    });
    await using app = await startApp({
      routes: [
        graphql({
          schema: failing,
          context: (ctx) => {
            if (ctx.request.headers.get('x-fail-context') === '1') throw new Error('context failed');
            return {};
          },
          formatError: () => {
            throw new Error('formatter failed');
          },
        }),
      ],
    });
    const internal = { errors: [{ message: 'Internal server error' }] };

    // A resolver error, a validation error, a variable error (no data) and a context factory error.
    const requests = [
      post(app, { query: '{ boom }' }),
      post(app, { query: '{ nope }' }),
      post(app, { query: 'query($n: Int!) { needsArg(n: $n) }', variables: { n: 'x' } }),
      post(app, { query: '{ boom }' }, { 'x-fail-context': '1' }),
    ];
    for (const res of await Promise.all(requests)) {
      expect(res.status).toBe(500);
      expect(await bodyOf(res)).toEqual(internal);
    }
  });

  // Not a documented promise: a preValidate hook that throws gets 500, over GET and POST.
  test('a preValidate that throws answers 500 Internal server error', async () => {
    await using app = await startApp({
      routes: [
        graphql({
          schema,
          preValidate: () => {
            throw new Error('hook failed');
          },
        }),
      ],
    });

    const viaPost = await post(app, { query: '{ hello }' });
    const viaGet = await get(app, { query: '{ hello }' });
    for (const res of [viaPost, viaGet]) {
      expect(res.status).toBe(500);
      expect(await bodyOf(res)).toEqual({ errors: [{ message: 'Internal server error' }] });
    }
    expect(app.logs.some((entry) => entry.level === 'error' && entry.text.includes('hook failed'))).toBe(true);
  });

  // @behaviour GQL-ROUTE-023
  test('validationRules run after the built-in rules, and a failing custom rule rejects the request', async () => {
    let customRuns = 0;
    const noHello = (context: ValidationContext): ASTVisitor => ({
      Field(node) {
        if (node.name.value.startsWith('hel')) {
          context.reportError(new GraphQLError(`${node.name.value} is not allowed here`, { nodes: node }));
        }
      },
    });
    const counting = (): ASTVisitor => {
      customRuns += 1;
      return {};
    };
    await using app = await startApp({ routes: [graphql({ schema, validationRules: [counting, noHello] })] });

    const rejected = await post(app, { query: '{ hello }' }, { accept: GQL });
    expect(rejected.status).toBe(400);
    expect(await bodyOf(rejected)).toEqual({
      errors: [{ message: 'hello is not allowed here', locations: [{ line: 1, column: 3 }] }],
    });

    // On the same field, the built-in rule (unknown field) reports before the custom rule.
    const both = await bodyOf(await post(app, { query: '{ helo }' }));
    const messages = both.errors?.map((error) => error.message) ?? [];
    expect(messages).toHaveLength(2);
    expect(messages[0]).toContain('"helo"');
    expect(messages[0]).not.toBe('helo is not allowed here');
    expect(messages[1]).toBe('helo is not allowed here');

    expect(await bodyOf(await post(app, { query: '{ fromRoot }' }))).toEqual({ data: { fromRoot: null } });
    expect(customRuns).toBe(3);
  });

  // @behaviour GQL-ROUTE-024
  test('preValidate returning errors rejects execution with them; returning nothing lets it run', async () => {
    const calls: string[] = [];
    let resolved = 0;
    const counted = new GraphQLSchema({
      query: new GraphQLObjectType({
        name: 'Query',
        fields: {
          hello: { type: GraphQLString, resolve: () => `run ${++resolved}` },
          secret: { type: GraphQLString, resolve: () => 'leaked' },
        },
      }),
    });
    await using app = await startApp({
      routes: [
        graphql({
          schema: counted,
          preValidate: (document, hookSchema) => {
            const fieldNames = JSON.stringify(document).match(/"value":"(\w+)"/g) ?? [];
            calls.push(`${hookSchema === counted}:${fieldNames.join(',')}`);
            return fieldNames.some((name) => name.includes('secret'))
              ? [new GraphQLError('secret is blocked', { extensions: { code: 'BLOCKED' } })]
              : undefined;
          },
        }),
      ],
    });

    const blocked = await post(app, { query: '{ secret }' }, { accept: GQL });
    expect(blocked.status).toBe(400);
    expect(await bodyOf(blocked)).toEqual({
      errors: [{ message: 'secret is blocked', extensions: { code: 'BLOCKED' } }],
    });
    expect(await bodyOf(await post(app, { query: '{ hello }' }))).toEqual({ data: { hello: 'run 1' } });
    expect(calls).toEqual(['true:"value":"secret"', 'true:"value":"hello"']);
    expect(resolved).toBe(1);
  });
});

// Not documented promises: what a result that JSON.stringify cannot handle as-is gets.
describe.each(ENGINES)('results JSON cannot represent as-is ($engine)', ({ compiledExecution }) => {
  const Raw = new GraphQLScalarType({ name: 'Raw', serialize: (value) => value });
  const rawSchema = new GraphQLSchema({
    query: new GraphQLObjectType({
      name: 'Query',
      fields: {
        big: { type: Raw, resolve: () => 12345678901234567890n },
        unserializable: {
          type: Raw,
          resolve: () => ({
            toJSON() {
              throw new Error('toJSON failed');
            },
          }),
        },
      },
    }),
  });

  test('a BigInt is sent as a decimal string', async () => {
    await using app = await startApp({ routes: [graphql({ schema: rawSchema, compiledExecution })] });

    expect(await bodyOf(await post(app, { query: '{ big }' }))).toEqual({ data: { big: '12345678901234567890' } });
  });

  test.each([false, 60_000])('a value whose toJSON throws answers 500 (executionMs %p)', async (executionMs) => {
    await using app = await startApp({
      routes: [graphql({ schema: rawSchema, compiledExecution, limits: { executionMs } })],
    });

    const res = await post(app, { query: '{ unserializable }' });

    expect(res.status).toBe(500);
    expect(await bodyOf(res)).toEqual({ errors: [{ message: 'Internal server error' }] });
    expect(app.logs.some((entry) => entry.level === 'error' && entry.text.includes('toJSON failed'))).toBe(true);
  });
});

describe('a client that disconnects before execution starts', () => {
  // The async `context` factory is still running when the client goes away: execution never starts
  // and the response that `after` middleware sees is CLIENT_CLOSED.
  // @behaviour GQL-LIMIT-024
  test.each([
    { accept: GQL, executionMs: false, status: 499 },
    { accept: GQL, executionMs: 60_000, status: 499 },
    { accept: JSON_TYPE, executionMs: 60_000, status: 200 },
  ] as const)('$accept, executionMs $executionMs: no resolver runs and the response is $status CLIENT_CLOSED', async ({
    accept,
    executionMs,
    status,
  }) => {
    let contextStarted!: () => void;
    const started = new Promise<void>((resolve) => {
      contextStarted = resolve;
    });
    let resolverRuns = 0;
    const seen = Promise.withResolvers<{ status: number; body: GraphQLBody }>();
    const counted = new GraphQLSchema({
      query: new GraphQLObjectType({
        name: 'Query',
        fields: { hello: { type: GraphQLString, resolve: () => `run ${++resolverRuns}` } },
      }),
    });
    await using app = await startApp({
      routes: [
        graphql({
          schema: counted,
          limits: { executionMs },
          // Waits until the request's own signal reports the disconnect.
          context: (ctx) =>
            new Promise<Record<string, never>>((resolve) => {
              contextStarted();
              ctx.request.signal.addEventListener('abort', () => resolve({}), { once: true });
            }),
        }),
      ],
      config: {
        after: [
          async (response) => {
            seen.resolve({ status: response.status, body: (await response.clone().json()) as GraphQLBody });
            return response;
          },
        ],
      },
    });
    const client = new AbortController();

    app
      .fetch('/graphql', {
        method: 'POST',
        headers: { 'content-type': JSON_TYPE, accept },
        body: JSON.stringify({ query: '{ hello }' }),
        signal: client.signal,
      })
      .catch(() => undefined);
    await started;
    client.abort();
    const response = await seen.promise;

    expect(response.status).toBe(status);
    expect(response.body.errors?.map((error) => error.extensions?.code)).toEqual(['CLIENT_CLOSED']);
    expect(resolverRuns).toBe(0);
  });
});

// GQL-HTTP-009: the CI graphql@16 job runs this file under graphql@16.12.0, and the main suite under
// the locked graphql 17, so these exact `data` and `extensions.code` values hold on both majors.
describe.each(ENGINES)('the same requests give the same data and error codes on graphql 16 and 17 ($engine)', ({
  compiledExecution,
}) => {
  const Node: GraphQLObjectType = new GraphQLObjectType({
    name: 'Node',
    fields: () => ({ id: { type: GraphQLString, resolve: () => 'n' }, child: { type: Node, resolve: () => ({}) } }),
  });
  const Color = new GraphQLEnumType({ name: 'Color', values: { RED: {}, GREEN: {} } });
  const paritySchema = new GraphQLSchema({
    query: new GraphQLObjectType({
      name: 'Query',
      fields: {
        hello: { type: GraphQLString, resolve: () => 'Hello, world!' },
        nested: { type: Node, resolve: () => ({}) },
        notFound: {
          type: GraphQLString,
          resolve: () => {
            throw APIError.notFound('no such post');
          },
        },
        broken: {
          type: GraphQLString,
          resolve: () => {
            throw new Error('db password is hunter2');
          },
        },
        wrapper: {
          type: new GraphQLObjectType({
            name: 'Wrapper',
            fields: {
              ok: { type: GraphQLString, resolve: () => 'ok' },
              mustExist: {
                type: new GraphQLNonNull(GraphQLString),
                resolve: () => {
                  throw new Error('missing');
                },
              },
            },
          }),
          resolve: () => ({}),
        },
        badOutput: { type: GraphQLString, resolve: () => ({ passwordHash: 'secret' }) },
        paint: {
          type: GraphQLString,
          args: { color: { type: new GraphQLNonNull(Color) } },
          resolve: (_root, args: { color: string }) => args.color,
        },
      },
    }),
  });

  const CASES: readonly { request: Record<string, unknown>; data: unknown; codes: (string | null)[] }[] = [
    { request: { query: '{ hello }' }, data: { hello: 'Hello, world!' }, codes: [] },
    {
      request: { query: '{ wrapper { ok mustExist } hello }' },
      data: { wrapper: null, hello: 'Hello, world!' },
      codes: ['INTERNAL_SERVER_ERROR'],
    },
    { request: { query: '{ notFound }' }, data: { notFound: null }, codes: ['NOT_FOUND'] },
    { request: { query: '{ broken }' }, data: { broken: null }, codes: ['INTERNAL_SERVER_ERROR'] },
    { request: { query: '{ badOutput }' }, data: { badOutput: null }, codes: ['INTERNAL_SERVER_ERROR'] },
    {
      request: { query: '{ nested { child { child { child { id } } } } }' },
      data: undefined,
      codes: ['DEPTH_LIMIT_EXCEEDED'],
    },
    { request: { query: `{ ${'hello '.repeat(40)}}` }, data: undefined, codes: ['TOKEN_LIMIT_EXCEEDED'] },
    { request: { query: '{ __schema { queryType { name } } }' }, data: undefined, codes: ['INTROSPECTION_DISABLED'] },
    {
      request: { query: 'query($c: Color!) { paint(color: $c) }', variables: { c: 'BLUE' } },
      data: undefined,
      codes: [null],
    },
    { request: { query: '{ nope }' }, data: undefined, codes: [null] },
    { request: { query: '{ hello' }, data: undefined, codes: [null] },
  ];

  // @behaviour GQL-HTTP-009
  test('fixed requests answer fixed data and extensions.code values', async () => {
    await using app = await startApp({
      routes: [graphql({ schema: paritySchema, compiledExecution, limits: { depth: 3, tokens: 30 } })],
      config: { development: false },
    });

    for (const { request, data, codes } of CASES) {
      const body = await bodyOf(await post(app, request));
      expect(body.data, String(request.query)).toEqual(data as Record<string, unknown> | undefined);
      expect(body.errors?.map((error) => error.extensions?.code ?? null) ?? [], String(request.query)).toEqual(codes);
    }
  });
});
