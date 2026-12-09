// Regression tests for VEC-104 (audit CORE-5), driven through a real server started by Vector.
// Before the fix a param with malformed percent-encoding (`%ZZ`, a lone `%`, a truncated or invalid
// UTF-8 sequence such as `%FF`) decoded to U+FFFD on Bun's native router but stayed raw (`%ZZ`) on
// Vector's JS router, so one URL gave two different `ctx.params` values depending on the route shape.
// Documented contract (docs/routing.md, "Request Fields"; MATCH-010): params are percent-decoded the
// same way on both routers, and a malformed sequence decodes to U+FFFD on both.
import { describe, expect, test } from 'bun:test';
import * as fc from 'fast-check';
import { createResponse, route } from '../../../src/index';
import { routerMatrix, servedBy, startApp } from '../../harness';

// Default ~100 runs in PR CI; nightly sets FC_NUM_RUNS (e.g. 2000).
const numRuns = Number(process.env.FC_NUM_RUNS ?? 100);

const R = '\uFFFD';

/** Malformed inputs with the value Bun's native router gives them. */
const MALFORMED: readonly { raw: string; decoded: string }[] = [
  { raw: '%ZZ', decoded: R },
  { raw: '%', decoded: R },
  { raw: '100%', decoded: `100${R}` },
  { raw: 'a%2', decoded: `a${R}2` },
  { raw: '%G1x', decoded: `${R}x` },
  { raw: '%FF', decoded: R },
  { raw: '%80%80', decoded: `${R}${R}` },
  { raw: '%E0%A4', decoded: R },
  { raw: '%E0%A4%A', decoded: `${R}${R}A` },
  { raw: '%C3%28', decoded: `${R}(` },
  { raw: '%C0%AF', decoded: R },
  { raw: '%ED%A0%80', decoded: R },
  { raw: '%F4%90%80%80', decoded: R },
  { raw: 'caf%C3%A9%FF', decoded: `café${R}` },
];

/**
 * Pieces of a path segment: plain characters, `%` on its own, hex digits that may complete or break
 * an escape, and escapes of ASCII, UTF-8 lead and continuation bytes and invalid bytes. No `/`, `?`,
 * `#` or `.`, so the request target reaches the server unchanged.
 */
const PIECES = [
  // plain characters and a lone `%`
  'a Z 1 F f g + - ~ %',
  // ASCII escapes and two- and three-byte UTF-8 pieces
  '%41 %2F %25 %00 %7F %c3 %a9 %C3 %A9 %E2 %82 %AC',
  // four-byte pieces, continuation bytes, and bytes that never start a valid sequence
  '%F0 %9F %98 %80 %BF %C0 %C1 %ED %A0 %F4 %90 %F5 %F8 %FF %E0',
].flatMap((group) => group.split(' '));
const segment = fc.array(fc.constantFrom(...PIECES), { minLength: 1, maxLength: 8 }).map((parts) => parts.join(''));

/** One app serving `/items/:id`, which answers both a native request and a trailing-slash (JS) one. */
async function itemsApp() {
  return startApp({
    routes: [
      route({ method: 'GET', path: '/items/:id', expose: true }, (ctx) =>
        createResponse(200, { id: ctx.params.id }, { headers: { 'x-router': servedBy(ctx.request) } })
      ),
    ],
  });
}

async function paramFrom(app: { fetch(path: string): Promise<Response> }, path: string) {
  const res = await app.fetch(path);
  expect(res.status).toBe(200);
  return { router: res.headers.get('x-router'), id: ((await res.json()) as { id: string }).id };
}

describe('VEC-104: malformed percent-encoding in a param decodes the same on both routers', () => {
  // @behaviour MATCH-015 MATCH-010
  test('original repro: /items/%ZZ/ (JS router) gives U+FFFD like /items/%ZZ (native router)', async () => {
    await using app = await itemsApp();

    expect(await paramFrom(app, '/items/%ZZ')).toEqual({ router: 'native', id: R });
    expect(await paramFrom(app, '/items/%ZZ/')).toEqual({ router: 'js', id: R });
  });

  // The percent-encoded variants escape every byte of the value, so their segment is never malformed.
  const variants = routerMatrix('/items').filter((variant) => !variant.name.endsWith('percent-encoded'));

  // @behaviour MATCH-015
  test.each(variants)('$name: each malformed sequence decodes to U+FFFD', async (variant) => {
    await using app = await startApp({
      routes: [
        route({ method: 'GET', path: variant.route, expose: true }, (ctx) => {
          const value = ctx.params.wildcard ?? ctx.params.id;
          return createResponse(200, null, { headers: { 'x-value': encodeURIComponent(value ?? '') } });
        }),
      ],
    });

    for (const { raw, decoded } of MALFORMED) {
      const res = await app.fetch(variant.path(raw), { method: variant.method });
      expect({ raw, status: res.status, value: decodeURIComponent(res.headers.get('x-value') ?? '') }).toEqual({
        raw,
        status: 200,
        value: decoded,
      });
    }
  });

  // @behaviour MATCH-015 MATCH-010
  test('property: any segment, malformed or not, gives the native and JS routers the same param', async () => {
    await using app = await itemsApp();

    await fc.assert(
      fc.asyncProperty(segment, async (raw) => {
        const native = await paramFrom(app, `/items/${raw}`);
        const js = await paramFrom(app, `/items/${raw}/`);
        expect(native.router).toBe('native');
        expect(js.router).toBe('js');
        expect(js.id).toBe(native.id);
      }),
      { numRuns, examples: MALFORMED.map(({ raw }) => [raw]) }
    );
  });

  // @behaviour MATCH-009 MATCH-015
  test('control: well-formed escapes still decode fully on both routers', async () => {
    await using app = await itemsApp();

    for (const [raw, decoded] of [
      ['..%2F..%2Fetc', '../../etc'],
      ['caf%C3%A9', 'café'],
      ['%F0%9F%98%80', '😀'],
      ['%25ZZ', '%ZZ'],
      ['a+b', 'a+b'],
    ] as const) {
      expect((await paramFrom(app, `/items/${raw}`)).id).toBe(decoded);
      expect((await paramFrom(app, `/items/${raw}/`)).id).toBe(decoded);
    }
  });
});
