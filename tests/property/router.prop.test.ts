import { describe, expect, it } from 'bun:test';
import * as fc from 'fast-check';
import { isNativeCompatiblePath, routeSpecificityScore, selectNativePaths } from '../../src/core/native-routes';
import { buildRouteRegex } from '../../src/utils/path';

// Default ~100 runs in PR CI; nightly sets FC_NUM_RUNS (e.g. 2000).
const numRuns = Number(process.env.FC_NUM_RUNS ?? 100);
const params = { numRuns };

const SEGMENTS = ['a', 'b', 'c', 'users', '1', ':x', ':y', ':z', ':id'];

/** Random route set: unique paths, `:name` unique within each path (known regex bug otherwise). */
const routeSet = fc.uniqueArray(
  fc.array(fc.constantFrom(...SEGMENTS), { minLength: 1, maxLength: 4 }).map((segs) => {
    const seen = new Set<string>();
    const unique = segs.map((s) => {
      if (!s.startsWith(':')) return s;
      while (seen.has(s)) {
        s = `${s}_${seen.size}`;
      }
      seen.add(s);
      return s;
    });
    return `/${unique.join('/')}`;
  }),
  { minLength: 1, maxLength: 6 }
);

const urlPath = fc
  .array(fc.constantFrom('a', 'b', 'c', 'users', '1', 'x', 'yz', '.'), { minLength: 1, maxLength: 4 })
  .map((segs) => `/${segs.join('/')}`);

/** Vector's JS matcher order (src/core/router.ts): specificity desc, then path asc. */
function jsMatcherWinner(paths: readonly string[], url: string): string | undefined {
  return [...paths]
    .sort((a, b) => {
      const scoreDiff = routeSpecificityScore(b) - routeSpecificityScore(a);
      return scoreDiff !== 0 ? scoreDiff : a.localeCompare(b);
    })
    .find((path) => buildRouteRegex(path).test(url));
}

describe('selectNativePaths (property)', () => {
  it('never throws and only returns paths from the input set', () => {
    fc.assert(
      fc.property(routeSet, (paths) => {
        const selected = selectNativePaths(paths);

        expect(selected).toBeInstanceOf(Set);
        for (const path of selected) {
          expect(paths).toContain(path);
          expect(isNativeCompatiblePath(path)).toBe(true);
        }
      }),
      params
    );
  });

  it('agrees with the JS matcher: whenever a native path serves a URL, the JS winner is also native-selected', () => {
    fc.assert(
      fc.property(routeSet, urlPath, (paths, url) => {
        const selected = selectNativePaths(paths);
        const servedNatively = [...selected].some((path) => buildRouteRegex(path).test(url));
        if (!servedNatively) {
          return; // Falls through to the JS router; nothing to compare.
        }

        const jsWinner = jsMatcherWinner(paths, url);
        expect(jsWinner).toBeDefined();
        // Bun's native router would serve `url`; the JS matcher must pick a
        // route that is ALSO in the native selection (never an excluded one).
        expect(selected.has(jsWinner!)).toBe(true);
      }),
      params
    );
  });

  it('is deterministic: the same input yields the same selection', () => {
    fc.assert(
      fc.property(routeSet, (paths) => {
        const first = [...selectNativePaths(paths)].sort();
        const second = [...selectNativePaths(paths)].sort();
        expect(first).toEqual(second);
      }),
      params
    );
  });

  it('rejects paths Bun cannot match identically (trailing slash, duplicates, non-rooted, wildcards)', () => {
    const rejected = ['/:a/:a', '/a/', 'a/b', '/a/*', '/:a+', '/:a.json', ''];

    for (const path of rejected) {
      expect(isNativeCompatiblePath(path)).toBe(false);
      expect(selectNativePaths([path]).has(path)).toBe(false);
    }
  });
});
