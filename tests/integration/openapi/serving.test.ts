// `/openapi.json` through a real server: when it is published (development defaults, `openapi:
// true/false/{ enabled }`, the startup warning), where (`openapi.path`), and how (ETag, 304, HEAD,
// gzip). Written from docs/openapi.md ("OpenAPI Options", "Endpoints") and docs/configuration.md
// ("OpenAPI"); development mode is `development ?? (NODE_ENV === "development")`.
import { describe, expect, test } from 'bun:test';
import { AuthKind, OpenApiSecuritySchemeType, route, type VectorConfigSchema } from '../../../src/index';
import { startApp, startupError, type TestApp, withNodeEnv } from '../../harness';
import { assertValidOpenAPIDocument } from '../../helpers/openapi-assert';
import { expectWireHeadLikeGet, wireHeader } from '../../helpers/wire';

type Json = Record<string, any>;

const IDENTITY = { 'accept-encoding': 'identity' } as const;
const REVALIDATE = 'public, max-age=0, must-revalidate';
const health = route({ method: 'GET', path: '/health', expose: true }, () => ({ ok: true }));

const publicWarnings = (app: TestApp) =>
  app.logs
    .filter((entry) => entry.level === 'warn' && entry.text.includes('OpenAPI is enabled outside development'))
    .map((entry) => entry.text);

async function spec(app: TestApp, path = '/openapi.json'): Promise<Json> {
  const res = await app.fetch(path, { headers: IDENTITY });
  expect(res.status).toBe(200);
  return (await res.json()) as Json;
}

/** One HTTP/1.1 request written to a raw socket (`Connection: close`); resolves with everything received. */
async function rawRequest(app: TestApp, target: string, host = '127.0.0.1'): Promise<string> {
  const { hostname, port } = new URL(app.url);
  let received = '';
  const { promise, resolve } = Promise.withResolvers<string>();
  const socket = await Bun.connect({
    hostname,
    port: Number(port),
    socket: {
      data(_socket, data) {
        received += data.toString();
      },
      close() {
        resolve(received);
      },
    },
  });
  socket.write(`GET ${target} HTTP/1.1\r\nHost: ${host}\r\nAccept-Encoding: identity\r\nConnection: close\r\n\r\n`);
  return promise;
}

describe('when /openapi.json is published', () => {
  const cases = [
    { development: true, nodeEnv: 'test', served: true },
    { development: true, nodeEnv: 'production', served: true },
    { development: undefined, nodeEnv: 'development', served: true },
    { development: false, nodeEnv: 'development', served: false },
    { development: false, nodeEnv: 'test', served: false },
    { development: undefined, nodeEnv: undefined, served: false },
    { development: undefined, nodeEnv: 'test', served: false },
    { development: undefined, nodeEnv: 'production', served: false },
  ].map((c) => ({ ...c, developmentName: c.development ?? 'unset', nodeEnvName: c.nodeEnv ?? 'unset' }));

  // @behaviour OAS-001
  test.each(cases)('openapi unset, development $developmentName, NODE_ENV $nodeEnvName: served $served', async ({
    development,
    nodeEnv,
    served,
  }) => {
    await withNodeEnv(nodeEnv, async () => {
      await using app = await startApp({ routes: [health], config: { development } });
      const res = await app.fetch('/openapi.json', { headers: IDENTITY });
      expect(res.status).toBe(served ? 200 : 404);
      if (served) {
        expect(Object.keys(((await res.json()) as Json).paths)).toEqual(['/health']);
      } else {
        // Not published: the request falls through to the router's 404.
        expect(await res.json()).toMatchObject({ error: true, statusCode: 404 });
      }
      // The docs UI is off unless asked for, whatever the mode (OAS-051).
      expect((await app.fetch('/docs')).status).toBe(404);
      expect((await app.fetch('/health')).status).toBe(200);
    });
  });

  // @behaviour OAS-002 OAS-003
  test.each([
    { label: 'openapi: true', openapi: true },
    { label: 'openapi: { enabled: true }', openapi: { enabled: true } },
  ] as const)('$label publishes /openapi.json outside development', async ({ openapi }) => {
    for (const nodeEnv of [undefined, 'production']) {
      await withNodeEnv(nodeEnv, async () => {
        for (const development of [false, undefined]) {
          await using app = await startApp({ routes: [health], config: { development, openapi } });
          const doc = await spec(app);
          expect(Object.keys(doc.paths)).toEqual(['/health']);
          await assertValidOpenAPIDocument(doc);
          expect((await app.fetch('/docs')).status).toBe(404);
        }
      });
    }
  });

  // @behaviour OAS-005
  test.each([
    { label: 'openapi: false', openapi: false },
    { label: 'openapi: { enabled: false }', openapi: { enabled: false } },
    { label: 'openapi: { enabled: false, docs: true }', openapi: { enabled: false, docs: true } },
  ] as const)('$label serves neither /openapi.json nor /docs, even in development', async ({ openapi }) => {
    await withNodeEnv('development', async () => {
      await using app = await startApp({ routes: [health], config: { development: true, openapi } });
      expect((await app.fetch('/openapi.json')).status).toBe(404);
      expect((await app.fetch('/docs')).status).toBe(404);
      expect((await app.fetch('/docs/openapi.json')).status).toBe(404);
      expect((await app.fetch('/health')).status).toBe(200);
    });
  });
});

