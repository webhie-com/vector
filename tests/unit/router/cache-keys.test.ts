import { describe, expect, it, spyOn } from 'bun:test';
import type { RequestRoutingInfo } from '../../../src/core/request-input';
import { buildRouteCacheKey, type RouteCacheDeps } from '../../../src/core/route-cache';
import { type DefaultAuthUser, type VectorContext } from '../../../src/types';
import { makeRouter } from '../../helpers/router';

describe('Router — caching integration', () => {
  it('tags route cache.key with the checkpoint version when override is enabled', async () => {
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

    router.route(
      {
        method: 'GET',
        path: '/cache-key-override',
        expose: true,
        cache: { key: 'route-static-key', ttl: 30 },
      },
      async () => {
        liveCalls += 1;
        return { source: 'live', call: liveCalls };
      }
    );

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
      getCacheKeyOverrideValue: (request: Request) => {
        const version = request.headers.get('x-vector-checkpoint-version');
        return version ? `x-vector-checkpoint-version:${version}` : null;
      },
    } as any);

    const live1 = await router.handle(new Request('http://localhost/cache-key-override'));
    const live2 = await router.handle(new Request('http://localhost/cache-key-override'));
    expect(await live1.json()).toEqual({ source: 'live', call: 1 });
    expect(await live2.json()).toEqual({ source: 'live', call: 1 });
    expect(liveCalls).toBe(1);

    const tagged1 = await router.handle(
      new Request('http://localhost/cache-key-override', {
        headers: { 'x-vector-checkpoint-version': '1.0.0' },
      })
    );
    const tagged2 = await router.handle(
      new Request('http://localhost/cache-key-override', {
        headers: { 'x-vector-checkpoint-version': '1.0.0' },
      })
    );
    expect(await tagged1.json()).toEqual({ source: 'checkpoint', version: '1.0.0', call: 1 });
    expect(await tagged2.json()).toEqual({ source: 'checkpoint', version: '1.0.0', call: 1 });
    expect(checkpointCalls).toBe(1);

    const liveKey = seenKeys[0];
    const taggedKeys = seenKeys.filter((key) => key.includes('checkpoint=1.0.0'));
    expect(taggedKeys).toHaveLength(2);
    expect(taggedKeys[0]).toContain('route-static-key');
    expect(taggedKeys[0]).toContain('1.0.0');
    expect(taggedKeys[0]).not.toBe(liveKey);
    expect(seenKeys.filter((key) => key === liveKey)).toHaveLength(2);
    expect(liveKey).not.toContain('checkpoint=');
  });

  it('keeps route cache.key when override is disabled', async () => {
    expect.hasAssertions();
    const { router, cache } = makeRouter();
    const store = new Map<string, unknown>();
    const seenKeys: string[] = [];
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

    router.route(
      {
        method: 'GET',
        path: '/cache-key-no-override',
        expose: true,
        cache: { key: 'route-static-key', ttl: 30 },
      },
      async () => ({ source: 'live' })
    );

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
      getCacheKeyOverrideValue: () => null,
    } as any);

    const tagged1 = await router.handle(
      new Request('http://localhost/cache-key-no-override', {
        headers: { 'x-vector-checkpoint-version': '1.0.0' },
      })
    );
    const tagged2 = await router.handle(
      new Request('http://localhost/cache-key-no-override', {
        headers: { 'x-vector-checkpoint-version': '1.0.0' },
      })
    );
    expect(await tagged1.json()).toEqual({ source: 'checkpoint', version: '1.0.0', call: 1 });
    expect(await tagged2.json()).toEqual({ source: 'checkpoint', version: '1.0.0', call: 1 });
    expect(checkpointCalls).toBe(1);
    expect(seenKeys).toHaveLength(2);
    expect(seenKeys[0]).toBe(seenKeys[1]);
    expect(seenKeys[0]).toContain('route-static-key');
  });

  it('namespaces string keys per route so identical keys never collide', async () => {
    expect.hasAssertions();
    const { router, cache } = makeRouter();
    const store = new Map<string, unknown>();
    let usersCalls = 0;
    let postsCalls = 0;

    cache.setCacheHandler(async (key, factory) => {
      if (store.has(key)) {
        return store.get(key);
      }
      const value = await factory();
      store.set(key, value);
      return value;
    });

    router.route({ method: 'GET', path: '/ns-users', expose: true, cache: { ttl: 60, key: 'k' } }, async () => {
      usersCalls += 1;
      return { route: 'users', call: usersCalls };
    });

    router.route({ method: 'GET', path: '/ns-posts', expose: true, cache: { ttl: 60, key: 'k' } }, async () => {
      postsCalls += 1;
      return { route: 'posts', call: postsCalls };
    });

    const users = await router.handle(new Request('http://localhost/ns-users'));
    const posts = await router.handle(new Request('http://localhost/ns-posts'));
    const usersAgain = await router.handle(new Request('http://localhost/ns-users'));

    expect(await users.json()).toEqual({ route: 'users', call: 1 });
    expect(await posts.json()).toEqual({ route: 'posts', call: 1 });
    expect(await usersAgain.json()).toEqual({ route: 'users', call: 1 });
  });

  it('namespaces string keys per resolved route params', async () => {
    expect.hasAssertions();
    const { router, cache } = makeRouter();
    const store = new Map<string, unknown>();
    let callCount = 0;

    cache.setCacheHandler(async (key, factory) => {
      if (store.has(key)) {
        return store.get(key);
      }
      const value = await factory();
      store.set(key, value);
      return value;
    });

    router.route(
      { method: 'GET', path: '/users/:id', expose: true, cache: { ttl: 60, key: 'user' } },
      async (ctx: any) => {
        callCount += 1;
        return { id: ctx.params.id, call: callCount };
      }
    );

    const first = await router.handle(new Request('http://localhost/users/1'));
    const firstAgain = await router.handle(new Request('http://localhost/users/1'));
    const second = await router.handle(new Request('http://localhost/users/2'));

    expect(await first.json()).toEqual({ id: '1', call: 1 });
    expect(await firstAgain.json()).toEqual({ id: '1', call: 1 });
    expect(await second.json()).toEqual({ id: '2', call: 2 });
    expect(callCount).toBe(2);
  });

  it('shares one cache entry across users when shared is true', async () => {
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

    router.route(
      { method: 'GET', path: '/shared', expose: true, auth: true, cache: { ttl: 60, shared: true } },
      async () => {
        callCount += 1;
        return { call: callCount };
      }
    );

    const a = await router.handle(new Request('http://localhost/shared', { headers: { authorization: 'token-a' } }));
    const b = await router.handle(new Request('http://localhost/shared', { headers: { authorization: 'token-b' } }));

    expect(await a.json()).toEqual({ call: 1 });
    expect(await b.json()).toEqual({ call: 1 });
    expect(callCount).toBe(1);
    expect(seenKeys).toHaveLength(2);
    expect(seenKeys[0]).toBe(seenKeys[1]);
    expect(seenKeys[0]).not.toContain('user-a');
    expect(seenKeys[0]).not.toContain('user-b');
  });

  it('keeps parameterized paths distinct when shared is true with a string key', async () => {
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

    router.route(
      { method: 'GET', path: '/shared/:id', expose: true, auth: true, cache: { ttl: 60, key: 'k', shared: true } },
      async (ctx: any) => {
        callCount += 1;
        return { id: ctx.params.id, call: callCount };
      }
    );

    const one = await router.handle(
      new Request('http://localhost/shared/1', { headers: { authorization: 'token-a' } })
    );
    const two = await router.handle(
      new Request('http://localhost/shared/2', { headers: { authorization: 'token-b' } })
    );
    const oneAgain = await router.handle(
      new Request('http://localhost/shared/1', { headers: { authorization: 'token-b' } })
    );

    expect(await one.json()).toEqual({ id: '1', call: 1 });
    expect(await two.json()).toEqual({ id: '2', call: 2 });
    expect(await oneAgain.json()).toEqual({ id: '1', call: 1 });
    expect(seenKeys[0]).not.toContain('user-a');
    expect(seenKeys[0]).not.toContain('user-b');
  });

  it('appends checkpoint version to explicit keys without merging routes', async () => {
    expect.hasAssertions();
    const { router, cache } = makeRouter();
    const store = new Map<string, unknown>();
    const seenKeys: string[] = [];

    cache.setCacheHandler(async (key, factory) => {
      seenKeys.push(key);
      if (store.has(key)) {
        return store.get(key);
      }
      const value = await factory();
      store.set(key, value);
      return value;
    });

    router.route({ method: 'GET', path: '/users', expose: true, cache: { ttl: 30, key: 'users' } }, async () => ({
      route: 'users',
    }));

    router.route({ method: 'GET', path: '/posts', expose: true, cache: { ttl: 30, key: 'posts' } }, async () => ({
      route: 'posts',
    }));

    router.setCheckpointGateway({
      handle: async (request: Request) => {
        const version = request.headers.get('x-vector-checkpoint-version');
        if (!version) {
          return null;
        }
        return Response.json({ source: 'checkpoint', version, pathname: new URL(request.url).pathname });
      },
      getRequestedVersion: (request: Request) => request.headers.get('x-vector-checkpoint-version'),
      getCacheKeyOverrideValue: (request: Request) => {
        const version = request.headers.get('x-vector-checkpoint-version');
        return version ? `x-vector-checkpoint-version:${version}` : null;
      },
    } as any);

    const users = await router.handle(
      new Request('http://localhost/users', { headers: { 'x-vector-checkpoint-version': '1.0.0' } })
    );
    const posts = await router.handle(
      new Request('http://localhost/posts', { headers: { 'x-vector-checkpoint-version': '1.0.0' } })
    );

    expect(await users.json()).toEqual({ source: 'checkpoint', version: '1.0.0', pathname: '/users' });
    expect(await posts.json()).toEqual({ source: 'checkpoint', version: '1.0.0', pathname: '/posts' });
    expect(seenKeys[0]).toContain('users');
    expect(seenKeys[1]).toContain('posts');
    expect(seenKeys[0]).toContain('checkpoint=1.0.0');
    expect(seenKeys[1]).toContain('checkpoint=1.0.0');
    expect(seenKeys[0]).not.toBe(seenKeys[1]);
  });
});

