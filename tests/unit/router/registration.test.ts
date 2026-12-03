import { beforeEach, describe, expect, it } from 'bun:test';
import { AuthManager } from '../../../src/auth/protected';
import { CacheManager } from '../../../src/cache/manager';
import { VectorRouter } from '../../../src/core/router';
import { getVectorInstance } from '../../../src/core/vector';
import { MiddlewareManager } from '../../../src/middleware/manager';
import { type LegacyRouteEntry } from '../../../src/types';
import { setLogSink } from '../../../src/utils/logger';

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

    const routes = router.getRoutes();

    // Specific route should come before wildcard
    expect(routes[0]).toBeDefined();
    expect(routes[1]).toBeDefined();
    expect(routes[0]![3]).toBe('/files/specific');
    expect(routes[1]![3]).toBe('/files/*');
  });
});

describe('Bug B2 — bulkAddRoutes', () => {
  it('should register the same routes as individual addRoute calls', () => {
    const paths = [
      '/a',
      '/b/:id',
      '/c',
      '/d/*',
      '/e/:x/f',
      '/g',
      '/h/:y',
      '/i',
      '/j/*',
      '/k',
      '/l/:z',
      '/m',
      '/n',
      '/o/:w',
      '/p',
      '/q',
      '/r/:v',
      '/s',
      '/t',
      '/u',
    ];

    const makeEntry = (path: string): LegacyRouteEntry => ['GET', /.*/, [async () => new Response('ok')], path];

    const entries = paths.map(makeEntry);

    // Individual add
    const routerA = new VectorRouter(middlewareManager, authManager, cacheManager);
    for (const entry of entries) {
      routerA.addRoute(entry);
    }
    const keysA = Object.keys(routerA.getRouteTable()).sort();

    // Bulk add
    const routerB = new VectorRouter(middlewareManager, authManager, cacheManager);
    routerB.bulkAddRoutes(entries);
    const keysB = Object.keys(routerB.getRouteTable()).sort();

    expect(keysB).toEqual(keysA);
  });

  it('bulkAddRoutes should exist as a method on VectorRouter', () => {
    expect(typeof router.bulkAddRoutes).toBe('function');
  });
});

// CORE-23 (VEC-14): exact-path legacy handler returning falsy must not re-run in the matcher loop
describe('Legacy exact-path fall-through', () => {
  it('runs a legacy exact-path handler that returns undefined exactly once and ends 404', async () => {
    expect.hasAssertions();
    let calls = 0;
    const entry: LegacyRouteEntry = [
      'GET',
      /.*/,
      [
        async () => {
          calls += 1;
          return undefined as unknown as Response;
        },
      ],
      '/legacy-fallthrough',
    ];

    router.addRoute(entry);

    const response = await router.handle(new Request('http://localhost/legacy-fallthrough'));

    expect(calls).toBe(1);
    expect(response.status).toBe(404);
  });

  // `bun test --rerun-each` re-evaluates this module per run, so the
  // invocation count lives on globalThis (stable within the process).
  const legacyGlobals = globalThis as { __vectorLegacyDeprecationRuns?: number };

  it('logs exactly ONE deprecation warning per process when a routes dir exports a legacy tuple', async () => {
    legacyGlobals.__vectorLegacyDeprecationRuns = (legacyGlobals.__vectorLegacyDeprecationRuns ?? 0) + 1;
    const previousLevel = process.env.VECTOR_LOG_LEVEL;
    process.env.VECTOR_LOG_LEVEL = 'warn';
    const warnings: string[] = [];
    setLogSink({
      debug: () => {},
      info: () => {},
      warn: (message) => warnings.push(message),
      error: () => {},
    });

    try {
      const vector = getVectorInstance();
      vector.stop();

      const first = await vector.startServer({
        port: 0,
        hostname: 'localhost',
        development: false,
        routesDir: './tests/fixtures/legacy-routes',
        autoDiscover: true,
      });
      first.stop();

      const second = await vector.startServer({
        port: 0,
        hostname: 'localhost',
        development: false,
        routesDir: './tests/fixtures/legacy-routes',
        autoDiscover: true,
      });
      second.stop();
    } finally {
      setLogSink(null);
      if (previousLevel === undefined) {
        delete process.env.VECTOR_LOG_LEVEL;
      } else {
        process.env.VECTOR_LOG_LEVEL = previousLevel;
      }
    }

    const deprecationWarnings = warnings.filter((message) => message.includes('legacy tuple route entry'));
    // The module-level warn-once flag can only fire on the first discovery in
    // the process; under `bun test --rerun-each` later runs must see none.
    expect(deprecationWarnings).toHaveLength(legacyGlobals.__vectorLegacyDeprecationRuns === 1 ? 1 : 0);
  });
});

// URL handling: unmatched routes and malformed request URLs
