// Property suite: path, query and param encodings, over arbitrary Unicode text and malformed escapes.
// The spec states the HTTP outcome at the integration layer (ROUTE-PARAM decoding, CTX-QUERY parsing,
// CTX-COOKIE raw values); this suite drives the router and the request parsers directly:
// - a percent-encoded path param reaches ctx.params fully decoded, separators included, and a
//   greedy param joins its decoded segments with `/`; a malformed escape never throws;
// - any multimap of query pairs, encoded by URLSearchParams in any form, parses back to the same
//   values per name in order, as own properties of a plain object;
// - cookie values are never decoded: they come back exactly as sent (trimmed).
import { describe, expect, it } from 'bun:test';
import * as fc from 'fast-check';
import { getRequestQuery } from '../../src/core/request-input';
import { parseCookies, parseQuery } from '../../src/utils/request-input';
import { makeRouter } from '../helpers/router';

const numRuns = Number(process.env.FC_NUM_RUNS ?? 100);
const params = { numRuns };

/** Any Unicode text, plus the characters that matter to URLs. */
const text = fc.oneof(
  fc.string({ unit: 'grapheme', maxLength: 12 }),
  fc
    .array(fc.constantFrom('/', '?', '#', '%', '+', '&', '=', ' ', '.', '..', ':', ';', '"', 'é', '😀', 'a', '0'), {
      maxLength: 10,
    })
    .map((chars) => chars.join(''))
);

/** Names that would mutate or shadow Object.prototype if stored with plain assignment. */
const prototypeName = fc.constantFrom('__proto__', 'constructor', 'prototype', 'toString', 'hasOwnProperty');

/** A path segment value: `.` and `..` are dot segments the URL parser resolves before routing. */
const segmentValue = text.filter((value) => value.length > 0 && value !== '.' && value !== '..');

function paramsRouter() {
  const { router } = makeRouter();
  router.route({ method: 'GET', path: '/one/:id', expose: true }, (ctx) => ({ params: ctx.params }));
  router.route({ method: 'GET', path: '/greedy/:path+', expose: true }, (ctx) => ({ params: ctx.params }));
  return router;
}

async function paramsFor(router: ReturnType<typeof paramsRouter>, path: string): Promise<Record<string, string>> {
  const response = await router.handle(new Request(`http://localhost${path}`));
  expect(response.status).toBe(200);
  return ((await response.json()) as { params: Record<string, string> }).params;
}

describe('path params (property)', () => {
  const router = paramsRouter();

  it('an encodeURIComponent-encoded value reaches ctx.params fully decoded, separators included', async () => {
    await fc.assert(
      fc.asyncProperty(segmentValue, async (value) => {
        expect(await paramsFor(router, `/one/${encodeURIComponent(value)}`)).toEqual({ id: value });
      }),
      params
    );
  });

  it('a greedy param joins its decoded segments with "/"', async () => {
    await fc.assert(
      fc.asyncProperty(fc.array(segmentValue, { minLength: 1, maxLength: 4 }), async (segments) => {
        const path = `/greedy/${segments.map(encodeURIComponent).join('/')}`;
        expect(await paramsFor(router, path)).toEqual({ path: segments.join('/') });
      }),
      params
    );
  });

  it('a value with a malformed percent escape is served, keeping the raw text instead of throwing', async () => {
    const malformed = fc.constantFrom('%', '%2', '%zz', '%E0%A4%A', '%C0%AF', '%%41');
    await fc.assert(
      fc.asyncProperty(fc.constantFrom('', 'a', 'é', '%2F'), malformed, async (prefix, bad) => {
        const raw = `${prefix === '%2F' ? prefix : encodeURIComponent(prefix)}${bad}`;
        expect(await paramsFor(router, `/one/${raw}`)).toEqual({ id: raw });
      }),
      params
    );
  });
});

describe('query strings (property)', () => {
  const pairs = fc.array(fc.tuple(fc.oneof(text, prototypeName), text), { maxLength: 8 });

  /** What every name should hold: its values in request order, a string when there is one. */
  function expected(list: [string, string][]): Record<string, string | string[]> {
    const grouped = new Map<string, string[]>();
    for (const [name, value] of list) grouped.set(name, [...(grouped.get(name) ?? []), value]);
    return Object.fromEntries([...grouped].map(([name, values]) => [name, values.length === 1 ? values[0]! : values]));
  }

  it('any multimap encoded by URLSearchParams parses back to the same values per name, in order', () => {
    fc.assert(
      fc.property(pairs, (list) => {
        const search = new URLSearchParams(list).toString();
        const parsed = parseQuery(search);
        expect(Object.getPrototypeOf(parsed)).toBe(Object.prototype);
        expect(parsed).toEqual(expected(list));
        // Prototype-named keys are own data properties, never prototype mutations.
        for (const name of Object.keys(expected(list))) expect(Object.hasOwn(parsed, name)).toBe(true);
      }),
      params
    );
  });

  it('a request URL yields the same ctx.query whether spaces are sent as "+" or "%20"', () => {
    fc.assert(
      fc.property(pairs, (list) => {
        const plus = new URLSearchParams(list).toString();
        const percent = plus.replaceAll('+', '%20');
        const viaPlus = getRequestQuery(new Request(`http://localhost/q?${plus}`));
        const viaPercent = getRequestQuery(new Request(`http://localhost/q?${percent}`));
        expect(viaPlus).toEqual(expected(list));
        expect(viaPercent).toEqual(expected(list));
      }),
      params
    );
  });
});

describe('cookies (property)', () => {
  // RFC 6265 token names (no `=`), and values without `;`, which separates pairs.
  const name = fc.oneof(fc.stringMatching(/^[A-Za-z0-9!#$&'*+\-.^_`|~]{1,10}$/), prototypeName);
  const value = fc
    .array(fc.constantFrom('%', '2', '0', 'C', '+', '=', 'a', 'é', '"', ' ', '\\', ','), { maxLength: 12 })
    .map((chars) => chars.join(''));

  it('values come back exactly as sent (trimmed, never percent- or plus-decoded); a repeated name keeps the last', () => {
    fc.assert(
      fc.property(fc.array(fc.tuple(name, value), { minLength: 1, maxLength: 6 }), (list) => {
        const header = list.map(([n, v]) => `${n}=${v}`).join('; ');
        const expectedCookies = new Map<string, string>();
        for (const [n, v] of list) expectedCookies.set(n, v.trim());
        const parsed = parseCookies(header);
        expect(Object.getPrototypeOf(parsed)).toBe(Object.prototype);
        expect(parsed).toEqual(Object.fromEntries(expectedCookies));
      }),
      params
    );
  });
});