/** Fresh `RouteCacheDeps` with no checkpoint gateway and an optional `cacheIdentity` resolver. */
function cacheDeps(resolver: ((authUser: unknown) => string | null | undefined) | null = null): RouteCacheDeps {
  return {
    getCheckpointGateway: () => null,
    getCacheIdentityResolver: () => resolver,
    identityWarningRoutes: new Set(),
    keyWarningRoutes: new Set(),
  };
}

/** A context carrying only what key building reads. */
const keyContext = (authUser?: unknown) => ({ params: {}, authUser }) as unknown as VectorContext;

describe('Route cache keys: the optional routing argument (VEC-88)', () => {
  it("native route handlers ignore Bun's second argument, even one shaped like routing info", async () => {
    const { router } = makeRouter();
    let runs = 0;
    router.route({ method: 'GET', path: '/items', expose: true, cache: 60 }, (ctx) => {
      runs += 1;
      return { url: ctx.request.url };
    });
    const native = router.getNativeRoutes({ corsEnabled: false });
    const handler = (native['/items'] as Record<string, (request: Request, server: unknown) => Promise<Response>>).GET!;
    // Bun calls native handlers as `(request, server)`; a stale routing-shaped value must not leak into the key.
    const misleading = { pathname: '/items', search: '' };

    const first = await handler(new Request('http://localhost/items?a=1'), misleading);
    const second = await handler(new Request('http://localhost/items?a=2'), misleading);

    expect(await first.json()).toEqual({ url: 'http://localhost/items?a=1' });
    expect(await second.json()).toEqual({ url: 'http://localhost/items?a=2' });
    expect(runs).toBe(2);
  });

  it('buildRouteCacheKey trusts routing info only when its pathname is a string', () => {
    const deps = cacheDeps();
    const keyFor = (url: string, routing?: unknown) =>
      buildRouteCacheKey(
        { method: 'GET', path: '/items', cache: 60 },
        keyContext(),
        new Request(url),
        deps,
        routing as RequestRoutingInfo | undefined
      );
    const serverLike = { port: 3000, url: new URL('http://localhost:3000/') };

    expect(keyFor('http://localhost/items?a=1', serverLike)).toBe(keyFor('http://localhost/items?a=1'));
    expect(keyFor('http://localhost/items?a=1', serverLike)).not.toBe(keyFor('http://localhost/items?a=2', serverLike));
    expect(keyFor('http://localhost/ignored', { pathname: '/items', search: '?a=1' })).toBe(
      keyFor('http://localhost/items?a=1')
    );
  });
});

