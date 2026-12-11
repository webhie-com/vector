// The request context a handler sees, through a real server (docs/routing.md "Request Fields" and
// "Params, Query, Cookies", docs/typescript.md "Schema-Inferred Input Types"). Query and cookie
// parsing runs on both routers, so those tests run across the router matrix; the handler reports
// what it saw in the `x-ctx` header (URI-encoded JSON) so the HEAD variant can be checked too.
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { z } from 'zod';
import { createResponse, route, type VectorContext } from '../../../src/index';
import { authenticate, routerMatrix, servedBy, startApp, type TestApp, users } from '../../harness';

/** What a handler observed: own keys, values and the prototype of each parsed object. */
function describeContext(ctx: VectorContext) {
  const shape = (value: Record<string, unknown>) => ({
    keys: Object.getOwnPropertyNames(value).sort(),
    plainPrototype: Object.getPrototypeOf(value) === Object.prototype,
    values: { ...value },
  });
  return {
    params: shape(ctx.params as Record<string, unknown>),
    query: shape(ctx.query as Record<string, unknown>),
    cookies: shape(ctx.cookies as Record<string, unknown>),
  };
}
type Observed = ReturnType<typeof describeContext>;

describe.each(routerMatrix('/ctx'))('query and cookies, $name', (variant) => {
  let app: TestApp;
  beforeAll(async () => {
    app = await startApp({
      routes: [
        route({ method: 'GET', path: variant.route }, (ctx) =>
          createResponse(200, null, {
            headers: {
              'x-ctx': encodeURIComponent(JSON.stringify(describeContext(ctx))),
              'x-served-by': servedBy(ctx.request),
            },
          })
        ),
      ],
    });
  });
  afterAll(() => app.stop());

  const observe = async (search: string, headers?: Record<string, string>): Promise<Observed> => {
    const res = await app.fetch(`${variant.path('1')}${search}`, { method: variant.method, headers });
    expect(res.status).toBe(200);
    expect(res.headers.get('x-served-by')).toBe(variant.router);
    await res.arrayBuffer();
    return JSON.parse(decodeURIComponent(res.headers.get('x-ctx') as string));
  };

  // @behaviour CTX-003 CTX-009
  test('query and cookies are {} without a query string or cookie header', async () => {
    const seen = await observe('');
    expect(seen.query).toEqual({ keys: [], plainPrototype: true, values: {} });
    expect(seen.cookies).toEqual({ keys: [], plainPrototype: true, values: {} });
  });

  // @behaviour CTX-003 CTX-004
  test('the query is parsed and repeated keys accumulate into arrays', async () => {
    const seen = await observe('?page=2&tag=a&tag=b&tag=c&q=hello%20world');
    expect(seen.query.values).toEqual({ page: '2', tag: ['a', 'b', 'c'], q: 'hello world' });
  });

  // @behaviour CTX-005
  test('prototype-named query keys become plain own properties', async () => {
    const seen = await observe('?constructor=a&toString=b&__proto__=c');
    expect(seen.query.keys).toEqual(['__proto__', 'constructor', 'toString']);
    expect(seen.query.plainPrototype).toBe(true);
    expect(seen.query.values).toEqual({ constructor: 'a', toString: 'b', ['__proto__']: 'c' });
  });

  // @behaviour CTX-006 CTX-007
  test('cookies are parsed without decoding and the first duplicate wins (RFC 6265 §5.4)', async () => {
    const seen = await observe('', { cookie: 'session=first; encoded=a%20b; session=second' });
    expect(seen.cookies.values).toEqual({ session: 'first', encoded: 'a%20b' });

    const tossed = await observe('', { cookie: 'session=specific; session=tossed' });
    expect(tossed.cookies.values).toEqual({ session: 'specific' });
  });

  // @behaviour CTX-008
  test('cookies named __proto__ or constructor are plain own properties', async () => {
    const seen = await observe('', { cookie: '__proto__=polluted; constructor=c; ok=1' });
    expect(seen.cookies.keys).toEqual(['__proto__', 'constructor', 'ok']);
    expect(seen.cookies.plainPrototype).toBe(true);
    expect(seen.cookies.values).toEqual({ ['__proto__']: 'polluted', constructor: 'c', ok: '1' });
  });
});

