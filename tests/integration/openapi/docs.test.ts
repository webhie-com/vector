// The built-in docs UI through a real server: the `/docs` page, the docs-only document at
// `<docs.path>/openapi.json`, and the content-hashed assets under `/_vector/openapi/`. Written from
// docs/openapi.md ("OpenAPI Options", "Endpoints"). The page is a static shell: the browser code
// and the document are separate requests, so the HTML never inlines script or spec data.
import { describe, expect, test } from 'bun:test';
import { route } from '../../../src/index';
import { startApp, type TestApp } from '../../harness';
import { expectWireHeadLikeGet, wireHeader } from '../../helpers/wire';

type Json = Record<string, any>;

const IDENTITY = { 'accept-encoding': 'identity' } as const;
const GZIP = { 'accept-encoding': 'gzip' } as const;
const REVALIDATE = 'public, max-age=0, must-revalidate';
const IMMUTABLE = 'public, max-age=31536000, immutable';
const health = route({ method: 'GET', path: '/health', expose: true }, () => ({ ok: true }));

async function startDocsApp(openapi: Json = {}, routes = [health]): Promise<TestApp> {
  return startApp({ routes, config: { development: true, openapi: { docs: { enabled: true }, ...openapi } } });
}

async function docsHtml(app: TestApp, path = '/docs'): Promise<string> {
  const res = await app.fetch(path, { headers: IDENTITY });
  expect(res.status).toBe(200);
  return res.text();
}

/** The content-hashed asset prefix the page links to, e.g. `/_vector/openapi/1a2b3c`. */
function assetBase(html: string): string {
  const match = /"(\/_vector\/openapi\/[0-9a-f]+)\/docs\.js"/.exec(html);
  expect(match).not.toBeNull();
  return match?.[1] ?? '';
}

function expectDocsSecurityHeaders(res: Response): void {
  const csp = res.headers.get('content-security-policy') ?? '';
  expect(csp).toContain("default-src 'none'");
  expect(csp).toContain("script-src 'self'");
  expect(csp).toContain("connect-src 'self'");
  expect(csp).toContain("frame-ancestors 'none'");
  expect(res.headers.get('x-content-type-options')).toBe('nosniff');
  expect(res.headers.get('referrer-policy')).toBe('no-referrer');
}

describe('enabling the docs UI', () => {
  // @behaviour OAS-051
  test.each([
    { label: 'docs: true', docs: true },
    { label: 'docs: { enabled: true }', docs: { enabled: true } },
  ])('$label serves the page at /docs', async ({ docs }) => {
    await using app = await startApp({ routes: [health], config: { development: true, openapi: { docs } } });
    expect(await docsHtml(app)).toContain('id="sidebar-nav"');
  });

  // @behaviour OAS-051
  test('the docs UI and its assets are off by default', async () => {
    await using app = await startApp({ routes: [health], config: { development: true } });
    expect((await app.fetch('/openapi.json')).status).toBe(200);
    for (const path of ['/docs', '/docs/openapi.json', '/_vector/openapi/docs.js', '/_vector/openapi/docs.css']) {
      const res = await app.fetch(path);
      expect(res.status, path).toBe(404);
      // The router's 404, not a docs asset 404.
      expect(await res.json()).toMatchObject({ error: true, statusCode: 404 });
    }
  });
});

