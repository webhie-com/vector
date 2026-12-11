import { describe, expect, it, spyOn } from 'bun:test';
import type { ValidationRule } from 'graphql';
import { auditServer } from 'graphql-http';
import { createGraphQLHandler, defineLoaders, requireGraphqlPeer } from '../../../src/graphql';
import { negotiateAcceptMediaType } from '../../../src/graphql/handler';

const gql = requireGraphqlPeer();
const {
  GraphQLError,
  GraphQLID,
  GraphQLInt,
  GraphQLObjectType,
  GraphQLScalarType,
  GraphQLSchema,
  GraphQLString,
  GraphQLNonNull,
} = gql;

interface HandlerTestContext {
  extra?: string;
  authUser?: { id: string };
  loaders?: { userById: { load: (id: string) => Promise<string | null> } };
}

function buildTestSchema() {
  const BigIntScalar = new GraphQLScalarType({
    name: 'BigInt',
    serialize: (val) => val,
  });

  return new GraphQLSchema({
    query: new GraphQLObjectType<unknown, HandlerTestContext>({
      name: 'Query',
      fields: {
        hello: {
          type: GraphQLString,
          args: { name: { type: GraphQLString } },
          resolve: (_p, args) => `Hello, ${(args.name as string | undefined) ?? 'world'}!`,
        },
        echoRoot: {
          type: GraphQLString,
          resolve: (root) => String((root as { greeting?: string } | undefined)?.greeting ?? ''),
        },
        ctxValue: {
          type: GraphQLString,
          resolve: (_p, _a, ctx) => `${ctx.extra ?? 'none'}:${ctx.authUser?.id ?? 'anon'}`,
        },
        userById: {
          type: GraphQLString,
          args: { id: { type: new GraphQLNonNull(GraphQLID) } },
          resolve: async (_p, args, ctx) => ctx.loaders?.userById.load(String(args.id)) ?? null,
        },
        slow: {
          type: GraphQLString,
          args: { ms: { type: GraphQLInt } },
          resolve: async (_p, args) => {
            await Bun.sleep(Number(args.ms ?? 80));
            return 'finished';
          },
        },
        big: {
          type: BigIntScalar,
          resolve: () => BigInt('9007199254740993123'),
        },
        fail: {
          type: GraphQLString,
          resolve: () => {
            throw new Error('resolver failed');
          },
        },
      },
    }),
    mutation: new GraphQLObjectType({
      name: 'Mutation',
      fields: {
        setGreeting: {
          type: GraphQLString,
          args: { value: { type: new GraphQLNonNull(GraphQLString) } },
          resolve: (_p, args) => `set:${String(args.value)}`,
        },
      },
    }),
    subscription: new GraphQLObjectType({
      name: 'Subscription',
      fields: {
        events: {
          type: GraphQLString,
          resolve: () => 'event',
        },
      },
    }),
  });
}

