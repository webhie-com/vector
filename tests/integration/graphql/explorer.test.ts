// The GraphQL Query Explorer over HTTP, through real servers started by Vector. Written from
// docs/graphql.md ("Zero-CDN GraphQL Query Explorer", "Authenticated Endpoints with a Distinct
// `explorer.path`", the `explorer` row of the Options Reference) and docs/openapi.md (GraphQL routes).
//
// Not observable here: that a disabled Explorer reads no files from disk (GQL-EXPL-001). The
// production-binary e2e test (GQL-EXPL-016) shows a production build carries none of the UI files.
import { beforeAll, describe, expect, test } from 'bun:test';
import { z } from 'zod';
import { ConfigurationError } from '../../../src/errors/index';
import { createSchema, graphql, query } from '../../../src/graphql/index';
import { AuthKind, type RouteAuthOption } from '../../../src/types/index';
import { routerMatrix, startApp, type TestApp } from '../../harness';
import { expectWireHeadLikeGet, wireHeader } from '../../helpers/wire';

const schema = createSchema({
  query: { hello: query({ schema: { output: z.string() }, handler: () => 'hi' }) },
});

/** What a browser sends when it navigates to a page. */
const BROWSER_ACCEPT = 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8';
const CSP =
  "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'; frame-ancestors 'none'";

const TOKEN = 'Bearer explorer-token';
const authConfig = {
  auth: (ctx: { request: Request }) => {
    if (ctx.request.headers.get('authorization') !== TOKEN) throw new Error('no credentials');
    return { id: 'u1' };
  },
};

function getPage(app: TestApp, path = '/graphql', accept = 'text/html', method: 'GET' | 'HEAD' = 'GET') {
  return app.fetch(path, { method, headers: { accept } });
}

const isHtml = (res: Response) => (res.headers.get('content-type') ?? '').startsWith('text/html');

/** The asset URLs an Explorer page links to, and the content hash they carry. */
function assetsOf(html: string): { js: string; css: string; hash: string } {
  const js = /<script[^>]*\ssrc="([^"]+)"/.exec(html)?.[1];
  const css = /<link[^>]*rel="stylesheet"[^>]*\shref="([^"]+)"/.exec(html)?.[1];
  const hash = js && /\/_explorer\/([^/]+)\/explorer\.js$/.exec(js)?.[1];
  if (!js || !css || !hash) throw new Error(`no Explorer asset URLs in:\n${html.slice(0, 600)}`);
  return { js, css, hash };
}

/** An attribute of the Explorer boot script (`data-endpoint`, `data-headers`, ...), HTML-escaped as served. */
function bootAttribute(html: string, name: string): string | undefined {
  return new RegExp(`<script[^>]*\\s${name}="([^"]*)"`).exec(html)?.[1];
}

async function explorerPage(app: TestApp, path = '/graphql') {
  const res = await getPage(app, path);
  expect(res.status).toBe(200);
  const html = await res.text();
  return { res, html, ...assetsOf(html) };
}

async function graphqlApp(options: Partial<Parameters<typeof graphql>[0]> = {}, development = true) {
  return startApp({ routes: [graphql({ schema, ...options })], config: { development } });
}

// Without dist/, the first Explorer request in a process builds the page's script and stylesheet from
// source (Bun.build and the Tailwind CLI), then keeps them in memory. Do that once, with time to spare,
// so a slow machine does not time out whichever test happens to run first.
beforeAll(async () => {
  await using app = await graphqlApp();
  expect((await getPage(app)).status).toBe(200);
}, 30_000);

