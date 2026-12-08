// GraphQL-over-HTTP edge cases of `createGraphQLHandler` (src/graphql/handler.ts) at the unit layer:
// Accept and Content-Type parameter parsing, streamed bodies, client disconnects,
// failing hooks, and results that cannot be serialized. The HTTP-level promises (GQL-HTTP-*,
// GQL-LIMIT-008, GQL-ROUTE-022/024) are tested through a real server at the integration layer.
import { describe, expect, it, spyOn } from 'bun:test';
import * as fc from 'fast-check';
import type { FieldNode, ValidationContext } from 'graphql';
import { createGraphQLHandler, requireGraphqlPeer } from '../../../src/graphql';
import { negotiateAcceptMediaType } from '../../../src/graphql/handler';

const numRuns = Number(process.env.FC_NUM_RUNS ?? 100);
const gql = requireGraphqlPeer();
// One abort reason, referenced for the whole file. Bun 1.4 can drop a Request signal's `reason`
// once nothing else references it (then `reason` reads `undefined`), and the handler tells a client
// disconnect from a timeout by that reason, so an inline `new Error()` makes these tests flaky.
const CLIENT_WENT_AWAY = new Error('client went away');
const { GraphQLInt, GraphQLObjectType, GraphQLScalarType, GraphQLSchema, GraphQLString, GraphQLNonNull } = gql;

const GQL_RESPONSE = 'application/graphql-response+json';

function buildSchema() {
  const Opaque = new GraphQLScalarType({ name: 'Opaque', serialize: (value) => value });
  return new GraphQLSchema({
    query: new GraphQLObjectType({
      name: 'Query',
      fields: {
        hello: {
          type: GraphQLString,
          args: { name: { type: GraphQLString } },
          resolve: (_p, args) => `Hello, ${(args.name as string | undefined) ?? 'world'}!`,
        },
        count: { type: GraphQLInt, args: { n: { type: new GraphQLNonNull(GraphQLInt) } }, resolve: (_p, a) => a.n },
        // A value whose JSON serialization throws a non-TypeError, synchronously or after an await.
        unserializable: {
          type: Opaque,
          resolve: () => ({
            toJSON() {
              throw new Error('toJSON exploded');
            },
          }),
        },
        unserializableLater: {
          type: Opaque,
          resolve: async () => ({
            toJSON() {
              throw new Error('toJSON exploded');
            },
          }),
        },
      },
    }),
  });
}

function post(body: unknown, init: { headers?: Record<string, string>; signal?: AbortSignal } = {}) {
  return new Request('http://localhost/graphql', {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...init.headers },
    body: typeof body === 'string' ? body : JSON.stringify(body),
    signal: init.signal,
  });
}

/** A POST whose body arrives as the given chunks (empty ones included). */
function streamedPost(chunks: Uint8Array[]) {
  return new Request('http://localhost/graphql', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: new ReadableStream<Uint8Array>({
      start(controller) {
        for (const chunk of chunks) controller.enqueue(chunk);
        controller.close();
      },
    }),
  });
}

