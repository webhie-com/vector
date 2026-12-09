// CORS through a real server (docs/configuration.md "CORS", docs/routing.md "Method Mismatch and
// OPTIONS", CHANGELOG.md security notes). Origin reflection and preflights are checked on Bun's
// native router and on Vector's JS router; CORS on every response kind is in middleware.test.ts.
import { describe, expect, test } from 'bun:test';
import { type CorsOptions, createResponse, route } from '../../../src/index';
import { routerMatrix, servedBy, startApp } from '../../harness';

const APP = 'https://app.example';
const ADMIN = 'https://admin.example';
const EVIL = 'https://evil.example';

/** Every `Access-Control-*` header of a response. */
function corsHeaders(res: Response): Record<string, string> {
  return Object.fromEntries([...res.headers].filter(([name]) => name.startsWith('access-control-')));
}

/** A comma-separated header as a list of trimmed, lower-cased tokens. */
function tokens(value: string | null): string[] {
  return (value ?? '')
    .split(',')
    .map((token) => token.trim().toLowerCase())
    .filter(Boolean);
}

/** An app with one exposed `GET /items` route answering `{ ok: true }`, under the given `cors` config. */
const corsApp = (cors: boolean | CorsOptions) =>
  startApp({
    routes: [route({ method: 'GET', path: '/items', expose: true }, () => ({ ok: true }))],
    config: { cors },
  });

const preflight = (origin: string, method = 'POST') => ({
  method: 'OPTIONS',
  headers: { origin, 'access-control-request-method': method },
});

describe('cors: true', () => {
  // @behaviour CORS-001
  test('sends Access-Control-Allow-Origin: * and never Access-Control-Allow-Credentials', async () => {
    await using app = await corsApp(true);

    for (const headers of [{ origin: APP }, {}] as Record<string, string>[]) {
      const res = await app.fetch('/items', { headers });
      expect(res.status).toBe(200);
      expect(res.headers.get('access-control-allow-origin')).toBe('*');
      expect(res.headers.get('access-control-allow-credentials')).toBeNull();
    }

    const pre = await app.fetch('/items', preflight(APP));
    expect(pre.status).toBe(204);
    expect(pre.headers.get('access-control-allow-origin')).toBe('*');
    expect(pre.headers.get('access-control-allow-credentials')).toBeNull();
  });
});

describe('CORS off', () => {
  for (const [label, config] of [
    ['cors: false', { cors: false }],
    ['cors unset', {}],
  ] as const) {
    // @behaviour CORS-002 CORS-010
    test(`${label}: no Access-Control-* header on any response, and OPTIONS follows the router rules`, async () => {
      const runs = { count: 0 };
      await using app = await startApp({
        routes: [
          route({ method: 'GET', path: '/items', expose: true }, () => {
            runs.count += 1;
            return { ok: true };
          }),
        ],
        config,
      });

      const ok = await app.fetch('/items', { headers: { origin: APP } });
      const missing = await app.fetch('/missing', { headers: { origin: APP } });
      const options = await app.fetch('/items', preflight(APP));
      const unknownOptions = await app.fetch('/missing', preflight(APP));

      expect([ok.status, missing.status, options.status, unknownOptions.status]).toEqual([200, 404, 204, 404]);
      expect(options.headers.get('allow')).toBe('GET, HEAD, OPTIONS');
      for (const res of [ok, missing, options, unknownOptions]) {
        expect(corsHeaders(res)).toEqual({});
      }
      expect(runs.count).toBe(1);
    });
  }
});

describe('credentials', () => {
  // @behaviour CORS-003 CORS-005
  test('default to false: an allowed origin is reflected without Access-Control-Allow-Credentials', async () => {
    await using app = await corsApp({ origin: [APP] });

    const res = await app.fetch('/items', { headers: { origin: APP } });

    expect(res.headers.get('access-control-allow-origin')).toBe(APP);
    expect(res.headers.get('access-control-allow-credentials')).toBeNull();
  });

  // @behaviour CORS-004
  test('origin "*" with credentials: true fails startup', async () => {
    await expect(corsApp({ origin: '*', credentials: true })).rejects.toThrow(
      'origin "*" cannot be combined with credentials: true'
    );
  });

  // @behaviour CORS-004
  test('control: origin "*" without credentials, and an origin list with credentials, both start', async () => {
    for (const cors of [{ origin: '*' }, { origin: [APP], credentials: true }]) {
      await using app = await corsApp(cors);
      expect((await app.fetch('/items')).status).toBe(200);
    }
  });
});

