// Audit repros for VEC-88 (route cache keys), driven through a real server started by Vector.
// The `test.failing` cases fail on main for the reason in their title; VEC-88 flips them to `test`.
// Each has a passing control that differs only in the condition the bug depends on, so broken setup
// shows up as a failing control instead of hiding inside an expected failure. Every case also checks
// that a repeated request is served from the cache, so turning caching off cannot pass them.
import { describe, expect, test } from 'bun:test';
import { createResponse, route } from '../../../src/index';
import { authenticate, routerMatrix, servedBy, startApp, users } from '../../harness';

/** Wrap `respond` so the test can count how often the route handler really ran. */
function counted<C>(respond: (ctx: C) => unknown) {
  const probe = {
    runs: 0,
    handler: (ctx: C) => {
      probe.runs += 1;
      return respond(ctx);
    },
  };
  return probe;
}

/** Echo the URL the handler ran for, and the router that served it, in headers (cached; HEAD sees them). */
const echoUrl = (ctx: { request: Request }) => {
  const { pathname, search } = new URL(ctx.request.url);
  return createResponse(
    200,
    { url: pathname + search },
    { headers: { 'x-handled-url': pathname + search, 'x-served-by': servedBy(ctx.request) } }
  );
};

const whoami = (ctx: { authUser?: unknown }) => ({ user: (ctx.authUser as { id: string }).id });

describe('CORE-1: default cache key on natively-routed routes (VEC-88)', () => {
  for (const variant of routerMatrix('/u')) {
    // Only Bun's native router loses the pathname/query; the JS-router variants are the control.
    const run = variant.router === 'native' ? test.failing : test;

    if (variant.router === 'native') {
      // The repro below relies on this; checked here so router drift fails instead of passing as the
      // expected failure.
      test(`control: ${variant.name}: a cache: 60 route is served by Bun's native router`, async () => {
        await using app = await startApp({
          routes: [route({ method: 'GET', path: variant.route, expose: true, cache: 60 }, echoUrl)],
        });

        const response = await app.fetch(variant.path('1'), { method: variant.method });
        expect(response.status).toBe(200);
        expect(response.headers.get('x-served-by')).toBe('native');
      });
    }

    run(`${variant.name}: each URL of a cache: 60 route gets its own handler output`, async () => {
      const echo = counted(echoUrl);
      await using app = await startApp({
        routes: [route({ method: 'GET', path: variant.route, expose: true, cache: 60 }, echo.handler)],
      });
      const request = (path: string) => app.fetch(path, { method: variant.method });

      const first = await request(variant.path('1'));
      expect(first.headers.get('x-served-by')).toBe(variant.router);
      expect(first.headers.get('x-handled-url')).toBe(variant.path('1'));
      expect((await request(variant.path('1'))).headers.get('x-handled-url')).toBe(variant.path('1'));
      expect(echo.runs).toBe(1); // the repeat came from the cache

      for (const path of [variant.path('2'), `${variant.path('1')}?a=1`, `${variant.path('1')}?a=2`]) {
        expect((await request(path)).headers.get('x-handled-url')).toBe(path);
      }
      expect(echo.runs).toBe(4);
    });
  }

  test.failing('static native route: /items?a=1 and /items?a=2 get their own handler output', async () => {
    const echo = counted(echoUrl);
    await using app = await startApp({
      routes: [route({ method: 'GET', path: '/items', expose: true, cache: 60 }, echo.handler)],
    });

    expect(await (await app.fetch('/items?a=1')).json()).toEqual({ url: '/items?a=1' });
    expect(await (await app.fetch('/items?a=1')).json()).toEqual({ url: '/items?a=1' });
    expect(echo.runs).toBe(1); // the repeat came from the cache
    expect(await (await app.fetch('/items?a=2')).json()).toEqual({ url: '/items?a=2' });
    expect(echo.runs).toBe(2);
  });
});

