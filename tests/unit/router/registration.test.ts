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

  it('rejects a route that mixes * with a reserved :wildcard param, and registers nothing (VEC-88)', () => {
    expect(() => router.route({ method: 'GET', path: '/x/:wildcard/*' }, async () => 'x')).toThrow(
      'Route GET /x/:wildcard/* mixes "*" with the param ":wildcard"'
    );
    expect(() => router.route({ method: 'GET', path: '/y/*/:wildcard2' }, async () => 'y')).toThrow('rename the param');
    expect(router.getRouteTable()).toEqual({});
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

  it('replaces existing routeDefinitions entry on re-registration of the same method and path', async () => {
    router.route({ method: 'GET', path: '/users/:id', expose: true, deprecated: false }, async () => 'v1');
    router.route({ method: 'POST', path: '/users/:id', expose: true }, async () => 'post');
    router.route({ method: 'get', path: '/users/:id', expose: true, deprecated: true }, async () => 'v2');

    const definitions = router.getRouteDefinitions();
    expect(definitions).toHaveLength(2);
    expect(definitions.map((d) => `${d.method} ${d.path}`)).toEqual(['GET /users/:id', 'POST /users/:id']);
    expect(definitions[0]!.options.deprecated).toBe(true);

    const res = await router.handle(new Request('http://localhost/users/9'));
    expect(await res.json()).toBe('v2');
  });
});

// URL handling: unmatched routes and malformed request URLs
