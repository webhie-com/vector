import { describe, expect, it } from 'bun:test';
import * as fc from 'fast-check';
import { buildRouteRegex, escapeRegex, normalizePath } from '../../src/utils/path';
import { expectElapsedBelow } from '../helpers/timing';

// Default ~100 runs in PR CI; nightly sets FC_NUM_RUNS (e.g. 2000).
const numRuns = Number(process.env.FC_NUM_RUNS ?? 100);
const params = { numRuns };

/** Segments that keep `:name` unique per path (duplicates now get a positional fallback). */
const uniqueParamPath = fc
  .uniqueArray(fc.constantFrom('a', 'b', 'users', ':id', ':slug', ':v', '1.0'), {
    maxLength: 6,
    selector: (segment) => (segment.startsWith(':') ? segment : `static:${segment}`),
  })
  .map((segments) => `/${segments.join('/')}`);

const anyPathish = fc
  .array(fc.constantFrom('/', 'a', ':', '1', '*', '-', '.', '%', '+', '?'), {
    maxLength: 64,
  })
  .map((chars) => chars.join(''));

describe('buildRouteRegex (property)', () => {
  it('never throws for well-formed paths with unique param names', () => {
    fc.assert(
      fc.property(uniqueParamPath, (path) => {
        const regex = buildRouteRegex(path);
        expect(regex).toBeInstanceOf(RegExp);
        expect(regex.test(path.replace(/:[^/]+/g, 'x')) || regex.source.length > 0).toBe(true);
      }),
      params
    );
  });

  it('never throws for arbitrary path-shaped strings', () => {
    fc.assert(
      fc.property(anyPathish, (path) => {
        const regex = buildRouteRegex(path);
        expect(regex).toBeInstanceOf(RegExp);
      }),
      params
    );
  });

  it('matches its own concrete path (static segments and params)', () => {
    fc.assert(
      fc.property(uniqueParamPath, (path) => {
        const concrete = path.replace(/:[A-Za-z0-9_]+/g, 'seg');
        expect(buildRouteRegex(path).test(concrete)).toBe(true);
      }),
      params
    );
  });

  it('escapes regex metacharacters so static segments match literally', () => {
    fc.assert(
      fc.property(
        fc
          .array(fc.constantFrom('.', '+', '(', ')', '[', ']', '{', '}', '*', '?', '^', '$', '|', '\\', 'a'), {
            maxLength: 24,
          })
          .filter((chars) => {
            // normalizePath maps `\` to `/` and collapses runs, so e.g. `.` +
            // `\` + `*` normalizes to `/.*` — a `*`-leading segment is
            // wildcard syntax, not a static literal.
            const normalized = normalizePath(`/${chars.join('')}`);
            return !normalized
              .slice(1)
              .split('/')
              .some((s) => s.startsWith('*'));
          })
          .map((chars) => chars.join('')),
        (segment) => {
          const value = `/${segment}`;
          const normalized = normalizePath(value);
          // The segment must round-trip as a literal, both via escapeRegex
          // and via buildRouteRegex on the path normalizePath yields
          // (backslashes become `/` there, like every other route input).
          expect(new RegExp(`^${escapeRegex(segment)}$`).test(segment)).toBe(true);
          expect(buildRouteRegex(normalized).test(normalized)).toBe(true);
        }
      ),
      params
    );
  });

  it('matching a 10 KB adversarial path stays under 50 ms (no ReDoS blow-up)', () => {
    const adversarialPaths = [
      `/${'a'.repeat(10_000)}`,
      `/${'a'.repeat(5_000)}${'!'.repeat(5_000)}`,
      `/${Array.from({ length: 1_000 }, (_, i) => `p${i}`).join('/')}`,
      '/a'.repeat(5_000),
      `/${'*'.repeat(2_000)}`,
      `/${'.'.repeat(3_000)}/${'\\'.repeat(3_000)}/${'?'.repeat(3_000)}`,
    ];

    for (const path of adversarialPaths) {
      const regex = buildRouteRegex(path);

      const start = performance.now();
      for (let i = 0; i < 10; i += 1) {
        regex.test(`${'a'.repeat(10_000)}/${'b'.repeat(10_000)}`);
      }
      const elapsed = performance.now() - start;

      expectElapsedBelow(elapsed, 500); // 10 x 10 KB attempts, well within the per-match < 50 ms budget
    }

    // Single 10 KB adversarial attempt: documented < 50 ms budget.
    const regex = buildRouteRegex('/:p0/:p1/:p2');
    const hugeUrl = `/${'a'.repeat(10_000)}/${'b'.repeat(10_000)}/${'c'.repeat(10_000)}`;
    const start = performance.now();
    regex.test(hugeUrl);
    expectElapsedBelow(performance.now() - start, 50);
  });
});

describe('buildRouteRegex duplicate :param names in one path', () => {
  // Found by property testing (VEC-41): each `:name` used to become a named
  // capture group, and `/:a/:a` compiled two `(?<a>...)` groups, which
  // `new RegExp` rejected with "duplicate group specifier name" — violating
  // the VEC-41 "never throws" criterion (VEC-15 family).
  // `buildRouteRegex` now falls back to a positional group for duplicate or
  // non-identifier names (first occurrence keeps the named group).
  it('buildRouteRegex("/:a/:a") compiles with a positional fallback', () => {
    expect(() => buildRouteRegex('/:a/:a')).not.toThrow();

    const regex = buildRouteRegex('/:a/:a');
    expect(regex.source).toContain('(?<a>');
    expect(regex.source).toContain('([^/]+?)');
    const match = regex.exec('/x/y');
    expect(match?.groups?.a).toBe('x');
    expect(match?.[2]).toBe('y');
  });
});