describe('Accept negotiation (negotiateAcceptMediaType)', () => {
  const validRange = fc.oneof(
    fc.constantFrom(
      'application/json',
      GQL_RESPONSE,
      '*/*',
      'application/*',
      'text/html',
      'application/xml',
      'application/json;charset=utf-8',
      `${GQL_RESPONSE}; charset="UTF-8"`
    ),
    fc
      .tuple(
        fc.constantFrom('application/json', GQL_RESPONSE, '*/*', 'application/*'),
        fc.constantFrom('0', '0.1', '0.5', '0.9', '1', '1.0', '0.123')
      )
      .map(([range, q]) => `${range};q=${q}`)
  );
  // Ranges the parser must ignore: blank, malformed, a parameter without `=`, an unknown
  // parameter, a malformed q-value, a non-UTF-8 charset.
  const junkRange = fc.constantFrom(
    '',
    '   ',
    'nonsense',
    '/json',
    'application/',
    '*',
    'application/json; foo',
    'application/json; =x',
    `${GQL_RESPONSE}; version=1`,
    'application/json;q=abc',
    'application/json;q=1.5',
    `${GQL_RESPONSE};q=-1`,
    'application/json;charset=latin1'
  );

  // @behaviour GQL-HTTP-005
  it('ignores blank, malformed and unknown-parameter ranges wherever they appear', () => {
    fc.assert(
      fc.property(
        fc.array(validRange, { minLength: 1, maxLength: 4 }),
        fc.array(fc.tuple(fc.nat(), junkRange), { maxLength: 4 }),
        (valid, junk) => {
          const mixed = [...valid];
          for (const [position, range] of junk) mixed.splice(position % (mixed.length + 1), 0, range);
          expect(negotiateAcceptMediaType(mixed.join(', '))).toBe(negotiateAcceptMediaType(valid.join(', ')));
        }
      ),
      { numRuns }
    );
  });

  // @behaviour GQL-HTTP-005
  it('treats empty parameters and extra whitespace as absent', () => {
    fc.assert(
      fc.property(fc.array(validRange, { minLength: 1, maxLength: 4 }), (valid) => {
        const padded = valid.map((range) => {
          const [media, ...params] = range.split(';');
          return [`  ${media}  `, '', ...params.map((p) => ` ${p} `), ' '].join(';');
        });
        expect(negotiateAcceptMediaType(padded.join(' ,  '))).toBe(negotiateAcceptMediaType(valid.join(', ')));
      }),
      { numRuns }
    );
  });

  // @behaviour GQL-HTTP-005
  it('answers 406 when every range is ignored', async () => {
    const handler = createGraphQLHandler({ schema: buildSchema() });
    const response = await handler({
      request: post({ query: '{ hello }' }, { headers: { accept: 'application/json; foo, nonsense, ,' } }),
    });
    expect(response.status).toBe(406);
  });
});

describe('POST bodies', () => {
  // @behaviour GQL-HANDLER-001
  it('accepts a JSON Content-Type with empty parameters and a quoted UTF-8 charset', async () => {
    const handler = createGraphQLHandler({ schema: buildSchema() });
    for (const contentType of ['application/json;;charset=utf-8', 'application/json; ; charset="UTF8";']) {
      const response = await handler({
        request: post({ query: '{ hello }' }, { headers: { 'content-type': contentType } }),
      });
      expect({ contentType, status: response.status }).toEqual({ contentType, status: 200 });
      expect(await response.json()).toEqual({ data: { hello: 'Hello, world!' } });
    }
  });

  // @behaviour GQL-HANDLER-001
  it('reassembles a body streamed in any chunking, empty chunks and split UTF-8 sequences included', async () => {
    const handler = createGraphQLHandler({ schema: buildSchema() });
    const bytes = new TextEncoder().encode(JSON.stringify({ query: '{ hello(name: "Zoë 🚀 ünïcødé") }' }));
    await fc.assert(
      fc.asyncProperty(
        fc.array(fc.nat({ max: bytes.length }), { maxLength: 8 }),
        fc.array(fc.nat({ max: 9 }), { maxLength: 3 }),
        async (cuts, empties) => {
          const points = [...new Set([0, ...cuts, bytes.length])].sort((a, b) => a - b);
          const chunks: Uint8Array[] = [];
          for (let i = 0; i + 1 < points.length; i += 1) chunks.push(bytes.slice(points[i], points[i + 1]));
          for (const at of empties) chunks.splice(at % (chunks.length + 1), 0, new Uint8Array(0));
          const response = await handler({ request: streamedPost(chunks) });
          expect(response.status).toBe(200);
          expect(await response.json()).toEqual({ data: { hello: 'Hello, Zoë 🚀 ünïcødé!' } });
        }
      ),
      { numRuns: Math.min(numRuns, 50) }
    );
  });

  // @behaviour GQL-LIMIT-006
  it('answers 413 for an oversized streamed body even when cancelling the stream fails', async () => {
    const handler = createGraphQLHandler({ schema: buildSchema(), limits: { bodyBytes: 64 } });
    let cancelled = 0;
    const request = new Request('http://localhost/graphql', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: new ReadableStream<Uint8Array>({
        pull(controller) {
          controller.enqueue(new TextEncoder().encode(' '.repeat(40)));
        },
        cancel() {
          cancelled += 1;
          throw new Error('cancel failed');
        },
      }),
    });
    const response = await handler({ request });
    expect(response.status).toBe(413);
    expect(cancelled).toBe(1);
  });

  // @behaviour GQL-LIMIT-006
  it('accepts a streamed body of exactly bodyBytes and answers 413 to one byte more, without a Content-Length', async () => {
    const bodyBytes = 64;
    const handler = createGraphQLHandler({ schema: buildSchema(), limits: { bodyBytes } });
    const json = JSON.stringify({ query: '{ hello }' });
    for (const size of [bodyBytes, bodyBytes + 1]) {
      // Trailing spaces keep the JSON valid; three chunks so the size is counted across reads.
      const bytes = new TextEncoder().encode(json.padEnd(size, ' '));
      const third = Math.floor(size / 3);
      const chunks = [bytes.slice(0, third), bytes.slice(third, 2 * third), bytes.slice(2 * third)];
      const response = await handler({ request: streamedPost(chunks) });
      expect({ size, status: response.status }).toEqual({ size, status: size <= bodyBytes ? 200 : 413 });
    }
  });

  // @behaviour GQL-HANDLER-001
  it('answers a document nested too deeply for the parser with a GraphQL error, not a crash', async () => {
    const handler = createGraphQLHandler({ schema: buildSchema(), limits: { tokens: false, bodyBytes: 10_000_000 } });
    const depth = 200_000;
    const response = await handler({
      request: post({ query: `${'{hello'.repeat(depth)}${'}'.repeat(depth)}` }, { headers: { accept: GQL_RESPONSE } }),
    });
    expect(response.status).toBe(400);
    const body = (await response.json()) as { errors: { message: string }[]; data?: unknown };
    expect(body.data).toBeUndefined();
    // The message is the engine's stack overflow text, which varies by engine; any one error will do.
    expect(body.errors).toEqual([expect.objectContaining({ message: expect.any(String) })]);
  });
});

