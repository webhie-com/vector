import { describe, expect, it, spyOn } from 'bun:test';
import { VectorServer } from '../../../src/core/server';
import { Vector } from '../../../src/core/vector';
import { RouteScanner } from '../../../src/dev/route-scanner';
import type { CacheHandler, RouteBooleanDefaults } from '../../../src/types';

describe('Vector Config Defaults Wiring', () => {
  it('passes defaults.route values into router defaults during startServer', async () => {
    expect.hasAssertions();
    const vector = new Vector();
    const router = vector.getRouter();
    const originalSetDefaults = router.setRouteBooleanDefaults.bind(router);
    const originalSetDevelopmentMode = router.setDevelopmentMode.bind(router);
    const startSpy = spyOn(VectorServer.prototype, 'start').mockImplementation(
      async () =>
        ({
          stop() {},
          port: 0,
          hostname: 'localhost',
        }) as any
    );
    let capturedDefaults: RouteBooleanDefaults | undefined;
    let capturedDevelopmentMode: boolean | undefined;

    (router as any).setRouteBooleanDefaults = (defaults?: RouteBooleanDefaults) => {
      capturedDefaults = defaults;
      return originalSetDefaults(defaults);
    };
    (router as any).setDevelopmentMode = (mode?: boolean) => {
      capturedDevelopmentMode = mode;
      return originalSetDevelopmentMode(mode);
    };

    try {
      await vector.startServer({
        autoDiscover: false,
        development: false,
        defaults: {
          route: {
            auth: true,
            expose: false,
            rawRequest: true,
            validate: false,
            rawResponse: true,
          },
        },
      });

      expect(capturedDefaults).toEqual({
        auth: true,
        expose: false,
        rawRequest: true,
        validate: false,
        rawResponse: true,
      });
      expect(capturedDevelopmentMode).toBe(false);
    } finally {
      startSpy.mockRestore();
      (router as any).setRouteBooleanDefaults = originalSetDefaults;
      (router as any).setDevelopmentMode = originalSetDevelopmentMode;
      vector.stop();
    }
  });

  // What `startVector({ protectedHandler: null, cacheHandler: null })` relies on to drop config handlers.
  it('setProtectedHandler() and setCacheHandler() install the handlers routes use, and null clears them', async () => {
    const vector = new Vector();
    const auth = () => ({ id: 'wired-user' });
    const cacheKeys: string[] = [];
    const cache: CacheHandler = async (key, factory) => {
      cacheKeys.push(key);
      return factory(); // never stores, so every request runs the handler
    };
    let runs = 0;
    vector.addRoute({ method: 'GET', path: '/me', auth: true }, (ctx) => ({
      id: ctx.authUser === true ? undefined : ctx.authUser?.id,
    }));
    vector.addRoute({ method: 'GET', path: '/runs', cache: 60 }, () => ({ runs: ++runs }));
    const get = async (path: string) => {
      const res = await vector.getRouter().handle(new Request(`http://localhost${path}`));
      return { status: res.status, body: await res.json() };
    };

    vector.setProtectedHandler(auth);
    vector.setCacheHandler(cache);
    expect(vector.getProtectedHandler()).toBe(auth);
    expect(vector.getCacheHandler()).toBe(cache);
    expect(await get('/me')).toEqual({ status: 200, body: { id: 'wired-user' } });
    expect((await get('/runs')).body).toEqual({ runs: 1 });
    expect((await get('/runs')).body).toEqual({ runs: 2 });
    expect(cacheKeys).toHaveLength(2);

    vector.setProtectedHandler(null);
    vector.setCacheHandler(null);
    expect(vector.getProtectedHandler()).toBeNull();
    expect(vector.getCacheHandler()).toBeNull();
    expect((await get('/me')).status).toBe(401);
    // The built-in memory cache serves the route again.
    expect((await get('/runs')).body).toEqual({ runs: 3 });
    expect((await get('/runs')).body).toEqual({ runs: 3 });
    expect(cacheKeys).toHaveLength(2);
  });
});

// Bug B1: Glob pattern order — ** must be replaced before *
describe('RouteScanner — Bug B1 glob pattern order', () => {
  it('should correctly match **/*.test.ts patterns (** not consumed by * replacement)', () => {
    class TestableScanner extends RouteScanner {
      public testIsExcluded(filePath: string): boolean {
        return (this as any).isExcluded(filePath);
      }
    }

    void new TestableScanner('./routes', ['**/*.test.ts']);

    const pattern = '**/*.test.ts';

    // Fixed conversion: use a placeholder so ** is not re-processed by the * replacement
    const fixedRegex = new RegExp(
      `^${pattern
        .replace(/\./g, '\\.')
        .replace(/\*\*/g, '__GLOBSTAR__') // protect ** before * replacement
        .replace(/\*/g, '[^/]*')
        .replace(/__GLOBSTAR__/g, '.*') // restore ** as .*
        .replace(/\?/g, '.')}$`
    );

    // Buggy conversion: * first (both * and ** consumed at once by the * replacement)
    const buggyRegex = new RegExp(
      `^${pattern
        .replace(/\./g, '\\.')
        .replace(/\*/g, '[^/]*') // consumes ** -> [^/]*[^/]*
        .replace(/\*\*/g, '.*') // ** already gone, never matches here
        .replace(/\?/g, '.')}$`
    );

    const targetPath = 'routes/api/__tests__/foo.test.ts';

    // The fixed regex must match a multi-level path
    expect(fixedRegex.test(targetPath)).toBe(true);

    // The buggy regex must NOT match (it can only match one directory level)
    expect(buggyRegex.test(targetPath)).toBe(false);

    // Now verify the actual scanner's isExcluded uses the fixed logic.
    const defaultScanner = new TestableScanner('./routes');
    const routesDir = (defaultScanner as any).routesDir as string;
    const absPath = `${routesDir}/api/__tests__/foo.test.ts`;
    expect(defaultScanner.testIsExcluded(absPath)).toBe(true);
  });
});
