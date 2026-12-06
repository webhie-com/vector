import { describe, expect, it } from 'bun:test';
import { VectorError } from '../../../src/errors';
import { APIError } from '../../../src/http';
import { AuthKind } from '../../../src/types';
import { makeRouter } from '../../helpers/router';

describe('Router — authentication integration', () => {
  it('calls authenticate on auth:true routes', async () => {
    expect.hasAssertions();
    const { router, auth } = makeRouter();
    auth.setProtectedHandler(async () => ({ id: '1' }));

    let authUserOnRequest: any;
    router.route({ method: 'GET', path: '/protected', expose: true, auth: true }, async (req) => {
      authUserOnRequest = req.authUser;
      return { secret: true };
    });

    const res = await router.handle(new Request('http://localhost/protected'));
    expect(res.status).toBe(200);
    expect(authUserOnRequest).toEqual({ id: '1' });
  });

  it('calls authenticate on enum auth routes', async () => {
    expect.hasAssertions();
    const { router, auth } = makeRouter();
    auth.setProtectedHandler(async () => ({ id: '2' }));

    let authUserOnRequest: any;
    router.route({ method: 'GET', path: '/protected-enum', expose: true, auth: AuthKind.HttpBasic }, async (req) => {
      authUserOnRequest = req.authUser;
      return { secret: true };
    });

    const res = await router.handle(new Request('http://localhost/protected-enum'));
    expect(res.status).toBe(200);
    expect(authUserOnRequest).toEqual({ id: '2' });
  });

  it('returns 401 when authenticate throws', async () => {
    expect.hasAssertions();
    const { router, auth } = makeRouter();
    auth.setProtectedHandler(async () => {
      throw new Error('invalid token');
    });

    router.route({ method: 'GET', path: '/protected', expose: true, auth: true }, async () => ({
      secret: true,
    }));

    const res = await router.handle(new Request('http://localhost/protected'));
    expect(res.status).toBe(401);
  });

  it('returns 401 when no handler configured', async () => {
    const { router } = makeRouter();

    router.route({ method: 'GET', path: '/protected', expose: true, auth: true }, async () => ({
      secret: true,
    }));

    const res = await router.handle(new Request('http://localhost/protected'));
    expect(res.status).toBe(401);
  });

  it('skips authenticate on auth:false routes', async () => {
    expect.hasAssertions();
    const { router } = makeRouter();
    // No handler set — would throw if called
    let handlerCalled = false;

    router.route({ method: 'GET', path: '/public', expose: true, auth: false }, async () => {
      handlerCalled = true;
      return { public: true };
    });

    const res = await router.handle(new Request('http://localhost/public'));
    expect(res.status).toBe(200);
    expect(handlerCalled).toBe(true);
  });

  it('returns 401 and skips handler when auth handler returns null or undefined', async () => {
    expect.hasAssertions();
    for (const returned of [null, undefined]) {
      const { router, auth, middleware } = makeRouter();
      let handlerRan = false;
      let finallyRan = false;
      middleware.addFinally((res) => {
        finallyRan = true;
        return res;
      });
      auth.setProtectedHandler(async () => returned as any);
      router.route({ method: 'GET', path: '/null-auth', expose: true, auth: true }, async () => {
        handlerRan = true;
        return { secret: true };
      });

      const res = await router.handle(new Request('http://localhost/null-auth'));
      expect(res.status).toBe(401);
      expect(handlerRan).toBe(false);
      expect(finallyRan).toBe(true);
    }
  });

  it('preserves thrown Response / APIError status and headers from auth handler', async () => {
    expect.hasAssertions();
    const { router, auth, middleware } = makeRouter();
    let handlerRan = false;
    let finallyCount = 0;

    middleware.addFinally((res) => {
      finallyCount += 1;
      res.headers.set('x-finally', '1');
      return res;
    });

    router.route({ method: 'GET', path: '/auth-resp', expose: true, auth: true }, async () => {
      handlerRan = true;
      return { ok: true };
    });

    // 403 APIError.forbidden
    auth.setProtectedHandler(async () => {
      throw APIError.forbidden('Admin role required');
    });
    const forbidden = await router.handle(new Request('http://localhost/auth-resp'));
    expect(forbidden.status).toBe(403);
    expect(forbidden.headers.get('x-finally')).toBe('1');
    expect(await forbidden.json()).toMatchObject({ message: 'Admin role required', statusCode: 403 });

    // 429 APIError.tooManyRequests
    auth.setProtectedHandler(async () => {
      throw APIError.tooManyRequests('Too many login attempts');
    });
    const rateLimited = await router.handle(new Request('http://localhost/auth-resp'));
    expect(rateLimited.status).toBe(429);
    expect(await rateLimited.json()).toMatchObject({ message: 'Too many login attempts', statusCode: 429 });

    // Custom 401 Response preserving WWW-Authenticate header
    auth.setProtectedHandler(async () => {
      throw new Response('Token required', {
        status: 401,
        headers: { 'www-authenticate': 'Bearer realm="api", error="invalid_token"' },
      });
    });
    const custom401 = await router.handle(new Request('http://localhost/auth-resp'));
    expect(custom401.status).toBe(401);
    expect(custom401.headers.get('www-authenticate')).toBe('Bearer realm="api", error="invalid_token"');
    expect(custom401.headers.get('x-finally')).toBe('1');
    expect(await custom401.text()).toBe('Token required');

    expect(handlerRan).toBe(false);
    expect(finallyCount).toBe(3);
  });

  it('maps thrown VectorError from auth handler preserving status and masking 5xx in prod', async () => {
    expect.hasAssertions();
    const { router, auth } = makeRouter();
    router.setDevelopmentMode(false);
    let handlerRan = false;

    router.route(
      { method: 'GET', path: '/auth-verr', expose: true, auth: true, responseContentType: 'application/json' },
      async () => {
        handlerRan = true;
        return { ok: true };
      }
    );

    // 4xx VectorError keeps status and message
    auth.setProtectedHandler(async () => {
      throw new VectorError('Scope missing', 'FORBIDDEN', 403);
    });
    const res403 = await router.handle(new Request('http://localhost/auth-verr'));
    expect(res403.status).toBe(403);
    expect(await res403.json()).toMatchObject({ message: 'Scope missing', statusCode: 403 });

    // 5xx VectorError keeps 500 status and masks internal details in production
    auth.setProtectedHandler(async () => {
      throw new VectorError('Postgres auth password leaked', 'DB_ERR', 500);
    });
    const res500Prod = await router.handle(new Request('http://localhost/auth-verr'));
    expect(res500Prod.status).toBe(500);
    expect(await res500Prod.json()).toMatchObject({ message: 'Internal Server Error', statusCode: 500 });

    // In development mode, 5xx VectorError reveals message
    router.setDevelopmentMode(true);
    const res500Dev = await router.handle(new Request('http://localhost/auth-verr'));
    expect(res500Dev.status).toBe(500);
    expect(await res500Dev.json()).toMatchObject({ message: 'Postgres auth password leaked', statusCode: 500 });

    expect(handlerRan).toBe(false);
  });
});
