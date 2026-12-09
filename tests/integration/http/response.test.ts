// How handler results become HTTP responses, through a real server (docs/routing.md "Raw Request and
// Raw Response", "Custom Response Headers and Cookies" and "Request Fields"; CHANGELOG VEC-17).
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { APIError, createResponse, route } from '../../../src/index';
import { startApp, type TestApp } from '../../harness';

/** Route metadata with every kind of value a clone has to copy, including a cycle. */
function richMetadata() {
  const node: { name: string; self?: unknown } = { name: 'root' };
  node.self = node;
  return {
    owner: 'billing',
    counter: 0,
    tags: ['a'],
    created: new Date('2026-01-01T00:00:00.000Z'),
    pattern: /ab+c/gi,
    limits: new Map([['rpm', 60]]),
    roles: new Set(['admin']),
    node,
    // JSON.parse makes `__proto__` an own data property, not the prototype.
    withProtoKey: JSON.parse('{"__proto__":{"polluted":true},"plain":1}') as Record<string, unknown>,
    bare: Object.assign(Object.create(null) as Record<string, string>, { k: 'v' }),
  };
}
type RichMetadata = ReturnType<typeof richMetadata>;
const metadata = richMetadata();

/** What a handler can observe of the metadata it got. */
function observeMetadata(m: RichMetadata) {
  return {
    sameObjectAsOption: m === metadata,
    counter: m.counter,
    tags: [...m.tags],
    created: m.created instanceof Date ? m.created.toISOString() : null,
    pattern: m.pattern instanceof RegExp ? String(m.pattern) : null,
    limits: m.limits instanceof Map ? [...m.limits] : null,
    roles: m.roles instanceof Set ? [...m.roles] : null,
    node: { name: m.node.name, cycleKept: m.node.self === m.node },
    protoKey: {
      own: Object.hasOwn(m.withProtoKey, '__proto__'),
      plainPrototype: Object.getPrototypeOf(m.withProtoKey) === Object.prototype,
      plain: m.withProtoKey.plain,
    },
    bare: { nullPrototype: Object.getPrototypeOf(m.bare) === null, k: m.bare.k },
  };
}