describe('forcing OpenAPI on outside development logs a warning', () => {
  // @behaviour OAS-004
  test.each([
    { label: 'development: false', development: false, nodeEnv: 'development' },
    { label: 'development unset, NODE_ENV unset', development: undefined, nodeEnv: undefined },
    { label: 'development unset, NODE_ENV=production', development: undefined, nodeEnv: 'production' },
  ] as const)('$label: one startup warning naming the public path', async ({ development, nodeEnv }) => {
    await withNodeEnv(nodeEnv, async () => {
      for (const openapi of [true, { enabled: true }] as const) {
        await using app = await startApp({ routes: [health], config: { development, openapi } });
        expect(publicWarnings(app)).toEqual([
          '[vector] OpenAPI is enabled outside development; /openapi.json is public',
        ]);
      }

      // The warning names the configured (normalized) path.
      await using custom = await startApp({
        routes: [health],
        config: { development, openapi: { enabled: true, path: 'custom-spec.json/' } },
      });
      expect(publicWarnings(custom)).toEqual([
        '[vector] OpenAPI is enabled outside development; /custom-spec.json is public',
      ]);
      expect((await custom.fetch('/custom-spec.json')).status).toBe(200);
    });
  });

  // @behaviour OAS-004
  test('no warning in development, from development: true or NODE_ENV=development', async () => {
    const configs: VectorConfigSchema[] = [
      { development: true, openapi: true },
      { development: true, openapi: { enabled: true } },
      { development: true },
      { openapi: { enabled: true, path: '/custom-spec.json' } },
    ];
    await withNodeEnv('development', async () => {
      for (const config of configs) {
        await using app = await startApp({ routes: [health], config });
        expect(publicWarnings(app)).toEqual([]);
      }
    });
    // Off outside development: nothing is public, so nothing to warn about.
    await using off = await startApp({ routes: [health], config: { development: false } });
    expect(publicWarnings(off)).toEqual([]);
  });
});

describe('openapi.path', () => {
  // @behaviour OAS-006
  test.each([
    { path: '/api/spec.json', at: '/api/spec.json' },
    { path: '/api/openapi.json/', at: '/api/openapi.json' },
    { path: 'spec.json', at: '/spec.json' },
    { path: '   ', at: '/openapi.json' },
  ])('$path is served at $at only', async ({ path, at }) => {
    await using app = await startApp({ routes: [health], config: { development: true, openapi: { path } } });
    expect(Object.keys((await spec(app, at)).paths)).toEqual(['/health']);
    if (at !== '/openapi.json') {
      expect((await app.fetch('/openapi.json')).status).toBe(404);
    }
    expect((await app.fetch(`${at}/`)).status).toBe(404);
  });

  // Not a documented promise: the request target is resolved like a URL first, so dot segments
  // reach the document too (Bun's route table misses them; the fallback in the server finds it).
  test('a request target with dot segments that resolves to openapi.path gets the document', async () => {
    await using app = await startApp({ routes: [health], config: { development: true } });
    for (const target of ['/./openapi.json', '/x/../openapi.json']) {
      const response = await rawRequest(app, target);
      expect(response.startsWith('HTTP/1.1 200')).toBe(true);
      expect(response).toContain('"openapi":"3.0.3"');
    }
  });
});