describe('the /docs page', () => {
  test('HTML with revalidation caching, an etag and the docs security headers', async () => {
    await using app = await startDocsApp();
    const res = await app.fetch('/docs', { headers: IDENTITY });
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toBe('text/html; charset=utf-8');
    expect(res.headers.get('cache-control')).toBe(REVALIDATE);
    expect(res.headers.get('etag')).toMatch(/^"[0-9a-f]+"$/);
    expect(res.headers.get('vary')).toBe('accept-encoding');
    expectDocsSecurityHeaders(res);

    const html = await res.text();
    expect(html).toContain('<title>Vector API</title>');
    // Every runtime asset is served under the content-hashed prefix.
    const base = assetBase(html);
    for (const file of [
      'docs.js',
      'docs.css',
      'logo_dark.svg',
      'logo_white.svg',
      'favicon/apple-touch-icon.png',
      'favicon/favicon-32x32.png',
      'favicon/favicon-16x16.png',
      'favicon/site.webmanifest',
    ]) {
      expect(html, file).toContain(`"${base}/${file}"`);
    }
    // The public document stays linked; the page fetches the docs document separately.
    expect(html).toContain('rel="describedby" href="/openapi.json"');
    expect(html).toContain('data-spec-url="/docs/openapi.json"');
    // One external, same-origin script and no third-party origins.
    expect(html.match(/<script/g)).toHaveLength(1);
    expect(html.match(/<\/script/g)).toHaveLength(1);
    expect(html).not.toMatch(/https?:\/\//);
  });

  // @behaviour OAS-010
  test('<title> comes from openapi.info.title, escaped, and the page never grows an inline script', async () => {
    await using titled = await startDocsApp({ info: { title: 'My Custom API' } });
    const plain = await docsHtml(titled);
    expect(plain).toContain('<title>My Custom API</title>');
    expect(plain).not.toContain('<title>Vector API</title>');

    const hostile = '<script>alert(1)</script> and <!--<script> weird';
    await using app = await startDocsApp({ info: { title: hostile } });
    const html = await docsHtml(app);
    expect(html.match(/<script/g)).toHaveLength(1);
    expect(html).toContain('&lt;script&gt;alert(1)&lt;/script&gt;');
    expect(html).not.toContain('<script>alert(1)</script>');
    // The document itself keeps the raw title.
    expect(((await (await app.fetch('/docs/openapi.json')).json()) as Json).info.title).toBe(hostile);
  });

  test('the page does not depend on the routes: the same HTML for 1 route and for 200', async () => {
    const many = Array.from({ length: 200 }, (_, i) =>
      route({ method: 'GET', path: `/route-${i}`, expose: true }, () => ({ ok: true }))
    );
    await using small = await startDocsApp();
    await using big = await startDocsApp({}, many);
    expect(await docsHtml(big)).toBe(await docsHtml(small));
  });

  // On the wire (VEC-143): HEAD sent `content-length: 0` where GET sent the page's length.
  // @behaviour OAS-052
  test('HEAD /docs gets the GET status, headers and Content-Length, gzip or not, and no body', async () => {
    await using app = await startDocsApp();
    for (const headers of [IDENTITY, GZIP]) {
      const { get } = await expectWireHeadLikeGet(`${app.url}/docs`, headers);
      expect(get.status).toBe(200);
      expect(wireHeader(get, 'content-encoding')).toBe(headers === GZIP ? 'gzip' : null);
      expect(wireHeader(get, 'content-security-policy')).toContain("default-src 'none'");
      expect(get.body.length).toBeGreaterThan(0);
    }
  });

  test('gzip when accepted, with its own etag; a matching If-None-Match gets 304', async () => {
    await using app = await startDocsApp();
    const identity = await app.fetch('/docs', { headers: IDENTITY });
    const html = await identity.text();
    const gzip = await app.fetch('/docs', { headers: { 'accept-encoding': 'gzip, br' } });
    expect(gzip.headers.get('content-encoding')).toBe('gzip');
    expect(gzip.headers.get('content-type')).toBe('text/html; charset=utf-8');
    expect(gzip.headers.get('vary')).toBe('accept-encoding');
    expect(gzip.headers.get('etag')).not.toBe(identity.headers.get('etag'));
    expect(await gzip.text()).toBe(html);

    for (const [headers, res] of [
      [IDENTITY, identity],
      [GZIP, gzip],
    ] as const) {
      const etag = res.headers.get('etag') ?? '';
      const notModified = await app.fetch('/docs', { headers: { ...headers, 'if-none-match': etag } });
      expect(notModified.status).toBe(304);
      expect(notModified.headers.get('etag')).toBe(etag);
      expect(notModified.headers.get('cache-control')).toBe(REVALIDATE);
      expectDocsSecurityHeaders(notModified);
      expect(await notModified.text()).toBe('');
    }
  });

  // @behaviour OAS-051 OAS-067
  test('docs.path is normalized: a trailing slash is dropped, and "/" serves the page at the root', async () => {
    await using trailing = await startDocsApp({ path: '/api/openapi.json/', docs: { enabled: true, path: '/docs/' } });
    const html = await docsHtml(trailing);
    expect(html).toContain('data-spec-url="/docs/openapi.json"');
    expect(html).not.toContain('/docs//openapi.json');
    expect(html).toContain('href="/api/openapi.json"');
    expect((await trailing.fetch('/docs/openapi.json')).status).toBe(200);
    expect((await trailing.fetch('/api/openapi.json')).status).toBe(200);

    await using root = await startDocsApp({ path: '/spec.json', docs: { enabled: true, path: '/' } });
    const rootHtml = await docsHtml(root, '/');
    expect(rootHtml).toContain('data-spec-url="/openapi.json"');
    expect(rootHtml).not.toContain('//openapi.json');
    expect((await root.fetch('/openapi.json')).status).toBe(200);
  });
});

describe('the docs document at <docs.path>/openapi.json', () => {
  // @behaviour OAS-067
  test('served with an etag, revalidation caching, the docs security headers, 304 and HEAD', async () => {
    await using app = await startDocsApp();
    const first = await app.fetch('/docs/openapi.json', { headers: IDENTITY });
    expect(first.status).toBe(200);
    expect(first.headers.get('content-type')).toBe('application/json; charset=utf-8');
    expect(first.headers.get('cache-control')).toBe(REVALIDATE);
    expectDocsSecurityHeaders(first);
    const etag = first.headers.get('etag') ?? '';
    expect(etag).toMatch(/^"[0-9a-f]+"$/);
    expect(Object.keys(((await first.json()) as Json).paths)).toEqual(['/health']);

    const notModified = await app.fetch('/docs/openapi.json', { headers: { ...IDENTITY, 'if-none-match': etag } });
    expect(notModified.status).toBe(304);
    expect(notModified.headers.get('etag')).toBe(etag);

    const head = await app.fetch('/docs/openapi.json', { method: 'HEAD', headers: IDENTITY });
    expect(head.status).toBe(200);
    expect(head.headers.get('etag')).toBe(etag);
    expect(await head.text()).toBe('');
  });
});

describe('docs assets under /_vector/openapi/', () => {
  test('docs.js: JavaScript, immutable at its hashed URL', async () => {
    await using app = await startDocsApp();
    const base = assetBase(await docsHtml(app));
    const res = await app.fetch(`${base}/docs.js`, { headers: IDENTITY });
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toBe('application/javascript; charset=utf-8');
    expect(res.headers.get('cache-control')).toBe(IMMUTABLE);
    expect(res.headers.get('etag')).toMatch(/^"[0-9a-f]+"$/);
    expect(res.headers.get('vary')).toBe('accept-encoding');
    expectDocsSecurityHeaders(res);
    expect((await res.text()).length).toBeGreaterThan(1_000);
  });

  test('docs.css: CSS, immutable at its hashed URL', async () => {
    await using app = await startDocsApp();
    const base = assetBase(await docsHtml(app));
    const res = await app.fetch(`${base}/docs.css`, { headers: IDENTITY });
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toBe('text/css; charset=utf-8');
    expect(res.headers.get('cache-control')).toBe(IMMUTABLE);
    expect((await res.text()).length).toBeGreaterThan(1_000);
  });

  test('logos, favicons and the web manifest', async () => {
    await using app = await startDocsApp();
    const base = assetBase(await docsHtml(app));
    const expected = [
      ['logo_dark.svg', 'image/svg+xml; charset=utf-8'],
      ['logo_white.svg', 'image/svg+xml; charset=utf-8'],
      ['favicon/apple-touch-icon.png', 'image/png'],
      ['favicon/favicon-32x32.png', 'image/png'],
      ['favicon/favicon-16x16.png', 'image/png'],
      ['favicon/favicon.ico', 'image/x-icon'],
      ['favicon/android-chrome-192x192.png', 'image/png'],
      ['favicon/android-chrome-512x512.png', 'image/png'],
      ['favicon/site.webmanifest', 'application/manifest+json; charset=utf-8'],
    ] as const;
    for (const [file, contentType] of expected) {
      const res = await app.fetch(`${base}/${file}`, { headers: IDENTITY });
      expect(res.status, file).toBe(200);
      expect(res.headers.get('content-type'), file).toBe(contentType);
      expect(res.headers.get('cache-control'), file).toBe(IMMUTABLE);
      expect(res.headers.get('etag'), file).toMatch(/^"[0-9a-f]+"$/);
      expectDocsSecurityHeaders(res);
      expect((await res.arrayBuffer()).byteLength, file).toBeGreaterThan(0);
    }

    expect(await (await app.fetch(`${base}/logo_dark.svg`)).text()).toContain('fill="#111"');
    expect(await (await app.fetch(`${base}/logo_white.svg`)).text()).toContain('fill="#fff"');
    // The manifest's icon URLs carry the same content hash.
    const manifest = await (await app.fetch(`${base}/favicon/site.webmanifest`)).text();
    expect(manifest).toContain(`${base}/favicon/android-chrome-192x192.png`);
    expect(manifest).toContain(`${base}/favicon/android-chrome-512x512.png`);
    expect(manifest).not.toContain('__ASSET_HASH__');
  });

  test('the unversioned paths still answer, but must revalidate instead of being immutable', async () => {
    await using app = await startDocsApp();
    const base = assetBase(await docsHtml(app));
    for (const file of ['docs.js', 'logo_dark.svg', 'favicon/favicon.ico']) {
      const versioned = await app.fetch(`${base}/${file}`, { headers: IDENTITY });
      const unversioned = await app.fetch(`/_vector/openapi/${file}`, { headers: IDENTITY });
      expect(unversioned.status, file).toBe(200);
      expect(unversioned.headers.get('cache-control'), file).toBe(REVALIDATE);
      expect(unversioned.headers.get('etag'), file).toBe(versioned.headers.get('etag'));
      expect(await unversioned.text()).toBe(await versioned.text());
    }
  });

  test('ETags, 304, gzip and HEAD: text assets compress, images do not', async () => {
    await using app = await startDocsApp();
    const base = assetBase(await docsHtml(app));

    for (const file of ['docs.js', 'docs.css', 'logo_dark.svg', 'favicon/site.webmanifest']) {
      const url = `${base}/${file}`;
      const identity = await app.fetch(url, { headers: IDENTITY });
      const gzip = await app.fetch(url, { headers: GZIP });
      expect(gzip.headers.get('content-encoding'), file).toBe('gzip');
      expect(gzip.headers.get('vary'), file).toBe('accept-encoding');
      expect(gzip.headers.get('etag'), file).toMatch(/^"[0-9a-f]+-gzip"$/);
      expect(gzip.headers.get('cache-control'), file).toBe(IMMUTABLE);
      expect(await gzip.text()).toBe(await identity.text());

      for (const [headers, res] of [
        [IDENTITY, identity],
        [GZIP, gzip],
      ] as const) {
        const etag = res.headers.get('etag') ?? '';
        const notModified = await app.fetch(url, { headers: { ...headers, 'if-none-match': etag } });
        expect(notModified.status, file).toBe(304);
        expect(notModified.headers.get('etag')).toBe(etag);
        expect(notModified.headers.get('cache-control')).toBe(IMMUTABLE);
        expect(notModified.headers.get('vary')).toBe('accept-encoding');
        expectDocsSecurityHeaders(notModified);
        expect(await notModified.text()).toBe('');

        const head = await app.fetch(url, { method: 'HEAD', headers });
        expect(head.status).toBe(200);
        expect(head.headers.get('etag')).toBe(etag);
        expect(head.headers.get('content-encoding')).toBe(res.headers.get('content-encoding'));
        expect(await head.text()).toBe('');
      }
    }

    for (const file of ['favicon/favicon-32x32.png', 'favicon/favicon.ico']) {
      const url = `${base}/${file}`;
      const res = await app.fetch(url, { headers: GZIP });
      expect(res.headers.get('content-encoding'), file).toBeNull();
      expect(res.headers.get('vary'), file).toBeNull();
      const etag = res.headers.get('etag') ?? '';
      const notModified = await app.fetch(url, { headers: { 'if-none-match': etag } });
      expect(notModified.status, file).toBe(304);
      expect(notModified.headers.get('etag')).toBe(etag);
      expect(notModified.headers.get('cache-control')).toBe(IMMUTABLE);
      expectDocsSecurityHeaders(notModified);

      const head = await app.fetch(url, { method: 'HEAD' });
      expect(head.status).toBe(200);
      expect(head.headers.get('etag')).toBe(etag);
      expect(await head.text()).toBe('');
    }
  });

  // Every response the docs page fetches, on the wire (VEC-143): HEAD sent `content-length: 0` where
  // GET sent the body's length. Bun's route table serves these exact paths; an unknown file under the
  // hashed prefix falls through to the server's fetch handler, so both paths are covered.
  // @behaviour OAS-071
  test('HEAD on the docs document and every asset gets the GET status, headers and Content-Length, gzip or not, and no body', async () => {
    await using app = await startDocsApp();
    const base = assetBase(await docsHtml(app));
    const files = [
      'docs.js',
      'docs.css',
      'logo_dark.svg',
      'logo_white.svg',
      'favicon/apple-touch-icon.png',
      'favicon/favicon-32x32.png',
      'favicon/favicon-16x16.png',
      'favicon/favicon.ico',
      'favicon/android-chrome-192x192.png',
      'favicon/android-chrome-512x512.png',
      'favicon/site.webmanifest',
    ];
    const paths = [
      '/docs/openapi.json',
      ...files.map((file) => `${base}/${file}`),
      ...files.map((file) => `/_vector/openapi/${file}`),
      `${base}/missing.js`,
    ];
    const encodings = new Set<string | null>();
    for (const path of paths) {
      for (const headers of [IDENTITY, GZIP]) {
        const { get } = await expectWireHeadLikeGet(`${app.url}${path}`, headers);
        expect(get.status, path).toBe(path.endsWith('/missing.js') ? 404 : 200);
        expect(get.body.length, path).toBeGreaterThan(0);
        encodings.add(wireHeader(get, 'content-encoding'));

        // A conditional HEAD gets the conditional GET's 304.
        const etag = wireHeader(get, 'etag');
        if (etag !== null) {
          const { head } = await expectWireHeadLikeGet(`${app.url}${path}`, { ...headers, 'if-none-match': etag });
          expect(head.status, path).toBe(304);
        }
      }
    }
    // Both kinds of body were measured: gzipped text assets and uncompressed ones.
    expect([...encodings].sort()).toEqual(['gzip', null]);
  });

  test('an unknown file under the hashed prefix is a no-store 404; outside it the router answers', async () => {
    await using app = await startDocsApp();
    const base = assetBase(await docsHtml(app));

    for (const method of ['GET', 'HEAD']) {
      const missing = await app.fetch(`${base}/missing.js`, { method });
      expect(missing.status).toBe(404);
      expect(missing.headers.get('cache-control')).toBe('no-store');
      expect(missing.headers.get('content-type')).toBe('text/plain; charset=utf-8');
      expectDocsSecurityHeaders(missing);
      expect(await missing.text()).toBe(method === 'HEAD' ? '' : 'OpenAPI docs asset not found.');
    }

    // Unknown unversioned names, other hashes and other paths are not docs assets: the router answers.
    for (const path of ['/_vector/openapi/does-not-exist.svg', '/_vector/openapi/0000/docs.js', '/no-such-page']) {
      const res = await app.fetch(path);
      expect(res.status, path).toBe(404);
      expect(await res.json()).toMatchObject({ error: true, statusCode: 404 });
    }
  });
});
