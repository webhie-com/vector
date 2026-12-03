import { describe, expect, it } from 'bun:test';
import { AuthManager } from '../../../src/auth/protected';
import { CacheManager } from '../../../src/cache/manager';
import { VectorRouter } from '../../../src/core/router';
import { MiddlewareManager } from '../../../src/middleware/manager';
import { AuthKind } from '../../../src/types';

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

describe('Router — authentication integration', () => {
  it('calls authenticate on auth:true routes', async () => {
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
});