describe('origin list, credentials and preflight options across the router matrix', () => {
  const cors: CorsOptions = {
    origin: [APP, ADMIN],
    credentials: true,
    allowHeaders: ['Content-Type', 'X-Api-Key'],
    allowMethods: ['GET', 'POST', 'DELETE'],
    exposeHeaders: ['x-request-id', 'x-router'],
    maxAge: 600,
  };

  for (const variant of routerMatrix('/items')) {
    // @behaviour CORS-005 CORS-006 CORS-014
    test(`${variant.name}: allowed origins are reflected per request with Vary: Origin; others get no ACAO`, async () => {
      await using app = await startApp({
        routes: [
          route({ method: 'GET', path: variant.route, expose: true }, (ctx) =>
            createResponse(200, { ok: true }, { headers: { 'x-router': servedBy(ctx.request), 'x-request-id': 'r1' } })
          ),
        ],
        config: { cors },
      });
      const get = (origin: string) => app.fetch(variant.path('42'), { method: variant.method, headers: { origin } });

      for (const origin of [APP, ADMIN]) {
        const res = await get(origin);
        expect(res.status).toBe(200);
        expect(res.headers.get('x-router')).toBe(variant.router);
        expect(res.headers.get('access-control-allow-origin')).toBe(origin);
        expect(res.headers.get('access-control-allow-credentials')).toBe('true');
        expect(tokens(res.headers.get('vary'))).toContain('origin');
        expect(tokens(res.headers.get('access-control-expose-headers'))).toEqual(['x-request-id', 'x-router']);
      }

      const denied = await get(EVIL);
      expect(denied.status).toBe(200); // CORS is enforced by the browser; the server only withholds ACAO
      expect(denied.headers.get('access-control-allow-origin')).toBeNull();
    });

    // @behaviour CORS-009 CORS-012 CORS-013 CORS-015 CORS-010 CORS-005 CORS-006
    test(`${variant.name}: a preflight is answered 204 with the configured headers and never reaches the route`, async () => {
      const runs = { count: 0 };
      await using app = await startApp({
        routes: [
          route({ method: 'GET', path: variant.route, expose: true }, () => {
            runs.count += 1;
            return { ok: true };
          }),
        ],
        config: { cors },
      });

      const res = await app.fetch(variant.path('42'), preflight(APP, 'DELETE'));

      expect(res.status).toBe(204);
      expect(res.headers.get('access-control-allow-origin')).toBe(APP);
      expect(res.headers.get('access-control-allow-credentials')).toBe('true');
      expect(tokens(res.headers.get('access-control-allow-headers'))).toEqual(['content-type', 'x-api-key']);
      expect(tokens(res.headers.get('access-control-allow-methods'))).toEqual(['get', 'post', 'delete']);
      expect(res.headers.get('access-control-max-age')).toBe('600');
      // The answer depends on the Origin, so shared caches must key on it.
      expect(tokens(res.headers.get('vary'))).toContain('origin');
      expect(runs.count).toBe(0);

      // A preflight from an origin outside the list is still answered, but without Allow-Origin, so the
      // browser blocks the request.
      const denied = await app.fetch(variant.path('42'), preflight(EVIL, 'DELETE'));
      expect(denied.status).toBe(204);
      expect(denied.headers.get('access-control-allow-origin')).toBeNull();
      expect(runs.count).toBe(0);

      // Without Origin or without Access-Control-Request-Method it is a plain OPTIONS: router rules apply.
      for (const headers of [{ origin: APP }, { 'access-control-request-method': 'DELETE' }] as Record<
        string,
        string
      >[]) {
        const plain = await app.fetch(variant.path('42'), { method: 'OPTIONS', headers });
        expect(plain.status).toBe(204);
        expect(plain.headers.get('allow')).toBe('GET, HEAD, OPTIONS');
      }
      expect(runs.count).toBe(0);
    });
  }
});

describe('CORS on a redirect returned by a handler', () => {
  // @behaviour CORS-005 CORS-016
  test('a Response.redirect() from a handler still gets the CORS headers', async () => {
    await using app = await startApp({
      routes: [
        route({ method: 'GET', path: '/old', expose: true }, () => Response.redirect('https://app.example/new', 302)),
      ],
      config: { cors: { origin: [APP], credentials: true } },
    });

    const res = await app.fetch('/old', { headers: { origin: APP }, redirect: 'manual' });

    expect(res.status).toBe(302);
    expect(res.headers.get('location')).toBe('https://app.example/new');
    expect(res.headers.get('access-control-allow-origin')).toBe(APP);
    expect(res.headers.get('access-control-allow-credentials')).toBe('true');
  });
});

