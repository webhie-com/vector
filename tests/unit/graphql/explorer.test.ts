import { afterEach, beforeEach, describe, expect, it, spyOn } from 'bun:test';
import * as fs from 'node:fs';
import { graphql, renderGraphQLExplorer, requireGraphqlPeer } from '../../../src/graphql';
import {
  GRAPHQL_EXPLORER_CSP,
  hasQuerySearchParam,
  isExplorerAssetCacheLoaded,
  prefersHtmlAccept,
  resetExplorerAssetCache,
  serveGraphQLExplorerAsset,
} from '../../../src/graphql/explorer';
import { parseGraphQLHttpResponse } from '../../../src/graphql/ui/lib';
import { startVector } from '../../../src/start-vector';

const gql = requireGraphqlPeer();
const { GraphQLObjectType, GraphQLSchema, GraphQLString } = gql;

function buildSchema(label = 'default') {
  return new GraphQLSchema({
    query: new GraphQLObjectType({
      name: 'Query',
      fields: {
        ping: {
          type: GraphQLString,
          resolve: () => `pong:${label}`,
        },
      },
    }),
  });
}

function extractAssetUrls(html: string): { jsUrl: string; cssUrl: string; hash: string } {
  const jsMatch = html.match(/<script\s+src="([^"]+)"\s+defer/);
  const cssMatch = html.match(/<link\s+rel="stylesheet"\s+href="([^"]+)"/);
  expect(jsMatch).not.toBeNull();
  expect(cssMatch).not.toBeNull();
  const jsUrl = jsMatch![1]!;
  const cssUrl = cssMatch![1]!;
  const hashMatch = jsUrl.match(/\/_explorer\/([a-f0-9]+)\/explorer\.js$/);
  expect(hashMatch).not.toBeNull();
  return { jsUrl, cssUrl, hash: hashMatch![1]! };
}

// The asset cache is module-level and `bun test` shares modules across files, so another file
// (e.g. tests/integration/graphql/explorer.test.ts) may have loaded it before any test here runs,
// in any order under --randomize. Reset it before each test as well as after.
beforeEach(() => {
  resetExplorerAssetCache();
});

afterEach(() => {
  resetExplorerAssetCache();
});

