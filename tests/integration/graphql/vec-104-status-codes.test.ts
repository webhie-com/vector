// Regression tests for VEC-104 (audit GQLX-4 and GQLX-6), driven through a real server started by Vector.
// Before the fix:
// - GQLX-4: an `APIError.unauthorized()` / `APIError.forbidden()` (or any error carrying an HTTP status)
//   thrown from the `graphql({ context })` factory was answered with HTTP 500.
// - GQLX-6: a client that disconnected mid-execution was reported as `TIMEOUT` (`504` for
//   `application/graphql-response+json`), so `after` middleware logged it as a timeout.
// Documented contract (docs/graphql.md, "Options Reference" and "Query Limits"): a thrown `APIError`
// or `VectorError` with a 4xx/5xx status sets the response status; anything else stays `500`. A client
// disconnect is `CLIENT_CLOSED`, answered `499` for `application/graphql-response+json` and `200` for
// `application/json`, and `TIMEOUT` is left to `limits.executionMs`. The CI graphql@16 job runs this
// file too.
import { describe, expect, test } from 'bun:test';
import { z } from 'zod';
import { AuthenticationError, RouteNotFoundError, ServerError, ValidationError } from '../../../src/errors/index';
import { createGraphQLHandler, createSchema, graphql, query } from '../../../src/graphql/index';
import { APIError } from '../../../src/index';
import { startApp } from '../../harness';

const GRAPHQL_RESPONSE_JSON = 'application/graphql-response+json';
const JSON_MEDIA = 'application/json';
const MEDIA_TYPES = [GRAPHQL_RESPONSE_JSON, JSON_MEDIA] as const;

interface ErrorBody {
  errors: { message: string; extensions?: Record<string, unknown> }[];
}

const helloSchema = createSchema({
  query: { hello: query({ schema: { output: z.string() }, handler: () => 'hi' }) },
});

function post(accept: string, body = { query: '{ hello }' }): RequestInit {
  return { method: 'POST', headers: { 'content-type': 'application/json', accept }, body: JSON.stringify(body) };
}

/** Every `APIError` helper with an error status, plus `custom()` at both ends of the range. */
const API_ERRORS: readonly { label: string; make: () => Response }[] = [
  ...Object.entries(APIError)
    .filter(([name]) => name !== 'custom')
    .map(([name, make]) => ({ label: `APIError.${name}()`, make: make as () => Response })),
  { label: 'APIError.custom(400)', make: () => APIError.custom(400, 'custom 400') },
  { label: 'APIError.custom(599)', make: () => APIError.custom(599, 'custom 599') },
];

/** `vector-framework/errors` classes and the status each one carries. */
const VECTOR_ERRORS: readonly { label: string; make: () => Error; status: number }[] = [
  { label: 'AuthenticationError', make: () => new AuthenticationError('Session revoked'), status: 401 },
  { label: 'ValidationError', make: () => new ValidationError('Bad tenant', 'tenant'), status: 400 },
  { label: 'RouteNotFoundError', make: () => new RouteNotFoundError('/graphql'), status: 404 },
  { label: 'ServerError', make: () => new ServerError('db down'), status: 500 },
];

/** An app whose context factory throws what `first()` (later `app.throwing(next)`) returns. */
async function appThrowingFromContext(first: () => unknown, mode: 'sync' | 'async') {
  const state = { thrown: first };
  const thrown = () => state.thrown();
  const app = await startApp({
    routes: [
      graphql({
        schema: helloSchema,
        context:
          mode === 'sync'
            ? () => {
                throw thrown();
              }
            : async () => {
                throw thrown();
              },
      }),
    ],
    config: { development: false },
  });
  return Object.assign(app, {
    throwing(next: () => unknown) {
      state.thrown = next;
    },
  });
}

