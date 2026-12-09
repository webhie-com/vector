// HEAD responses through a real server, on both routers (VEC-130). docs/routing.md promises that
// `HEAD` is answered by the `GET` route with the same status and headers and no body, which is
// RFC 9110 §9.3.2. Content-Length on a HEAD response is therefore either the length the GET body has
// or absent: a body whose length is known up front (JSON, text, bytes, cache hits, error bodies)
// carries the GET's Content-Length, and a streamed body carries none, since its length is only known
// once it has been read and a HEAD never reads it.
import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { APIError, createResponse, route, type VectorContext } from '../../../src/index';
import { type RouterKind, routerMatrix, servedBy, startApp, type TestApp } from '../../harness';

const ROUTERS: RouterKind[] = ['native', 'js'];
const ORIGIN = 'https://app.example';
const ETAG = '"v1"';
/** Headers that frame the body on the wire; a streamed body may be framed differently on HEAD. */
const FRAMING = ['content-length', 'transfer-encoding'];
const encoder = new TextEncoder();

/** The route to register under `base`, and the request path `id` takes to reach `router`. */
function on(base: string, router: RouterKind) {
  const variant = routerMatrix(base).find((v) => v.method === 'HEAD' && v.router === router)!;
  return { route: variant.route, path: (id = '1') => variant.path(id) };
}

/** Response headers except `date` (it can tick between two requests) and `omit`. */
function headersOf(response: Response, omit: string[] = []): Record<string, string> {
  return Object.fromEntries([...response.headers].filter(([name]) => name !== 'date' && !omit.includes(name)));
}

/**
 * GETs and then HEADs `path`, and checks the HEAD is the GET without its body: the same status and
 * headers, Content-Length included, and an empty body.
 */
async function expectHeadLikeGet(app: TestApp, path: string, init: RequestInit = {}) {
  const get = await app.fetch(path, init);
  const body = new Uint8Array(await get.arrayBuffer());
  const head = await app.fetch(path, { ...init, method: 'HEAD' });
  expect(await head.text()).toBe('');
  expect(body.byteLength).toBeGreaterThan(0);
  expect(get.headers.get('content-length')).toBe(String(body.byteLength));
  expect(head.headers.get('content-length')).toBe(String(body.byteLength));
  expect(head.status).toBe(get.status);
  expect(headersOf(head)).toEqual(headersOf(get));
  return head;
}

/** A stream of `chunks` that closes after the last one. */
function streamOf(chunks: string[]): ReadableStream<Uint8Array> {
  return new ReadableStream({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(encoder.encode(chunk));
      controller.close();
    },
  });
}

