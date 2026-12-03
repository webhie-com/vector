import { describe, expect, it } from 'bun:test';
import { AuthManager } from '../../../src/auth/protected';
import { CacheManager } from '../../../src/cache/manager';
import { VectorRouter } from '../../../src/core/router';
import { MiddlewareManager } from '../../../src/middleware/manager';

function makeRouter() {
  const middleware = new MiddlewareManager();
  const auth = new AuthManager();
  const cache = new CacheManager();
  return {
    router: new VectorRouter(middleware, auth, cache),
    auth,
    cache,
    middleware,
  };
}

function jsonRequest(url: string, method = 'POST', body?: object) {
  return new Request(url, {
    method,
    headers: { 'content-type': 'application/json' },
    ...(method !== 'GET' && { body: body ? JSON.stringify(body) : undefined }),
  });
}

describe('Router — request body parsing', () => {
  it('exposes params/query/cookies on context for non-schema routes', async () => {
    const { router } = makeRouter();
    let captured: any;

    router.route({ method: 'GET', path: '/ctx/:id', expose: true }, async (ctx) => {
      captured = {
        params: ctx.params,
        query: ctx.query,
        cookies: ctx.cookies,
      };
      return { ok: true };
    });

    const response = await router.handle(
      new Request('http://localhost/ctx/abc?page=2&page=3', {
        headers: { cookie: 'session=xyz; theme=dark' },
      })
    );

    expect(response.status).toBe(200);
    expect(captured).toEqual({
      params: { id: 'abc' },
      query: { page: ['2', '3'] },
      cookies: { session: 'xyz', theme: 'dark' },
    });
  });

  it('parses JSON body on POST', async () => {
    const { router } = makeRouter();
    let captured: any;

    router.route({ method: 'POST', path: '/data', expose: true }, async (req) => {
      captured = req.content;
      return { ok: true };
    });

    await router.handle(jsonRequest('http://localhost/data', 'POST', { name: 'Alice' }));
    expect(captured).toEqual({ name: 'Alice' });
  });

  it('parses application/x-www-form-urlencoded body', async () => {
    const { router } = makeRouter();
    let captured: any;

    router.route({ method: 'POST', path: '/form', expose: true }, async (req) => {
      captured = req.content;
      return { ok: true };
    });

    const req = new Request('http://localhost/form', {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: 'username=bob&age=30',
    });
    await router.handle(req);

    expect(captured).toMatchObject({ username: 'bob', age: '30' });
  });

  it('parses plain text body', async () => {
    const { router } = makeRouter();
    let captured: any;

    router.route({ method: 'POST', path: '/text', expose: true }, async (req) => {
      captured = req.content;
      return { ok: true };
    });

    const req = new Request('http://localhost/text', {
      method: 'POST',
      headers: { 'content-type': 'text/plain' },
      body: 'hello world',
    });
    await router.handle(req);

    expect(captured).toBe('hello world');
  });

  it('does not throw when content field is readonly during body parse', async () => {
    const { router } = makeRouter();
    let captured: any;

    router.route({ method: 'POST', path: '/readonly-content-parse', expose: true }, async (req) => {
      captured = {
        content: req.content,
      };
      return { ok: true };
    });

    const req = new Request('http://localhost/readonly-content-parse', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'Alice' }),
    });
    Object.defineProperty(req, 'content', {
      value: 'locked',
      writable: false,
      configurable: true,
    });

    const res = await router.handle(req);

    expect(res.status).toBe(200);
    expect(captured.content).toEqual({ name: 'Alice' });
  });

  it('does not parse body for GET requests', async () => {
    const { router } = makeRouter();
    let captured: any = 'untouched';

    router.route({ method: 'GET', path: '/read', expose: true }, async (req) => {
      captured = req.content;
      return { ok: true };
    });

    await router.handle(new Request('http://localhost/read'));
    expect(captured).toBeUndefined();
  });

  it('skips parsing when rawRequest is true', async () => {
    const { router } = makeRouter();
    let captured: any = 'untouched';

    router.route({ method: 'POST', path: '/raw', expose: true, rawRequest: true }, async (req) => {
      captured = req.content;
      return new Response('ok');
    });

    await router.handle(jsonRequest('http://localhost/raw', 'POST', { x: 1 }));
    expect(captured).toBeUndefined();
  });

  it('parses +json and mixed-case JSON media types', async () => {
    const { router } = makeRouter();
    const seen: any = {};

    router.route({ method: 'POST', path: '/media-types', expose: true }, async (req) => {
      seen.content = req.content;
      return { ok: true };
    });

    await router.handle(
      new Request('http://localhost/media-types', {
        method: 'POST',
        headers: { 'content-type': 'application/vnd.api+json' },
        body: JSON.stringify({ data: 'vnd' }),
      })
    );
    expect(seen.content).toEqual({ data: 'vnd' });

    await router.handle(
      new Request('http://localhost/media-types', {
        method: 'POST',
        headers: { 'content-type': 'Application/JSON; charset=utf-8' },
        body: JSON.stringify({ data: 'mixed' }),
      })
    );
    expect(seen.content).toEqual({ data: 'mixed' });
  });

  it('returns 400 for malformed JSON without running the handler', async () => {
    const { router } = makeRouter();
    let handlerRan = false;

    router.route({ method: 'POST', path: '/malformed-json', expose: true }, async () => {
      handlerRan = true;
      return { ok: true };
    });

    const response = await router.handle(
      new Request('http://localhost/malformed-json', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: '{bad',
      })
    );

    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({ message: 'Malformed JSON body', statusCode: 400 });
    expect(handlerRan).toBe(false);
  });

  it('parses an empty JSON body as undefined content', async () => {
    const { router } = makeRouter();
    let seen: any = 'untouched';

    router.route({ method: 'POST', path: '/empty-json', expose: true }, async (req) => {
      seen = req.content;
      return { ok: true };
    });

    const response = await router.handle(
      new Request('http://localhost/empty-json', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: '',
      })
    );

    expect(response.status).toBe(200);
    expect(seen).toBeUndefined();
  });

  it('collects repeated urlencoded fields into arrays', async () => {
    const { router } = makeRouter();
    let captured: any;

    router.route({ method: 'POST', path: '/form-repeats', expose: true }, async (req) => {
      captured = req.content;
      return { ok: true };
    });

    await router.handle(
      new Request('http://localhost/form-repeats', {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: 'a=1&a=2',
      })
    );

    expect(captured).toEqual({ a: ['1', '2'] });
  });

  it('does not read unknown media type bodies, leaving the stream for the handler', async () => {
    const { router } = makeRouter();
    let seen: any = 'untouched';
    let bodyBytes: number[] = [];

    router.route({ method: 'POST', path: '/octet-unread', expose: true }, async (req) => {
      seen = req.content;
      bodyBytes = Array.from(new Uint8Array(await req.request.arrayBuffer()));
      return { ok: true };
    });

    const response = await router.handle(
      new Request('http://localhost/octet-unread', {
        method: 'POST',
        headers: { 'content-type': 'application/octet-stream' },
        body: new Uint8Array([0, 255, 1, 2]),
      })
    );

    expect(response.status).toBe(200);
    expect(seen).toBeUndefined();
    expect(bodyBytes).toEqual([0, 255, 1, 2]);
  });

  it('exposes prototype-named query keys as own properties', async () => {
    const { router } = makeRouter();
    let captured: any;

    router.route({ method: 'GET', path: '/query-prototype', expose: true }, async (req) => {
      captured = req.query;
      return { ok: true };
    });

    await router.handle(new Request('http://localhost/query-prototype?constructor=a&toString=b&__proto__=c'));

    expect(Object.getPrototypeOf(captured)).toBe(Object.prototype);
    expect(Object.keys(captured).sort()).toEqual(['__proto__', 'constructor', 'toString']);
    expect(Object.hasOwn(captured, '__proto__')).toBe(true);
    expect(captured.constructor).toBe('a');
    expect(captured.toString).toBe('b');
    expect(captured.__proto__).toBe('c');
  });

  it('exposes prototype-named cookie names as own properties', async () => {
    const { router } = makeRouter();
    let captured: any;

    router.route({ method: 'GET', path: '/cookie-prototype', expose: true }, async (req) => {
      captured = req.cookies;
      return { ok: true };
    });

    await router.handle(
      new Request('http://localhost/cookie-prototype', { headers: { cookie: 'constructor=a; __proto__=c' } })
    );

    expect(Object.getPrototypeOf(captured)).toBe(Object.prototype);
    expect(Object.keys(captured).sort()).toEqual(['__proto__', 'constructor']);
    expect(Object.hasOwn(captured, '__proto__')).toBe(true);
    expect(captured.constructor).toBe('a');
    expect(captured.__proto__).toBe('c');
  });
});