describe('buildRouteCacheKey: identity (VEC-89)', () => {
  const keyFor = (authUser: unknown, auth: boolean, deps: RouteCacheDeps) =>
    buildRouteCacheKey(
      { method: 'GET', path: '/me', auth, cache: 60 },
      keyContext(authUser),
      new Request('http://localhost/me'),
      deps
    );

  const keyWith = (identity: string) => JSON.stringify(['GET', '/me', '/me', '', identity]);

  it('uses anonymous only when authUser is null or undefined on a route without auth', () => {
    const deps = cacheDeps();
    expect(keyFor(undefined, false, deps)).toBe(keyWith('anonymous'));
    expect(keyFor(null, false, deps)).toBe(keyWith('anonymous'));
  });

  it('prefixes every identity with user:, so none can equal the anonymous marker', () => {
    const deps = cacheDeps();
    expect(keyFor({ id: 7 }, false, deps)).toBe(keyWith('user:7'));
    expect(keyFor({ id: 0 }, false, deps)).toBe(keyWith('user:0'));
    expect(keyFor({ sub: 12n }, false, deps)).toBe(keyWith('user:12'));
    expect(keyFor({ userId: 'anonymous' }, false, deps)).toBe(keyWith('user:anonymous'));
    expect(
      keyFor(
        { id: 'x' },
        false,
        cacheDeps(() => 'anonymous')
      )
    ).toBe(keyWith('user:anonymous'));
  });

  it('bypasses (null) for a set authUser without an identity on any route, warning once per route', () => {
    const warn = spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const deps = cacheDeps();
      for (const authUser of [
        { name: 'alice' },
        { id: null },
        { id: '', sub: 'alice' },
        { id: { name: 'alice' } },
        { sub: true },
        { userId: Number.NaN },
        'alice',
        true,
        false,
        0,
        '',
      ]) {
        expect(keyFor(authUser, false, deps)).toBeNull();
        expect(keyFor(authUser, true, deps)).toBeNull();
      }
      for (const none of [null, undefined, '', { tenant: 'acme' }, Number.NaN]) {
        // cacheIdentity found none (plain JavaScript configs can return anything)
        expect(
          keyFor(
            { id: 'alice' },
            false,
            cacheDeps(() => none as string)
          )
        ).toBeNull();
      }
      expect(warn).toHaveBeenCalledTimes(6); // one route, once for each fresh router (deps)
      expect(String(warn.mock.calls[0]![0])).toStartWith(
        '[vector] cache bypassed for GET /me: ctx.authUser has no identity (id, sub, or userId as a non-empty string, a number or a bigint)'
      );
    } finally {
      warn.mockRestore();
    }
  });
});

