import { describe, expect, it } from 'bun:test';
import { AuthManager } from '../../src/auth/protected';
import { CacheManager } from '../../src/cache/manager';
import { VectorRouter } from '../../src/core/router';
import { MiddlewareManager } from '../../src/middleware/manager';
import type { BunMethodMap, BunRouteTable } from '../../src/types';

interface FlatMatcher {
  path: string;
  regex: RegExp;
  specificity: number;
}

/** Deterministic PRNG so failures are reproducible from the seed. */
function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// Static, param, greedy (`:x+`) and wildcard (`*`) route shapes.
const ROUTE_TEMPLATES = [
  '/',
  '/a',
  '/b',
  '/a/b',
  '/a/b/c',
  '/x/y',
  '/:id',
  '/a/:id',
  '/users/:id',
  '/:id/b',
  '/a/:id/b',
  '/a/:rest+',
  '/files/:path+',
  '/api/:tail+',
  '/*',
  '/a/*',
  '/api/*',
  '/x/y/*',
];

const REQUEST_PATHS = [
  '/',
  '/a',
  '/b',
  '/x',
  '/a/b',
  '/a/b/c',
  '/x/y',
  '/a/1',
  '/a/1/b',
  '/a/x/y',
  '/users/7',
  '/files/a/b',
  '/api/v1',
  '/api/v1/x',
  '/unknown',
  '/a/1/',
];

/**
 * Reference implementation: the pre-change linear scan over the flat, specificity-sorted
 * `routeMatchers` list (copy of the old `RouteTable.candidates()` loop), including the
 * CORE-23 exact-path fast path and `triedExactPath` skip.
 */
function referencePickPath(
  table: BunRouteTable,
  matchers: FlatMatcher[],
  pathname: string,
  method: string
): string | null {
  let triedExactPath = false;
  const exactPathRoute = table[pathname];

  if (exactPathRoute) {
    if (exactPathRoute instanceof Response) {
      return pathname;
    }
    const exactPathMethodMap = exactPathRoute as BunMethodMap;
    const handler = exactPathMethodMap[method] ?? (method === 'HEAD' ? exactPathMethodMap['GET'] : undefined);
    if (handler) {
      triedExactPath = true;
      return pathname;
    }
  }

  for (const matcher of matchers) {
    const path = matcher.path;
    if (triedExactPath && path === pathname) {
      continue;
    }
    const routeEntry = table[path];
    if (!routeEntry) continue;
    if (routeEntry instanceof Response) {
      if (pathname === path) {
        return path;
      }
      continue;
    }
    const methodMap = routeEntry as BunMethodMap;
    const handler = methodMap[method] ?? (method === 'HEAD' ? methodMap['GET'] : undefined);
    if (!handler) {
      continue;
    }
    if (matcher.regex.test(pathname)) {
      return path;
    }
  }

  return null;
}

describe('VEC-16 indexed matcher selection equals the pre-change linear scan', () => {
  it('picks the identical route over ~200 random route sets and request paths', async () => {
    const CASES = 200;

    for (let seed = 1; seed <= CASES; seed += 1) {
      const random = mulberry32(seed * 7919);
      const middlewareManager = new MiddlewareManager();
      const authManager = new AuthManager();
      const cacheManager = new CacheManager();
      const router = new VectorRouter(middlewareManager, authManager, cacheManager);

      // Shuffle templates and take a unique subset of 4..10 routes.
      const templates = [...ROUTE_TEMPLATES];
      for (let i = templates.length - 1; i > 0; i -= 1) {
        const j = Math.floor(random() * (i + 1));
        const tmp = templates[i] as string;
        templates[i] = templates[j] as string;
        templates[j] = tmp;
      }
      const routeCount = 4 + Math.floor(random() * 7);
      const paths = [...new Set(templates.slice(0, routeCount))];
      for (const path of paths) {
        router.route({ method: 'GET', path, expose: true }, async () => new Response(path));
      }

      const table = router.getRouteTable();
      const matchers = (router as any).routeMatchers as FlatMatcher[];
      // The flat list stays specificity-sorted (index lives in separate fields).
      for (let i = 1; i < matchers.length; i += 1) {
        const prev = matchers[i - 1] as FlatMatcher;
        const curr = matchers[i] as FlatMatcher;
        expect(
          prev.specificity > curr.specificity || (prev.specificity === curr.specificity && prev.path < curr.path)
        ).toBe(true);
      }

      for (const requestPath of REQUEST_PATHS) {
        const expected = referencePickPath(table, matchers, requestPath, 'GET');
        const response = await router.handle(new Request(`http://localhost${requestPath}`));

        if (expected === null) {
          expect([seed, requestPath, response.status]).toEqual([seed, requestPath, 404]);
        } else {
          expect([seed, requestPath, response.status]).toEqual([seed, requestPath, 200]);
          expect(await response.text()).toBe(expected);
        }
      }
    }
  });
});
