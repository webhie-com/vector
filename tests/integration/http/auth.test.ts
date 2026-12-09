// Route authentication through a real server (docs/routing.md "Authentication",
// docs/configuration.md "Security Defaults"). The falsy-result and `auth(context, route)` contracts
// live in tests/integration/audit/vec-91-falsy-auth.test.ts and vec-104-auth-route.test.ts.
import { describe, expect, test } from 'bun:test';
import { AuthenticationError, ValidationError } from '../../../src/errors/index';
import { APIError, AuthKind, createResponse, type ProtectedHandler, route } from '../../../src/index';
import { authenticate, routerMatrix, servedBy, startApp, users } from '../../harness';

interface ErrorBody {
  error: boolean;
  message: string;
  statusCode: number;
}

/** `authenticate`, recording every call in `calls` (and in the shared `events` log when given). */
function countingAuth(events?: string[]): { auth: ProtectedHandler; calls: { count: number } } {
  const calls = { count: 0 };
  return {
    calls,
    auth: (ctx) => {
      calls.count += 1;
      events?.push('auth');
      return authenticate(ctx);
    },
  };
}

describe('auth across the router matrix', () => {
  for (const variant of routerMatrix('/secure')) {
    for (const auth of [true, AuthKind.ApiKey] as const) {
      // @behaviour AUTH-001 CTX-013
      test(`${variant.name}, auth: ${auth}: the auth handler runs before the route handler`, async () => {
        const events: string[] = [];
        const { auth: handler } = countingAuth(events);
        await using app = await startApp({
          routes: [
            route({ method: 'GET', path: variant.route, expose: true, auth }, (ctx) => {
              events.push('handler');
              const user = ctx.authUser as { id: string };
              return createResponse(
                200,
                { user: user.id },
                { headers: { 'x-user': user.id, 'x-router': servedBy(ctx.request) } }
              );
            }),
          ],
          config: { auth: handler },
        });

        const res = await app.fetch(variant.path('42'), { method: variant.method, headers: users.alice.headers });

        expect(res.status).toBe(200);
        expect(res.headers.get('x-router')).toBe(variant.router);
        expect(res.headers.get('x-user')).toBe('alice');
        expect(events).toEqual(['auth', 'handler']);
      });
    }

    // @behaviour AUTH-002 AUTH-003
    test(`${variant.name}: a throwing or rejecting auth handler answers 401 and the route handler never runs`, async () => {
      const runs = { count: 0 };
      const throwing: ProtectedHandler = (ctx) => {
        if (ctx.request.headers.get('x-mode') === 'reject') {
          return Promise.reject(new Error('token expired'));
        }
        throw new Error('token expired');
      };
      await using app = await startApp({
        routes: [
          route({ method: 'GET', path: variant.route, expose: true, auth: true }, () => {
            runs.count += 1;
            return { ok: true };
          }),
        ],
        config: { auth: throwing },
      });

      for (const mode of ['throw', 'reject']) {
        const res = await app.fetch(variant.path('42'), { method: variant.method, headers: { 'x-mode': mode } });
        expect(res.status).toBe(401);
        if (variant.method === 'GET') {
          const body = (await res.json()) as ErrorBody;
          expect(body).toMatchObject({ error: true, statusCode: 401, message: 'Unauthorized' });
        }
      }
      expect(runs.count).toBe(0);
    });
  }
});

describe('a Response or a vector-framework/errors class thrown by the auth handler keeps its status', () => {
  // docs/routing.md "Authentication": a thrown `Response` is returned as-is, and thrown
  // `vector-framework/errors` classes keep their status codes (4xx messages stay public).
  const thrown: Record<string, () => never> = {
    forbidden: () => {
      throw APIError.forbidden('account suspended');
    },
    expired: () => {
      throw new AuthenticationError('session expired');
    },
    invalid: () => {
      throw new ValidationError('malformed api key');
    },
  };

  // @behaviour AUTH-002
  test('APIError.forbidden is 403, AuthenticationError 401 and ValidationError 400, outside development', async () => {
    const runs = { count: 0 };
    await using app = await startApp({
      routes: [
        route({ method: 'GET', path: '/guarded', expose: true, auth: true }, () => {
          runs.count += 1;
          return { ok: true };
        }),
      ],
      config: { auth: (ctx) => thrown[ctx.request.headers.get('x-case') ?? '']!() },
    });
    const send = async (name: string) => {
      const res = await app.fetch('/guarded', { headers: { 'x-case': name } });
      return { status: res.status, body: (await res.json()) as ErrorBody };
    };

    expect(await send('forbidden')).toMatchObject({
      status: 403,
      body: { statusCode: 403, message: 'account suspended' },
    });
    expect(await send('expired')).toMatchObject({ status: 401, body: { statusCode: 401, message: 'session expired' } });
    expect(await send('invalid')).toMatchObject({
      status: 400,
      body: { statusCode: 400, message: 'malformed api key' },
    });
    expect(runs.count).toBe(0);
  });
});