describe('VEC-104: a status-carrying error thrown from the context factory keeps its status', () => {
  // @behaviour GQL-ERR-011
  test.each(
    MEDIA_TYPES.flatMap((accept) => [
      {
        accept,
        label: 'APIError.unauthorized()',
        make: () => APIError.unauthorized('JWT missing'),
        status: 401,
        code: 'UNAUTHENTICATED',
      },
      {
        accept,
        label: 'APIError.forbidden()',
        make: () => APIError.forbidden('Not your tenant'),
        status: 403,
        code: 'FORBIDDEN',
      },
    ])
  )('original repro ($accept): $label is answered $status, not 500', async ({ accept, make, status, code }) => {
    await using app = await appThrowingFromContext(make, 'async');

    const res = await app.fetch('/graphql', post(accept));
    expect(res.status).toBe(status);
    const body = (await res.json()) as ErrorBody;
    expect(body.errors).toHaveLength(1);
    expect(body.errors[0]?.extensions).toMatchObject({ code, http: { status } });
  });

  // @behaviour GQL-ERR-011
  test.each(
    MEDIA_TYPES.flatMap((accept) => (['sync', 'async'] as const).map((mode) => ({ accept, mode })))
  )('every APIError helper ($mode factory, $accept) sets its own status', async ({ accept, mode }) => {
    await using app = await appThrowingFromContext(() => null, mode);
    for (const { label, make } of API_ERRORS) {
      const expected = make().status;
      app.throwing(make);
      const res = await app.fetch('/graphql', post(accept));
      expect({ label, status: res.status }).toEqual({ label, status: expected });
      expect(((await res.json()) as ErrorBody).errors).toHaveLength(1);
    }
  });

  // @behaviour GQL-ERR-011
  test.each(MEDIA_TYPES)('vector-framework/errors classes set their statusCode (%s)', async (accept) => {
    await using app = await appThrowingFromContext(() => null, 'sync');
    for (const { label, make, status } of VECTOR_ERRORS) {
      app.throwing(make);
      const res = await app.fetch('/graphql', post(accept));
      expect({ label, status: res.status }).toEqual({ label, status });
    }
  });

  // @behaviour GQL-ERR-011 GQL-ERR-007
  test.each([
    { label: 'a plain Error', make: () => new Error('db password=hunter2') },
    { label: 'a non-Error throw', make: () => 'boom' },
    { label: 'a Response with a non-error status', make: () => new Response('moved', { status: 302 }) },
  ])('control: $label is still 500 and masked', async ({ make }) => {
    await using app = await appThrowingFromContext(make, 'async');

    const res = await app.fetch('/graphql', post(GRAPHQL_RESPONSE_JSON));
    expect(res.status).toBe(500);
    expect(JSON.stringify(await res.json())).not.toContain('hunter2');
  });

  // @behaviour GQL-ERR-011 GQL-ERR-007
  test.each(MEDIA_TYPES)('a 5xx error keeps its status but its message stays masked (%s)', async (accept) => {
    await using app = await appThrowingFromContext(() => null, 'async');
    for (const { label, make, status } of [
      { label: 'APIError.internalServerError()', make: () => APIError.internalServerError('secret'), status: 500 },
      { label: 'APIError.custom(503)', make: () => APIError.custom(503, 'secret'), status: 503 },
      { label: 'ServerError', make: () => new ServerError('secret'), status: 500 },
    ]) {
      app.throwing(make);
      const res = await app.fetch('/graphql', post(accept));
      const text = await res.text();
      expect({ label, status: res.status, leaks: text.includes('secret') }).toEqual({ label, status, leaks: false });
    }
  });

  // @behaviour GQL-ERR-011
  test.each([
    { label: 'a plain object with statusCode 401', make: () => ({ statusCode: 401, message: 'nope' }) },
    {
      label: 'an Error with a statusCode property',
      make: () => Object.assign(new Error('nope'), { statusCode: 401 }),
    },
  ])('control: $label is not a status-carrying error, so it stays 500', async ({ make }) => {
    await using app = await appThrowingFromContext(make, 'async');

    const res = await app.fetch('/graphql', post(GRAPHQL_RESPONSE_JSON));
    expect(res.status).toBe(500);
  });
});

/** A promise with its resolver, so a test can step through a request. */
function deferred<T = void>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