describe('GraphQL Explorer HTML rendering, CSP, and zero-CDN security audit', () => {
  it('renders zero-CDN HTML with zero inline scripts, strict attribute escaping, and zero reflected request data', () => {
    const html = renderGraphQLExplorer({
      endpoint: '/graphql',
      title: 'My </title><script>alert(1)</script> Explorer',
      headers: {
        'x-custom': `" onclick="alert(1)\u2028\u2029`,
      },
    });

    // Zero external http:// or https:// references anywhere in the HTML shell
    expect(html).not.toMatch(/https?:\/\//i);

    // Zero inline <script> tags (only a single deferred script pointing to our content-hashed asset)
    const scriptTags = html.match(/<script\b[^>]*>[\s\S]*?<\/script>/gi) ?? [];
    expect(scriptTags).toHaveLength(1);
    expect(scriptTags[0]).toMatch(/^<script src="\/graphql\/_explorer\/[a-f0-9]{16}\/explorer\.js" defer /);
    expect(scriptTags[0]).toMatch(/></);

    // Malicious title & header attributes are strictly escaped
    expect(html).not.toContain('</title><script>alert(1)</script>');
    expect(html).not.toContain('" onclick="alert(1)');
    expect(html).not.toContain('\u2028');
    expect(html).not.toContain('\u2029');
    expect(html).toContain('&lt;/title&gt;&lt;script&gt;alert(1)&lt;/script&gt;');
    expect(html).toContain('&#x2028;&#x2029;');

    // Inlined Vector dark/light SVG logos exist without external URLs
    expect(html).toContain('<svg ');
    expect(html).toContain('fill="#111"');
    expect(html).toContain('fill="#fff"');
  });

  it('negotiates Accept preferences and detects ?query params accurately', () => {
    expect(prefersHtmlAccept(null)).toBe(false);
    expect(prefersHtmlAccept('')).toBe(false);
    expect(prefersHtmlAccept('*/*')).toBe(false);
    expect(prefersHtmlAccept('application/json')).toBe(false);
    expect(prefersHtmlAccept('application/graphql-response+json')).toBe(false);
    expect(prefersHtmlAccept('application/graphql-response+json, application/json')).toBe(false);
    expect(prefersHtmlAccept('text/plain')).toBe(false);
    expect(prefersHtmlAccept('text/html')).toBe(true);
    expect(prefersHtmlAccept('text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8')).toBe(true);
    expect(prefersHtmlAccept('text/html, */*')).toBe(true);
    expect(prefersHtmlAccept('application/json, text/html;q=0.5')).toBe(false);
    expect(prefersHtmlAccept('application/json, text/html')).toBe(false);
    expect(prefersHtmlAccept('text/html;q=0, */*')).toBe(false);
    // RFC 9110 independent media-type tracking: rejecting one API media type must not shadow another matching via wildcard
    expect(prefersHtmlAccept('application/json;q=0, */*;q=0.9, text/html;q=0.5')).toBe(false);
    expect(prefersHtmlAccept('application/graphql-response+json;q=0, */*;q=0.9, text/html;q=0.5')).toBe(false);
    expect(prefersHtmlAccept('application/json;q=0.2, application/*;q=0.9, text/html;q=0.5')).toBe(false);
    expect(
      prefersHtmlAccept('application/json;q=0, application/graphql-response+json;q=0, */*;q=0.9, text/html;q=0.5')
    ).toBe(true);

    expect(hasQuerySearchParam('http://localhost/graphql')).toBe(false);
    expect(hasQuerySearchParam('http://localhost/graphql?foo=bar')).toBe(false);
    expect(hasQuerySearchParam('http://localhost/graphql?query=%7B__typename%7D')).toBe(true);
    expect(hasQuerySearchParam('http://localhost/graphql?foo=1&query=%7Bping%7D')).toBe(true);
    expect(hasQuerySearchParam('http://localhost/graphql?query=')).toBe(true);
    expect(hasQuerySearchParam('http://localhost/graphql?foo=1#query=bar')).toBe(false);
  });
});

describe('GraphQL Explorer dev vs prod matrix, HEAD, security headers, and lazy zero-I/O assets', () => {
  it('serves Explorer HTML + CSP + HEAD + gzip/ETag/304 assets in dev, while routing ?query to GraphQL', async () => {
    const app = await startVector({
      config: { port: 0, hostname: '127.0.0.1', openapi: false, development: true },
      routes: [graphql({ schema: buildSchema('dev'), explorer: { title: 'Dev Studio' } })],
    });
    const baseUrl = `http://127.0.0.1:${app.config.port}`;

    try {
      // Nothing loaded from disk before first enabled Explorer request
      expect(isExplorerAssetCacheLoaded()).toBe(false);

      // 1. HTML-only Accept: text/html -> 200 Explorer HTML with strict security headers & zero reflected request data
      const maliciousSuffix = '?reflected=%3Cscript%3Ealert(1)%3C/script%3E';
      const htmlRes = await fetch(`${baseUrl}/graphql${maliciousSuffix}`, {
        headers: {
          accept: 'text/html',
          'x-forwarded-host': 'evil.example.com',
          referer: 'https://evil.example.com/attack',
        },
      });
      expect(htmlRes.status).toBe(200);
      expect(htmlRes.headers.get('content-type')).toBe('text/html; charset=utf-8');
      expect(htmlRes.headers.get('content-security-policy')).toBe(GRAPHQL_EXPLORER_CSP);
      expect(htmlRes.headers.get('cache-control')).toBe('no-store');
      expect(htmlRes.headers.get('vary')).toBe('Accept');
      expect(htmlRes.headers.get('x-content-type-options')).toBe('nosniff');
      expect(htmlRes.headers.get('referrer-policy')).toBe('no-referrer');

      const html = await htmlRes.text();
      expect(html).toContain('<title>Dev Studio</title>');
      expect(html).not.toMatch(/https?:\/\//i);
      expect(html).not.toContain('evil.example.com');
      expect(html).not.toContain('reflected');
      expect(isExplorerAssetCacheLoaded()).toBe(true);

      // 2. Browser Accept header -> 200 Explorer HTML
      const browserRes = await fetch(`${baseUrl}/graphql`, {
        headers: { accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8' },
      });
      expect(browserRes.status).toBe(200);
      expect(browserRes.headers.get('content-type')).toBe('text/html; charset=utf-8');

      // 3. HEAD /graphql with Accept: text/html -> 200 empty body with identical security headers
      const headRes = await fetch(`${baseUrl}/graphql`, {
        method: 'HEAD',
        headers: { accept: 'text/html' },
      });
      expect(headRes.status).toBe(200);
      expect(headRes.headers.get('content-type')).toBe('text/html; charset=utf-8');
      expect(headRes.headers.get('content-security-policy')).toBe(GRAPHQL_EXPLORER_CSP);
      expect(headRes.headers.get('cache-control')).toBe('no-store');
      expect(headRes.headers.get('vary')).toBe('Accept');
      expect(headRes.headers.get('x-content-type-options')).toBe('nosniff');
      expect(headRes.headers.get('referrer-policy')).toBe('no-referrer');
      expect(await headRes.text()).toBe('');

      // 4. GET /graphql?query={__typename} ALWAYS routes to GraphQL even with Accept: text/html
      const queryWithBrowserAccept = await fetch(
        `${baseUrl}/graphql?query=${encodeURIComponent('{ __typename ping }')}`,
        { headers: { accept: 'text/html, */*;q=0.8' } }
      );
      expect(queryWithBrowserAccept.status).toBe(200);
      expect(queryWithBrowserAccept.headers.get('content-type')).toContain('application/json');
      expect(await queryWithBrowserAccept.json()).toEqual({ data: { __typename: 'Query', ping: 'pong:dev' } });

      const queryWithHtmlOnlyAccept = await fetch(`${baseUrl}/graphql?query=${encodeURIComponent('{ __typename }')}`, {
        headers: { accept: 'text/html' },
      });
      // Routed to GraphQL handler (which rejects HTML-only Accept with 406), never Explorer HTML
      expect(queryWithHtmlOnlyAccept.status).toBe(406);

      // 5. Lazy-hashed asset route: 200 + immutable + ETag + 304 + gzip + 404 on wrong hash / disallowed file
      const { jsUrl, cssUrl, hash } = extractAssetUrls(html);

      const jsRes = await fetch(`${baseUrl}${jsUrl}`, { headers: { 'accept-encoding': 'identity' } });
      expect(jsRes.status).toBe(200);
      expect(jsRes.headers.get('content-type')).toBe('application/javascript; charset=utf-8');
      expect(jsRes.headers.get('cache-control')).toBe('public, max-age=31536000, immutable');
      expect(jsRes.headers.get('x-content-type-options')).toBe('nosniff');
      expect(jsRes.headers.get('vary')).toBe('Accept-Encoding');
      const jsEtag = jsRes.headers.get('etag');
      expect(jsEtag).toMatch(/^"[a-f0-9]{16}"$/);
      const jsBody = await jsRes.text();
      expect(jsBody.length).toBeGreaterThan(1000);
      expect(jsBody.length).toBeLessThan(80 * 1024);

      // Conditional 304 on ETag match (and weak ETag match)
      const notModified = await fetch(`${baseUrl}${jsUrl}`, {
        headers: { 'accept-encoding': 'identity', 'if-none-match': jsEtag! },
      });
      expect(notModified.status).toBe(304);
      expect(await notModified.text()).toBe('');

      const weakNotModified = await fetch(`${baseUrl}${jsUrl}`, {
        headers: { 'accept-encoding': 'identity', 'if-none-match': `W/${jsEtag!}` },
      });
      expect(weakNotModified.status).toBe(304);

      // Gzip response + distinct gzip ETag + decompresses identically
      const gzipRes = await fetch(`${baseUrl}${jsUrl}`, {
        headers: { 'accept-encoding': 'gzip' },
        decompress: false,
      } as RequestInit);
      expect(gzipRes.status).toBe(200);
      expect(gzipRes.headers.get('content-encoding')).toBe('gzip');
      const gzipEtag = gzipRes.headers.get('etag');
      expect(gzipEtag).toMatch(/^"[a-f0-9]{16}-gzip"$/);
      const compressed = new Uint8Array(await gzipRes.arrayBuffer());
      expect(new TextDecoder().decode(Bun.gunzipSync(compressed))).toBe(jsBody);

      // Gzip 304
      const gzip304 = await fetch(`${baseUrl}${jsUrl}`, {
        headers: { 'accept-encoding': 'gzip', 'if-none-match': gzipEtag! },
      });
      expect(gzip304.status).toBe(304);

      // Explicit gzip;q=0 stays uncompressed
      const noGzipRes = await fetch(`${baseUrl}${jsUrl}`, {
        headers: { 'accept-encoding': 'gzip;q=0' },
        decompress: false,
      } as RequestInit);
      expect(noGzipRes.status).toBe(200);
      expect(noGzipRes.headers.get('content-encoding')).toBeNull();

      // CSS asset
      const cssRes = await fetch(`${baseUrl}${cssUrl}`, { headers: { 'accept-encoding': 'identity' } });
      expect(cssRes.status).toBe(200);
      expect(cssRes.headers.get('content-type')).toBe('text/css; charset=utf-8');
      expect(cssRes.headers.get('cache-control')).toBe('public, max-age=31536000, immutable');
      const cssText = await cssRes.text();
      expect(cssText.length).toBeGreaterThan(500);
      expect(jsBody.length + cssText.length).toBeLessThan(100 * 1024);

      // Wrong hash & disallowed file & traversal return 404
      const badHashRes = await fetch(`${baseUrl}/graphql/_explorer/0000000000000000/explorer.js`);
      expect(badHashRes.status).toBe(404);
      const badFileRes = await fetch(`${baseUrl}/graphql/_explorer/${hash}/explorer.html`);
      expect(badFileRes.status).toBe(404);
      const secretFileRes = await fetch(`${baseUrl}/graphql/_explorer/${hash}/package.json`);
      expect(secretFileRes.status).toBe(404);
    } finally {
      await app.shutdown();
    }
  });

  it('returns 406/GraphQL/404 with ZERO disk reads in production (development: false and unset NODE_ENV)', async () => {
    const prevNodeEnv = process.env.NODE_ENV;
    delete process.env.NODE_ENV;

    try {
      for (const configDevelopment of [false, undefined] as const) {
        resetExplorerAssetCache();
        const readSpy = spyOn(fs, 'readFileSync');
        const existsSpy = spyOn(fs, 'existsSync');

        const app = await startVector({
          config: {
            port: 0,
            hostname: '127.0.0.1',
            openapi: false,
            ...(configDevelopment !== undefined ? { development: configDevelopment } : {}),
          },
          routes: [graphql({ schema: buildSchema('prod') })],
        });
        const baseUrl = `http://127.0.0.1:${app.config.port}`;

        try {
          readSpy.mockClear();
          existsSpy.mockClear();

          // HTML-only Accept: text/html -> 406 in prod
          const htmlOnlyRes = await fetch(`${baseUrl}/graphql`, { headers: { accept: 'text/html' } });
          expect(htmlOnlyRes.status).toBe(406);

          // Browser Accept: text/html, */* -> falls through to GraphQL handler (400 missing query), NOT Explorer
          const browserRes = await fetch(`${baseUrl}/graphql`, {
            headers: { accept: 'text/html,application/xhtml+xml,*/*;q=0.8' },
          });
          expect(browserRes.status).toBe(400);
          expect(browserRes.headers.get('content-type')).toContain('application/json');

          // Asset route returns 404 immediately with ZERO disk reads
          const assetRes = await fetch(`${baseUrl}/graphql/_explorer/deadbeef01234567/explorer.js`);
          expect(assetRes.status).toBe(404);

          expect(isExplorerAssetCacheLoaded()).toBe(false);
          expect(readSpy).not.toHaveBeenCalled();
          expect(existsSpy).not.toHaveBeenCalled();
        } finally {
          readSpy.mockRestore();
          existsSpy.mockRestore();
          await app.shutdown();
        }
      }
    } finally {
      if (prevNodeEnv === undefined) {
        delete process.env.NODE_ENV;
      } else {
        process.env.NODE_ENV = prevNodeEnv;
      }
    }
  });
});

describe('Multi-endpoint coexistence & distinct explorer.path with independent auth', () => {
  it('mounts /graphql and /admin/graphql in one app with independent endpoint-scoped assets and zero collisions', async () => {
    const app = await startVector({
      config: { port: 0, hostname: '127.0.0.1', openapi: false, development: true },
      routes: [
        graphql({ schema: buildSchema('public'), path: '/graphql', explorer: { title: 'Public GraphQL' } }),
        graphql({ schema: buildSchema('admin'), path: '/admin/graphql', explorer: { title: 'Admin GraphQL' } }),
      ],
    });
    const baseUrl = `http://127.0.0.1:${app.config.port}`;

    try {
      const pubHtmlRes = await fetch(`${baseUrl}/graphql`, { headers: { accept: 'text/html' } });
      const admHtmlRes = await fetch(`${baseUrl}/admin/graphql`, { headers: { accept: 'text/html' } });
      expect(pubHtmlRes.status).toBe(200);
      expect(admHtmlRes.status).toBe(200);

      const pubHtml = await pubHtmlRes.text();
      const admHtml = await admHtmlRes.text();
      expect(pubHtml).toContain('<title>Public GraphQL</title>');
      expect(pubHtml).toContain('data-endpoint="/graphql"');
      expect(admHtml).toContain('<title>Admin GraphQL</title>');
      expect(admHtml).toContain('data-endpoint="/admin/graphql"');

      const pubAssets = extractAssetUrls(pubHtml);
      const admAssets = extractAssetUrls(admHtml);
      expect(pubAssets.jsUrl).toStartWith('/graphql/_explorer/');
      expect(admAssets.jsUrl).toStartWith('/admin/graphql/_explorer/');

      expect((await fetch(`${baseUrl}${pubAssets.jsUrl}`)).status).toBe(200);
      expect((await fetch(`${baseUrl}${pubAssets.cssUrl}`)).status).toBe(200);
      expect((await fetch(`${baseUrl}${admAssets.jsUrl}`)).status).toBe(200);
      expect((await fetch(`${baseUrl}${admAssets.cssUrl}`)).status).toBe(200);

      const pubExec = await fetch(`${baseUrl}/graphql?query=${encodeURIComponent('{ ping }')}`);
      const admExec = await fetch(`${baseUrl}/admin/graphql?query=${encodeURIComponent('{ ping }')}`);
      expect(await pubExec.json()).toEqual({ data: { ping: 'pong:public' } });
      expect(await admExec.json()).toEqual({ data: { ping: 'pong:admin' } });
    } finally {
      await app.shutdown();
    }
  });

  it('serves distinct explorer: { path, auth: false } unauthenticated in dev (404 in prod) while enforcing auth: true on /graphql', async () => {
    const api = graphql({
      schema: buildSchema('authed'),
      path: '/graphql',
      auth: true,
      explorer: {
        path: '/graphql/explorer',
        auth: false,
        title: 'Protected API Explorer',
      },
    });

    // 1. Development mode
    const devApp = await startVector({
      config: {
        port: 0,
        hostname: '127.0.0.1',
        openapi: false,
        development: true,
        auth: async (ctx) => {
          if (ctx.request.headers.get('authorization') !== 'Bearer valid-token') {
            throw new Error('Unauthorized');
          }
          return { id: 'u1' };
        },
      },
      routes: [api],
    });
    const devUrl = `http://127.0.0.1:${devApp.config.port}`;

    try {
      // Unauthenticated GET /graphql/explorer succeeds in dev
      const explorerRes = await fetch(`${devUrl}/graphql/explorer`);
      expect(explorerRes.status).toBe(200);
      expect(explorerRes.headers.get('content-security-policy')).toBe(GRAPHQL_EXPLORER_CSP);
      const html = await explorerRes.text();
      expect(html).toContain('data-endpoint="/graphql"');
      expect(html).toContain('data-explorer-path="/graphql/explorer"');

      // Explorer assets load unauthenticated too
      const { jsUrl } = extractAssetUrls(html);
      const assetRes = await fetch(`${devUrl}${jsUrl}`);
      expect(assetRes.status).toBe(200);

      // Unauthenticated POST & GET /graphql are rejected with 401
      const unauthPost = await fetch(`${devUrl}/graphql`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ query: '{ __typename }' }),
      });
      expect(unauthPost.status).toBe(401);
      // Verify Explorer's response parser handles 401 REST JSON gracefully
      const parsed401 = parseGraphQLHttpResponse(await unauthPost.text(), unauthPost.headers.get('content-type'), 401);
      expect(parsed401.kind).not.toBe('graphql');

      const unauthGet = await fetch(`${devUrl}/graphql?query=${encodeURIComponent('{ __typename }')}`);
      expect(unauthGet.status).toBe(401);

      // Authenticated GET /graphql with Accept: text/html does NOT serve Explorer when distinct path is configured
      const authedHtmlGet = await fetch(`${devUrl}/graphql`, {
        headers: { authorization: 'Bearer valid-token', accept: 'text/html' },
      });
      expect(authedHtmlGet.status).toBe(406);

      // Authenticated POST /graphql succeeds
      const authedPost = await fetch(`${devUrl}/graphql`, {
        method: 'POST',
        headers: { authorization: 'Bearer valid-token', 'content-type': 'application/json' },
        body: JSON.stringify({ query: '{ __typename ping }' }),
      });
      expect(authedPost.status).toBe(200);
      expect(await authedPost.json()).toEqual({ data: { __typename: 'Query', ping: 'pong:authed' } });
    } finally {
      await devApp.shutdown();
    }

    // 2. Production mode: /graphql/explorer and asset route BOTH return 404 with ZERO disk I/O
    resetExplorerAssetCache();
    const readSpy = spyOn(fs, 'readFileSync');
    const prodApp = await startVector({
      config: {
        port: 0,
        hostname: '127.0.0.1',
        openapi: false,
        development: false,
        auth: async () => ({ id: 'u1' }),
      },
      routes: [api],
    });
    const prodUrl = `http://127.0.0.1:${prodApp.config.port}`;
    try {
      readSpy.mockClear();
      const prodExplorer = await fetch(`${prodUrl}/graphql/explorer`);
      expect(prodExplorer.status).toBe(404);
      const prodAsset = await fetch(`${prodUrl}/graphql/_explorer/deadbeef01234567/explorer.js`);
      expect(prodAsset.status).toBe(404);
      expect(isExplorerAssetCacheLoaded()).toBe(false);
      expect(readSpy).not.toHaveBeenCalled();
    } finally {
      readSpy.mockRestore();
      await prodApp.shutdown();
    }
  });

  it('honors config.defaults.route.expose = false on distinct explorer.path and asset routes (403) while respecting explicit expose: true', async () => {
    const html = renderGraphQLExplorer({ endpoint: '/graphql' });
    const { hash } = extractAssetUrls(html);

    const app = await startVector({
      config: {
        port: 0,
        hostname: '127.0.0.1',
        openapi: false,
        development: true,
        defaults: { route: { expose: false } },
      },
      routes: [
        graphql({
          schema: buildSchema('hidden-by-default'),
          path: '/graphql',
          explorer: { path: '/graphql/explorer' },
        }),
        graphql({
          schema: buildSchema('explicitly-exposed'),
          path: '/public/graphql',
          expose: true,
          explorer: { path: '/public/graphql/explorer' },
        }),
      ],
    });
    const baseUrl = `http://127.0.0.1:${app.config.port}`;

    try {
      // Routes without explicit `expose` inherit `defaults.route.expose = false` -> 403
      expect((await fetch(`${baseUrl}/graphql/explorer`)).status).toBe(403);
      expect((await fetch(`${baseUrl}/graphql/_explorer/${hash}/explorer.js`)).status).toBe(403);
      expect(
        (
          await fetch(`${baseUrl}/graphql`, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ query: '{ ping }' }),
          })
        ).status
      ).toBe(403);

      // Routes with explicit `expose: true` remain accessible -> 200
      expect((await fetch(`${baseUrl}/public/graphql/explorer`)).status).toBe(200);
      expect((await fetch(`${baseUrl}/public/graphql/_explorer/${hash}/explorer.js`)).status).toBe(200);
      const okPost = await fetch(`${baseUrl}/public/graphql`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ query: '{ ping }' }),
      });
      expect(okPost.status).toBe(200);
      expect(await okPost.json()).toEqual({ data: { ping: 'pong:explicitly-exposed' } });
    } finally {
      await app.shutdown();
    }
  });
});