describe.each(
  ROUTERS.flatMap((router) => [false, true].map((after) => ({ router, after })))
)('HEAD on the $router router, after middleware: $after', ({ router, after }) => {
  /** `<method> <router>` for every request a handler ran for. */
  const served: string[] = [];
  const seen = (ctx: VectorContext) => served.push(`${ctx.request.method} ${servedBy(ctx.request)}`);
  const both = [`GET ${router}`, `HEAD ${router}`];
  const streamCancelled: Promise<void>[] = [];
  let app: TestApp;

  beforeAll(async () => {
    const get = (
      base: string,
      options: Partial<Parameters<typeof route>[0]>,
      handler: (ctx: VectorContext) => unknown
    ) =>
      route({ method: 'GET', path: on(base, router).route, ...options }, (ctx: VectorContext) => {
        seen(ctx);
        return handler(ctx);
      });
    app = await startApp({
      routes: [
        get('/json', {}, (ctx) => ({ id: ctx.params.id, letters: ['α', 'β', '✓'] })),
        get('/text', { responseContentType: 'text/plain' }, () => 'héllo wörld ✓'),
        get('/raw', { rawResponse: true }, () => 'raw ✓ body'),
        get('/response', {}, () => createResponse(201, { created: '✓' }, { headers: { 'x-custom': 'yes' } })),
        get(
          '/bytes',
          {},
          () =>
            new Response(new Uint8Array([0, 1, 2, 255]), { headers: { 'content-type': 'application/octet-stream' } })
        ),
        get('/too-large', {}, () => {
          throw APIError.payloadTooLarge();
        }),
        get('/boom', {}, () => {
          throw new Error('boom');
        }),
        get('/etag', {}, (ctx) =>
          ctx.request.headers.get('if-none-match') === ETAG
            ? new Response(null, { status: 304, headers: { etag: ETAG } })
            : createResponse(200, { version: 1 }, { headers: { etag: ETAG } })
        ),
        get(
          '/stream',
          {},
          () => new Response(streamOf(['a', 'bc', 'déf ✓']), { headers: { 'content-type': 'text/plain' } })
        ),
        get('/events', {}, () => {
          const cancelled = Promise.withResolvers<void>();
          streamCancelled.push(cancelled.promise);
          // Sends one event and never closes, like an SSE stream.
          const stream = new ReadableStream<Uint8Array>({
            start: (controller) => controller.enqueue(encoder.encode('data: hello\n\n')),
            cancel: () => cancelled.resolve(),
          });
          return new Response(stream, { headers: { 'content-type': 'text/event-stream' } });
        }),
        route({ method: 'POST', path: on('/submit', router).route }, () => ({ ok: true })),
      ],
      config: after
        ? {
            after: [
              (response) => {
                response.headers.set('x-after', 'ran');
                return response;
              },
            ],
          }
        : {},
    });
  });
  afterAll(() => app.stop());
  beforeEach(() => {
    served.length = 0;
  });

  // @behaviour METHOD-005 MATCH-010
  test.each([
    ['JSON from a returned value', '/json', 200],
    ['text (responseContentType: text/plain)', '/text', 200],
    ['a raw route (rawResponse: true)', '/raw', 200],
    ['a Response from createResponse', '/response', 201],
    ['a Response with a binary body', '/bytes', 200],
    ['a thrown APIError.payloadTooLarge (413)', '/too-large', 413],
    ['a thrown Error (500)', '/boom', 500],
  ])('%s: the GET status, headers and Content-Length, no body', async (_shape, base, status) => {
    const head = await expectHeadLikeGet(app, on(base, router).path());
    expect(head.status).toBe(status);
    expect(head.headers.get('x-after')).toBe(after ? 'ran' : null);
    expect(served).toEqual(both);
  });

  // @behaviour METHOD-005 METHOD-001 MATCH-012
  test.each([
    ['an unknown path (404)', '/nowhere', 404],
    ['a POST-only route (405)', '/submit', 405],
  ])('%s: the GET status, headers and Content-Length, no body', async (_shape, base, status) => {
    const head = await expectHeadLikeGet(app, on(base, router).path());
    expect(head.status).toBe(status);
    expect(head.headers.get('x-after')).toBe(after ? 'ran' : null);
    expect(served).toEqual([]);
  });

  // @behaviour METHOD-005 MATCH-010
  test('a route that answers If-None-Match: HEAD gets the GET etag and Content-Length, and the same 304', async () => {
    const path = on('/etag', router).path();
    await expectHeadLikeGet(app, path);
    const conditional = { headers: { 'if-none-match': ETAG } };
    const notModified = await app.fetch(path, conditional);
    const headNotModified = await app.fetch(path, { ...conditional, method: 'HEAD' });
    expect(notModified.status).toBe(304);
    expect(headNotModified.status).toBe(304);
    expect(await headNotModified.text()).toBe('');
    expect(headersOf(headNotModified)).toEqual(headersOf(notModified));
    expect(served).toEqual([...both, ...both]);
  });

  // @behaviour METHOD-005 MATCH-010
  test('a streamed body: the GET status and headers, no body, and no Content-Length other than the GET length', async () => {
    const path = on('/stream', router).path();
    const get = await app.fetch(path);
    const body = await get.text();
    expect(body).toBe('abcdéf ✓');
    const head = await app.fetch(path, { method: 'HEAD' });
    expect(await head.text()).toBe('');
    expect(head.status).toBe(get.status);
    expect([null, String(encoder.encode(body).byteLength)]).toContain(head.headers.get('content-length'));
    expect(headersOf(head, FRAMING)).toEqual(headersOf(get, FRAMING));
    expect(served).toEqual(both);
  });

  // @behaviour METHOD-005 MATCH-010
  test('a stream that never ends: HEAD answers with no Content-Length and no body, and the stream is cancelled', async () => {
    streamCancelled.length = 0;
    const head = await app.fetch(on('/events', router).path(), { method: 'HEAD' });
    expect(head.status).toBe(200);
    expect(head.headers.get('content-type')).toBe('text/event-stream');
    expect(head.headers.get('content-length')).toBeNull();
    expect(head.headers.get('x-after')).toBe(after ? 'ran' : null);
    expect(await head.text()).toBe('');
    expect(served).toEqual([`HEAD ${router}`]);
    expect(streamCancelled).toHaveLength(1);
    await streamCancelled[0];
  });
});

