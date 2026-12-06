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
describe('Route Specificity Scoring', () => {
  it('should prioritize exact paths', () => {
    router.route({ method: 'GET', path: '/api/v1/users', expose: true }, async () => 'exact');
    router.route({ method: 'GET', path: '/api/:version/users', expose: true }, async () => 'param');
    router.route({ method: 'GET', path: '/api/*/users', expose: true }, async () => 'wildcard');

    const matchers = router.routeMatchers;

    // Exact path should have highest priority
    expect(matchers[0]).toBeDefined();
    expect(matchers[1]).toBeDefined();
    expect(matchers[2]).toBeDefined();
    expect(matchers[0]!.path).toBe('/api/v1/users');
    expect(matchers[1]!.path).toBe('/api/:version/users');
    expect(matchers[2]!.path).toBe('/api/*/users');
  });

  it('should handle complex path patterns', () => {
    expect.hasAssertions();
    const paths = [
      '/api/users/:id/posts/:postId',
      '/api/users/:id/posts',
      '/api/users/admin/posts',
      '/api/users/:id',
      '/api/users',
    ];

    paths.forEach((path) => {
      router.route({ method: 'GET', path, expose: true }, async () => path);
    });

    const matchers = router.routeMatchers;

    // Most specific (static segments) should come first
    expect(matchers[0]).toBeDefined();
    expect(matchers[1]).toBeDefined();
    expect(matchers[0]!.path).toBe('/api/users/admin/posts');
    expect(matchers[1]!.path).toBe('/api/users');
  });

  it('breaks specificity ties with deterministic code-point order', () => {
    router.route({ method: 'GET', path: '/a', expose: true }, async () => 'a');
    router.route({ method: 'GET', path: '/Z', expose: true }, async () => 'Z');
    router.route({ method: 'GET', path: '/b', expose: true }, async () => 'b');

    const matchers = router.routeMatchers;

    expect(matchers.map((matcher) => matcher.path)).toEqual(['/Z', '/a', '/b']);
  });

  it('ranks non-wildcard routes above wildcard routes with the same prefix', async () => {
    router.route({ method: 'GET', path: '/:id/a/*', expose: true }, async () => 'wildcard');
    router.route({ method: 'GET', path: '/:id/a', expose: true }, async () => 'exact-prefix');

    const matchers = router.routeMatchers;
    expect(matchers.map((matcher) => matcher.path)).toEqual(['/:id/a', '/:id/a/*']);

    const exactRes = await router.handle(new Request('http://localhost/42/a'));
    expect(await exactRes.json()).toBe('exact-prefix');

    const nestedRes = await router.handle(new Request('http://localhost/42/a/more'));
    expect(await nestedRes.json()).toBe('wildcard');
  });

  it('ranks literal segments above embedded dot-params and whole-segment params', async () => {
    router.route({ method: 'GET', path: '/files/:id/:file', expose: true }, async (ctx) => ({
      route: 'param',
      file: ctx.params.file,
    }));
    router.route({ method: 'GET', path: '/files/:id/:name.:ext', expose: true }, async (ctx) => ({
      route: 'both-params',
      name: ctx.params.name,
      ext: ctx.params.ext,
    }));
    router.route({ method: 'GET', path: '/files/:id/report.:extension', expose: true }, async (ctx) => ({
      route: 'dot-param',
      extension: ctx.params.extension,
    }));
    router.route({ method: 'GET', path: '/files/:id/report.json', expose: true }, async () => ({
      route: 'literal',
    }));

    expect(router.routeMatchers.map((matcher) => matcher.path)).toEqual([
      '/files/:id/report.json',
      '/files/:id/report.:extension',
      '/files/:id/:name.:ext',
      '/files/:id/:file',
    ]);

    expect(await (await router.handle(new Request('http://localhost/files/7/report.json'))).json()).toEqual({
      route: 'literal',
    });
    expect(await (await router.handle(new Request('http://localhost/files/7/report.csv'))).json()).toEqual({
      route: 'dot-param',
      extension: 'csv',
    });
    expect(await (await router.handle(new Request('http://localhost/files/7/other.pdf'))).json()).toEqual({
      route: 'both-params',
      name: 'other',
      ext: 'pdf',
    });
    expect(await (await router.handle(new Request('http://localhost/files/7/plain'))).json()).toEqual({
      route: 'param',
      file: 'plain',
    });
  });
});
