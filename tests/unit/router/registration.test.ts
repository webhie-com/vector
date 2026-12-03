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
describe('Route Registration', () => {
  it('should register routes and expose them in getRouteTable()', () => {
    router.route({ method: 'GET', path: '/users/:id', expose: true }, async () => 'user');
    router.route({ method: 'GET', path: '/users/profile', expose: true }, async () => 'profile');
    router.route({ method: 'GET', path: '/users', expose: true }, async () => 'users');

    const table = router.getRouteTable();
    expect(table['/users/:id']).toEqual({ GET: expect.any(Function) });
    expect(table['/users/profile']).toEqual({ GET: expect.any(Function) });
    expect(table['/users']).toEqual({ GET: expect.any(Function) });
  });

  it('should register wildcard routes', () => {
    router.route({ method: 'GET', path: '/files/*', expose: true }, async () => 'files');
    router.route({ method: 'GET', path: '/files/specific', expose: true }, async () => 'specific');

    const matchers = router.routeMatchers;

    // Specific route should come before wildcard
    expect(matchers[0]).toBeDefined();
    expect(matchers[1]).toBeDefined();
    expect(matchers[0]!.path).toBe('/files/specific');
    expect(matchers[1]!.path).toBe('/files/*');
  });
});

// URL handling: unmatched routes and malformed request URLs
