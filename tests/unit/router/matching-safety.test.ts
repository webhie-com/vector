import { beforeEach, describe, expect, it } from 'bun:test';
import { AuthManager } from '../../../src/auth/protected';
import { CacheManager } from '../../../src/cache/manager';
import { VectorRouter } from '../../../src/core/router';
import { MiddlewareManager } from '../../../src/middleware/manager';

let router: VectorRouter;
let middlewareManager: MiddlewareManager;
let authManager: AuthManager;
let cacheManager: CacheManager;

beforeEach(() => {
  middlewareManager = new MiddlewareManager();
  authManager = new AuthManager();
  cacheManager = new CacheManager();
  router = new VectorRouter(middlewareManager, authManager, cacheManager);
});
describe('Route safety and matching behavior', () => {
  it('throws when mixing a static route with a method route for the same path', () => {
    router.addStaticRoute('/mixed', new Response('static'));

    expect(() => router.route({ method: 'GET', path: '/mixed', expose: true }, async () => 'method')).toThrow();
  });

  it('throws when adding a static route for a path that already has method routes', () => {
    router.route({ method: 'GET', path: '/mixed-2', expose: true }, async () => 'method');

    expect(() => router.addStaticRoute('/mixed-2', new Response('static'))).toThrow();
  });

  it('matches more specific routes before wildcard routes', async () => {
    router.route({ method: 'GET', path: '/files/*', expose: true }, async () => new Response('wild'));
    router.route({ method: 'GET', path: '/files/specific', expose: true }, async () => new Response('specific'));

    const response = await router.handle(new Request('http://localhost/files/specific'));
    expect(response.status).toBe(200);
    expect(await response.text()).toBe('specific');
  });

  it('keeps precompiled matchers stable across requests', async () => {
    router.route({ method: 'GET', path: '/stable/:id', expose: true }, async () => ({
      ok: true,
    }));

    const matchers = (router as any).routeMatchers as Array<{ path: string; regex: RegExp }>;
    const before = matchers.find((m) => m.path === '/stable/:id')?.regex;
    expect(before).toBeInstanceOf(RegExp);
    if (!before) {
      throw new Error('Expected matcher regex to exist before requests');
    }

    await router.handle(new Request('http://localhost/stable/1'));
    await router.handle(new Request('http://localhost/stable/2'));

    const after = ((router as any).routeMatchers as Array<{ path: string; regex: RegExp }>).find(
      (m) => m.path === '/stable/:id'
    )?.regex;
    if (!after) {
      throw new Error('Expected matcher regex to exist after requests');
    }
    expect(after).toBe(before);
  });

  it('does not allow prototype pollution via route path keys', () => {
    const protoBefore = (Object.prototype as any).GET;
    const objectBefore = (Object as any).GET;

    try {
      router.route({ method: 'GET', path: '__proto__', expose: true }, async () => 'ok');
      router.route({ method: 'GET', path: 'constructor', expose: true }, async () => 'ok');

      expect((Object.prototype as any).GET).toBe(protoBefore);
      expect((Object as any).GET).toBe(objectBefore);
    } finally {
      if (protoBefore === undefined) {
        delete (Object.prototype as any).GET;
      } else {
        (Object.prototype as any).GET = protoBefore;
      }

      if (objectBefore === undefined) {
        delete (Object as any).GET;
      } else {
        (Object as any).GET = objectBefore;
      }
    }
  });

  it('does not shortcut pattern keys like /a/* ahead of higher-specificity /a/:id', async () => {
    router.route({ method: 'GET', path: '/a/*', expose: true }, async () => ({ route: 'wildcard' }));
    router.route({ method: 'GET', path: '/a/:id', expose: true }, async (ctx) => ({
      route: 'param',
      id: ctx.params.id,
    }));

    const starRes = await router.handle(new Request('http://localhost/a/*'));
    expect(starRes.status).toBe(200);
    expect(await starRes.json()).toEqual({ route: 'param', id: '*' });

    const paramLiteralRes = await router.handle(new Request('http://localhost/a/:id'));
    expect(paramLiteralRes.status).toBe(200);
    expect(await paramLiteralRes.json()).toEqual({ route: 'param', id: ':id' });
  });
});