describe('the Explorer page on the endpoint path', () => {
  // @behaviour GQL-EXPL-002 GQL-EXPL-004 GQL-EXPL-010
  test('in development, a browser GET without ?query= gets the Explorer HTML with the strict CSP headers', async () => {
    await using app = await graphqlApp();
    const res = await getPage(app, '/graphql', BROWSER_ACCEPT);
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toBe('text/html; charset=utf-8');
    expect(res.headers.get('content-security-policy')).toBe(CSP);
    expect(res.headers.get('x-content-type-options')).toBe('nosniff');
    expect(res.headers.get('referrer-policy')).toBe('no-referrer');
    expect(res.headers.get('cache-control')).toBe('no-store');
    const html = await res.text();
    expect(html).toContain('<title>GraphQL Explorer</title>');
    expect(bootAttribute(html, 'data-endpoint')).toBe('/graphql');
    expect(bootAttribute(html, 'data-explorer-path')).toBe('/graphql');

    // Every script and stylesheet comes from this origin, and so does everything the stylesheet loads.
    const urls = [...html.matchAll(/\s(?:src|href)="([^"]*)"/g)].map((match) => match[1] ?? '');
    expect(urls.length).toBeGreaterThanOrEqual(2);
    for (const url of urls) expect(url).not.toMatch(/^(?:[a-z][a-z0-9+.-]*:)?\/\//i);
    const css = await (await app.fetch(assetsOf(html).css)).text();
    expect(css).not.toMatch(/(?:url\(\s*["']?|@import\s+["']?)(?:[a-z][a-z0-9+.-]*:)?\/\//i);
  });

  // @behaviour GQL-EXPL-002 GQL-EXPL-004
  test('HEAD answers with the same status and headers and no body', async () => {
    await using app = await graphqlApp();
    const get = await getPage(app);
    const head = await getPage(app, '/graphql', 'text/html', 'HEAD');
    expect(head.status).toBe(200);
    expect(await head.text()).toBe('');
    for (const name of ['content-type', 'content-security-policy', 'x-content-type-options', 'cache-control']) {
      expect(head.headers.get(name)).toBe(get.headers.get(name));
    }
  });

  // `Accept` decides between the page and GraphQL: the page only when text/html is preferred over
  // both GraphQL media types (application/graphql-response+json and application/json).
  // @behaviour GQL-EXPL-002
  test.each([
    ['text/html', true],
    [BROWSER_ACCEPT, true],
    ['TEXT/HTML', true],
    ['text/html, */*', true],
    ['text/html, application/*', true],
    ['*/*;q=0.1, text/html', true],
    ['application/json;q=0.5, text/html', true],
    ['text/html, application/graphql-response+json;q=0', true],
    ['text/html, application/graphql-response+json;q=0.8, application/json;q=0.9', true],
    ['text/html; charset=utf-8; q=0.8, application/json;q=0.5', true],
    [', text/html, text/', true],
    ['application/json', false],
    ['*/*', false],
    ['text/html;q=0', false],
    ['text/html;q=0.5, application/json', false],
    ['text/html, application/json', false],
    ['text/html, application/graphql-response+json', false],
    ['text/html;q=0.9, application/graphql-response+json;q=0.9, application/json;q=0.9', false],
    ['application/graphql-response+json;q=0.9, application/json;q=0.5, text/html;q=0.7', false],
    ['application/json;q=0.9, application/graphql-response+json;q=0.5, text/html;q=0.7', false],
    ['text/html;q=abc', false],
    ['text/html;level, application/json', false],
    ['text/html;q=1.5', false],
  ])('Accept %p -> Explorer page: %p', async (accept, page) => {
    await using app = await graphqlApp();
    const res = await getPage(app, '/graphql', accept);
    expect(isHtml(res)).toBe(page);
    if (page) expect(res.status).toBe(200);
  });

  // @behaviour GQL-EXPL-003
  test.each([
    ['?query=%7Bhello%7D', true],
    ['?operationName=Q&query=query%20Q%20%7Bhello%7D', true],
    ['?query=%7Bhello%7D#ignored', true],
    ['?foo=1&query', true],
    ['?foo=1', false],
    ['?queryx=1&xquery=2', false],
    ['?', false],
  ])('a browser GET of /graphql%s runs GraphQL: %p', async (search, runsGraphQL) => {
    await using app = await graphqlApp();
    const res = await getPage(app, `/graphql${search}`, BROWSER_ACCEPT);
    expect(isHtml(res)).toBe(!runsGraphQL);
    if (search.startsWith('?query=%7Bhello%7D') || search.startsWith('?operationName')) {
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ data: { hello: 'hi' } });
    }
  });
});

describe('Explorer assets', () => {
  // The asset route `${path}/_explorer/:hash/:file` on both routers: Bun's native router, and Vector's
  // JS router (reached with a trailing slash), for GET, HEAD and a percent-encoded file name.
  const variants = routerMatrix('/graphql/_explorer/HASH').filter(
    (variant) => !variant.name.endsWith(':param+') && !variant.name.endsWith('wildcard')
  );

  // @behaviour GQL-EXPL-005 GQL-EXPL-007
  test.each(variants)('$name: explorer.js and explorer.css are served, immutable, with an ETag', async (variant) => {
    await using app = await graphqlApp();
    const { hash } = await explorerPage(app);
    for (const [file, type] of [
      ['explorer.js', 'application/javascript; charset=utf-8'],
      ['explorer.css', 'text/css; charset=utf-8'],
    ] as const) {
      const path = variant.path(file).replace('HASH', hash);
      const res = await app.fetch(path, { method: variant.method, headers: { 'accept-encoding': 'identity' } });
      expect(res.status).toBe(200);
      expect(res.headers.get('content-type')).toBe(type);
      expect(res.headers.get('cache-control')).toBe('public, max-age=31536000, immutable');
      expect(res.headers.get('etag')).toMatch(/^"[a-f0-9]{16}"$/);
      expect(res.headers.get('x-content-type-options')).toBe('nosniff');
      const body = await res.arrayBuffer();
      if (variant.method === 'HEAD') expect(body.byteLength).toBe(0);
      else expect(body.byteLength).toBe(Number(res.headers.get('content-length')));
    }
  });

  // @behaviour GQL-EXPL-005
  test('an endpoint at / serves its Explorer assets under /_explorer/', async () => {
    await using app = await graphqlApp({ path: '/' });
    const { html, js, css } = await explorerPage(app, '/');
    expect(bootAttribute(html, 'data-endpoint')).toBe('/');
    expect(js).toMatch(/^\/_explorer\/[a-f0-9]{16}\/explorer\.js$/);
    expect((await app.fetch(js)).status).toBe(200);
    expect((await app.fetch(css)).status).toBe(200);
  });

  // @behaviour GQL-EXPL-005
  test.each([
    'explorer.html',
    'explorer.map',
    'explorer.js.map',
    'index.js',
    'EXPLORER.JS',
    '..%2Fexplorer.js',
  ])('any other file name, such as %p, answers 404', async (file) => {
    await using app = await graphqlApp();
    const { hash } = await explorerPage(app);
    const res = await app.fetch(`/graphql/_explorer/${hash}/${file}`);
    expect(res.status).toBe(404);
  });

  // @behaviour GQL-EXPL-006
  test('a hash that is not the assets content hash answers 404', async () => {
    await using app = await graphqlApp();
    const { hash } = await explorerPage(app);
    const other = [...hash].map((char) => (char === '0' ? '1' : '0')).join('');
    for (const wrong of [other, hash.toUpperCase(), hash.slice(1), `${hash}0`, 'zzzzzzzzzzzzzzzz']) {
      for (const file of ['explorer.js', 'explorer.css']) {
        const res = await app.fetch(`/graphql/_explorer/${wrong}/${file}`);
        expect(res.status).toBe(404);
        expect(await res.text()).toBe('Not Found');
      }
    }
    const head = await app.fetch(`/graphql/_explorer/${other}/explorer.js`, { method: 'HEAD' });
    expect(head.status).toBe(404);
    expect(await head.text()).toBe('');
  });

  // @behaviour GQL-EXPL-007
  test('a matching If-None-Match answers 304; gzip is used when Accept-Encoding allows it', async () => {
    await using app = await graphqlApp();
    const { js } = await explorerPage(app);
    const plain = await app.fetch(js, { headers: { 'accept-encoding': 'identity' } });
    const plainBody = new Uint8Array(await plain.arrayBuffer());
    const etag = plain.headers.get('etag') as string;

    for (const ifNoneMatch of [etag, `W/${etag}`, `"nope", ${etag}`, '*']) {
      const res = await app.fetch(js, { headers: { 'accept-encoding': 'identity', 'if-none-match': ifNoneMatch } });
      expect(res.status).toBe(304);
      expect(res.headers.get('etag')).toBe(etag);
      expect(res.headers.get('cache-control')).toBe('public, max-age=31536000, immutable');
      expect(await res.text()).toBe('');
    }
    for (const ifNoneMatch of ['"nope"', etag.slice(1, -1), `${etag}x`]) {
      const res = await app.fetch(js, { headers: { 'accept-encoding': 'identity', 'if-none-match': ifNoneMatch } });
      expect(res.status).toBe(200);
      await res.arrayBuffer();
    }

    // gzip, under its own ETag. fetch() decompresses the body it receives.
    for (const acceptEncoding of ['gzip', 'br;q=1, gzip;q=0.5', 'x-gzip', 'gzip; level=9', 'gzip;q=0, gzip']) {
      const res = await app.fetch(js, { headers: { 'accept-encoding': acceptEncoding } });
      expect(res.status).toBe(200);
      expect(res.headers.get('content-encoding')).toBe('gzip');
      expect(res.headers.get('vary')).toBe('Accept-Encoding');
      expect(res.headers.get('etag')).not.toBe(etag);
      expect(Number(res.headers.get('content-length'))).toBeLessThan(plainBody.byteLength);
      expect(new Uint8Array(await res.arrayBuffer())).toEqual(plainBody);
      const revalidated = await app.fetch(js, {
        headers: { 'accept-encoding': acceptEncoding, 'if-none-match': res.headers.get('etag') as string },
      });
      expect(revalidated.status).toBe(304);
    }
    for (const acceptEncoding of ['gzip;q=0', 'gzip;q=2', 'gzip;q=abc', 'deflate, br', '']) {
      const res = await app.fetch(js, { headers: { 'accept-encoding': acceptEncoding } });
      expect(res.headers.get('content-encoding')).toBeNull();
      expect(res.headers.get('etag')).toBe(etag);
      await res.arrayBuffer();
    }
  });

  // @behaviour GQL-EXPL-008 GQL-ROUTE-012
  test('assets are served without credentials when the endpoint has auth: true', async () => {
    await using app = await startApp({
      routes: [graphql({ schema, auth: true, explorer: { path: '/graphql/explorer', auth: false } })],
      config: { development: true, ...authConfig, defaults: { route: { auth: true } } },
    });
    const { js, css } = await explorerPage(app, '/graphql/explorer');
    expect((await app.fetch(js)).status).toBe(200);
    expect((await app.fetch(css)).status).toBe(200);
    expect((await app.fetch('/graphql?query=%7Bhello%7D')).status).toBe(401);
  });
});

describe('HEAD on the Explorer', () => {
  // On the wire, on Bun's native router and Vector's JS router (a trailing slash). HEAD on the assets
  // and the 404s sent `content-length: 0` where GET sent the body's length (VEC-143); the page
  // already sent its length.
  const ENCODINGS = [{ 'accept-encoding': 'identity' }, { 'accept-encoding': 'gzip' }];

  // @behaviour GQL-EXPL-018
  test('the page and its assets: the GET status, headers and Content-Length, gzip or not, and no body', async () => {
    await using app = await startApp({
      routes: [graphql({ schema }), graphql({ schema, path: '/distinct', explorer: { path: '/distinct/explorer' } })],
      config: { development: true },
    });
    const { js, css, hash } = await explorerPage(app);
    const other = [...hash].map((char) => (char === '0' ? '1' : '0')).join('');
    const targets = [
      ['/graphql', 'text/html', 200],
      ['/distinct/explorer', 'text/html', 200],
      [js, '*/*', 200],
      [css, '*/*', 200],
      [js.replace(hash, other), '*/*', 404],
    ] as const;
    const encodings = new Set<string | null>();
    for (const [path, accept, status] of targets) {
      for (const target of [path, `${path}/`]) {
        for (const headers of ENCODINGS) {
          const url = `${app.url}${target}`;
          const { get } = await expectWireHeadLikeGet(url, { ...headers, accept });
          expect({ target, status: get.status }).toEqual({ target, status });
          expect(get.body.length).toBeGreaterThan(0);
          encodings.add(wireHeader(get, 'content-encoding'));

          // A conditional HEAD gets the conditional GET's 304.
          const etag = wireHeader(get, 'etag');
          if (etag !== null) {
            const { head } = await expectWireHeadLikeGet(url, { ...headers, accept, 'if-none-match': etag });
            expect({ target, status: head.status }).toEqual({ target, status: 304 });
          }
        }
      }
    }
    // Both kinds of body were measured: gzipped assets and uncompressed responses.
    expect([...encodings].sort()).toEqual(['gzip', null]);
  });

  // @behaviour GQL-EXPL-018 GQL-EXPL-001
  test('the 404s of a disabled Explorer: the GET status, headers and Content-Length, and no body', async () => {
    await using app = await startApp({
      routes: [
        graphql({ schema, path: '/distinct', explorer: { path: '/distinct/explorer' } }),
        graphql({ schema, path: '/on', explorer: true }),
      ],
      config: { development: false },
    });
    const { hash } = await explorerPage(app, '/on');
    for (const path of ['/distinct/explorer', `/distinct/_explorer/${hash}/explorer.js`]) {
      for (const target of [path, `${path}/`]) {
        for (const headers of ENCODINGS) {
          const { get } = await expectWireHeadLikeGet(`${app.url}${target}`, { ...headers, accept: 'text/html' });
          expect({ target, status: get.status }).toEqual({ target, status: 404 });
          expect(get.body.toString()).toBe('Not Found');
        }
      }
    }
  });
});

describe('Explorer configuration', () => {
  // @behaviour GQL-EXPL-001
  test('outside development the default Explorer is off: no page, and 404 for the assets', async () => {
    // One endpoint with the Explorer forced on supplies a real asset hash.
    await using app = await startApp({
      routes: [
        graphql({ schema }),
        graphql({ schema, path: '/distinct', explorer: { path: '/distinct/explorer' } }),
        graphql({ schema, path: '/on', explorer: true }),
      ],
      config: { development: false },
    });
    const { hash } = await explorerPage(app, '/on');

    const samePath = await getPage(app, '/graphql', BROWSER_ACCEPT);
    expect(isHtml(samePath)).toBe(false);
    expect((await getPage(app, '/graphql', 'text/html')).status).toBe(406);

    for (const path of [
      '/distinct/explorer',
      `/graphql/_explorer/${hash}/explorer.js`,
      `/distinct/_explorer/${hash}/explorer.css`,
    ]) {
      const res = await getPage(app, path);
      expect(res.status).toBe(404);
      expect(await res.text()).toBe('Not Found');
      const head = await getPage(app, path, 'text/html', 'HEAD');
      expect(head.status).toBe(404);
      expect(await head.text()).toBe('');
    }
  });

  // @behaviour GQL-EXPL-011 GQL-ROUTE-012
  test('a distinct explorer.path with auth: false serves the page without credentials in development, and 404 in production', async () => {
    const routes = () => [
      graphql({ schema, auth: true, explorer: { path: '/graphql/explorer', auth: false, title: 'Protected API' } }),
    ];
    {
      await using dev = await startApp({ routes: routes(), config: { development: true, ...authConfig } });
      const { html, js } = await explorerPage(dev, '/graphql/explorer');
      expect(html).toContain('<title>Protected API</title>');
      expect(bootAttribute(html, 'data-endpoint')).toBe('/graphql');
      expect(bootAttribute(html, 'data-explorer-path')).toBe('/graphql/explorer');
      expect(js.startsWith('/graphql/_explorer/')).toBe(true);
      // The endpoint itself stays authenticated, for the page request and for GraphQL.
      expect((await getPage(dev, '/graphql')).status).toBe(401);
      const post = { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{"query":"{ hello }"}' };
      expect((await dev.fetch('/graphql', post)).status).toBe(401);
      const authorized = await dev.fetch('/graphql', { ...post, headers: { ...post.headers, authorization: TOKEN } });
      expect(await authorized.json()).toEqual({ data: { hello: 'hi' } });
    }
    {
      await using prod = await startApp({ routes: routes(), config: { development: false, ...authConfig } });
      const res = await getPage(prod, '/graphql/explorer');
      expect(res.status).toBe(404);
      expect(res.headers.get('x-content-type-options')).toBe('nosniff');
      const head = await getPage(prod, '/graphql/explorer', 'text/html', 'HEAD');
      expect(head.status).toBe(404);
      expect(await head.text()).toBe('');
    }
  });

  // @behaviour GQL-EXPL-012
  test('explorer.auth different from the route auth without a distinct explorer.path throws a ConfigurationError', () => {
    const mismatches: { auth?: boolean; explorer: { auth: RouteAuthOption } }[] = [
      { auth: true, explorer: { auth: false } },
      { auth: false, explorer: { auth: true } },
      { explorer: { auth: AuthKind.HttpBearer } },
    ];
    for (const options of mismatches) {
      expect(() => graphql({ schema, ...options })).toThrow(ConfigurationError);
      expect(() => graphql({ schema, ...options })).toThrow('without a distinct "explorer.path"');
    }
    // The same value, or a distinct path, is fine.
    expect(() => graphql({ schema, auth: true, explorer: { auth: true } })).not.toThrow();
    expect(() => graphql({ schema, auth: true, explorer: { path: '/x', auth: false } })).not.toThrow();
    // An explorer.path equal to the endpoint path itself is rejected.
    expect(() => graphql({ schema, explorer: { path: '/graphql' } })).toThrow(ConfigurationError);
  });

  // @behaviour GQL-EXPL-013
  test('explorer: false registers no Explorer routes, even in development', async () => {
    await using app = await startApp({
      routes: [graphql({ schema, explorer: false }), graphql({ schema, path: '/with' })],
      config: { development: true },
    });
    const { hash } = await explorerPage(app, '/with');

    const page = await getPage(app, '/graphql', 'text/html');
    expect(page.status).toBe(406);
    expect(isHtml(page)).toBe(false);
    // No asset route: the router's own 404, not the Explorer's plain-text one.
    const asset = await app.fetch(`/graphql/_explorer/${hash}/explorer.js`);
    expect(asset.status).toBe(404);
    expect(asset.headers.get('content-type')).toContain('application/json');
  });

  // @behaviour GQL-EXPL-014
  test('explorer: true, or { enabled: true }, serves the Explorer outside development with its title and default headers', async () => {
    await using app = await startApp({
      routes: [
        graphql({ schema, explorer: true }),
        graphql({
          schema,
          path: '/custom',
          explorer: {
            enabled: true,
            title: '  Ops <API> & "friends"  ',
            headers: { authorization: 'Bearer "quoted" <token>', 'x-tenant': 'acme' },
          },
        }),
        graphql({ schema, path: '/blank-title', explorer: { enabled: true, title: '   ' } }),
      ],
      config: { development: false },
    });

    const plain = await explorerPage(app, '/graphql');
    expect(plain.html).toContain('<title>GraphQL Explorer</title>');
    expect(bootAttribute(plain.html, 'data-headers')).toBe('');
    expect((await app.fetch(plain.js)).status).toBe(200);
    expect((await app.fetch(plain.css)).status).toBe(200);

    const custom = await explorerPage(app, '/custom');
    expect(custom.html).toContain('<title>Ops &lt;API&gt; &amp; &quot;friends&quot;</title>');
    const headers = bootAttribute(custom.html, 'data-headers') ?? '';
    expect(headers).not.toContain('"');
    const decoded = headers.replaceAll('&quot;', '"').replaceAll('&lt;', '<').replaceAll('&gt;', '>');
    expect(JSON.parse(decoded.replaceAll('&amp;', '&'))).toEqual({
      authorization: 'Bearer "quoted" <token>',
      'x-tenant': 'acme',
    });
    expect(custom.js.startsWith('/custom/_explorer/')).toBe(true);

    expect((await explorerPage(app, '/blank-title')).html).toContain('<title>GraphQL Explorer</title>');
  });

  // @behaviour GQL-EXPL-009
  test('two endpoints in one app each serve their own Explorer and assets', async () => {
    await using app = await startApp({
      routes: [graphql({ schema }), graphql({ schema, path: '/admin/graphql', explorer: { title: 'Admin' } })],
      config: { development: true },
    });
    const main = await explorerPage(app, '/graphql');
    const admin = await explorerPage(app, '/admin/graphql');
    expect(bootAttribute(main.html, 'data-endpoint')).toBe('/graphql');
    expect(bootAttribute(admin.html, 'data-endpoint')).toBe('/admin/graphql');
    expect(admin.html).toContain('<title>Admin</title>');
    expect(main.js).toBe(`/graphql/_explorer/${main.hash}/explorer.js`);
    expect(admin.js).toBe(`/admin/graphql/_explorer/${admin.hash}/explorer.js`);
    for (const url of [main.js, main.css, admin.js, admin.css]) expect((await app.fetch(url)).status).toBe(200);
    // Each endpoint still runs its own GraphQL.
    expect(await (await app.fetch('/admin/graphql?query=%7Bhello%7D')).json()).toEqual({ data: { hello: 'hi' } });
  });

  // @behaviour GQL-ROUTE-028
  test('Explorer routes never appear in /openapi.json', async () => {
    await using app = await startApp({
      routes: [
        graphql({ schema, explorer: { path: '/graphql/explorer' } }),
        graphql({ schema, path: '/always', explorer: true }),
      ],
      config: { development: true, openapi: true },
    });
    await explorerPage(app, '/graphql/explorer');
    const spec = (await (await app.fetch('/openapi.json')).json()) as { paths: Record<string, unknown> };
    expect(Object.keys(spec.paths).sort()).toEqual(['/always', '/graphql']);
  });
});
