import { describe, expect, it } from 'bun:test';
import { AuthManager } from '../../../src/auth/protected';
import { CacheManager } from '../../../src/cache/manager';
import { VectorRouter } from '../../../src/core/router';
import { MiddlewareManager } from '../../../src/middleware/manager';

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

describe('Router — metadata handling', () => {
  it('does not leak mutable route metadata across requests', async () => {
    const { router, middleware } = makeRouter();

    middleware.addBefore((ctx) => {
      if (!ctx.metadata?.count) {
        ctx.metadata = {
          count: 0,
        };
      }

      ctx.metadata.count += 1;
    });

    router.route(
      {
        method: 'GET',
        path: '/metadata-leak',
        expose: true,
        metadata: { count: 0 },
      },
      async (req) => ({ count: req.metadata?.count })
    );

    const first = await router.handle(new Request('http://localhost/metadata-leak'));
    const second = await router.handle(new Request('http://localhost/metadata-leak'));

    expect(await first.json()).toEqual({ count: 1 });
    expect(await second.json()).toEqual({ count: 1 });
  });

  it('allows before middleware to override context metadata', async () => {
    const { router, middleware } = makeRouter();

    middleware.addBefore((ctx) => {
      ctx.metadata = { fromMiddleware: true };
    });

    router.route(
      {
        method: 'GET',
        path: '/metadata-forward',
        expose: true,
        metadata: { fromRoute: true },
      },
      async (ctx) => ({
        fromMiddleware: ctx.metadata?.fromMiddleware === true,
        fromRoute: ctx.metadata?.fromRoute === true,
      })
    );

    const response = await router.handle(new Request('http://localhost/metadata-forward'));

    expect(await response.json()).toEqual({
      fromMiddleware: true,
      fromRoute: false,
    });
  });
});