describe('preflight and plain OPTIONS on paths without a route', () => {
  // @behaviour CORS-011 CORS-010
  test('a preflight to an unknown path is still 204; a plain OPTIONS there is 404', async () => {
    await using app = await corsApp({ origin: [APP] });

    const pre = await app.fetch('/nowhere/at/all', preflight(APP));
    expect(pre.status).toBe(204);
    expect(pre.headers.get('access-control-allow-origin')).toBe(APP);

    expect((await app.fetch('/nowhere/at/all', { method: 'OPTIONS', headers: { origin: APP } })).status).toBe(404);
    expect((await app.fetch('/nowhere/at/all', { method: 'OPTIONS' })).status).toBe(404);
  });

  // @behaviour CORS-009 METHOD-006
  test('a preflight never invokes an explicit OPTIONS route, which still answers plain OPTIONS', async () => {
    const runs = { count: 0 };
    await using app = await startApp({
      routes: [
        route({ method: 'OPTIONS', path: '/items', expose: true }, () => {
          runs.count += 1;
          return createResponse(200, { custom: true });
        }),
      ],
      config: { cors: { origin: [APP] } },
    });

    const pre = await app.fetch('/items', preflight(APP));
    expect(pre.status).toBe(204);
    expect(runs.count).toBe(0);

    const plain = await app.fetch('/items', { method: 'OPTIONS', headers: { origin: APP } });
    expect(plain.status).toBe(200);
    expect(await plain.json()).toEqual({ custom: true });
    expect(runs.count).toBe(1);
  });
});

describe('origin predicate and single origin string', () => {
  // @behaviour CORS-007
  test('a predicate reflects the origins it accepts and no others', async () => {
    const asked: string[] = [];
    await using app = await corsApp({
      origin: (origin: string) => {
        asked.push(origin);
        return origin.endsWith('.trusted.example');
      },
      credentials: true,
    });

    const trusted = await app.fetch('/items', { headers: { origin: 'https://a.trusted.example' } });
    expect(trusted.headers.get('access-control-allow-origin')).toBe('https://a.trusted.example');
    expect(trusted.headers.get('access-control-allow-credentials')).toBe('true');

    const untrusted = await app.fetch('/items', { headers: { origin: EVIL } });
    expect(untrusted.headers.get('access-control-allow-origin')).toBeNull();
    expect(asked).toEqual(['https://a.trusted.example', EVIL]);
  });

  // @behaviour CORS-007
  test('a throwing predicate answers 500 on both preflight and route requests', async () => {
    await using app = await corsApp({
      origin: () => {
        throw new Error('predicate failed');
      },
    });

    const pre = await app.fetch('/items', preflight(APP));
    expect(pre.status).toBe(500);
    expect(pre.headers.get('access-control-allow-origin')).toBeNull();

    const res = await app.fetch('/items', { headers: { origin: APP } });
    expect(res.status).toBe(500);
    expect(res.headers.get('access-control-allow-origin')).toBeNull();
  });

  // @behaviour CORS-008
  test('a single non-* origin string allows that origin', async () => {
    await using app = await corsApp({ origin: APP, credentials: true });

    const res = await app.fetch('/items', { headers: { origin: APP } });

    expect(res.headers.get('access-control-allow-origin')).toBe(APP);
    expect(res.headers.get('access-control-allow-credentials')).toBe('true');
    // Open question in the spec (CORS-008): another origin is not granted access.
    expect(
      (await app.fetch('/items', { headers: { origin: EVIL } })).headers.get('access-control-allow-origin')
    ).not.toBe(EVIL);
  });
});

describe('header options given as strings', () => {
  // @behaviour CORS-012 CORS-013 CORS-014 CORS-015
  test('allowHeaders, allowMethods and exposeHeaders accept a string as well as an array', async () => {
    await using app = await startApp({
      routes: [
        route({ method: 'GET', path: '/items', expose: true }, () =>
          createResponse(200, { ok: true }, { headers: { 'x-total': '3' } })
        ),
      ],
      config: {
        cors: { origin: [APP], allowHeaders: 'X-Api-Key', allowMethods: 'PATCH', exposeHeaders: 'x-total', maxAge: 30 },
      },
    });

    const pre = await app.fetch('/items', preflight(APP, 'PATCH'));
    expect(tokens(pre.headers.get('access-control-allow-headers'))).toEqual(['x-api-key']);
    expect(tokens(pre.headers.get('access-control-allow-methods'))).toEqual(['patch']);
    expect(pre.headers.get('access-control-max-age')).toBe('30');

    const res = await app.fetch('/items', { headers: { origin: APP } });
    expect(tokens(res.headers.get('access-control-expose-headers'))).toEqual(['x-total']);
  });
});