describe('renderGraphQLExplorer options', () => {
  /** Reads a double-quoted attribute and undoes the HTML escaping. */
  const attr = (html: string, name: string): string | undefined => {
    const raw = new RegExp(`${name}="([^"]*)"`).exec(html)?.[1];
    return raw
      ?.replace(/&quot;/g, '"')
      .replace(/&#39;/g, "'")
      .replace(/&lt;/g, '<')
      .replace(/&gt;/g, '>')
      .replace(/&amp;/g, '&');
  };

  // @behaviour GQL-EXPL-015
  it('fills the page from endpoint, title, headers, explorerPath, jsUrl and cssUrl, escaping each', () => {
    const headers = { authorization: 'Bearer "x" <y>', 'x-tenant': "o'neil & co" };
    const html = renderGraphQLExplorer({
      endpoint: '/api/graphql/',
      title: '  Team "API" <b>  ',
      headers,
      explorerPath: '/explore/',
      jsUrl: '/static/explorer.js?v=1&x="2"',
      cssUrl: '/static/explorer.css?v=1&x=2',
    });
    expect(html).toContain('<title>Team &quot;API&quot; &lt;b&gt;</title>');
    expect(attr(html, 'data-endpoint')).toBe('/api/graphql');
    expect(attr(html, 'data-explorer-path')).toBe('/explore');
    expect(JSON.parse(attr(html, 'data-headers') ?? '')).toEqual(headers);
    expect(attr(html, '<script src')).toBe('/static/explorer.js?v=1&x="2"');
    expect(attr(html, 'rel="stylesheet" href')).toBe('/static/explorer.css?v=1&x=2');
  });

  // @behaviour GQL-EXPL-015
  it('defaults the title to "GraphQL Explorer", the explorer path to the endpoint and headers to empty', () => {
    for (const title of [undefined, '', '   ']) {
      const html = renderGraphQLExplorer({ endpoint: '/graphql', title });
      expect(html).toContain('<title>GraphQL Explorer</title>');
      expect(attr(html, 'data-explorer-path')).toBe('/graphql');
      expect(attr(html, 'data-headers')).toBe('');
    }
    expect(attr(renderGraphQLExplorer({ endpoint: '/graphql', headers: {} }), 'data-headers')).toBe('');
  });

  it('serves assets on cold cache and extracts hash/file from the request URL when ctx.params is omitted', async () => {
    const html = renderGraphQLExplorer({ endpoint: '/graphql' });
    const { hash, jsUrl } = extractAssetUrls(html);
    const config = {
      enabled: true as const,
      endpointPath: '/graphql',
      path: '/graphql',
      samePathAsEndpoint: true,
      title: 'GraphQL Explorer',
      auth: undefined,
      headers: undefined,
    };

    resetExplorerAssetCache();
    expect(isExplorerAssetCacheLoaded()).toBe(false);
    const coldJs = await serveGraphQLExplorerAsset(config, {
      request: new Request(`http://localhost${jsUrl}`),
    });
    expect(coldJs.status).toBe(200);
    expect(coldJs.headers.get('content-type')).toContain('javascript');
    expect((await coldJs.text()).length).toBeGreaterThan(0);

    resetExplorerAssetCache();
    const wrongHash = [...hash].map((c) => (c === '0' ? '1' : '0')).join('');
    const coldWrongHash = await serveGraphQLExplorerAsset(config, {
      request: new Request(`http://localhost/graphql/_explorer/${wrongHash}/explorer.css`),
    });
    expect(coldWrongHash.status).toBe(404);
    expect(await coldWrongHash.text()).toBe('Not Found');

    const badPrefix = await serveGraphQLExplorerAsset(config, {
      request: new Request(`http://localhost/other/_explorer/${hash}/explorer.js`),
    });
    expect(badPrefix.status).toBe(404);

    const extraSegment = await serveGraphQLExplorerAsset(config, {
      request: new Request(`http://localhost/graphql/_explorer/${hash}/nested/explorer.js`),
    });
    expect(extraSegment.status).toBe(404);
  });
});