describe('suggestions when introspection is off', () => {
  // @behaviour GQL-SEC-002
  it('strips "Did you mean" from suggesting errors and keeps the other validation errors unchanged', async () => {
    const handler = createGraphQLHandler({ schema: buildSchema(), introspection: false });
    const response = await handler({ request: post({ query: '{ helo hello(zzz: 1) }' }) });
    const body = (await response.json()) as { errors: { message: string }[] };
    const messages = body.errors.map((error) => error.message);
    expect(messages).toContain('Cannot query field "helo" on type "Query".');
    expect(messages).toContain('Unknown argument "zzz" on field "Query.hello".');
    expect(messages.join(' ')).not.toContain('Did you mean');
  });

  // @behaviour GQL-SEC-002
  it('also strips suggestions from custom validation rules, leaving their other errors as they are', async () => {
    const suggestingRule = (context: ValidationContext) => ({
      Field(node: FieldNode) {
        if (node.name.value === 'hello') {
          context.reportError(new gql.GraphQLError('Field "hello" is retired. Did you mean "greeting"?'));
          context.reportError(new gql.GraphQLError('Field "hello" needs a reason.'));
        }
      },
    });
    for (const introspection of [false, true]) {
      const handler = createGraphQLHandler({ schema: buildSchema(), introspection, validationRules: [suggestingRule] });
      const body = (await (await handler({ request: post({ query: '{ hello }' }) })).json()) as {
        errors: { message: string }[];
      };
      expect({ introspection, messages: body.errors.map((error) => error.message) }).toEqual({
        introspection,
        messages: introspection
          ? ['Field "hello" is retired. Did you mean "greeting"?', 'Field "hello" needs a reason.']
          : ['Field "hello" is retired.', 'Field "hello" needs a reason.'],
      });
    }
  });
});