/** An app whose `slow` query waits for `release`, recording the response `after` middleware sees. */
async function slowApp(executionMs: number | false) {
  const started = deferred();
  const release = deferred();
  const seen = deferred<{ status: number; body: ErrorBody }>();
  const schema = createSchema({
    query: {
      slow: query({
        schema: { output: z.string() },
        handler: async () => {
          started.resolve();
          await release.promise;
          return 'done';
        },
      }),
    },
  });
  const app = await startApp({
    routes: [graphql({ schema, limits: { executionMs } })],
    config: {
      after: [
        async (response) => {
          seen.resolve({ status: response.status, body: (await response.clone().json()) as ErrorBody });
          return response;
        },
      ],
    },
  });
  return Object.assign(app, { started: started.promise, release: release.resolve, seen: seen.promise });
}

describe('VEC-104: a client disconnect is reported as CLIENT_CLOSED, not as a timeout', () => {
  // @behaviour GQL-LIMIT-024
  test.each(
    MEDIA_TYPES.flatMap((accept) =>
      [false, 60_000].map((executionMs) => ({
        accept,
        executionMs,
        status: accept === GRAPHQL_RESPONSE_JSON ? 499 : 200,
      }))
    )
  )('original repro ($accept, executionMs $executionMs): disconnect mid-execution gives $status CLIENT_CLOSED', async ({
    accept,
    executionMs,
    status,
  }) => {
    await using app = await slowApp(executionMs as number | false);
    const client = new AbortController();
    try {
      const request = app.fetch('/graphql', { ...post(accept, { query: '{ slow }' }), signal: client.signal });
      request.catch(() => {});
      await app.started;
      client.abort();

      const seen = await app.seen;
      expect(seen.status).toBe(status);
      expect(seen.body.errors.map((error) => error.extensions?.code)).toEqual(['CLIENT_CLOSED']);
      expect(app.logs.filter((entry) => /timed? ?out/i.test(entry.text))).toEqual([]);
    } finally {
      app.release();
    }
  });

  // @behaviour GQL-LIMIT-008
  test.each(MEDIA_TYPES)('control: an execution that outlives executionMs is still TIMEOUT (%s)', async (accept) => {
    await using app = await slowApp(25);
    try {
      const res = await app.fetch('/graphql', post(accept, { query: '{ slow }' }));
      expect(res.status).toBe(accept === GRAPHQL_RESPONSE_JSON ? 504 : 200);
      expect(((await res.json()) as ErrorBody).errors.map((error) => error.extensions?.code)).toEqual(['TIMEOUT']);
    } finally {
      app.release();
    }
  });

  // @behaviour GQL-LIMIT-024 GQL-LIMIT-008
  test('control: a client that disconnects in the same tick the timeout fires still gets TIMEOUT', async () => {
    const EXECUTION_MS = 37;
    const client = new AbortController();
    const release = deferred();
    const schema = createSchema({
      query: {
        slow: query({
          schema: { output: z.string() },
          handler: async () => {
            await release.promise;
            return 'done';
          },
        }),
      },
    });
    const handler = createGraphQLHandler({ schema, limits: { executionMs: EXECUTION_MS } });
    // Disconnect the client right after the execution timer aborts, before the response is built.
    const realSetTimeout = globalThis.setTimeout;
    globalThis.setTimeout = ((callback: () => void, ms?: number) =>
      realSetTimeout(
        ms === EXECUTION_MS
          ? () => {
              callback();
              client.abort();
            }
          : callback,
        ms
      )) as unknown as typeof setTimeout;
    try {
      const init = { ...post(GRAPHQL_RESPONSE_JSON, { query: '{ slow }' }), signal: client.signal };
      const res = await handler({ request: new Request('http://localhost/graphql', init) });
      expect(client.signal.aborted).toBe(true);
      expect(res.status).toBe(504);
      expect(((await res.json()) as ErrorBody).errors.map((error) => error.extensions?.code)).toEqual(['TIMEOUT']);
    } finally {
      globalThis.setTimeout = realSetTimeout;
      release.resolve();
    }
  });
});
