// Audit repros for VEC-88 (route cache keys), driven through a real server started by Vector.
// The `test.failing` cases fail on main for the reason in their title; VEC-88 flips them to `test`.
// Each has a passing control that differs only in the condition the bug depends on, so broken setup
// shows up as a failing control instead of hiding inside an expected failure.
import { describe, expect, test } from 'bun:test';
import { createResponse, route } from '../../../src/index';
import { authenticate, routerMatrix, startApp, users } from '../../harness';

/** Echo the URL the handler actually ran for in a header (cached with the response; HEAD sees it). */
const echoUrl = (ctx: { request: Request }) => {
  const { pathname, search } = new URL(ctx.request.url);
  return createResponse(200, { url: pathname + search }, { headers: { 'x-handled-url': pathname + search } });
};

describe('CORE-1: default cache key on natively-routed routes (VEC-88)', () => {
  for (const variant of routerMatrix('/u')) {
    // Only Bun's native router loses the pathname/query; the JS-router variants are the control.
    const run = variant.router === 'native' ? test.failing : test;

    run(`${variant.name}: each URL of a cache: 60 route gets its own handler output`, async () => {
      await using app = await startApp({
        routes: [route({ method: 'GET', path: variant.route, expose: true, cache: 60 }, echoUrl)],
      });

      for (const path of [
        variant.path('1'),
        variant.path('2'),
        `${variant.path('1')}?a=1`,
        `${variant.path('1')}?a=2`,
      ]) {
        const res = await app.fetch(path, { method: variant.method });
        expect(res.status).toBe(200);
        expect(res.headers.get('x-handled-url')).toBe(path);
      }
    });
  }

  test.failing('static native route: /items?a=1 and /items?a=2 get their own handler output', async () => {
    await using app = await startApp({
      routes: [route({ method: 'GET', path: '/items', expose: true, cache: 60 }, echoUrl)],
    });

    expect(await (await app.fetch('/items?a=1')).json()).toEqual({ url: '/items?a=1' });
    expect(await (await app.fetch('/items?a=2')).json()).toEqual({ url: '/items?a=2' });
  });
});

describe('CACHE-1: function cache keys drop user identity (VEC-88)', () => {
  const whoami = (ctx: { authUser?: unknown; content?: unknown }) => ({
    user: (ctx.authUser as { id: string }).id,
    content: ctx.content ?? null,
  });

  test('control: a default-key cache on the same auth route keeps alice and bob apart', async () => {
    await using app = await startApp({
      routes: [route({ method: 'GET', path: '/profile', expose: true, auth: true, cache: 60 }, whoami)],
      config: { auth: authenticate },
    });

    expect(await (await app.fetch('/profile', { headers: users.alice.headers })).json()).toMatchObject({
      user: 'alice',
    });
    expect(await (await app.fetch('/profile', { headers: users.bob.headers })).json()).toMatchObject({ user: 'bob' });
  });

  test.failing("auth route with key: () => 'profile': bob gets his own response, not alice's", async () => {
    await using app = await startApp({
      routes: [
        route(
          { method: 'GET', path: '/profile', expose: true, auth: true, cache: { ttl: 60, key: () => 'profile' } },
          whoami
        ),
      ],
      config: { auth: authenticate },
    });

    expect(await (await app.fetch('/profile', { headers: users.alice.headers })).json()).toMatchObject({
      user: 'alice',
    });
    expect(await (await app.fetch('/profile', { headers: users.bob.headers })).json()).toMatchObject({ user: 'bob' });
  });

  test.failing("docs-recommended POST /search keyed on ctx.content: bob gets his own response, not alice's", async () => {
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
          whoami
        ),
      ],
      config: { auth: authenticate },
    });
    const search = (headers: Record<string, string>) =>
      app.fetch('/search', {
        method: 'POST',
        headers: { ...headers, 'content-type': 'application/json' },
        body: JSON.stringify({ q: 'shoes' }),
      });

    expect(await (await search(users.alice.headers)).json()).toMatchObject({ user: 'alice' });
    expect(await (await search(users.bob.headers)).json()).toMatchObject({ user: 'bob' });
  });
});

describe('GAP-2: string cache keys on * wildcard routes (VEC-88)', () => {
  test('control: a string key on a :name route keeps /files/a and /files/b apart', async () => {
    await using app = await startApp({
      routes: [route({ method: 'GET', path: '/files/:name', expose: true, cache: { ttl: 60, key: 'files' } }, echoUrl)],
    });

    expect(await (await app.fetch('/files/a')).json()).toEqual({ url: '/files/a' });
    expect(await (await app.fetch('/files/b')).json()).toEqual({ url: '/files/b' });
  });

  test.failing('GET /files/* with a string key: /files/b gets its own entry, not /files/a', async () => {
    await using app = await startApp({
      routes: [route({ method: 'GET', path: '/files/*', expose: true, cache: { ttl: 60, key: 'files' } }, echoUrl)],
    });

    expect(await (await app.fetch('/files/a')).json()).toEqual({ url: '/files/a' });
    expect(await (await app.fetch('/files/b')).json()).toEqual({ url: '/files/b' });
  });
});