describe('handler results', () => {
  let app: TestApp;
  beforeAll(async () => {
    app = await startApp({
      routes: [
        route({ method: 'GET', path: '/value' }, () => ({ hello: 'world', list: [1, 2] })),
        route({ method: 'POST', path: '/value' }, () => ({ created: true })),
        route({ method: 'GET', path: '/raw', rawResponse: true }, () => 'exact body'),
        route({ method: 'GET', path: '/text', responseContentType: 'text/plain' }, () => 'plain text'),
        route({ method: 'GET', path: '/xml', responseContentType: 'application/xml' }, () => '<ok/>'),
        route({ method: 'GET', path: '/text-object', responseContentType: 'text/plain' }, () => ({ a: 1 })),
        route({ method: 'GET', path: '/raw-object', rawResponse: true }, () => ({ a: 1 })),
        route({ method: 'GET', path: '/text-error', responseContentType: 'text/plain' }, () => {
          throw APIError.badRequest('readable message');
        }),
        route({ method: 'GET', path: '/response' }, () =>
          createResponse(
            201,
            { made: true },
            {
              headers: { 'x-request-id': 'req-123' },
              cookies: [
                { name: 'session', value: 'token-value', path: '/', httpOnly: true, sameSite: 'Lax', maxAge: 60 },
                'legacy=1; Path=/',
              ],
            }
          )
        ),
        route({ method: 'GET', path: '/metadata', metadata }, (ctx) => {
          const m = ctx.metadata as RichMetadata;
          const seen = observeMetadata(m);
          m.counter += 1;
          m.tags.push('mutated');
          m.created.setUTCFullYear(1999);
          m.limits.set('rpm', 1);
          m.roles.add('intruder');
          m.node.name = 'changed';
          m.withProtoKey.plain = 2;
          m.bare.k = 'changed';
          return { seen };
        }),
        route({ method: 'GET', path: '/no-metadata' }, (ctx) => ({ metadata: ctx.metadata })),
        route({ method: 'POST', path: '/logout' }, () =>
          createResponse(204, undefined, {
            headers: { 'x-logged-out': 'yes' },
            cookies: [{ name: 'session', value: '', path: '/', maxAge: 0 }],
          })
        ),
        route({ method: 'GET', path: '/every-attribute' }, () =>
          createResponse(200, null, {
            cookies: [
              {
                name: 'pref',
                value: 'dark',
                domain: 'example.com',
                path: '/app',
                expires: new Date('2030-01-02T03:04:05.000Z'),
                sameSite: 'None',
                partitioned: true,
                priority: 'High',
              },
            ],
          })
        ),
        route({ method: 'GET', path: '/echo-cookie' }, (ctx) =>
          createResponse(200, { ok: true }, { cookies: [{ name: 'echo', value: String(ctx.query.value) }] })
        ),
      ],
    });
  });
  afterAll(() => app.stop());

  // @behaviour RESP-001
  test('a plain value is sent as a JSON body with 200, for GET and POST', async () => {
    for (const [method, body] of [
      ['GET', { hello: 'world', list: [1, 2] }],
      ['POST', { created: true }],
    ] as const) {
      const res = await app.fetch('/value', { method });
      expect(res.status).toBe(200);
      expect(res.headers.get('content-type')).toContain('application/json');
      expect(await res.json()).toEqual(body);
    }
  });

  // @behaviour RESP-002
  test('rawResponse: true sends the returned string as the exact body', async () => {
    const res = await app.fetch('/raw');
    expect(res.status).toBe(200);
    expect(await res.text()).toBe('exact body');
  });

  // @behaviour RESP-003 COOKIE-009
  // (A custom status text is not asserted: Bun.serve always sends the standard reason phrase.)
  test('a returned Response keeps its status, headers and cookies, on both routers', async () => {
    for (const path of ['/response', '/response/']) {
      const res = await app.fetch(path);
      expect(res.status).toBe(201);
      expect(res.headers.get('x-request-id')).toBe('req-123');
      expect(await res.json()).toEqual({ made: true });
      const cookies = res.headers.getSetCookie();
      expect(cookies).toHaveLength(2);
      expect(cookies[0]).toMatch(/^session=token-value(;|$)/);
      expect(cookies[0]).toContain('HttpOnly');
      expect(cookies[0]).toContain('Max-Age=60');
      expect(cookies[1]).toBe('legacy=1; Path=/');
    }
  });

  // @behaviour RESP-003 COOKIE-009
  test('a returned 204 keeps its headers and cookies and has no body', async () => {
    const res = await app.fetch('/logout', { method: 'POST' });
    expect(res.status).toBe(204);
    expect(res.headers.get('x-logged-out')).toBe('yes');
    expect(res.headers.getSetCookie()).toEqual([expect.stringMatching(/^session=;.*Max-Age=0/)]);
    expect(await res.text()).toBe('');
  });

  // @behaviour COOKIE-009
  test('cookie attributes reach the client in the Set-Cookie header', async () => {
    const [cookie] = (await app.fetch('/every-attribute')).headers.getSetCookie();
    const attributes = (cookie as string).split('; ');
    expect(attributes[0]).toBe('pref=dark');
    expect(attributes).toEqual(
      expect.arrayContaining([
        'Domain=example.com',
        'Path=/app',
        'Expires=Wed, 02 Jan 2030 03:04:05 GMT',
        'SameSite=None',
        'Secure', // added for SameSite=None
        'Partitioned',
        'Priority=High',
      ])
    );
  });

  // @behaviour COOKIE-009 COOKIE-005
  test('a cookie value that would inject attributes is rejected and never sent', async () => {
    const safe = await app.fetch('/echo-cookie?value=abc');
    expect(safe.headers.getSetCookie()).toEqual(['echo=abc']);

    const injected = await app.fetch(`/echo-cookie?value=${encodeURIComponent('x; Domain=.evil.com')}`);
    expect(injected.status).toBe(500);
    expect(injected.headers.getSetCookie()).toEqual([]);
    expect(await injected.text()).not.toContain('evil.com');
  });

  // @behaviour RESP-004
  test('responseContentType sets the Content-Type of the response', async () => {
    const text = await app.fetch('/text');
    expect(text.headers.get('content-type')).toContain('text/plain');
    expect(await text.text()).toBe('plain text');
    const xml = await app.fetch('/xml');
    expect(xml.headers.get('content-type')).toContain('application/xml');
    expect(await xml.text()).toBe('<ok/>');
  });

  // @behaviour RESP-005 RESP-006
  test('a plain object from a non-JSON or raw route is a 500, never the body [object Object]', async () => {
    for (const path of ['/text-object', '/raw-object']) {
      const res = await app.fetch(path);
      const body = await res.text();
      expect(res.status).toBe(500);
      expect(body).not.toContain('[object Object]');
      expect(JSON.parse(body)).toMatchObject({ error: true, statusCode: 500 });
    }
  });

  // @behaviour RESP-007
  test('a thrown APIError on a non-JSON route still has a readable JSON body', async () => {
    const res = await app.fetch('/text-error');
    expect(res.status).toBe(400);
    expect(JSON.parse(await res.text())).toMatchObject({ error: true, statusCode: 400, message: 'readable message' });
  });

  // @behaviour RESP-008
  test('ctx.metadata equals the route metadata and is cloned per request', async () => {
    const original = observeMetadata(metadata);
    expect(original.sameObjectAsOption).toBe(true);
    for (let i = 0; i < 2; i += 1) {
      const { seen } = (await (await app.fetch('/metadata')).json()) as { seen: unknown };
      expect(seen).toEqual({ ...original, sameObjectAsOption: false });
    }
    // The handler's mutations reached neither the next request nor the route's own object.
    expect(observeMetadata(metadata)).toEqual(original);
  });

  // @behaviour RESP-009
  test('ctx.metadata is {} for a route without metadata', async () => {
    expect(await (await app.fetch('/no-metadata')).json()).toEqual({ metadata: {} });
  });
});