// A disconnect mid-execution on the compiled path, with and without executionMs, and a timeout
// racing a disconnect are tested by VEC-104 (tests/integration/graphql/vec-104-status-codes.test.ts,
// tests/unit/graphql/vec-104-abort-classification.test.ts). These add the other two inputs.
describe('client disconnects (CLIENT_CLOSED)', () => {
  for (const [accept, status] of [
    [GQL_RESPONSE, 499],
    ['application/json', 200],
  ] as const) {
    // @behaviour GQL-LIMIT-024
    it(`answers CLIENT_CLOSED (${status} for ${accept}) when the request is already aborted, on both execution paths`, async () => {
      for (const compiledExecution of [true, false]) {
        const handler = createGraphQLHandler({
          schema: buildSchema(),
          limits: { executionMs: 1000 },
          compiledExecution,
        });
        const controller = new AbortController();
        controller.abort(CLIENT_WENT_AWAY);
        const response = await handler({
          request: post({ query: '{ hello }' }, { headers: { accept }, signal: controller.signal }),
        });
        expect({ compiledExecution, status: response.status }).toEqual({ compiledExecution, status });
        const body = (await response.json()) as { errors: { message: string; extensions: { code: string } }[] };
        expect(body.errors).toEqual([expect.objectContaining({ extensions: { code: 'CLIENT_CLOSED' } })]);
      }
    });
  }

  // @behaviour GQL-LIMIT-024
  it('answers CLIENT_CLOSED when the request is aborted during graphql-js execution (compiledExecution: false)', async () => {
    const controller = new AbortController();
    let release = () => {};
    // The resolver is running (its result still pending) when the client goes away.
    const schema = new GraphQLSchema({
      query: new GraphQLObjectType({
        name: 'Query',
        fields: {
          hang: {
            type: GraphQLString,
            resolve: () => {
              controller.abort(CLIENT_WENT_AWAY);
              return new Promise<string>((resolve) => {
                release = () => resolve('late');
              });
            },
          },
        },
      }),
    });
    const handler = createGraphQLHandler({ schema, limits: { executionMs: 5000 }, compiledExecution: false });
    const response = await handler({
      request: post({ query: '{ hang }' }, { headers: { accept: GQL_RESPONSE }, signal: controller.signal }),
    });
    release();
    expect(response.status).toBe(499);
    const body = (await response.json()) as { errors: { extensions: { code: string } }[] };
    expect(body.errors.map((error) => error.extensions.code)).toEqual(['CLIENT_CLOSED']);
  });
});

// Not in the spec: the docs don't say what a throwing hook or result does; these pin a 500 that keeps the thrown text out of the response.
describe('failures in user hooks and serialization answer 500 without leaking', () => {
  async function expect500(response: Response, logged: ReturnType<typeof spyOn>) {
    expect(response.status).toBe(500);
    const text = await response.text();
    expect(text).toContain('Internal server error');
    expect(text).not.toContain('exploded');
    expect(logged).toHaveBeenCalled();
  }

  it('a formatError that throws on a pre-execution (variable) error', async () => {
    const errorSpy = spyOn(console, 'error').mockImplementation(() => {});
    try {
      const handler = createGraphQLHandler({
        schema: buildSchema(),
        formatError: () => {
          throw new Error('formatError exploded');
        },
      });
      // `$n` is required and missing: a variable coercion error, reported before execution.
      const response = await handler({ request: post({ query: 'query($n: Int!) { count(n: $n) }' }) });
      await expect500(response, errorSpy);
    } finally {
      errorSpy.mockRestore();
    }
  });

  it('a preValidate hook that throws, over GET and POST', async () => {
    const errorSpy = spyOn(console, 'error').mockImplementation(() => {});
    try {
      const handler = createGraphQLHandler({
        schema: buildSchema(),
        preValidate: () => {
          throw new Error('preValidate exploded');
        },
      });
      const getResponse = await handler({
        request: new Request('http://localhost/graphql?query=%7Bhello%7D', { method: 'GET' }),
      });
      await expect500(getResponse, errorSpy);
      errorSpy.mockClear();
      await expect500(await handler({ request: post({ query: '{ hello }' }) }), errorSpy);
    } finally {
      errorSpy.mockRestore();
    }
  });

  it('a result whose JSON serialization throws, with and without an execution timeout', async () => {
    const errorSpy = spyOn(console, 'error').mockImplementation(() => {});
    try {
      for (const executionMs of [undefined, 1000]) {
        for (const compiledExecution of [true, false]) {
          const handler = createGraphQLHandler({ schema: buildSchema(), limits: { executionMs }, compiledExecution });
          for (const query of ['{ unserializable }', '{ unserializableLater }']) {
            errorSpy.mockClear();
            await expect500(await handler({ request: post({ query }) }), errorSpy);
          }
        }
      }
    } finally {
      errorSpy.mockRestore();
    }
  });
});