describe('caching and content negotiation for /openapi.json', () => {
  async function startDocumentApp() {
    return startApp({ routes: [health], config: { development: true } });
  }

  // @behaviour OAS-011
  test('GET carries an etag, cache-control: public, max-age=0, must-revalidate and vary: accept-encoding', async () => {
    await using app = await startDocumentApp();
    const res = await app.fetch('/openapi.json', { headers: IDENTITY });
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toBe('application/json; charset=utf-8');
    expect(res.headers.get('cache-control')).toBe(REVALIDATE);
    expect(res.headers.get('etag')).toMatch(/^"[0-9a-f]+"$/);
    expect(res.headers.get('vary')).toBe('accept-encoding');
    expect(res.headers.get('content-encoding')).toBeNull();
    // The document does not change between requests, and neither does its ETag.
    const again = await app.fetch('/openapi.json', { headers: IDENTITY });
    expect(again.headers.get('etag')).toBe(res.headers.get('etag'));
    expect(await again.text()).toBe(await res.text());
  });

  // @behaviour OAS-012
  test('a matching If-None-Match gets 304 with the etag and an empty body', async () => {
    await using app = await startDocumentApp();
    const etag = (await app.fetch('/openapi.json', { headers: IDENTITY })).headers.get('etag') ?? '';

    // RFC 9110 weak comparison: `*`, weak tags, lists, and quoted commas inside list members.
    for (const ifNoneMatch of [
      etag,
      '*',
      `W/${etag}`,
      `"other", ${etag}, "tail"`,
      `"a,b", W/${etag}`,
      `"other" , ${etag}`,
      `garbage, ${etag}`,
    ]) {
      const res = await app.fetch('/openapi.json', { headers: { ...IDENTITY, 'if-none-match': ifNoneMatch } });
      expect(res.status, ifNoneMatch).toBe(304);
      expect(res.headers.get('etag')).toBe(etag);
      expect(res.headers.get('cache-control')).toBe(REVALIDATE);
      expect(res.headers.get('vary')).toBe('accept-encoding');
      expect(await res.text()).toBe('');
    }

    for (const ifNoneMatch of ['"other"', etag.slice(1, -1), `${etag}x`, `"x" ${etag}`, 'W/']) {
      const res = await app.fetch('/openapi.json', { headers: { ...IDENTITY, 'if-none-match': ifNoneMatch } });
      expect(res.status, ifNoneMatch).toBe(200);
      expect(Object.keys(((await res.json()) as Json).paths)).toEqual(['/health']);
    }
  });

  // @behaviour OAS-011 OAS-012
  test('gzip is served when accepted (q-values respected), with its own etag', async () => {
    await using app = await startDocumentApp();
    const identity = await app.fetch('/openapi.json', { headers: IDENTITY });
    const identityEtag = identity.headers.get('etag') ?? '';
    const body = await identity.text();

    for (const acceptEncoding of [
      'gzip',
      'deflate, gzip;q=0.5',
      'x-gzip',
      'GZIP; q=1.0',
      'br, , gzip;level=9;q=1',
      'gzip; foo;',
    ]) {
      const res = await app.fetch('/openapi.json', { headers: { 'accept-encoding': acceptEncoding } });
      expect(res.headers.get('content-encoding'), acceptEncoding).toBe('gzip');
      expect(res.headers.get('vary')).toBe('accept-encoding');
      expect(res.headers.get('etag')).toMatch(/^"[0-9a-f]+-gzip"$/);
      expect(res.headers.get('etag')).not.toBe(identityEtag);
      // fetch() decompresses: the same document either way.
      expect(await res.text()).toBe(body);
    }

    // No coding, gzip refused, unknown codings, and malformed q-values (the entry is ignored) get identity.
    for (const acceptEncoding of [
      '',
      'gzip;q=0',
      'gzip; q=0.0',
      'br, gzip; q=0.000',
      'not-gzip',
      'gzip;q=abc',
      'gzip;q=1.5',
    ]) {
      const res = await app.fetch('/openapi.json', { headers: { 'accept-encoding': acceptEncoding } });
      expect(res.headers.get('content-encoding'), acceptEncoding).toBeNull();
      expect(res.headers.get('etag')).toBe(identityEtag);
      expect(res.headers.get('vary')).toBe('accept-encoding');
    }

    // Distinct etags: one encoding's etag never validates the other's response.
    const gzipEtag = (await app.fetch('/openapi.json', { headers: { 'accept-encoding': 'gzip' } })).headers.get('etag');
    const crossOnGzip = await app.fetch('/openapi.json', {
      headers: { 'accept-encoding': 'gzip', 'if-none-match': identityEtag },
    });
    expect(crossOnGzip.status).toBe(200);
    expect(crossOnGzip.headers.get('etag')).toBe(gzipEtag);
    const crossOnIdentity = await app.fetch('/openapi.json', {
      headers: { ...IDENTITY, 'if-none-match': gzipEtag ?? '' },
    });
    expect(crossOnIdentity.status).toBe(200);
    expect(crossOnIdentity.headers.get('etag')).toBe(identityEtag);

    const gzipNotModified = await app.fetch('/openapi.json', {
      headers: { 'accept-encoding': 'gzip', 'if-none-match': `W/${gzipEtag}` },
    });
    expect(gzipNotModified.status).toBe(304);
    expect(gzipNotModified.headers.get('etag')).toBe(gzipEtag);
  });

  // On the wire (VEC-143): HEAD sent `content-length: 0` where GET sent the document's length.
  // @behaviour OAS-013
  test('HEAD gets the GET status, headers and Content-Length, gzip or not, and no body; a matching If-None-Match gets the same 304', async () => {
    await using app = await startDocumentApp();
    const url = `${app.url}/openapi.json`;
    for (const headers of [IDENTITY, { 'accept-encoding': 'gzip' }]) {
      const { get } = await expectWireHeadLikeGet(url, headers);
      expect(get.status).toBe(200);
      expect(wireHeader(get, 'content-encoding')).toBe(headers['accept-encoding'] === 'gzip' ? 'gzip' : null);
      expect(get.body.length).toBeGreaterThan(0);

      const etag = wireHeader(get, 'etag') ?? '';
      const { head: notModified } = await expectWireHeadLikeGet(url, { ...headers, 'if-none-match': etag });
      expect(notModified.status).toBe(304);
      expect(wireHeader(notModified, 'etag')).toBe(etag);
    }
  });

  // OAS-10 (VEC-106): /openapi.json and <docs.path>/openapi.json both carry nosniff on GET, HEAD, gzip and 304.
  test('/openapi.json and <docs.path>/openapi.json carry x-content-type-options: nosniff on GET, HEAD and 304 (VEC-106 OAS-10)', async () => {
    await using app = await startApp({ routes: [health], config: { development: true, openapi: { docs: true } } });
    for (const path of ['/openapi.json', '/docs/openapi.json']) {
      for (const headers of [IDENTITY, { 'accept-encoding': 'gzip' }]) {
        const getRes = await app.fetch(path, { headers });
        expect(getRes.status, `${path} GET`).toBe(200);
        expect(getRes.headers.get('x-content-type-options'), `${path} GET nosniff`).toBe('nosniff');

        const headRes = await app.fetch(path, { method: 'HEAD', headers });
        expect(headRes.status, `${path} HEAD`).toBe(200);
        expect(headRes.headers.get('x-content-type-options'), `${path} HEAD nosniff`).toBe('nosniff');

        const etag = getRes.headers.get('etag') as string;
        const notMod = await app.fetch(path, { headers: { ...headers, 'if-none-match': etag } });
        expect(notMod.status, `${path} 304`).toBe(304);
        expect(notMod.headers.get('x-content-type-options'), `${path} 304 nosniff`).toBe('nosniff');
      }
    }
  });
});