describe('request, params and content', () => {
  let app: TestApp;
  beforeAll(async () => {
    app = await startApp({
      routes: [
        route({ method: 'GET', path: '/no-params' }, (ctx) => ({
          params: ctx.params,
          keys: Object.keys(ctx.params),
          router: servedBy(ctx.request),
        })),
        route({ method: 'POST', path: '/request/:id' }, async (ctx) => ({
          isRequest: ctx.request instanceof Request,
          method: ctx.request.method,
          url: ctx.request.url,
          header: ctx.request.headers.get('x-probe'),
        })),
        route({ method: 'GET', path: '/content' }, (ctx) =>
          createResponse(
            200,
            { content: ctx.content ?? 'undefined' },
            {
              headers: { 'x-content': String(ctx.content === undefined) },
            }
          )
        ),
      ],
    });
  });
  afterAll(() => app.stop());

  // @behaviour CTX-001
  test('ctx.request is the native Request', async () => {
    const res = await app.fetch('/request/7?x=1', { method: 'POST', headers: { 'x-probe': 'yes' } });
    expect(await res.json()).toEqual({
      isRequest: true,
      method: 'POST',
      url: `${app.url}/request/7?x=1`,
      header: 'yes',
    });
  });

  // @behaviour CTX-002
  test('ctx.params is {} on a route without params, on both routers', async () => {
    for (const [path, router] of [
      ['/no-params', 'native'],
      ['/no-params/', 'js'],
    ]) {
      expect(await (await app.fetch(path as string)).json()).toEqual({ params: {}, keys: [], router });
    }
  });

  // @behaviour CTX-014
  test('ctx.content is undefined for GET and HEAD, even when the request carries a JSON body', async () => {
    // `fetch` refuses a GET body, so send one over a raw socket.
    const raw = await rawRequest(
      app.url,
      'GET /content HTTP/1.1\r\nHost: x\r\nContent-Type: application/json\r\nContent-Length: 7\r\nConnection: close\r\n\r\n{"a":1}'
    );
    expect(raw).toMatch(/^HTTP\/1\.1 200/);
    expect(raw).toContain('{"content":"undefined"}');

    const head = await app.fetch('/content', { method: 'HEAD', headers: { 'content-type': 'application/json' } });
    expect(head.status).toBe(200);
    expect(head.headers.get('x-content')).toBe('true');
  });
});

/** Send `text` to the server over TCP and resolve with everything it answers until it closes. */
async function rawRequest(url: string, text: string): Promise<string> {
  const { hostname, port } = new URL(url);
  const decoder = new TextDecoder();
  let answer = '';
  const { promise, resolve, reject } = Promise.withResolvers<string>();
  const socket = await Bun.connect({
    hostname,
    port: Number(port),
    socket: {
      data(_socket, chunk) {
        answer += decoder.decode(chunk, { stream: true });
      },
      close() {
        resolve(answer);
      },
      error(_socket, error) {
        reject(error);
      },
    },
  });
  socket.write(text);
  return promise;
}

type StateReply = { seenOnArrival: Record<string, unknown>; custom: string | null };

