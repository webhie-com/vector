import { describe, expect, it } from 'bun:test';
import { AuthManager } from '../../../src/auth/protected';
import { CacheManager } from '../../../src/cache/manager';
import { VectorRouter } from '../../../src/core/router';
import { APIError, createResponse } from '../../../src/http';
import { MiddlewareManager } from '../../../src/middleware/manager';
import { type DefaultAuthUser } from '../../../src/types';
import { jsonRequest, makeRouter } from '../../helpers/router';
import { standardSchema } from '../../helpers/schema';

describe('Router — caching integration', () => {
  it('caches handler result with numeric ttl', async () => {
    expect.hasAssertions();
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
    expect.hasAssertions();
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
    expect.hasAssertions();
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
    expect.hasAssertions();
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
    expect.hasAssertions();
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

  it('does not cache a cold checkpoint HEAD response under the GET key, while warm HEAD reuses cached GET (VEC-143)', async () => {
    expect.hasAssertions();
    const { router } = makeRouter();
    const seenMethods: string[] = [];

    router.route({ method: 'GET', path: '/cached-ckpt-head', expose: true, cache: 30 }, () => ({ source: 'live' }));

    router.setCheckpointGateway({
      handle: async (request: Request) => {
        if (!request.headers.get('x-vector-checkpoint-version')) {
          return null;
        }
        seenMethods.push(request.method);
        const body = JSON.stringify({ source: 'checkpoint' });
        if (request.method === 'HEAD') {
          return new Response(null, {
            status: 200,
            headers: {
              'content-type': 'application/json',
              'content-length': String(Buffer.byteLength(body)),
            },
          });
        }
        return new Response(body, {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      },
      getRequestedVersion: (request: Request) => request.headers.get('x-vector-checkpoint-version'),
    } as any);

    const headers = { 'x-vector-checkpoint-version': '1.0.0' };
    const coldHead = await router.handle(new Request('http://localhost/cached-ckpt-head', { method: 'HEAD', headers }));
    expect(coldHead.status).toBe(200);
    expect(coldHead.headers.get('content-length')).toBe(String(Buffer.byteLength('{"source":"checkpoint"}')));

    const getRes = await router.handle(new Request('http://localhost/cached-ckpt-head', { method: 'GET', headers }));
    expect(getRes.status).toBe(200);
    expect(await getRes.json()).toEqual({ source: 'checkpoint' });

    const warmHead = await router.handle(new Request('http://localhost/cached-ckpt-head', { method: 'HEAD', headers }));
    expect(warmHead.status).toBe(200);
    expect(await warmHead.json()).toEqual({ source: 'checkpoint' });

    // Cold HEAD and GET each ran the checkpoint; warm HEAD hit the cached GET entry.
    expect(seenMethods).toEqual(['HEAD', 'GET']);
  });

  it('isolates cached entries per sub claim on auth routes', async () => {
    expect.hasAssertions();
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
    expect.hasAssertions();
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
    expect.hasAssertions();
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
    expect.hasAssertions();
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
    expect.hasAssertions();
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
    expect.hasAssertions();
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
    expect.hasAssertions();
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
    expect.hasAssertions();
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

  it('does not cache cold-cache HEAD responses with null, empty string, or empty byte bodies on 200', async () => {
    const jsonBody = '{"ok":true}';
    for (const [slug, makeBody] of [
      ['null', (): string | Uint8Array | null => null],
      ['empty-str', (): string | Uint8Array | null => ''],
      ['empty-bytes', (): string | Uint8Array | null => new Uint8Array(0)],
    ] as const) {
      const { router } = makeRouter();
      let headRuns = 0;
      let getRuns = 0;

      router.route({ method: 'GET', path: `/${slug}`, expose: true, cache: 60 }, (ctx) => {
        if (ctx.request.method === 'HEAD') {
          headRuns += 1;
          return new Response(makeBody(), {
            status: 200,
            headers: { 'content-type': 'application/json', 'content-length': String(jsonBody.length) },
          });
        }
        getRuns += 1;
        return new Response(jsonBody, { status: 200, headers: { 'content-type': 'application/json' } });
      });

      const head = await router.handle(new Request(`http://localhost/${slug}`, { method: 'HEAD' }));
      expect(head.status).toBe(200);
      expect(head.headers.get('content-length')).toBe(String(jsonBody.length));

      const firstGet = await router.handle(new Request(`http://localhost/${slug}`, { method: 'GET' }));
      expect(firstGet.status).toBe(200);
      expect(await firstGet.json()).toEqual({ ok: true });

      const cachedGet = await router.handle(new Request(`http://localhost/${slug}`, { method: 'GET' }));
      expect(cachedGet.status).toBe(200);
      expect(await cachedGet.json()).toEqual({ ok: true });

      expect(headRuns).toBe(1);
      expect(getRuns).toBe(1);
    }
  });

  describe('a handler that throws while two requests wait on one cache entry (VEC-137)', () => {
    /** Two concurrent requests to a cached route whose handler throws `thrown()` once both have joined its entry. */
    async function throwWhileCoalesced(thrown: () => unknown) {
      const { router } = makeRouter();
      let runs = 0;
      let release!: () => void;
      const released = new Promise<void>((resolve) => (release = resolve));
      router.route({ method: 'GET', path: '/fails', expose: true, cache: 60 }, async () => {
        runs += 1;
        await released;
        throw thrown();
      });

      const pending = [1, 2].map(() => router.handle(new Request('http://localhost/fails')));
      await new Promise((resolve) => setImmediate(resolve)); // no I/O on the way, so both have joined by now
      release();
      const responses = await Promise.all(pending);
      return {
        runs,
        statuses: responses.map((r) => r.status),
        cookies: responses.map((r) => r.headers.getSetCookie()),
        bodies: await Promise.all(responses.map((r) => r.text())),
      };
    }

    // @behaviour CACHE-013
    it('gives both requests the 500 error body for a thrown Error', async () => {
      const { runs, statuses, bodies } = await throwWhileCoalesced(() => new Error('database down'));

      expect(runs).toBe(1);
      expect(statuses).toEqual([500, 500]);
      for (const body of bodies) expect(JSON.parse(body)).toMatchObject({ error: true, statusCode: 500 });
    });

    // @behaviour CACHE-013
    it('gives both requests a copy of a thrown Response', async () => {
      const { runs, statuses, bodies } = await throwWhileCoalesced(() => APIError.conflict('version clash'));

      expect(runs).toBe(1);
      expect(statuses).toEqual([409, 409]);
      expect(bodies[1]).toBe(bodies[0]!);
      expect(JSON.parse(bodies[0]!)).toMatchObject({ statusCode: 409, message: 'version clash' });
    });

    // @behaviour CACHE-042
    it('does not copy a thrown body over 64 KiB: the waiting request runs the handler for its own', async () => {
      const body = 'x'.repeat(64 * 1024 + 1);
      const { runs, statuses, bodies } = await throwWhileCoalesced(() => new Response(body, { status: 502 }));

      expect(runs).toBe(2);
      expect(statuses).toEqual([502, 502]);
      expect(bodies).toEqual([body, body]);
    });

    // @behaviour CACHE-042
    it('counts the 64 KiB in bytes, also for a stream of strings', async () => {
      const chunk = 'é'.repeat(16 * 1024); // 16 Ki UTF-16 code units, 32 KiB of UTF-8
      const { runs, bodies } = await throwWhileCoalesced(() => {
        const strings = new ReadableStream<string>({
          start(controller) {
            for (let i = 0; i < 3; i += 1) controller.enqueue(chunk);
            controller.close();
          },
        });
        return new Response(strings as unknown as ReadableStream<Uint8Array>, { status: 502 });
      });

      // 48 Ki code units, but 96 KiB: over the limit, so the waiting request runs the handler itself.
      expect(runs).toBe(2);
      expect(bodies).toEqual([chunk.repeat(3), chunk.repeat(3)]);
    });

    // @behaviour CACHE-042
    it('does not copy a thrown Response that sets a cookie: the waiting request runs the handler for its own', async () => {
      let issued = 0;
      const { runs, statuses, cookies } = await throwWhileCoalesced(() => {
        issued += 1;
        return new Response(null, { status: 403, headers: { 'set-cookie': `csrf=${issued}` } });
      });

      expect(runs).toBe(2);
      expect(statuses).toEqual([403, 403]);
      expect(cookies).toEqual([['csrf=1'], ['csrf=2']]);
    });
  });

  it('does not cache responses with cache-control no-store or private', async () => {
    expect.hasAssertions();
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
    expect.hasAssertions();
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
    expect.hasAssertions();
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
    expect.hasAssertions();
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

  describe('Security & Edge Cases (VEC-77)', () => {
    it('does not leak leader Set-Cookie or private response to concurrent coalesced waiters', async () => {
      expect.hasAssertions();
      const { router } = makeRouter();
      let releaseFirst!: () => void;
      let notifyFirstEntered!: () => void;
      const leaderEntered = new Promise<void>((resolve) => {
        notifyFirstEntered = resolve;
      });
      const leaderGate = new Promise<void>((resolve) => {
        releaseFirst = resolve;
      });

      let calls = 0;
      router.route({ method: 'GET', path: '/concurrent-session', expose: true, cache: 60 }, async (ctx) => {
        calls += 1;
        const user = ctx.request.headers.get('x-user') ?? 'unknown';
        if (calls === 1) {
          notifyFirstEntered();
          await leaderGate;
        }
        return createResponse(
          200,
          { user, call: calls },
          {
            cookies: [{ name: 'sid', value: `session-${user}` }],
          }
        );
      });

      const aliceReq = router.handle(
        new Request('http://localhost/concurrent-session', { headers: { 'x-user': 'alice' } })
      );
      await leaderEntered;
      const bobReq = router.handle(
        new Request('http://localhost/concurrent-session', { headers: { 'x-user': 'bob' } })
      );
      releaseFirst();

      const [aliceRes, bobRes] = await Promise.all([aliceReq, bobReq]);

      expect(calls).toBe(2);
      expect(aliceRes.headers.get('set-cookie')).toContain('sid=session-alice');
      expect(await aliceRes.json()).toMatchObject({ user: 'alice' });
      expect(bobRes.headers.get('set-cookie')).toContain('sid=session-bob');
      expect(bobRes.headers.get('set-cookie')).not.toContain('alice');
      expect(await bobRes.json()).toMatchObject({ user: 'bob' });
    });

    it('does not leak Cache-Control: private responses to concurrent waiters via createRedisCache', async () => {
      expect.hasAssertions();
      const { createRedisCache } = await import('../../../src/cache/redis');
      const { router, cache } = makeRouter();
      const redisErrors: unknown[] = [];
      const setCalls: string[] = [];

      const mockRedis = {
        get: async () => null,
        set: async (key: string) => {
          setCalls.push(key);
          return 'OK';
        },
      };
      cache.setCacheHandler(
        createRedisCache({
          client: mockRedis as any,
          onError: (err) => redisErrors.push(err),
        })
      );

      let notifyLeader!: () => void;
      const leaderEntered = new Promise<void>((resolve) => {
        notifyLeader = resolve;
      });
      let releaseLeader!: () => void;
      const leaderGate = new Promise<void>((resolve) => {
        releaseLeader = resolve;
      });

      let calls = 0;
      router.route({ method: 'GET', path: '/concurrent-private', expose: true, cache: 60 }, async (ctx) => {
        calls += 1;
        const user = ctx.request.headers.get('x-user') ?? 'unknown';
        if (calls === 1) {
          notifyLeader();
          await leaderGate;
        }
        return new Response(JSON.stringify({ secretFor: user }), {
          status: 200,
          headers: { 'content-type': 'application/json', 'cache-control': 'private' },
        });
      });

      const aliceReq = router.handle(
        new Request('http://localhost/concurrent-private', { headers: { 'x-user': 'alice' } })
      );
      await leaderEntered;
      const bobReq = router.handle(
        new Request('http://localhost/concurrent-private', { headers: { 'x-user': 'bob' } })
      );
      releaseLeader();

      const [aliceRes, bobRes] = await Promise.all([aliceReq, bobReq]);

      expect(calls).toBe(2);
      expect(await aliceRes.json()).toEqual({ secretFor: 'alice' });
      expect(await bobRes.json()).toEqual({ secretFor: 'bob' });
      expect(setCalls).toEqual([]);
      expect(redisErrors).toEqual([]);
    });

    it('re-executes coalesced waiters on non-2xx uncacheable leader responses instead of leaking leader errors', async () => {
      expect.hasAssertions();
      const { router } = makeRouter();
      let notifyLeader!: () => void;
      const leaderEntered = new Promise<void>((resolve) => {
        notifyLeader = resolve;
      });
      let releaseLeader!: () => void;
      const leaderGate = new Promise<void>((resolve) => {
        releaseLeader = resolve;
      });

      let calls = 0;
      router.route({ method: 'GET', path: '/concurrent-non2xx', expose: true, cache: 60 }, async (ctx) => {
        calls += 1;
        const user = ctx.request.headers.get('x-user') ?? 'unknown';
        if (calls === 1) {
          notifyLeader();
          await leaderGate;
          return createResponse(403, { deniedFor: user });
        }
        return createResponse(200, { allowedFor: user });
      });

      const aliceReq = router.handle(
        new Request('http://localhost/concurrent-non2xx', { headers: { 'x-user': 'alice' } })
      );
      await leaderEntered;
      const bobReq = router.handle(new Request('http://localhost/concurrent-non2xx', { headers: { 'x-user': 'bob' } }));
      releaseLeader();

      const [aliceRes, bobRes] = await Promise.all([aliceReq, bobReq]);
      expect(calls).toBe(2);
      expect(aliceRes.status).toBe(403);
      expect(await aliceRes.json()).toEqual({ deniedFor: 'alice' });
      expect(bobRes.status).toBe(200);
      expect(await bobRes.json()).toEqual({ allowedFor: 'bob' });
    });

    it('streams uncacheable no-store SSE responses without buffering or hanging', async () => {
      expect.hasAssertions();
      const { router } = makeRouter();
      let streamController!: ReadableStreamDefaultController<Uint8Array>;

      router.route({ method: 'GET', path: '/sse', expose: true, cache: 60 }, async () => {
        const stream = new ReadableStream<Uint8Array>({
          start(controller) {
            streamController = controller;
            controller.enqueue(new TextEncoder().encode('data: hello\n\n'));
          },
        });
        return new Response(stream, {
          status: 200,
          headers: {
            'content-type': 'text/event-stream',
            'cache-control': 'no-store',
          },
        });
      });

      // Must resolve immediately even though the stream is still open (never closed)
      const response = await router.handle(new Request('http://localhost/sse'));
      expect(response.status).toBe(200);
      expect(response.headers.get('content-type')).toBe('text/event-stream');

      const reader = response.body!.getReader();
      const firstChunk = await reader.read();
      expect(new TextDecoder().decode(firstChunk.value)).toBe('data: hello\n\n');

      // Cleanly close stream
      streamController.close();
      await reader.cancel();
    });

    it('bypasses cache wrapper when cache TTL is negative, NaN, or Infinity', async () => {
      const { router } = makeRouter();
      let calls = 0;

      for (const [slug, cacheVal] of [
        ['neg', -10],
        ['nan', Number.NaN],
        ['inf', Number.POSITIVE_INFINITY],
        ['obj-neg', { ttl: -1 }],
      ] as const) {
        router.route({ method: 'GET', path: `/bad-ttl/${slug}`, expose: true, cache: cacheVal }, async () => {
          calls += 1;
          return { calls };
        });

        const first = await router.handle(new Request(`http://localhost/bad-ttl/${slug}`));
        const second = await router.handle(new Request(`http://localhost/bad-ttl/${slug}`));
        expect((await first.json()) as { calls: number }).not.toEqual((await second.json()) as { calls: number });
      }
      expect(calls).toBe(8);
    });

    it('recomputes cleanly instead of throwing 500 when custom cache returns malformed values', async () => {
      const { router, cache } = makeRouter();
      const badValues: unknown[] = [
        null,
        undefined,
        'legacy-string',
        { legacy: true },
        { v: 1, status: 999, statusText: '', headers: [], body: '', bodyEncoding: 'utf8' },
        { v: 1, status: 200, statusText: '', headers: ['not-a-tuple'], body: '', bodyEncoding: 'utf8' },
        { v: 1, status: 200, statusText: 'OK', headers: [['bad\nheader', 'v']], body: '{}', bodyEncoding: 'utf8' },
        { v: 1, status: 199, statusText: '', headers: [], body: '', bodyEncoding: 'utf8' },
      ];
      let index = 0;
      let handlerCalls = 0;

      cache.setCacheHandler(async () => badValues[index++]);
      router.route({ method: 'GET', path: '/corrupt-cache', expose: true, cache: 60 }, async () => {
        handlerCalls += 1;
        return { fresh: handlerCalls };
      });

      for (let i = 0; i < badValues.length; i += 1) {
        const res = await router.handle(new Request('http://localhost/corrupt-cache'));
        expect(res.status).toBe(200);
        expect(await res.json()).toEqual({ fresh: i + 1 });
      }
      expect(handlerCalls).toBe(badValues.length);
    });

    it('shares GET cache entries with HEAD fallback; finally middleware gets the body (VEC-130)', async () => {
      expect.hasAssertions();
      const { router, middleware } = makeRouter();
      let callCount = 0;
      const finallyBodies: unknown[] = [];

      middleware.addFinally(async (response) => {
        finallyBodies.push(await response.clone().json());
        return response;
      });

      router.route({ method: 'GET', path: '/head-cached', expose: true, cache: 60 }, async () => {
        callCount += 1;
        return createResponse(200, { value: callCount }, { headers: { 'x-item': 'yes' } });
      });

      // Warm cache via HEAD first, then hit via GET, then hit via HEAD again.
      const head1 = await router.handle(new Request('http://localhost/head-cached', { method: 'HEAD' }));
      expect(head1.status).toBe(200);
      expect(head1.headers.get('x-item')).toBe('yes');
      expect(head1.headers.get('content-type')).toBe('application/json');

      const get1 = await router.handle(new Request('http://localhost/head-cached', { method: 'GET' }));
      expect(get1.status).toBe(200);
      expect(await get1.json()).toEqual({ value: 1 });

      const head2 = await router.handle(new Request('http://localhost/head-cached', { method: 'HEAD' }));
      expect(head2.status).toBe(200);
      expect(head2.headers.get('x-item')).toBe('yes');

      expect(callCount).toBe(1);
      // finally (`after`) middleware gets the GET response, body included, on HEAD too (VEC-130).
      expect(finallyBodies).toEqual([{ value: 1 }, { value: 1 }, { value: 1 }]);
    });

    it('keeps explicit HEAD route cache keys separate from GET routes on the same path', async () => {
      const { router } = makeRouter();
      let getCalls = 0;
      let headCalls = 0;

      router.route({ method: 'GET', path: '/split-head', expose: true, cache: 60 }, async () => {
        getCalls += 1;
        return { from: 'get' };
      });
      router.route({ method: 'HEAD', path: '/split-head', expose: true, cache: 60 }, async () => {
        headCalls += 1;
        return new Response(null, { status: 200, headers: { 'x-from': 'explicit-head' } });
      });

      const headRes = await router.handle(new Request('http://localhost/split-head', { method: 'HEAD' }));
      expect(headRes.headers.get('x-from')).toBe('explicit-head');
      expect(await headRes.text()).toBe('');

      const getRes = await router.handle(new Request('http://localhost/split-head', { method: 'GET' }));
      expect(await getRes.json()).toEqual({ from: 'get' });
      expect(getCalls).toBe(1);
      expect(headCalls).toBe(1);
    });
  });
});