describe('buildRouteCacheKey: function keys (VEC-88)', () => {
  const keyFor = (
    key: () => unknown,
    options: { authUser?: unknown; auth?: boolean; shared?: boolean } = {},
    deps: RouteCacheDeps = cacheDeps()
  ) =>
    buildRouteCacheKey(
      {
        method: 'GET',
        path: '/k',
        auth: options.auth,
        cache: { ttl: 60, key: key as () => string, shared: options.shared },
      },
      keyContext(options.authUser),
      new Request('http://localhost/k'),
      deps
    );

  it('bypasses (null) for results that are not a non-empty string or a finite number, warning once per route', () => {
    const warn = spyOn(console, 'warn').mockImplementation(() => {});
    try {
      for (const [value, described] of [
        [undefined, 'undefined'],
        [null, 'null'],
        ['', 'an empty string'],
        [{ q: 'shoes' }, 'object'],
        [Promise.resolve('k'), 'a Promise (cache.key is not awaited)'],
        [Number.NaN, 'NaN'],
        [Number.POSITIVE_INFINITY, 'Infinity'],
        [true, 'boolean'],
      ] as const) {
        warn.mockClear();
        const deps = cacheDeps();

        expect(keyFor(() => value, {}, deps)).toBeNull();
        expect(keyFor(() => value, {}, deps)).toBeNull();
        expect(warn.mock.calls).toEqual([
          [
            `[vector] cache bypassed for GET /k: cache.key returned ${described}; ` +
              'return a non-empty string or a finite number',
          ],
        ]);
      }
    } finally {
      warn.mockRestore();
    }
  });

  it('keys a valid result with method, route path, the result and the identity; shared omits the identity', () => {
    const alice = { id: 'alice' };

    expect(keyFor(() => 'k', { authUser: alice, auth: true })).toBe(JSON.stringify(['GET', '/k', 'k', 'user:alice']));
    expect(keyFor(() => 'k', { authUser: { id: 'bob' }, auth: true })).toBe(
      JSON.stringify(['GET', '/k', 'k', 'user:bob'])
    );
    expect(keyFor(() => 0)).toBe(JSON.stringify(['GET', '/k', 0, 'anonymous']));
    expect(keyFor(() => 'k', { authUser: alice, auth: true, shared: true })).toBe(JSON.stringify(['GET', '/k', 'k']));
  });

  it('uses cacheIdentity for the identity, and bypasses an auth route when it returns null or undefined', () => {
    const warn = spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const tenant = cacheDeps((authUser) => (authUser as { tenant: string }).tenant);
      expect(keyFor(() => 'k', { authUser: { id: 'alice', tenant: 'acme' }, auth: true }, tenant)).toBe(
        JSON.stringify(['GET', '/k', 'k', 'user:acme'])
      );

      for (const none of [null, undefined]) {
        expect(
          keyFor(
            () => 'k',
            { authUser: { id: 'alice' }, auth: true },
            cacheDeps(() => none)
          )
        ).toBeNull();
      }
      expect(warn).toHaveBeenCalledTimes(2); // once per fresh router (deps)
    } finally {
      warn.mockRestore();
    }
  });
});