describe('ctx.state and custom fields', () => {
  let app: TestApp;
  const handlerStates: unknown[] = [];
  beforeAll(async () => {
    app = await startApp({
      routes: [
        route({ method: 'GET', path: '/state' }, (ctx) => {
          handlerStates.push(ctx.state);
          const seenOnArrival = { ...ctx.state };
          ctx.state.fromHandler = ctx.request.headers.get('x-mark');
          return {
            seenOnArrival,
            custom: (ctx as unknown as { tenant?: string }).tenant ?? null,
          };
        }),
      ],
      config: {
        before: [
          (ctx) => {
            ctx.state.requestId = ctx.request.headers.get('x-mark');
            (ctx as unknown as { tenant: string }).tenant = `tenant-of-${ctx.request.headers.get('x-mark')}`;
          },
        ],
        after: [
          (response, ctx) => {
            response.headers.set('x-state', JSON.stringify(ctx.state));
            return response;
          },
        ],
      },
    });
  });
  afterAll(() => app.stop());

  // @behaviour CTX-010
  test('state is a fresh {} per request: before writes reach the handler and after, and never another request', async () => {
    const first = await app.fetch('/state', { headers: { 'x-mark': 'one' } });
    const second = await app.fetch('/state', { headers: { 'x-mark': 'two' } });

    expect(((await first.json()) as StateReply).seenOnArrival).toEqual({ requestId: 'one' });
    expect(((await second.json()) as StateReply).seenOnArrival).toEqual({ requestId: 'two' });
    expect(JSON.parse(first.headers.get('x-state') as string)).toEqual({ requestId: 'one', fromHandler: 'one' });
    expect(JSON.parse(second.headers.get('x-state') as string)).toEqual({ requestId: 'two', fromHandler: 'two' });
    const [stateOne, stateTwo] = handlerStates.slice(-2);
    expect(stateOne).not.toBe(stateTwo);
  });

  // @behaviour CTX-017
  test('a custom top-level property set by before middleware is visible to the handler', async () => {
    const res = await app.fetch('/state', { headers: { 'x-mark': 'acme' } });
    expect(((await res.json()) as StateReply).custom).toBe('tenant-of-acme');
  });
});

// @behaviour CTX-018
test('before, auth, the handler and after all receive the same request context', async () => {
  const seen: { stage: string; context: unknown }[] = [];
  const record = (stage: string, context: unknown) => {
    seen.push({ stage, context });
  };
  await using app = await startApp({
    routes: [
      route({ method: 'GET', path: '/stages', auth: true }, (ctx) => {
        record('handler', ctx);
        return { ok: true };
      }),
    ],
    config: {
      before: [(ctx) => record('before', ctx)],
      auth: (ctx, routeInfo) => {
        record('auth', ctx);
        return authenticate(ctx, routeInfo);
      },
      after: [
        (response, ctx) => {
          record('after', ctx);
          return response;
        },
      ],
    },
  });

  const res = await app.fetch('/stages?probe=1', { headers: users.alice.headers });
  expect(res.status).toBe(200);
  expect(seen.map((entry) => entry.stage)).toEqual(['before', 'auth', 'handler', 'after']);
  const context = seen[0]!.context as VectorContext;
  expect(context).not.toBeInstanceOf(Request);
  expect(context.request).toBeInstanceOf(Request);
  expect(new URL(context.request.url).searchParams.get('probe')).toBe('1');
  for (const entry of seen) {
    expect(entry.context).toBe(context);
  }
});

describe('validated input', () => {
  const input = z.object({
    params: z.object({ id: z.coerce.number() }),
    query: z.object({ active: z.coerce.boolean(), page: z.coerce.number().default(1) }),
    cookies: z.object({ theme: z.string().transform((value) => value.toUpperCase()) }),
    body: z.object({ name: z.string().trim(), tags: z.array(z.string()).default([]) }),
  });
  let app: TestApp;
  beforeAll(async () => {
    app = await startApp({
      routes: [
        route({ method: 'POST', path: '/users/:id', schema: { input } }, (ctx) => ({
          raw: { params: ctx.params, query: ctx.query, cookies: ctx.cookies, content: ctx.content },
          validated: ctx.validatedInput,
        })),
      ],
    });
  });
  afterAll(() => app.stop());

  const send = async () => {
    const res = await app.fetch('/users/42?active=true', {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie: 'theme=dark' },
      body: JSON.stringify({ name: '  Ada  ' }),
    });
    return (await res.json()) as { raw: unknown; validated: unknown };
  };

  // @behaviour CTX-012
  test('ctx.validatedInput holds the validator output with coercions, defaults and transforms', async () => {
    const { validated } = await send();
    expect(validated).toMatchObject({
      params: { id: 42 },
      query: { active: true, page: 1 },
      cookies: { theme: 'DARK' },
      body: { name: 'Ada', tags: [] },
    });
  });

  // @behaviour CTX-011
  test('params, query, cookies and content keep their raw values', async () => {
    const { raw } = await send();
    expect(raw).toEqual({
      params: { id: '42' },
      query: { active: 'true' },
      cookies: { theme: 'dark' },
      content: { name: '  Ada  ' },
    });
  });
});