describe.each(ROUTERS)('HEAD on a cached route, %s router', (router) => {
  // Criterion 2 of VEC-130: HEAD and GET share the GET route's cache entry, and neither method
  // gets the other's response: a HEAD that fills the entry leaves the body in it for the next
  // GET, and a HEAD answered from a GET's entry carries its Content-Length but not its body.
  // @behaviour CACHE-001 CACHE-007 METHOD-005 MATCH-010
  test('HEAD then GET, and GET then HEAD: one handler run, each GET gets the body, no HEAD does', async () => {
    const runs = new Map<string, number>();
    const cached = on('/cached', router);
    await using app = await startApp({
      routes: [
        route({ method: 'GET', path: cached.route, cache: 60 }, (ctx) => {
          const id = String(ctx.params.id);
          const run = (runs.get(id) ?? 0) + 1;
          runs.set(id, run);
          return createResponse(
            200,
            { id, run },
            { headers: { 'x-run': String(run), 'x-served-by': servedBy(ctx.request) } }
          );
        }),
      ],
    });

    for (const [id, order] of [
      ['head-first', ['HEAD', 'GET', 'HEAD', 'GET']],
      ['get-first', ['GET', 'HEAD', 'GET', 'HEAD']],
    ] as const) {
      const responses: { method: string; response: Response; body: string }[] = [];
      for (const method of order) {
        const response = await app.fetch(cached.path(id), { method });
        responses.push({ method, response, body: await response.text() });
      }
      const getBody = responses.find((r) => r.method === 'GET')!.body;
      expect(JSON.parse(getBody)).toEqual({ id, run: 1 });
      for (const { method, response, body } of responses) {
        expect(response.status).toBe(200);
        expect(body).toBe(method === 'HEAD' ? '' : getBody);
        expect(response.headers.get('content-length')).toBe(String(encoder.encode(getBody).byteLength));
        expect(response.headers.get('content-type')).toBe('application/json');
        expect(response.headers.get('x-run')).toBe('1');
        expect(response.headers.get('x-served-by')).toBe(router);
      }
      expect(runs.get(id)).toBe(1);
    }
  });
});

describe.each(ROUTERS)('CORS on the %s router: HEAD and preflight', (router) => {
  const served: string[] = [];
  const target = on('/cors', router);
  let app: TestApp;
  beforeAll(async () => {
    app = await startApp({
      routes: [
        route({ method: 'GET', path: target.route }, (ctx) => {
          served.push(`${ctx.request.method} ${servedBy(ctx.request)}`);
          return { hello: 'cors ✓' };
        }),
      ],
      config: { cors: { origin: [ORIGIN] } },
    });
  });
  afterAll(() => app.stop());
  beforeEach(() => {
    served.length = 0;
  });

  // @behaviour METHOD-005 CORS-005 MATCH-010
  test('a HEAD from an allowed origin carries the CORS headers and the GET Content-Length, no body', async () => {
    const head = await expectHeadLikeGet(app, target.path(), { headers: { origin: ORIGIN } });
    expect(head.headers.get('access-control-allow-origin')).toBe(ORIGIN);
    expect(head.headers.get('vary')).toContain('Origin');
    expect(served).toEqual([`GET ${router}`, `HEAD ${router}`]);
  });

  // Control: a preflight asking about HEAD is not a HEAD request and never reaches the route.
  // @behaviour CORS-009
  test('a preflight for HEAD is answered 204 with CORS headers and no body, without running the route', async () => {
    const preflight = await app.fetch(target.path(), {
      method: 'OPTIONS',
      headers: { origin: ORIGIN, 'access-control-request-method': 'HEAD' },
    });
    expect(preflight.status).toBe(204);
    expect(preflight.headers.get('access-control-allow-origin')).toBe(ORIGIN);
    expect(await preflight.text()).toBe('');
    expect(served).toEqual([]);
  });
});