describe('createGraphQLHandler', () => {
  it('passes 61/61 graphql-http serverAudits with 0 warnings and 0 errors', async () => {
    const schema = buildTestSchema();
    const handler = createGraphQLHandler({ schema, introspection: true });

    const fetchFn = (input: unknown, init?: RequestInit): Promise<Response> => {
      const req = input instanceof Request ? input : new Request(String(input), init);
      return Promise.resolve(handler({ request: req }));
    };

    const results = await auditServer({
      url: 'http://localhost/graphql',
      fetchFn: fetchFn as typeof fetch,
    });

    const okCount = results.filter((r) => r.status === 'ok').length;
    const warnResults = results.filter((r) => r.status === 'warn');
    const errorResults = results.filter((r) => r.status === 'error');

    expect(results.length).toBe(61);
    expect(warnResults).toEqual([]);
    expect(errorResults).toEqual([]);
    expect(okCount).toBe(61);
  });

  it('negotiates RFC 9110 Accept headers across fast paths, q-values, wildcards, and q=0 exclusions', () => {
    expect(negotiateAcceptMediaType(null)).toBe('application/json');
    expect(negotiateAcceptMediaType('')).toBe('application/json');
    expect(negotiateAcceptMediaType('   ')).toBe('application/json');
    expect(negotiateAcceptMediaType('\t ')).toBe('application/json');
    expect(negotiateAcceptMediaType('*/*')).toBe('application/json');
    expect(negotiateAcceptMediaType('application/*')).toBe('application/json');
    expect(negotiateAcceptMediaType('application/json')).toBe('application/json');
    expect(negotiateAcceptMediaType('application/graphql-response+json')).toBe('application/graphql-response+json');
    expect(negotiateAcceptMediaType('application/graphql-response+json, application/json')).toBe(
      'application/graphql-response+json'
    );
    expect(negotiateAcceptMediaType('application/json, application/graphql-response+json')).toBe(
      'application/graphql-response+json'
    );
    expect(negotiateAcceptMediaType('application/graphql-response+json; charset=utf-8')).toBe(
      'application/graphql-response+json'
    );
    expect(negotiateAcceptMediaType('application/graphql-response+json;q=0.5, application/json;q=0.9')).toBe(
      'application/json'
    );
    expect(negotiateAcceptMediaType('application/graphql-response+json;q=0.9, application/json;q=0.5')).toBe(
      'application/graphql-response+json'
    );
    expect(negotiateAcceptMediaType('application/graphql-response+json;q=0, */*')).toBe('application/json');
    expect(negotiateAcceptMediaType('application/json;q=0, */*')).toBe('application/graphql-response+json');
    expect(negotiateAcceptMediaType('application/json;q=0, application/graphql-response+json;q=0, */*')).toBeNull();
    expect(negotiateAcceptMediaType('text/html')).toBeNull();
    expect(negotiateAcceptMediaType('text/html, application/xml;q=0.9')).toBeNull();
    expect(negotiateAcceptMediaType('*/*;q=0')).toBeNull();
    expect(negotiateAcceptMediaType('application/json;q=invalid')).toBeNull();
    expect(negotiateAcceptMediaType('application/json;charset=utf-16')).toBeNull();
  });

  it('enforces HTTP method rules, allowGet: false, and 406 Not Acceptable', async () => {
    const schema = buildTestSchema();
    const handler = createGraphQLHandler({ schema });

    const putRes = await handler({ request: new Request('http://localhost/graphql', { method: 'PUT' }) });
    expect(putRes.status).toBe(405);
    expect(putRes.headers.get('allow')).toBe('GET, POST');
    expect(putRes.headers.get('x-content-type-options')).toBe('nosniff');

    const postOnlyHandler = createGraphQLHandler({ schema, allowGet: false });
    const getRejected = await postOnlyHandler({
      request: new Request('http://localhost/graphql?query=%7Bhello%7D', { method: 'GET' }),
    });
    expect(getRejected.status).toBe(405);
    expect(getRejected.headers.get('allow')).toBe('POST');
    expect(getRejected.headers.get('vary')).toBe('Accept');

    const headRejected = await postOnlyHandler({
      request: new Request('http://localhost/graphql?query=%7Bhello%7D', { method: 'HEAD' }),
    });
    expect(headRejected.status).toBe(405);
    expect(headRejected.headers.get('allow')).toBe('POST');

    const deletePostOnly = await postOnlyHandler({
      request: new Request('http://localhost/graphql', { method: 'DELETE' }),
    });
    expect(deletePostOnly.status).toBe(405);
    expect(deletePostOnly.headers.get('allow')).toBe('POST');

    const notAcceptable = await handler({
      request: new Request('http://localhost/graphql', {
        method: 'POST',
        headers: { accept: 'text/html', 'content-type': 'application/json' },
        body: JSON.stringify({ query: '{ hello }' }),
      }),
    });
    expect(notAcceptable.status).toBe(406);
    expect(notAcceptable.headers.get('x-content-type-options')).toBe('nosniff');
  });

  it('enforces POST Content-Encoding, Content-Type/charset, bodyBytes streaming limit, UTF-8, JSON, and batching rejection', async () => {
    const schema = buildTestSchema();
    const handler = createGraphQLHandler({ schema, limits: { bodyBytes: 64 } });

    // Non-identity Content-Encoding -> 415
    const gzipRes = await handler({
      request: new Request('http://localhost/graphql', {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'content-encoding': 'gzip' },
        body: JSON.stringify({ query: '{ hello }' }),
      }),
    });
    expect(gzipRes.status).toBe(415);

    // identity Content-Encoding -> 200
    const identityRes = await handler({
      request: new Request('http://localhost/graphql', {
        method: 'POST',
        headers: { 'content-type': 'application/json; charset="UTF-8"', 'content-encoding': 'identity' },
        body: JSON.stringify({ query: '{ hello }' }),
      }),
    });
    expect(identityRes.status).toBe(200);
    expect(await identityRes.json()).toEqual({ data: { hello: 'Hello, world!' } });

    // Wrong Content-Type / charset -> 415
    for (const ct of [
      'text/plain',
      'multipart/form-data; boundary=abc',
      'application/json; charset=utf-16',
      'application/json; broken',
    ]) {
      const res = await handler({
        request: new Request('http://localhost/graphql', {
          method: 'POST',
          headers: { 'content-type': ct },
          body: JSON.stringify({ query: '{ hello }' }),
        }),
      });
      expect(res.status).toBe(415);
    }

    // Content-Length > limit -> 413
    const clTooBig = await handler({
      request: new Request('http://localhost/graphql', {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'content-length': '999' },
        body: JSON.stringify({ query: '{ hello }' }),
      }),
    });
    expect(clTooBig.status).toBe(413);

    // Content-Length: 0 with empty body -> 400
    const clZero = await handler({
      request: new Request('http://localhost/graphql', {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'content-length': '0' },
        body: '',
      }),
    });
    expect(clZero.status).toBe(400);

    // Content-Length > 0 with missing body -> 400
    const clMissingBody = await handler({
      request: new Request('http://localhost/graphql', {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'content-length': '16' },
      }),
    });
    expect(clMissingBody.status).toBe(400);

    // Spoofed/stale Content-Length <= limit on an unbounded ReadableStream -> 413 after 1 pull & cancels stream
    let spoofedPullCount = 0;
    let spoofedCancelled = false;
    const spoofedInfiniteStream = new ReadableStream<Uint8Array>({
      pull(controller) {
        spoofedPullCount += 1;
        controller.enqueue(new TextEncoder().encode('x'.repeat(100)));
      },
      cancel() {
        spoofedCancelled = true;
      },
    });
    const clSpoofedStream = await handler({
      request: new Request('http://localhost/graphql', {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'content-length': '10' },
        body: spoofedInfiniteStream,
      }),
    });
    expect(clSpoofedStream.status).toBe(413);
    expect(spoofedPullCount).toBeLessThanOrEqual(1);
    expect(spoofedCancelled).toBe(true);

    // Valid Content-Length <= limit -> 200 via incremental streaming reader
    const validPayload = JSON.stringify({ query: '{ hello }' });
    const clValid = await handler({
      request: new Request('http://localhost/graphql', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'content-length': String(Buffer.byteLength(validPayload, 'utf8')),
        },
        body: validPayload,
      }),
    });
    expect(clValid.status).toBe(200);
    expect(await clValid.json()).toEqual({ data: { hello: 'Hello, world!' } });

    // Streaming body exceeding limit without Content-Length -> 413 & cancels stream
    let cancelled = false;
    const hugeStream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode('{"query":"{ '));
        controller.enqueue(new TextEncoder().encode('a'.repeat(100)));
        controller.enqueue(new TextEncoder().encode(' }"}'));
        controller.close();
      },
      cancel() {
        cancelled = true;
      },
    });
    const streamTooBig = await handler({
      request: new Request('http://localhost/graphql', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: hugeStream,
      }),
    });
    expect(streamTooBig.status).toBe(413);
    expect(cancelled).toBe(true);

    // Multi-chunk valid streaming body -> 200
    const multiChunk = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode('{"query":'));
        controller.enqueue(new TextEncoder().encode('"{ hello }"}'));
        controller.close();
      },
    });
    const multiRes = await handler({
      request: new Request('http://localhost/graphql', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: multiChunk,
      }),
    });
    expect(multiRes.status).toBe(200);
    expect(await multiRes.json()).toEqual({ data: { hello: 'Hello, world!' } });

    // Invalid UTF-8 -> 400
    const invalidUtf8 = await handler({
      request: new Request('http://localhost/graphql', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: new Uint8Array([0xff, 0xfe, 0xfd]),
      }),
    });
    expect(invalidUtf8.status).toBe(400);

    // Empty body -> 400
    const emptyRes = await handler({
      request: new Request('http://localhost/graphql', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: '',
      }),
    });
    expect(emptyRes.status).toBe(400);

    // Batching JSON array -> 400 with clear message
    const batchRes = await handler({
      request: new Request('http://localhost/graphql', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify([{ query: '{ hello }' }]),
      }),
    });
    expect(batchRes.status).toBe(400);
    const batchBody = (await batchRes.json()) as { errors: Array<{ message: string }> };
    expect(batchBody.errors[0]?.message).toContain('batching disabled');
  });

  it('handles GET/HEAD queries, Vary: Accept, byte limits, operation selection before GET 405, and sync zero-hop fast path', async () => {
    const schema = buildTestSchema();
    const handler = createGraphQLHandler({ schema, limits: { bodyBytes: 256 } });

    // Sync zero-hop fast path: GET with sync resolver returns Response directly (not a Promise)!
    const syncUrl = new URL('http://localhost/graphql');
    syncUrl.searchParams.set('query', 'query constructor($n: String) { hello(name: $n) }');
    syncUrl.searchParams.set('operationName', 'constructor');
    syncUrl.searchParams.set('variables', JSON.stringify({ n: 'Vector' }));
    syncUrl.searchParams.set('extensions', JSON.stringify({ trace: true }));

    const maybeSyncRes = handler({
      request: new Request(syncUrl.toString(), {
        method: 'GET',
        headers: { accept: 'application/graphql-response+json' },
      }),
    });
    expect(maybeSyncRes).toBeInstanceOf(Response);
    const getRes = await maybeSyncRes;
    expect(getRes.status).toBe(200);
    expect(getRes.headers.get('content-type')).toBe('application/graphql-response+json; charset=utf-8');
    expect(getRes.headers.get('x-content-type-options')).toBe('nosniff');
    expect(getRes.headers.get('vary')).toBe('Accept');
    expect(await getRes.json()).toEqual({ data: { hello: 'Hello, Vector!' } });

    // HEAD mirrors GET status + headers (Bun's server leaves the body off the wire)
    const headRes = await handler({
      request: new Request(syncUrl.toString(), {
        method: 'HEAD',
        headers: { accept: 'application/graphql-response+json' },
      }),
    });
    expect(headRes.status).toBe(200);
    expect(headRes.headers.get('content-type')).toBe('application/graphql-response+json; charset=utf-8');
    expect(headRes.headers.get('vary')).toBe('Accept');
    expect(headRes.headers.get('x-content-type-options')).toBe('nosniff');

    // GET invalid JSON variables / extensions -> 400
    const badVarUrl = new URL('http://localhost/graphql');
    badVarUrl.searchParams.set('query', '{ hello }');
    badVarUrl.searchParams.set('variables', '{bad');
    const badVarRes = await handler({ request: new Request(badVarUrl.toString()) });
    expect(badVarRes.status).toBe(400);
    expect(badVarRes.headers.get('vary')).toBe('Accept');

    const badExtUrl = new URL('http://localhost/graphql');
    badExtUrl.searchParams.set('query', '{ hello }');
    badExtUrl.searchParams.set('extensions', '{bad');
    const badExtRes = await handler({ request: new Request(badExtUrl.toString()) });
    expect(badExtRes.status).toBe(400);

    // GET missing query -> 400
    const noQueryRes = await handler({ request: new Request('http://localhost/graphql') });
    expect(noQueryRes.status).toBe(400);

    // GET at exact bodyBytes boundary succeeds; one byte over returns 413
    const exactBase = 'query=%7Bhello%7D';
    const exactAtLimitRes = await handler({
      request: new Request(`http://localhost/graphql?${exactBase}${'+'.repeat(256 - exactBase.length)}`),
    });
    expect(exactAtLimitRes.status).toBe(200);
    const oneByteOverRes = await handler({
      request: new Request(`http://localhost/graphql?${exactBase}${'+'.repeat(257 - exactBase.length)}`),
    });
    expect(oneByteOverRes.status).toBe(413);

    // GET exceeding bodyBytes across query + variables + extensions -> 413
    const hugeGetUrl = new URL('http://localhost/graphql');
    hugeGetUrl.searchParams.set('query', '{ hello }');
    hugeGetUrl.searchParams.set('variables', JSON.stringify({ pad: 'x'.repeat(260) }));
    const hugeGetRes = await handler({ request: new Request(hugeGetUrl.toString()) });
    expect(hugeGetRes.status).toBe(413);
    expect(hugeGetRes.headers.get('vary')).toBe('Accept');

    // GET exceeding bodyBytes via operationName -> 413
    const hugeOpNameUrl = new URL('http://localhost/graphql');
    hugeOpNameUrl.searchParams.set('query', '{ hello }');
    hugeOpNameUrl.searchParams.set('operationName', 'O'.repeat(260));
    const hugeOpNameRes = await handler({ request: new Request(hugeOpNameUrl.toString()) });
    expect(hugeOpNameRes.status).toBe(413);
    expect(hugeOpNameRes.headers.get('vary')).toBe('Accept');

    // GET exceeding bodyBytes via extra unrelated query param (?query={hello}&pad=...) -> 413
    const extraPadRes = await handler({
      request: new Request(`http://localhost/graphql?query=%7Bhello%7D&pad=${'x'.repeat(260)}`),
    });
    expect(extraPadRes.status).toBe(413);
    expect(extraPadRes.headers.get('vary')).toBe('Accept');

    // GET exceeding bodyBytes via duplicate query param (?query=...&query=...) -> 413
    const dupQueryRes = await handler({
      request: new Request(`http://localhost/graphql?query=%7Bhello%7D&query=${'x'.repeat(260)}`),
    });
    expect(dupQueryRes.status).toBe(413);
    expect(dupQueryRes.headers.get('vary')).toBe('Accept');

    // Operation selection happens BEFORE GET mutation 405!
    const multiDoc = 'query Q { hello } mutation M { setGreeting(value: "hi") }';
    const ambiguousUrl = new URL('http://localhost/graphql');
    ambiguousUrl.searchParams.set('query', multiDoc);
    const ambiguousRes = await handler({
      request: new Request(ambiguousUrl.toString(), {
        headers: { accept: 'application/graphql-response+json' },
      }),
    });
    expect(ambiguousRes.status).toBe(400);
    const ambiguousBody = (await ambiguousRes.json()) as { errors: Array<{ message: string }> };
    expect(ambiguousBody.errors[0]?.message).toContain('Must provide operation name');

    const unknownOpUrl = new URL('http://localhost/graphql');
    unknownOpUrl.searchParams.set('query', multiDoc);
    unknownOpUrl.searchParams.set('operationName', 'DoesNotExist');
    const unknownOpRes = await handler({
      request: new Request(unknownOpUrl.toString(), {
        headers: { accept: 'application/json' },
      }),
    });
    expect(unknownOpRes.status).toBe(200);
    const unknownOpBody = (await unknownOpRes.json()) as { errors: Array<{ message: string }> };
    expect(unknownOpBody.errors[0]?.message).toContain('Unknown operation named "DoesNotExist"');

    // Selecting mutation on GET -> 405 Allow: POST
    const mutGetUrl = new URL('http://localhost/graphql');
    mutGetUrl.searchParams.set('query', multiDoc);
    mutGetUrl.searchParams.set('operationName', 'M');
    const mutGetRes = await handler({ request: new Request(mutGetUrl.toString()) });
    expect(mutGetRes.status).toBe(405);
    expect(mutGetRes.headers.get('allow')).toBe('POST');
    expect(mutGetRes.headers.get('vary')).toBe('Accept');

    // Selecting query on GET -> 200
    const queryGetUrl = new URL('http://localhost/graphql');
    queryGetUrl.searchParams.set('query', multiDoc);
    queryGetUrl.searchParams.set('operationName', 'Q');
    const queryGetRes = await handler({ request: new Request(queryGetUrl.toString()) });
    expect(queryGetRes.status).toBe(200);
    expect(await queryGetRes.json()).toEqual({ data: { hello: 'Hello, world!' } });

    // Subscription -> 400
    const subRes = await handler({
      request: new Request('http://localhost/graphql', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ query: 'subscription { events }' }),
      }),
    });
    expect(subRes.status).toBe(400);
    const subBody = (await subRes.json()) as { errors: Array<{ message: string }> };
    expect(subBody.errors[0]?.message).toBe('Subscriptions are not supported over this transport');

    // Fragment-only document (0 operations)
    const noOpHandler = createGraphQLHandler({ schema, validationRules: [] });
    const fragOnlyRes = await noOpHandler({
      request: new Request('http://localhost/graphql', {
        method: 'POST',
        headers: { 'content-type': 'application/json', accept: 'application/graphql-response+json' },
        body: JSON.stringify({ query: 'fragment F on Query { hello }' }),
      }),
    });
    expect(fragOnlyRes.status).toBe(400);
  });

  it('isolates validCache and errorCache, enforces maxCacheQueryBytes and maxTokens', async () => {
    const schema = buildTestSchema();
    let parseCount = 0;
    const instrumentedPeer = {
      ...gql,
      parse: (...args: Parameters<typeof gql.parse>) => {
        parseCount += 1;
        return gql.parse(...args);
      },
    };

    const handler = createGraphQLHandler({
      schema,
      graphql: instrumentedPeer,
      documentCache: 2,
      errorCache: 2,
      documentCacheMaxQueryBytes: 40,
      limits: { tokens: 12 },
    });

    const post = (query: string) =>
      handler({
        request: new Request('http://localhost/graphql', {
          method: 'POST',
          headers: { 'content-type': 'application/json', accept: 'application/graphql-response+json' },
          body: JSON.stringify({ query }),
        }),
      });

    // 1. Valid query cached -> parse called once
    expect((await post('{ hello }')).status).toBe(200);
    expect((await post('{ hello }')).status).toBe(200);
    expect(parseCount).toBe(1);

    // 2. Spamming many invalid queries into errorCache MUST NOT evict '{ hello }' from validCache!
    for (let i = 0; i < 6; i += 1) {
      const badRes = await post(`{ badField${i} }`);
      expect(badRes.status).toBe(400);
    }
    const parsesAfterSpam = parseCount;
    // Repeat cached error -> no additional parse
    expect((await post('{ badField5 }')).status).toBe(400);
    expect(parseCount).toBe(parsesAfterSpam);

    // Valid query '{ hello }' is STILL cached!
    expect((await post('{ hello }')).status).toBe(200);
    expect(parseCount).toBe(parsesAfterSpam);

    // 3. Query larger than documentCacheMaxQueryBytes bypasses cache
    const largeQuery = `{ ${' '.repeat(35)} hello }`;
    expect((await post(largeQuery)).status).toBe(200);
    const afterFirstLarge = parseCount;
    expect((await post(largeQuery)).status).toBe(200);
    expect(parseCount).toBe(afterFirstLarge + 1);

    // 4. Token limit exceeded -> parse error (400 under graphql-response+json)
    const tooManyTokens = '{ a: hello b: hello c: hello d: hello e: hello }';
    const tokRes = await post(tooManyTokens);
    expect(tokRes.status).toBe(400);
    const tokBody = (await tokRes.json()) as { errors: Array<{ message: string; extensions?: { code?: string } }> };
    expect(tokBody.errors[0]?.message).toMatch(/more tha[nt] 12 tokens/);
    expect(tokBody.errors[0]?.extensions?.code).toBe('TOKEN_LIMIT_EXCEEDED');
  });

  it('supports context, loaders batching/isolation, rootValue, validationRules, preValidate, formatError, BigInt, compiledExecution: false, and timeouts', async () => {
    const schema = buildTestSchema();
    const batches: string[][] = [];
    const loaders = defineLoaders({
      userById: async (keys: readonly string[]) => {
        batches.push([...keys]);
        return keys.map((id) => `User#${id}`);
      },
    });

    const forbidFailField: ValidationRule = (validationContext) => ({
      Field(node) {
        if (node.name.value === 'forbiddenCustomRuleTarget') {
          validationContext.reportError(new GraphQLError('Blocked by custom rule'));
        }
      },
    });

    const handler = createGraphQLHandler({
      schema,
      rootValue: { greeting: 'root-hi' },
      loaders,
      context: async (ctx) => ({
        extra: ctx.request.headers.get('x-extra') ?? 'default-extra',
      }),
      validationRules: [forbidFailField],
      preValidate: (doc) => {
        if (JSON.stringify(doc).includes('triggerPreValidate')) {
          return [new GraphQLError('Blocked by preValidate')];
        }
        return undefined;
      },
      formatError: (err) => ({
        message: `[formatted] ${err.message}`,
        ...(err.extensions && Object.keys(err.extensions).length > 0 ? { extensions: err.extensions } : {}),
      }),
    });

    // Context + loaders batching within a single request
    const res1 = await handler({
      request: new Request('http://localhost/graphql', {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-extra': 'custom' },
        body: JSON.stringify({
          query: '{ echoRoot ctxValue u1: userById(id: "1") u2: userById(id: "2") u1Again: userById(id: "1") }',
        }),
      }),
      authUser: { id: 'auth-9' },
      metadata: {},
      state: {},
      params: {},
      query: {},
      cookies: {},
    });
    expect(res1.status).toBe(200);
    expect(await res1.json()).toEqual({
      data: {
        echoRoot: 'root-hi',
        ctxValue: 'custom:auth-9',
        u1: 'User#1',
        u2: 'User#2',
        u1Again: 'User#1',
      },
    });
    expect(batches).toEqual([['1', '2']]);

    // Separate request gets fresh isolated loaders
    const res2 = await handler({
      request: new Request('http://localhost/graphql', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ query: '{ userById(id: "1") }' }),
      }),
    });
    expect(await res2.json()).toEqual({ data: { userById: 'User#1' } });
    expect(batches).toEqual([['1', '2'], ['1']]);

    // preValidate hook + formatError hook
    const preValRes = await handler({
      request: new Request('http://localhost/graphql', {
        method: 'POST',
        headers: { 'content-type': 'application/json', accept: 'application/graphql-response+json' },
        body: JSON.stringify({ query: '{ triggerPreValidate: hello }' }),
      }),
    });
    expect(preValRes.status).toBe(400);
    expect(await preValRes.json()).toEqual({
      errors: [{ message: '[formatted] Blocked by preValidate' }],
    });

    // Directives & introspection fallback + BigInt serialization
    const fallbackRes = await handler({
      request: new Request('http://localhost/graphql', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ query: '{ hello @include(if: true) big }' }),
      }),
    });
    expect(fallbackRes.status).toBe(200);
    expect(await fallbackRes.json()).toEqual({
      data: { hello: 'Hello, world!', big: '9007199254740993123' },
    });

    // compiledExecution: false produces identical output
    const uncompiledHandler = createGraphQLHandler({ schema, compiledExecution: false, limits: { tokens: false } });
    const uncompiledRes = await uncompiledHandler({
      request: new Request('http://localhost/graphql', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ query: '{ hello(name: "Raw") }' }),
      }),
    });
    expect(uncompiledRes.status).toBe(200);
    expect(await uncompiledRes.json()).toEqual({ data: { hello: 'Hello, Raw!' } });

    // Timeout (limits.executionMs) -> 504 under graphql-response+json, 200 under application/json
    const timeoutHandler = createGraphQLHandler({ schema, limits: { executionMs: 15 } });
    const t504 = await timeoutHandler({
      request: new Request('http://localhost/graphql', {
        method: 'POST',
        headers: { 'content-type': 'application/json', accept: 'application/graphql-response+json' },
        body: JSON.stringify({ query: '{ slow(ms: 100) }' }),
      }),
    });
    expect(t504.status).toBe(504);
    expect(await t504.json()).toEqual({
      errors: [{ message: 'GraphQL execution timed out', extensions: { code: 'TIMEOUT' } }],
    });

    const t200 = await timeoutHandler({
      request: new Request('http://localhost/graphql', {
        method: 'POST',
        headers: { 'content-type': 'application/json', accept: 'application/json' },
        body: JSON.stringify({ query: '{ slow(ms: 100) }' }),
      }),
    });
    expect(t200.status).toBe(200);
    expect(await t200.json()).toEqual({
      errors: [{ message: 'GraphQL execution timed out', extensions: { code: 'TIMEOUT' } }],
    });

    // Unexpected throw in context -> 500 + toGraphQLError (masked by default, unmasked with maskErrors: false)
    const errorSpy = spyOn(console, 'error').mockImplementation(() => {});
    try {
      const brokenCtxHandler = createGraphQLHandler({
        schema,
        context: () => {
          throw new Error('database connection dropped');
        },
      });
      const err500 = await brokenCtxHandler({
        request: new Request('http://localhost/graphql', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ query: '{ hello }' }),
        }),
      });
      expect(err500.status).toBe(500);
      expect(await err500.json()).toEqual({
        errors: [{ message: 'Unexpected error.', extensions: { code: 'INTERNAL_SERVER_ERROR' } }],
      });
      expect(errorSpy).toHaveBeenCalledTimes(1);

      const unmaskedBrokenCtxHandler = createGraphQLHandler({
        schema,
        maskErrors: false,
        context: () => {
          throw new Error('database connection dropped');
        },
      });
      const unmasked500 = await unmaskedBrokenCtxHandler({
        request: new Request('http://localhost/graphql', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ query: '{ hello }' }),
        }),
      });
      expect(unmasked500.status).toBe(500);
      expect(await unmasked500.json()).toEqual({
        errors: [{ message: 'database connection dropped', extensions: { code: 'INTERNAL_SERVER_ERROR' } }],
      });
    } finally {
      errorSpy.mockRestore();
    }
  });

  it('catches async serialization and formatError throws as HTTP 500 and enforces limits.executionMs on graphql@16 fallback execute()', async () => {
    const AnyJsonScalar = new GraphQLScalarType({
      name: 'AnyJson',
      serialize: (value) => value,
    });
    const circularSchema = new GraphQLSchema({
      query: new GraphQLObjectType({
        name: 'Query',
        fields: {
          asyncCircular: {
            type: AnyJsonScalar,
            resolve: async () => {
              const obj: Record<string, unknown> = {};
              obj.self = obj;
              return obj;
            },
          },
          asyncBoom: {
            type: GraphQLString,
            resolve: async () => {
              throw new Error('async resolver err');
            },
          },
          slow: {
            type: GraphQLString,
            resolve: async () => {
              await Bun.sleep(80);
              return 'late';
            },
          },
        },
      }),
    });

    const errorSpy = spyOn(console, 'error').mockImplementation(() => {});
    try {
      // 1. Async resolver returning circular object -> HTTP 500 (never rejects uncaught)
      const circularHandler = createGraphQLHandler({ schema: circularSchema });
      const circularRes = await circularHandler({
        request: new Request('http://localhost/graphql', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ query: '{ asyncCircular }' }),
        }),
      });
      expect(circularRes.status).toBe(500);
      expect(await circularRes.json()).toEqual({ errors: [{ message: 'Internal server error' }] });

      // 2. Async resolver failing + throwing formatError -> HTTP 500 (never rejects uncaught)
      const throwingFormatHandler = createGraphQLHandler({
        schema: circularSchema,
        formatError: () => {
          throw new Error('formatError exploded');
        },
      });
      const formatRes = await throwingFormatHandler({
        request: new Request('http://localhost/graphql', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ query: '{ asyncBoom }' }),
        }),
      });
      expect(formatRes.status).toBe(500);
      expect(await formatRes.json()).toEqual({ errors: [{ message: 'Internal server error' }] });

      // 3. Timeout + throwing formatError -> HTTP 500 (never rejects uncaught)
      const timeoutThrowingFormatHandler = createGraphQLHandler({
        schema: circularSchema,
        limits: { executionMs: 10 },
        formatError: () => {
          throw new Error('timeout formatError exploded');
        },
      });
      const timeoutFormatRes = await timeoutThrowingFormatHandler({
        request: new Request('http://localhost/graphql', {
          method: 'POST',
          headers: { 'content-type': 'application/json', accept: 'application/graphql-response+json' },
          body: JSON.stringify({ query: '{ slow }' }),
        }),
      });
      expect(timeoutFormatRes.status).toBe(500);
      expect(await timeoutFormatRes.json()).toEqual({ errors: [{ message: 'Internal server error' }] });
    } finally {
      errorSpy.mockRestore();
    }

    // 4. Fallback execute() timeout when peer ignores abortSignal (graphql@16 simulation)
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown): void => {
      unhandled.push(reason);
    };
    process.on('unhandledRejection', onUnhandled);
    try {
      const v16FallbackPeer = {
        ...gql,
        AbortedGraphQLExecutionError: undefined,
        execute: (args: Parameters<typeof gql.execute>[0] & { abortSignal?: AbortSignal }) => {
          const { abortSignal: _ignored, ...rest } = args;
          return gql.execute(rest);
        },
      } as unknown as typeof gql;

      const v16TimeoutHandler = createGraphQLHandler({
        schema: circularSchema,
        graphql: v16FallbackPeer,
        compiledExecution: false,
        limits: { executionMs: 15 },
      });

      const res = await v16TimeoutHandler({
        request: new Request('http://localhost/graphql', {
          method: 'POST',
          headers: { 'content-type': 'application/json', accept: 'application/graphql-response+json' },
          body: JSON.stringify({ query: '{ slow }' }),
        }),
      });
      expect(res.status).toBe(504);
      expect(await res.json()).toEqual({
        errors: [{ message: 'GraphQL execution timed out', extensions: { code: 'TIMEOUT' } }],
      });
      await Bun.sleep(90);
      expect(unhandled).toEqual([]);
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
  });
});