describe('401 messages follow the development switch', () => {
  const failingAuth: ProtectedHandler = () => {
    throw new Error('token signature mismatch');
  };
  const guarded = route({ method: 'GET', path: '/guarded', expose: true, auth: true }, () => ({ ok: true }));

  // @behaviour AUTH-003
  test('outside development the 401 body says "Unauthorized", not the handler message', async () => {
    await using app = await startApp({ routes: [guarded], config: { auth: failingAuth } });

    const res = await app.fetch('/guarded');

    expect(res.status).toBe(401);
    const body = (await res.json()) as ErrorBody;
    expect(body).toMatchObject({ error: true, statusCode: 401, message: 'Unauthorized' });
    expect(JSON.stringify(body)).not.toContain('signature');
  });

  // @behaviour AUTH-003
  test("in development the 401 body carries the auth handler's own message", async () => {
    await using app = await startApp({ routes: [guarded], config: { auth: failingAuth, development: true } });

    const res = await app.fetch('/guarded');

    expect(res.status).toBe(401);
    expect(((await res.json()) as ErrorBody).message).toContain('token signature mismatch');
  });
});

describe('routes without auth never call the auth handler', () => {
  // @behaviour AUTH-004
  test('auth: false and a route without auth (no default) run without invoking the handler', async () => {
    const { auth, calls } = countingAuth();
    await using app = await startApp({
      routes: [
        route({ method: 'GET', path: '/off', expose: true, auth: false }, () => ({ route: 'off' })),
        route({ method: 'GET', path: '/plain', expose: true }, () => ({ route: 'plain' })),
        route({ method: 'GET', path: '/on', expose: true, auth: true }, () => ({ route: 'on' })),
      ],
      config: { auth },
    });

    expect(await (await app.fetch('/off')).json()).toEqual({ route: 'off' });
    expect(await (await app.fetch('/plain', { headers: users.bob.headers })).json()).toEqual({ route: 'plain' });
    expect(calls.count).toBe(0);
    // Control: the same handler does guard an auth route in this app.
    expect((await app.fetch('/on')).status).toBe(401);
    expect(calls.count).toBe(1);
  });
});

describe('an auth route without an auth handler fails startup', () => {
  const cases = [
    { label: 'auth: true', routeAuth: true, defaults: undefined, method: 'GET', path: '/x' },
    {
      label: 'auth: AuthKind.HttpBearer',
      routeAuth: AuthKind.HttpBearer,
      defaults: undefined,
      method: 'POST',
      path: '/y',
    },
    {
      label: 'auth inherited from defaults.route.auth',
      routeAuth: undefined,
      defaults: true,
      method: 'GET',
      path: '/x',
    },
  ] as const;

  for (const { label, routeAuth, defaults, method, path } of cases) {
    // @behaviour AUTH-005
    test(`${label}: startup rejects with a message naming the route and the auth config option`, async () => {
      const guarded = route({ method, path, expose: true, auth: routeAuth }, () => ({ ok: true }));

      await expect(
        startApp({
          routes: [guarded],
          config: defaults === undefined ? {} : { defaults: { route: { auth: defaults } } },
        })
      ).rejects.toThrow(
        `Route ${method} ${path} has auth enabled but no auth handler is configured (vector.config.ts → auth)`
      );
    });
  }

  // @behaviour AUTH-005
  test('control: the same routes start once an auth handler is configured', async () => {
    await using app = await startApp({
      routes: [route({ method: 'GET', path: '/x', expose: true, auth: true }, () => ({ ok: true }))],
      config: { auth: authenticate },
    });

    expect((await app.fetch('/x', { headers: users.alice.headers })).status).toBe(200);
  });
});
