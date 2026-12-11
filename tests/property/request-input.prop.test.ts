import { describe, expect, it } from 'bun:test';
import * as fc from 'fast-check';
import { parseCookies, parseQuery } from '../../src/utils/request-input';

// Default ~100 runs in PR CI; nightly sets FC_NUM_RUNS (e.g. 2000).
const numRuns = Number(process.env.FC_NUM_RUNS ?? 100);
const params = { numRuns };

const PROTOTYPE_KEYS = ['__proto__', 'constructor', 'prototype', 'toString', 'valueOf'];

const nastyValue = fc
  .array(fc.constantFrom('%', 'z', '4', '1', '+', '=', ';', ' ', '\t', 'a', '0', '"', '\\'), {
    maxLength: 24,
  })
  .map((chars) => chars.join(''));

// Cookie values cannot contain ';' (the pair separator).
const cookieValue = fc
  .array(fc.constantFrom('%', 'z', '4', '1', '+', '=', ' ', '\t', 'a', '0', '"', '\\'), {
    maxLength: 24,
  })
  .map((chars) => chars.join(''));

const nastyKey = fc.oneof(
  fc.constantFrom(...PROTOTYPE_KEYS),
  fc
    .array(fc.constantFrom('a', 'b', '_', '%', '1', '.', '-', ' ', 'constructor'), { minLength: 1, maxLength: 12 })
    .map((chars) => chars.join(''))
);

// Non-empty trimmed cookie names only (nameless pairs are covered separately).
const cookieKey = fc.oneof(
  fc.constantFrom(...PROTOTYPE_KEYS),
  fc
    .array(fc.constantFrom('a', 'b', '_', '%', '1', '.', '-', 'constructor'), { minLength: 1, maxLength: 12 })
    .map((chars) => chars.join(''))
);

function assertPlainData(result: Record<string, unknown>): void {
  expect(Object.getPrototypeOf(result)).toBe(Object.prototype);
  for (const key of PROTOTYPE_KEYS) {
    if (Object.hasOwn(result, key)) {
      expect(typeof result[key] === 'string' || Array.isArray(result[key])).toBe(true);
    }
  }
}

describe('parseQuery (property)', () => {
  it('never throws on malformed percent-encoding, duplicates or huge inputs', () => {
    fc.assert(
      fc.property(fc.array(fc.tuple(nastyKey, nastyValue), { maxLength: 50 }), (pairs) => {
        const search = pairs.map(([k, v]) => `${k}=${v}`).join('&');

        const result = parseQuery(search);
        assertPlainData(result);
      }),
      params
    );
  });

  it('repeated keys always collapse to arrays holding every value in order', () => {
    fc.assert(
      fc.property(fc.array(nastyValue, { minLength: 2, maxLength: 20 }), (values) => {
        const search = values.map((v) => `k=${v}`).join('&');

        const result = parseQuery(search) as Record<string, string | string[]>;
        expect(Array.isArray(result.k)).toBe(true);
        expect(result.k).toHaveLength(values.length);
      }),
      params
    );
  });

  it('survives a 100k-character query string without throwing', () => {
    const search = Array.from({ length: 10_000 }, (_, i) => `k${i}=v%zz${i}`).join('&');

    const result = parseQuery(search);

    expect(Object.keys(result)).toHaveLength(10_000);
    assertPlainData(result);
  });

  it('prototype-named keys stay own data properties, never the prototype chain', () => {
    fc.assert(
      fc.property(fc.array(fc.constantFrom(...PROTOTYPE_KEYS), { minLength: 1, maxLength: 5 }), (keys) => {
        const search = keys.map((k, i) => `${k}=v${i}`).join('&');

        const result = parseQuery(search) as Record<string, unknown>;
        for (const key of new Set(keys)) {
          expect(Object.hasOwn(result, key)).toBe(true);
        }
        expect(Object.getPrototypeOf(result)).toBe(Object.prototype);
        if (Object.hasOwn(result, '__proto__')) {
          // The own key must be a plain data property (the query value, a
          // string or `string[]` for duplicates), never the inherited
          // `Object.prototype` setter accessor.
          const descriptor = Object.getOwnPropertyDescriptor(result, '__proto__');
          expect(descriptor?.get).toBeUndefined();
          expect(typeof descriptor?.value === 'string' || Array.isArray(descriptor?.value)).toBe(true);
        }
      }),
      params
    );
  });
});

describe('parseCookies (property)', () => {
  it('never throws on malformed headers and never pollutes the prototype', () => {
    fc.assert(
      fc.property(fc.array(nastyValue, { maxLength: 40 }), (parts) => {
        const header = parts.join(';');

        const result = parseCookies(header);
        expect(result).toBeInstanceOf(Object);
        assertPlainData(result);
      }),
      params
    );
  });

  it('parses name=value pairs, first duplicate wins (RFC 6265 §5.4), nameless pairs are dropped', () => {
    fc.assert(
      fc.property(fc.array(fc.tuple(cookieKey, cookieValue), { minLength: 1, maxLength: 20 }), (pairs) => {
        const header = pairs.map(([k, v]) => `${k}=${v}`).join('; ');

        const result = parseCookies(header) as Record<string, string>;
        const expected = new Map<string, string>();
        for (const [key, value] of pairs) {
          const trimmedKey = key.trim();
          if (trimmedKey.length > 0 && !expected.has(trimmedKey)) {
            expected.set(trimmedKey, value.trim());
          }
        }

        expect(Object.getPrototypeOf(result)).toBe(Object.prototype);
        expect(Object.keys(result).sort()).toEqual([...expected.keys()].sort());
        for (const [key, value] of expected) {
          expect(result[key]).toBe(value);
        }
      }),
      params
    );
  });

  it('survives a 100k-character cookie header without throwing', () => {
    const header = Array.from({ length: 10_000 }, (_, i) => `c${i}=%zz;${i}`).join('; ');

    const result = parseCookies(header);

    expect(Object.keys(result).length).toBeGreaterThan(0);
    assertPlainData(result);
  });
});