describe('CACHE-1: function cache keys drop user identity (VEC-88)', () => {
  /** Alice twice (the repeat must be a cache hit), then bob, who must get his own response. */
  async function expectPerUserCache(
    request: (headers: Record<string, string>) => Promise<Response>,
    runs: () => number
  ) {
    expect(await (await request(users.alice.headers)).json()).toEqual({ user: 'alice' });
    expect(await (await request(users.alice.headers)).json()).toEqual({ user: 'alice' });
    expect(runs()).toBe(1); // the repeat came from the cache
    expect(await (await request(users.bob.headers)).json()).toEqual({ user: 'bob' });
    expect(runs()).toBe(2);
  }

  test('control: a default-key cache on the same auth route keeps alice and bob apart', async () => {
    const probe = counted(whoami);
    await using app = await startApp({
      routes: [route({ method: 'GET', path: '/profile', expose: true, auth: true, cache: 60 }, probe.handler)],
      config: { auth: authenticate },
    });

    await expectPerUserCache(
      (headers) => app.fetch('/profile', { headers }),
      () => probe.runs
    );
  });

  test.failing("auth route with key: () => 'profile': bob gets his own response, not alice's", async () => {
    const probe = counted(whoami);
    await using app = await startApp({
      routes: [
        route(
          { method: 'GET', path: '/profile', expose: true, auth: true, cache: { ttl: 60, key: () => 'profile' } },
          probe.handler
        ),
      ],
      config: { auth: authenticate },
    });

    await expectPerUserCache(
      (headers) => app.fetch('/profile', { headers }),
      () => probe.runs
    );
  });

  test.failing("docs-recommended POST /search keyed on ctx.content: bob gets his own response, not alice's", async () => {
    const probe = counted(whoami);
    await using app = await startApp({
      routes: [
        route(
          {
            method: 'POST',
            path: '/search',
            expose: true,
            auth: true,
            cache: { ttl: 60, key: (ctx) => JSON.stringify(ctx.content) },
          },
          probe.handler
        ),
      ],
      config: { auth: authenticate },
    });

    await expectPerUserCache(
      (headers) =>
        app.fetch('/search', {
          method: 'POST',
          headers: { ...headers, 'content-type': 'application/json' },
          body: JSON.stringify({ q: 'shoes' }),
        }),
      () => probe.runs
    );
  });
});

describe('GAP-2: string cache keys on * wildcard routes (VEC-88)', () => {
  /** /files/a twice (the repeat must be a cache hit), then /files/b, which must get its own entry. */
  async function expectPerPathCache(fetchPath: (path: string) => Promise<Response>, runs: () => number) {
    expect(await (await fetchPath('/files/a')).json()).toEqual({ url: '/files/a' });
    expect(await (await fetchPath('/files/a')).json()).toEqual({ url: '/files/a' });
    expect(runs()).toBe(1); // the repeat came from the cache
    expect(await (await fetchPath('/files/b')).json()).toEqual({ url: '/files/b' });
    expect(runs()).toBe(2);
  }

  test('control: a string key on a :name route keeps /files/a and /files/b apart', async () => {
    const echo = counted(echoUrl);
    await using app = await startApp({
      routes: [
        route({ method: 'GET', path: '/files/:name', expose: true, cache: { ttl: 60, key: 'files' } }, echo.handler),
      ],
    });

    await expectPerPathCache(
      (path) => app.fetch(path),
      () => echo.runs
    );
  });

  test.failing('GET /files/* with a string key: /files/b gets its own entry, not /files/a', async () => {
    const echo = counted(echoUrl);
    await using app = await startApp({
      routes: [
        route({ method: 'GET', path: '/files/*', expose: true, cache: { ttl: 60, key: 'files' } }, echo.handler),
      ],
    });

    await expectPerPathCache(
      (path) => app.fetch(path),
      () => echo.runs
    );
  });
});