describe('the built-in endpoints and the request pipeline', () => {
  // OAS-1 (VEC-106): built-in OpenAPI/docs endpoints are answered before middleware and auth;
  // only CORS applies, and global `after` (`finally`) middleware does not run for them.
  test('before/after middleware and route auth defaults do not run for /openapi.json and /docs; CORS applies', async () => {
    const seen: string[] = [];
    await using app = await startApp({
      routes: [route({ method: 'GET', path: '/guarded', expose: true }, () => ({ ok: true }))],
      config: {
        development: true,
        openapi: { docs: true },
        defaults: { route: { auth: true } },
        auth: () => {
          throw new Error('no credentials');
        },
        cors: { origin: 'https://app.example' },
        before: [
          (ctx) => {
            seen.push(`before ${new URL(ctx.request.url).pathname}`);
          },
        ],
        after: [
          (response, ctx) => {
            seen.push(`after ${new URL(ctx.request.url).pathname}`);
            return response;
          },
        ],
      },
    });

    for (const path of ['/openapi.json', '/docs', '/docs/openapi.json']) {
      const res = await app.fetch(path, { headers: { origin: 'https://app.example' } });
      expect(res.status, path).toBe(200);
      expect(res.headers.get('access-control-allow-origin')).toBe('https://app.example');
    }
    expect(seen).toEqual([]);

    // The same app's own route does go through all of it.
    const guarded = await app.fetch('/guarded', { headers: { origin: 'https://app.example' } });
    expect(guarded.status).toBe(401);
    expect(seen).toEqual(['before /guarded', 'after /guarded']);
  });

  // Not a documented promise: a request whose Host makes request.url unparsable is not matched
  // against the OpenAPI endpoints and gets the router's 400, never a 500.
  test('a request with an unparsable URL gets 400 from the router, never 500', async () => {
    await using app = await startApp({ routes: [health], config: { development: true, openapi: { docs: true } } });
    const response = await rawRequest(app, '/no-such-route', '[::1');
    expect(response.startsWith('HTTP/1.1 400')).toBe(true);
  });
});

