// Regression tests for VEC-104 (audit GAP-6), driven through a real server started by Vector.
// Before the fix the auth handler received only `ctx`, so it could not tell which scheme the matched
// route requires (`auth: AuthKind.ApiKey` vs `auth: true`) or which route it guards.
// Documented contract (docs/routing.md, "Authentication"): the auth handler gets a second argument,
// `{ kind, method, path }` of the matched route: `kind` is the route's `AuthKind` (also one promoted
// from `defaults.route.auth`), or `undefined` for plain `auth: true`; `method` and `path` are the
// route's registered method and path pattern, not the request's.
import { describe, expect, test } from 'bun:test';
import { z } from 'zod';
import { createSchema, graphql, query } from '../../../src/graphql/index';
import { AuthKind, type AuthRouteInfo, type ProtectedHandler, route } from '../../../src/index';
import { routerMatrix, startApp } from '../../harness';

/** An auth handler that records the route info it is given and lets every request in. */
function recordingAuth(): { auth: ProtectedHandler; seen: (AuthRouteInfo | undefined)[] } {
  const seen: (AuthRouteInfo | undefined)[] = [];
  return {
    seen,
    auth: (_ctx, info) => {
      seen.push(info);
      return { id: 'alice' };
    },
  };
}

describe('VEC-104: the auth handler receives { kind, method, path } of the matched route', () => {
  // @behaviour AUTH-009
  test('original repro: an ApiKey route and an auth: true route are told apart', async () => {
    const { auth, seen } = recordingAuth();
    await using app = await startApp({
      routes: [
        route({ method: 'GET', path: '/keyed', expose: true, auth: AuthKind.ApiKey }, () => ({ ok: true })),
        route({ method: 'POST', path: '/plain', expose: true, auth: true }, () => ({ ok: true })),
      ],
      config: { auth },
    });

    expect((await app.fetch('/keyed')).status).toBe(200);
    expect((await app.fetch('/plain', { method: 'POST' })).status).toBe(200);
    expect(seen).toEqual([
      { kind: AuthKind.ApiKey, method: 'GET', path: '/keyed' },
      { kind: undefined, method: 'POST', path: '/plain' },
    ]);
  });

  // @behaviour AUTH-009
  test.each(Object.values(AuthKind))('auth: AuthKind.%s is passed as kind', async (kind) => {
    const { auth, seen } = recordingAuth();
    await using app = await startApp({
      routes: [route({ method: 'GET', path: '/k', expose: true, auth: kind }, () => ({ ok: true }))],
      config: { auth },
    });

    expect((await app.fetch('/k')).status).toBe(200);
    expect(seen).toEqual([{ kind, method: 'GET', path: '/k' }]);
  });

  // @behaviour AUTH-009 CFG-DEFAULTS-003
  test.each([
    {
      label: 'auth: true under an AuthKind default',
      routeAuth: true,
      defaultAuth: AuthKind.HttpBasic,
      kind: AuthKind.HttpBasic,
    },
    {
      label: 'no auth under an AuthKind default',
      routeAuth: undefined,
      defaultAuth: AuthKind.OAuth2,
      kind: AuthKind.OAuth2,
    },
    { label: 'no auth under defaults.route.auth: true', routeAuth: undefined, defaultAuth: true, kind: undefined },
  ] as const)('$label', async ({ routeAuth, defaultAuth, kind }) => {
    const { auth, seen } = recordingAuth();
    await using app = await startApp({
      routes: [route({ method: 'GET', path: '/d', expose: true, auth: routeAuth }, () => ({ ok: true }))],
      config: { auth, defaults: { route: { auth: defaultAuth } } },
    });

    expect((await app.fetch('/d')).status).toBe(200);
    expect(seen).toEqual([{ kind, method: 'GET', path: '/d' }]);
  });

  // @behaviour AUTH-009
  test.each(
    routerMatrix('/items')
  )('$name: method and path are the route registration, not the request', async (variant) => {
    const { auth, seen } = recordingAuth();
    await using app = await startApp({
      routes: [route({ method: 'GET', path: variant.route, expose: true, auth: true }, () => ({ ok: true }))],
      config: { auth },
    });

    const res = await app.fetch(variant.path('42'), { method: variant.method });
    expect(res.status).toBe(200);
    // A HEAD request is answered by the GET route, so it reports GET.
    expect(seen).toEqual([{ kind: undefined, method: 'GET', path: variant.route }]);
  });

  // @behaviour AUTH-009
  test('a denied request was still told the route', async () => {
    const seen: (AuthRouteInfo | undefined)[] = [];
    await using app = await startApp({
      routes: [route({ method: 'DELETE', path: '/users/:id', expose: true, auth: AuthKind.HttpBearer }, () => null)],
      config: {
        auth: (_ctx, info) => {
          seen.push(info);
          return null as never;
        },
      },
    });

    expect((await app.fetch('/users/7', { method: 'DELETE' })).status).toBe(401);
    expect(seen).toEqual([{ kind: AuthKind.HttpBearer, method: 'DELETE', path: '/users/:id' }]);
  });

  // @behaviour AUTH-009
  test('graphql({ auth }) endpoints report their GET and POST routes', async () => {
    const { auth, seen } = recordingAuth();
    const schema = createSchema({
      query: { hello: query({ schema: { output: z.string() }, handler: () => 'hi' }) },
    });
    await using app = await startApp({
      routes: [graphql({ schema, auth: AuthKind.ApiKey })],
      config: { auth },
    });

    const post = await app.fetch('/graphql', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ query: '{ hello }' }),
    });
    expect(await post.json()).toEqual({ data: { hello: 'hi' } });
    const get = await app.fetch(`/graphql?query=${encodeURIComponent('{ hello }')}`);
    expect(await get.json()).toEqual({ data: { hello: 'hi' } });

    expect(seen).toEqual([
      { kind: AuthKind.ApiKey, method: 'POST', path: '/graphql' },
      { kind: AuthKind.ApiKey, method: 'GET', path: '/graphql' },
    ]);
  });

  // @behaviour AUTH-009
  test('the route info is frozen, so a handler cannot change what the next request is told', async () => {
    const seen: { info: AuthRouteInfo; frozen: boolean }[] = [];
    await using app = await startApp({
      routes: [route({ method: 'GET', path: '/keyed', expose: true, auth: AuthKind.ApiKey }, () => ({ ok: true }))],
      config: {
        auth: (_ctx, info) => {
          if (info) {
            seen.push({ info: { ...info }, frozen: Object.isFrozen(info) });
            try {
              Object.assign(info, { kind: AuthKind.HttpBearer, path: '/changed' });
            } catch {
              // Frozen: the assignment throws in strict mode.
            }
          }
          return { id: 'alice' };
        },
      },
    });

    expect((await app.fetch('/keyed')).status).toBe(200);
    expect((await app.fetch('/keyed')).status).toBe(200);
    const expected = { info: { kind: AuthKind.ApiKey, method: 'GET', path: '/keyed' }, frozen: true };
    expect(seen).toEqual([expected, expected]);
  });
});
