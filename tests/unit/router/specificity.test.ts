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

    const routes = router.getRoutes();

    // Exact path should have highest priority
    expect(routes[0]).toBeDefined();
    expect(routes[1]).toBeDefined();
    expect(routes[2]).toBeDefined();
    expect(routes[0]![3]).toBe('/api/v1/users');
    expect(routes[1]![3]).toBe('/api/:version/users');
    expect(routes[2]![3]).toBe('/api/*/users');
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

    const routes = router.getRoutes();

    // Most specific (static segments) should come first
    expect(routes[0]).toBeDefined();
    expect(routes[1]).toBeDefined();
    expect(routes[0]![3]).toBe('/api/users/admin/posts');
    expect(routes[1]![3]).toBe('/api/users');
  });

  it('breaks specificity ties with deterministic code-point order', () => {
    router.route({ method: 'GET', path: '/a', expose: true }, async () => 'a');
    router.route({ method: 'GET', path: '/Z', expose: true }, async () => 'Z');
    router.route({ method: 'GET', path: '/b', expose: true }, async () => 'b');

    const routes = router.getRoutes();

    expect(routes.map((route) => route[3])).toEqual(['/Z', '/a', '/b']);
  });
});