describe('auth metadata in the served document', () => {
  // @behaviour OAS-042 OAS-047 OAS-048
  test('defaults.route.auth and openapi.auth names and schemes shape operation security', async () => {
    const ok = () => ({ ok: true });
    await using app = await startApp({
      routes: [
        route({ method: 'GET', path: '/secure', expose: true, auth: AuthKind.HttpBearer }, ok),
        route({ method: 'GET', path: '/secure-true', expose: true, auth: true }, ok),
        route({ method: 'GET', path: '/secure-default', expose: true }, ok),
      ],
      config: {
        development: true,
        auth: () => ({ id: 'u1' }),
        defaults: { route: { auth: AuthKind.ApiKey } },
        openapi: {
          auth: {
            securitySchemeNames: { [AuthKind.HttpBearer]: 'jwtAuth' },
            securitySchemes: {
              [AuthKind.HttpBearer]: {
                type: OpenApiSecuritySchemeType.Http,
                scheme: 'bearer',
                bearerFormat: 'AccessToken',
              },
            },
          },
        },
      },
    });

    const doc = await spec(app);
    await assertValidOpenAPIDocument(doc);
    expect(doc.paths['/secure'].get.security).toEqual([{ jwtAuth: [] }]);
    expect(doc.paths['/secure-true'].get.security).toEqual([{ apiKeyAuth: [] }]);
    expect(doc.paths['/secure-default'].get.security).toEqual([{ apiKeyAuth: [] }]);
    expect(doc.components.securitySchemes.jwtAuth).toEqual({
      type: 'http',
      scheme: 'bearer',
      bearerFormat: 'AccessToken',
    });
    expect(Object.keys(doc.components.securitySchemes).sort()).toEqual(['apiKeyAuth', 'jwtAuth']);
  });
});

describe('openapi.target is checked at startup', () => {
  // @behaviour OAS-007
  test('an unknown target fails startup; the three documented ones start', async () => {
    const message = await startupError({
      routes: [health],
      config: { development: true, openapi: { target: 'openapi-3.2' as 'openapi-3.0' } },
    });
    expect(message).toContain('Invalid openapi.target "openapi-3.2"');
    expect(message).toContain('openapi-3.0, draft-2020-12, draft-07');

    for (const target of ['openapi-3.0', 'draft-2020-12', 'draft-07'] as const) {
      await using app = await startApp({ routes: [health], config: { development: true, openapi: { target } } });
      expect((await app.fetch('/openapi.json')).status).toBe(200);
    }
  });
});
