import { describe, expect, it } from 'bun:test';
import { AuthManager } from '../../../src/auth/protected';
import { CacheManager } from '../../../src/cache/manager';
import { VectorRouter } from '../../../src/core/router';
import { MiddlewareManager } from '../../../src/middleware/manager';
import { type DefaultAuthUser } from '../../../src/types';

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

describe('Router — caching integration', () => {
  it('tags route cache.key with the checkpoint version when override is enabled', async () => {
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
