import { describe, expect, it } from 'bun:test';
import { AuthManager } from '../../../src/auth/protected';
import { CacheManager } from '../../../src/cache/manager';
import { VectorRouter } from '../../../src/core/router';
import { APIError, createResponse } from '../../../src/http';
import { MiddlewareManager } from '../../../src/middleware/manager';
import { type DefaultAuthUser, type StandardSchemaV1 } from '../../../src/types';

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

function standardSchema<TOutput = unknown>(
  validate: StandardSchemaV1<unknown, TOutput>['~standard']['validate']
): StandardSchemaV1<unknown, TOutput> {
  return {
    '~standard': {
      version: 1 as const,
      vendor: 'test',
      validate,
    },
  };
}

describe('Router — caching integration', () => {
  it('caches handler result with numeric ttl', async () => {
    const { router } = makeRouter();
    let callCount = 0;

    router.route({ method: 'GET', path: '/cached', expose: true, cache: 60 }, async () => {
      callCount++;
      return { value: callCount };
    });

    await router.handle(new Request('http://localhost/cached'));
    await router.handle(new Request('http://localhost/cached'));

    expect(callCount).toBe(1);
  });

  it('caches handler result with object ttl', async () => {
    const { router } = makeRouter();
    let callCount = 0;

    router.route({ method: 'GET', path: '/cached-obj', expose: true, cache: { ttl: 60 } }, async () => {
      callCount++;
      return { value: callCount };
    });

    await router.handle(new Request('http://localhost/cached-obj'));
    await router.handle(new Request('http://localhost/cached-obj'));

    expect(callCount).toBe(1);
  });

  it('preserves binary response bodies when cached', async () => {
    const { router } = makeRouter();
    let callCount = 0;

    router.route({ method: 'GET', path: '/cached-binary', expose: true, cache: { ttl: 60 } }, async () => {
      callCount += 1;
      return new Response(new Uint8Array([0, 255, 1, 2]), {
        headers: { 'content-type': 'application/octet-stream' },
      });
    });

    const first = await router.handle(new Request('http://localhost/cached-binary'));
    const second = await router.handle(new Request('http://localhost/cached-binary'));

    expect(callCount).toBe(1);
    expect(Array.from(new Uint8Array(await first.arrayBuffer()))).toEqual([0, 255, 1, 2]);
    expect(Array.from(new Uint8Array(await second.arrayBuffer()))).toEqual([0, 255, 1, 2]);
  });

  it('does not cache when cache is undefined', async () => {
    const { router } = makeRouter();
    let callCount = 0;

    router.route({ method: 'GET', path: '/uncached', expose: true, cache: undefined }, async () => {
      callCount++;
      return { value: callCount };
    });

    await router.handle(new Request('http://localhost/uncached'));
    await router.handle(new Request('http://localhost/uncached'));

    expect(callCount).toBe(2);
  });

  it('applies cache to checkpoint-forwarded responses with version-isolated keys', async () => {
    const { router, cache } = makeRouter();
    const store = new Map<string, unknown>();
    const seenKeys: string[] = [];
    let liveCalls = 0;
    let checkpointCalls = 0;

    cache.setCacheHandler(async (key, factory) => {
      seenKeys.push(key);
      if (store.has(key)) {
        return store.get(key);
      }
      const value = await factory();
      store.set(key, value);
      return value;
    });

    router.route({ method: 'GET', path: '/cached-checkpoint', expose: true, cache: 30 }, async () => {
      liveCalls += 1;
      return { source: 'live', call: liveCalls };
    });

    router.setCheckpointGateway({
      handle: async (request: Request) => {
        const version = request.headers.get('x-vector-checkpoint-version');
        if (!version) {
          return null;
        }
        checkpointCalls += 1;
        return Response.json({ source: 'checkpoint', version, call: checkpointCalls });
      },
      getRequestedVersion: (request: Request) => request.headers.get('x-vector-checkpoint-version'),
    } as any);

    const live1 = await router.handle(new Request('http://localhost/cached-checkpoint'));
    const live2 = await router.handle(new Request('http://localhost/cached-checkpoint'));
    expect(await live1.json()).toEqual({ source: 'live', call: 1 });
    expect(await live2.json()).toEqual({ source: 'live', call: 1 });
    expect(liveCalls).toBe(1);

    const tagged1 = await router.handle(
      new Request('http://localhost/cached-checkpoint', {
        headers: { 'x-vector-checkpoint-version': '1.0.0' },
      })
    );
    const tagged2 = await router.handle(
      new Request('http://localhost/cached-checkpoint', {
        headers: { 'x-vector-checkpoint-version': '1.0.0' },
      })
    );
    expect(await tagged1.json()).toEqual({ source: 'checkpoint', version: '1.0.0', call: 1 });
    expect(await tagged2.json()).toEqual({ source: 'checkpoint', version: '1.0.0', call: 1 });
    expect(checkpointCalls).toBe(1);

    expect(seenKeys.some((key) => key.includes(':checkpoint=1.0.0'))).toBe(true);
    expect(seenKeys.some((key) => !key.includes(':checkpoint='))).toBe(true);
  });

  it('isolates cached entries per sub claim on auth routes', async () => {
    const { router, auth, cache } = makeRouter();
    const store = new Map<string, unknown>();
    const seenKeys: string[] = [];
    let callCount = 0;

    cache.setCacheHandler(async (key, factory) => {
      seenKeys.push(key);
      if (store.has(key)) {
        return store.get(key);
      }
      const value = await factory();
      store.set(key, value);
      return value;
    });

    auth.setProtectedHandler(
      async (ctx: any) =>
        ({
          sub: ctx.request.headers.get('authorization') === 'token-b' ? 'user-b' : 'user-a',
        }) as unknown as DefaultAuthUser
    );

    router.route({ method: 'GET', path: '/me', expose: true, auth: true, cache: 60 }, async (ctx: any) => {
      callCount += 1;
      return { sub: ctx.authUser.sub, call: callCount };
    });

    const a1 = await router.handle(new Request('http://localhost/me', { headers: { authorization: 'token-a' } }));
    const a2 = await router.handle(new Request('http://localhost/me', { headers: { authorization: 'token-a' } }));
    const b1 = await router.handle(new Request('http://localhost/me', { headers: { authorization: 'token-b' } }));

    expect(await a1.json()).toEqual({ sub: 'user-a', call: 1 });
    expect(await a2.json()).toEqual({ sub: 'user-a', call: 1 });
    expect(await b1.json()).toEqual({ sub: 'user-b', call: 2 });
    expect(callCount).toBe(2);
    expect(new Set(seenKeys).size).toBe(2);
  });

  it('bypasses cache and warns once when an auth route exposes no identity', async () => {
    const { router, auth } = makeRouter();
    const originalWarn = console.warn;
    const warnings: unknown[][] = [];
    console.warn = (...args: unknown[]) => {
      warnings.push(args);
    };

    try {
      let callCount = 0;
      auth.setProtectedHandler(async () => ({}) as DefaultAuthUser);

      router.route({ method: 'GET', path: '/no-identity', expose: true, auth: true, cache: 60 }, async () => {
        callCount += 1;
        return { call: callCount };
      });

      const first = await router.handle(new Request('http://localhost/no-identity'));
      const second = await router.handle(new Request('http://localhost/no-identity'));

      expect(await first.json()).toEqual({ call: 1 });
      expect(await second.json()).toEqual({ call: 2 });
      expect(callCount).toBe(2);
      expect(warnings).toHaveLength(1);
      expect(String(warnings[0]![0])).toContain('/no-identity');
    } finally {
      console.warn = originalWarn;
    }
  });

  it('ignores cache on non-GET routes without a key function and warns at registration', async () => {
    const { router } = makeRouter();
    const originalWarn = console.warn;
    const warnings: unknown[][] = [];
    console.warn = (...args: unknown[]) => {
      warnings.push(args);
    };

    try {
      let callCount = 0;
      router.route({ method: 'POST', path: '/echo', expose: true, cache: 60 }, async (ctx: any) => {
        callCount += 1;
        return { echo: ctx.content, call: callCount };
      });

      expect(warnings).toHaveLength(1);
      expect(String(warnings[0]![0])).toBe(
        '[vector] cache ignored for POST /echo: non-GET routes need cache.key as a function'
      );

      const first = await router.handle(jsonRequest('http://localhost/echo', 'POST', { value: 'a' }));
      const second = await router.handle(jsonRequest('http://localhost/echo', 'POST', { value: 'b' }));

      expect(await first.json()).toEqual({ echo: { value: 'a' }, call: 1 });
      expect(await second.json()).toEqual({ echo: { value: 'b' }, call: 2 });
      expect(callCount).toBe(2);
    } finally {
      console.warn = originalWarn;
    }
  });

  it('caches non-GET routes only when cache.key is a function', async () => {
    const { router, cache } = makeRouter();
    const store = new Map<string, unknown>();
    const seenKeys: string[] = [];
    let callCount = 0;

    cache.setCacheHandler(async (key, factory) => {
      seenKeys.push(key);
      if (store.has(key)) {
        return store.get(key);
      }
      const value = await factory();
      store.set(key, value);
      return value;
    });

    router.route(
      {
        method: 'POST',
        path: '/sum',
        expose: true,
        cache: { ttl: 60, key: (ctx: any) => JSON.stringify(ctx.content) },
      },
      async (ctx: any) => {
        callCount += 1;
        return { sum: ctx.content.a + ctx.content.b, call: callCount };
      }
    );

    const first = await router.handle(jsonRequest('http://localhost/sum', 'POST', { a: 1, b: 2 }));
    const repeat = await router.handle(jsonRequest('http://localhost/sum', 'POST', { a: 1, b: 2 }));
    const other = await router.handle(jsonRequest('http://localhost/sum', 'POST', { a: 5, b: 5 }));

    expect(await first.json()).toEqual({ sum: 3, call: 1 });
    expect(await repeat.json()).toEqual({ sum: 3, call: 1 });
    expect(await other.json()).toEqual({ sum: 10, call: 2 });
    expect(callCount).toBe(2);
    expect(new Set(seenKeys).size).toBe(2);
    expect(seenKeys[0]).toContain('"POST"');
    expect(seenKeys[0]).toContain('"/sum"');
  });

  it('never caches validation failures even when an explicit string key ignores the query', async () => {
    const { router } = makeRouter();
    let callCount = 0;

    const input = standardSchema((value: any) => {
      const page = Number(value?.query?.page);
      return Number.isInteger(page)
        ? { value: { query: { page } } }
        : { issues: [{ message: 'page must be an integer', path: ['query', 'page'] }] };
    });

    router.route(
      {
        method: 'GET',
        path: '/products',
        expose: true,
        cache: { ttl: 60, key: 'products' },
        schema: { input },
      },
      async () => {
        callCount += 1;
        return { items: ['a'] };
      }
    );

    const invalid = await router.handle(new Request('http://localhost/products?page=abc'));
    expect(invalid.status).toBe(422);

    const valid = await router.handle(new Request('http://localhost/products?page=2'));
    expect(valid.status).toBe(200);
    expect(await valid.json()).toEqual({ items: ['a'] });
    expect(callCount).toBe(1);
  });

  it('runs the handler on every request and per-client cookies when the response sets cookies', async () => {
    const { router } = makeRouter();
    let callCount = 0;

    router.route({ method: 'GET', path: '/session', expose: true, cache: 60 }, async () => {
      callCount += 1;
      return createResponse(200, { ok: true }, { cookies: [{ name: 'sid', value: `session-${callCount}` }] });
    });

    const first = await router.handle(new Request('http://localhost/session'));
    const second = await router.handle(new Request('http://localhost/session'));

    expect(callCount).toBe(2);
    expect(first.headers.get('set-cookie')).toContain('sid=session-1');
    expect(second.headers.get('set-cookie')).toContain('sid=session-2');
  });

  it('does not cache non-2xx responses', async () => {
    const { router } = makeRouter();
    let callCount = 0;

    router.route({ method: 'GET', path: '/fail', expose: true, cache: 60 }, async () => {
      callCount += 1;
      return createResponse(500, { error: true, message: 'boom' });
    });

    const first = await router.handle(new Request('http://localhost/fail'));
    const second = await router.handle(new Request('http://localhost/fail'));

    expect(first.status).toBe(500);
    expect(second.status).toBe(500);
    expect(callCount).toBe(2);
  });

  it('does not cache thrown APIErrors', async () => {
    const { router } = makeRouter();
    let callCount = 0;

    router.route({ method: 'GET', path: '/throw', expose: true, cache: 60 }, async () => {
      callCount += 1;
      throw APIError.notFound('Missing');
    });

    const first = await router.handle(new Request('http://localhost/throw'));
    const second = await router.handle(new Request('http://localhost/throw'));

    expect(first.status).toBe(404);
    expect(second.status).toBe(404);
    expect(callCount).toBe(2);
  });

  it('does not cache responses with cache-control no-store or private', async () => {
    const { router } = makeRouter();
    let callCount = 0;

    router.route({ method: 'GET', path: '/no-store', expose: true, cache: 60 }, async () => {
      callCount += 1;
      return new Response('x', { status: 200, headers: { 'cache-control': 'no-store' } });
    });
    router.route({ method: 'GET', path: '/private', expose: true, cache: 60 }, async () => {
      callCount += 1;
      return new Response('x', { status: 200, headers: { 'cache-control': 'private, max-age=60' } });
    });

    await router.handle(new Request('http://localhost/no-store'));
    await router.handle(new Request('http://localhost/no-store'));
    await router.handle(new Request('http://localhost/private'));
    await router.handle(new Request('http://localhost/private'));

    expect(callCount).toBe(4);
  });

  it('round-trips responses through JSON-serializing custom cache handlers', async () => {
    const { router, cache } = makeRouter();
    const store = new Map<string, string>();
    let callCount = 0;

    cache.setCacheHandler(async (key, factory) => {
      const cached = store.get(key);
      if (cached !== undefined) {
        return JSON.parse(cached);
      }
      const value = await factory();
      store.set(key, JSON.stringify(value));
      return value;
    });

    router.route({ method: 'GET', path: '/created', expose: true, cache: 60 }, async () => {
      callCount += 1;
      return createResponse(201, { created: true }, { headers: { 'x-a': '1' } });
    });

    const first = await router.handle(new Request('http://localhost/created'));
    expect(first.status).toBe(201);
    expect(first.headers.get('x-a')).toBe('1');
    expect(await first.json()).toEqual({ created: true });

    const second = await router.handle(new Request('http://localhost/created'));
    expect(second.status).toBe(201);
    expect(second.headers.get('x-a')).toBe('1');
    expect(await second.json()).toEqual({ created: true });
    expect(callCount).toBe(1);
  });

  it('preserves binary response bodies through JSON-serializing custom cache handlers', async () => {
    const { router, cache } = makeRouter();
    const store = new Map<string, string>();
    let callCount = 0;

    cache.setCacheHandler(async (key, factory) => {
      const cached = store.get(key);
      if (cached !== undefined) {
        return JSON.parse(cached);
      }
      const value = await factory();
      store.set(key, JSON.stringify(value));
      return value;
    });

    router.route({ method: 'GET', path: '/cached-binary-json', expose: true, cache: { ttl: 60 } }, async () => {
      callCount += 1;
      return new Response(new Uint8Array([0, 255, 1, 2]), {
        headers: { 'content-type': 'application/octet-stream' },
      });
    });

    const first = await router.handle(new Request('http://localhost/cached-binary-json'));
    const second = await router.handle(new Request('http://localhost/cached-binary-json'));

    expect(callCount).toBe(1);
    expect(Array.from(new Uint8Array(await first.arrayBuffer()))).toEqual([0, 255, 1, 2]);
    expect(Array.from(new Uint8Array(await second.arrayBuffer()))).toEqual([0, 255, 1, 2]);
  });

  it('bounds the in-memory cache with maxEntries under high query cardinality', async () => {
    const cache = new CacheManager({ maxEntries: 100 });
    const router = new VectorRouter(new MiddlewareManager(), new AuthManager(), cache);
    let callCount = 0;

    router.route({ method: 'GET', path: '/r', expose: true, cache: 60 }, async () => {
      callCount += 1;
      return { call: callCount };
    });

    for (let i = 0; i < 5000; i++) {
      await router.handle(new Request(`http://localhost/r?r=${i}`));
    }

    expect(cache.size).toBeLessThanOrEqual(100);

    const before = callCount;
    const recent = await router.handle(new Request('http://localhost/r?r=4999'));
    expect(recent.status).toBe(200);
    expect(callCount).toBe(before);
  });

  it('does not cache checkpoint gateway 503 responses and serves the later 200 within TTL', async () => {
    const { router, cache } = makeRouter();
    let versionAvailable = false;
    let gatewayCalls = 0;

    router.setCheckpointGateway({
      handle: async () => {
        gatewayCalls += 1;
        if (!versionAvailable) {
          return new Response('version unavailable', { status: 503 });
        }
        return new Response(JSON.stringify({ ok: true }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      },
      getRequestedVersion: (request: Request) => request.headers.get('x-vector-checkpoint-version'),
      getCacheKeyOverrideValue: (request: Request) => {
        const version = request.headers.get('x-vector-checkpoint-version');
        return version ? `x-vector-checkpoint-version:${version}` : null;
      },
    } as any);

    router.route({ method: 'GET', path: '/cached-checkpoint-503', expose: true, cache: 60 }, async () => ({
      source: 'live',
    }));

    const request = () =>
      new Request('http://localhost/cached-checkpoint-503', {
        headers: { 'x-vector-checkpoint-version': '1.0.0' },
      });

    const unavailable = await router.handle(request());
    expect(unavailable.status).toBe(503);
    expect(cache.size).toBe(0);

    versionAvailable = true;
    const available = await router.handle(request());
    expect(available.status).toBe(200);
    expect(await available.json()).toEqual({ ok: true });

    const before = gatewayCalls;
    const cached = await router.handle(request());
    expect(cached.status).toBe(200);
    expect(await cached.json()).toEqual({ ok: true });
    expect(gatewayCalls).toBe(before);
  });
});
