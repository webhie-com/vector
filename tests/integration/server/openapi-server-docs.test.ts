import { describe, expect, it } from 'bun:test';
import { z } from 'zod';
import { VectorServer } from '../../../src/core/server';
import { AuthKind, OpenApiSecuritySchemeType } from '../../../src/types';
import { makeRouter } from '../../helpers/router';

interface SpecResponse {
  content: Record<string, { schema: { properties: Record<string, { description?: string }> } }>;
}
interface SpecOperation {
  security?: Array<Record<string, unknown>>;
  responses: Record<string, SpecResponse>;
}
interface SpecDocument {
  openapi: string;
  info?: { title?: string; version?: string };
  paths: Record<string, Partial<Record<string, SpecOperation>>>;
  components: { securitySchemes: Record<string, unknown> };
}

function requestDocs(server: any, url = 'http://localhost/docs'): Response | null {
  return (server as any).tryHandleOpenAPIRequest(new Request(url)) as Response | null;
}

function requestAsset(server: any, path: string): Response {
  const response = (server as any).tryHandleOpenAPIRequest(new Request(`http://localhost${path}`)) as Response;
  expect(response).toBeInstanceOf(Response);
  return response;
}

function parseVersionedAssetUrl(html: string, filename: string): string {
  const match = new RegExp(`"/_vector/openapi/[0-9a-f]+/${filename.replace('.', '\\.')}"`).exec(html);
  expect(match).toBeTruthy();
  return match![0].slice(1, -1);
}

function parseDocsSpecUrl(html: string): string {
  const match = /data-spec-url="([^"]+)"/.exec(html);
  expect(match).toBeTruthy();
  return match![1] ?? '';
}

async function docsBundle(server: any): Promise<{ html: string; js: string; base: string; specUrl: string }> {
  const html = await requestDocs(server)!.text();
  const jsUrl = parseVersionedAssetUrl(html, 'docs.js');
  const js = await requestAsset(server, jsUrl).text();
  return { html, js, base: jsUrl.replace(/\/docs\.js$/, ''), specUrl: parseDocsSpecUrl(html) };
}

describe('OpenAPI server endpoints', () => {
  it('serves custom docs UI HTML when docs are enabled', async () => {
    const router = makeRouter().router;
    router.route({ method: 'GET', path: '/health', expose: true }, async () => ({ ok: true }));

    const server = new VectorServer(router, {
      development: true,
      openapi: {
        enabled: true,
        path: '/openapi.json',
        docs: {
          enabled: true,
          path: '/docs',
        },
      },
    });

    const docsResponse = (server as any).tryHandleOpenAPIRequest(new Request('http://localhost/docs')) as Response;

    expect(docsResponse).toBeInstanceOf(Response);
    expect(docsResponse.status).toBe(200);
    expect(docsResponse.headers.get('content-type')).toContain('text/html');
    expect(docsResponse.headers.get('cache-control')).toBe('public, max-age=0, must-revalidate');
    expect(docsResponse.headers.get('etag')).toBeTruthy();
    expect(docsResponse.headers.get('vary')).toBe('accept-encoding');

    const html = await docsResponse.text();
    expect(html).toContain('<title>Vector API</title>');
    // All runtime assets are served under a content-hashed prefix (OAPI-10).
    expect(html).toMatch(/\/_vector\/openapi\/[0-9a-f]+\/docs\.js/);
    expect(html).toMatch(/\/_vector\/openapi\/[0-9a-f]+\/docs\.css/);
    expect(html).toMatch(/\/_vector\/openapi\/[0-9a-f]+\/logo_dark\.svg/);
    expect(html).toMatch(/\/_vector\/openapi\/[0-9a-f]+\/logo_white\.svg/);
    expect(html).toMatch(/\/_vector\/openapi\/[0-9a-f]+\/favicon\/apple-touch-icon\.png/);
    expect(html).toMatch(/\/_vector\/openapi\/[0-9a-f]+\/favicon\/favicon-32x32\.png/);
    expect(html).toMatch(/\/_vector\/openapi\/[0-9a-f]+\/favicon\/favicon-16x16\.png/);
    expect(html).toMatch(/\/_vector\/openapi\/[0-9a-f]+\/favicon\/site\.webmanifest/);
    expect(html).not.toContain('tailwindcdn.js');
    expect(html).not.toContain('cdn.tailwindcss.com');
    expect(html).toContain('id="sidebar-nav"');
    // The public spec path stays linked; the page fetches the docs spec separately.
    expect(html).toContain('rel="describedby" href="/openapi.json"');
    expect(html).toContain('data-spec-url="/docs/openapi.json"');
    // No inline scripts and no external origins (OAPI-10 / OAPI-11).
    expect((html.match(/<script/g) || []).length).toBe(1);
    expect((html.match(/<\/script/g) || []).length).toBe(1);
    expect(html).not.toMatch(/https?:\/\//);
    expect(html).not.toContain('fonts.googleapis.com');
    // Security headers on the docs page (OAPI-10).
    expect(docsResponse.headers.get('content-security-policy')).toContain("default-src 'none'");
    expect(docsResponse.headers.get('content-security-policy')).toContain("script-src 'self'");
    expect(docsResponse.headers.get('x-content-type-options')).toBe('nosniff');
    expect(docsResponse.headers.get('referrer-policy')).toBe('no-referrer');
  });

  it('includes advanced auth UI handlers (openIdConnect, apiKey cookie, security alternatives)', async () => {
    const router = makeRouter().router;
    router.route({ method: 'GET', path: '/oidc', expose: true, auth: AuthKind.OpenIdConnect }, async () => ({
      ok: true,
    }));
    router.route({ method: 'GET', path: '/cookie', expose: true, auth: AuthKind.ApiKey }, async () => ({ ok: true }));

    const server = new VectorServer(router, {
      development: true,
      openapi: {
        enabled: true,
        path: '/openapi.json',
        auth: {
          securitySchemes: {
            [AuthKind.ApiKey]: {
              type: OpenApiSecuritySchemeType.ApiKey,
              in: 'cookie',
              name: 'session_token',
            },
          },
        },
        docs: {
          enabled: true,
          path: '/docs',
        },
      },
    });

    const { js, html } = await docsBundle(server);

    expect(html).toContain('id="auth-panel"');
    expect(js).toContain('chooseOperationSecurityRequirement');
    expect(js).toContain('AUTH_SELECTION_KEY');
    expect(js).toContain('getSelectedAuthSchemeForOperation');
    expect(js).toContain('setSelectedAuthSchemeForOperation');
    expect(js).toContain('getAuthCookieParams(op)');
    expect(js).toContain('type==="oauth2"||type==="openidconnect"');
    expect(js).toContain('OAuth2 access token…');
    expect(js).toContain('OpenID Connect token…');
    expect(js).toContain('applyAuthCookies(targetOp)');
    expect(js).toContain('clearAuthCookies(targetOp)');
    expect(js).toContain('if(selected===targetOp)');
    expect(js).toContain('credentials:"same-origin"');
    expect(js).toContain('inp.autocomplete="off"');
    expect(js).toContain('inp.spellcheck=false');
    expect(js).toContain('Cookie Parameters');
  });

  it('renders response schemas in docs UI for routes with schema.output', async () => {
    const router = makeRouter().router;
    const outputSchema = z.object({
      id: z.string(),
      email: z.string().email(),
    });

    router.route(
      {
        method: 'POST',
        path: '/users',
        expose: true,
        schema: {
          output: {
            201: outputSchema,
          },
        },
      },
      async () => ({ id: 'u_1', email: 'dev@example.com' })
    );

    const server = new VectorServer(router, {
      development: true,
      openapi: {
        enabled: true,
        path: '/openapi.json',
        docs: {
          enabled: true,
          path: '/docs',
        },
      },
    });

    const { js } = await docsBundle(server);
    expect(js).toContain('Response Schemas');
    expect(js).toContain('renderResponseSchemasSection(op.responses)');
    expect(js).toContain('<details class="mb-4">');
    expect(js).toContain('data-param-tooltip-description');

    const docsSpec = (await requestAsset(server, '/docs/openapi.json').json()) as SpecDocument;
    expect(docsSpec.paths['/users']?.post?.responses['201']).toBeDefined();
  });

  it('publishes zod field descriptions and includes tooltip renderer wiring in docs UI', async () => {
    const router = makeRouter().router;
    const outputSchema = z.object({
      id: z.string().describe('Zod id field'),
      email: z.string().email(),
    });

    router.route(
      {
        method: 'GET',
        path: '/zod-tooltips',
        expose: true,
        schema: {
          output: {
            200: outputSchema,
          },
        },
      },
      async () => ({ id: 'u_1', email: 'dev@example.com' })
    );

    const server = new VectorServer(router, {
      development: true,
      openapi: {
        enabled: true,
        path: '/openapi.json',
        docs: {
          enabled: true,
          path: '/docs',
        },
      },
    });

    const openapiResponse = (server as any).tryHandleOpenAPIRequest(
      new Request('http://localhost/openapi.json')
    ) as Response;
    const spec = (await openapiResponse.json()) as SpecDocument;
    const tooltipPath = spec.paths['/zod-tooltips'];
    expect(tooltipPath).toBeDefined();
    const tooltipResponse = tooltipPath!.get!.responses['200'];
    expect(tooltipResponse).toBeDefined();
    const tooltipJson = tooltipResponse!.content['application/json'];
    expect(tooltipJson).toBeDefined();
    expect(tooltipJson!.schema.properties.id?.description).toBe('Zod id field');

    const { js } = await docsBundle(server);
    expect(js).toContain('data-param-tooltip-description');
    expect(js).toContain('const tooltipDescription=');
  });

  it('filters docs UI to configured docs.exposePaths while keeping openapi.json complete', async () => {
    const router = makeRouter().router;
    router.route({ method: 'GET', path: '/health', expose: true }, async () => ({ ok: true }));
    router.route({ method: 'GET', path: '/users', expose: true }, async () => ({ users: [] }));

    const server = new VectorServer(router, {
      development: true,
      openapi: {
        enabled: true,
        path: '/openapi.json',
        docs: {
          enabled: true,
          path: '/docs',
          exposePaths: ['/health'],
        },
      },
    });

    // The HTML no longer embeds the spec; the filter applies to the docs JSON endpoint.
    const docsSpec = (await requestAsset(server, '/docs/openapi.json').json()) as SpecDocument;
    expect(docsSpec.paths['/health']).toBeDefined();
    expect(docsSpec.paths['/users']).toBeUndefined();

    const spec = (await requestAsset(server, '/openapi.json').json()) as SpecDocument;
    expect(spec.paths['/health']).toBeDefined();
    expect(spec.paths['/users']).toBeDefined();
  });

  it('shows all exposed paths when docs.exposePaths is not provided', async () => {
    const router = makeRouter().router;
    router.route({ method: 'GET', path: '/health', expose: true }, async () => ({ ok: true }));
    router.route({ method: 'GET', path: '/users', expose: true }, async () => ({ users: [] }));

    const server = new VectorServer(router, {
      development: true,
      openapi: {
        enabled: true,
        path: '/openapi.json',
        docs: {
          enabled: true,
          path: '/docs',
        },
      },
    });

    const docsSpec = (await requestAsset(server, '/docs/openapi.json').json()) as SpecDocument;
    expect(docsSpec.paths['/health']).toBeDefined();
    expect(docsSpec.paths['/users']).toBeDefined();
  });

  it('shows all exposed paths when docs.exposePaths is an empty array', async () => {
    const router = makeRouter().router;
    router.route({ method: 'GET', path: '/health', expose: true }, async () => ({ ok: true }));
    router.route({ method: 'GET', path: '/users', expose: true }, async () => ({ users: [] }));

    const server = new VectorServer(router, {
      development: true,
      openapi: {
        enabled: true,
        path: '/openapi.json',
        docs: {
          enabled: true,
          path: '/docs',
          exposePaths: [],
        },
      },
    });

    const docsSpec = (await requestAsset(server, '/docs/openapi.json').json()) as SpecDocument;
    expect(docsSpec.paths['/health']).toBeDefined();
    expect(docsSpec.paths['/users']).toBeDefined();
  });

  it('supports wildcard patterns in docs.exposePaths', async () => {
    const router = makeRouter().router;
    router.route({ method: 'GET', path: '/users', expose: true }, async () => ({ users: [] }));
    router.route({ method: 'GET', path: '/users/:id', expose: true }, async () => ({ id: '1' }));
    router.route({ method: 'GET', path: '/health', expose: true }, async () => ({ ok: true }));

    const server = new VectorServer(router, {
      development: true,
      openapi: {
        enabled: true,
        path: '/openapi.json',
        docs: {
          enabled: true,
          path: '/docs',
          exposePaths: ['/users*'],
        },
      },
    });

    const docsSpec = (await requestAsset(server, '/docs/openapi.json').json()) as SpecDocument;
    expect(docsSpec.paths['/users']).toBeDefined();
    expect(docsSpec.paths['/users/{id}']).toBeDefined();
    expect(docsSpec.paths['/health']).toBeUndefined();
  });

  it('serves gzip docs HTML when client accepts gzip', async () => {
    const router = makeRouter().router;
    router.route({ method: 'GET', path: '/health', expose: true }, async () => ({ ok: true }));

    const server = new VectorServer(router, {
      development: true,
      openapi: {
        enabled: true,
        path: '/openapi.json',
        docs: {
          enabled: true,
          path: '/docs',
        },
      },
    });

    const docsResponse = (server as any).tryHandleOpenAPIRequest(
      new Request('http://localhost/docs', { headers: { 'accept-encoding': 'gzip, br' } })
    ) as Response;

    expect(docsResponse).toBeInstanceOf(Response);
    expect(docsResponse.status).toBe(200);
    expect(docsResponse.headers.get('content-encoding')).toBe('gzip');
    expect(docsResponse.headers.get('content-type')).toContain('text/html');
    expect(docsResponse.headers.get('vary')).toBe('accept-encoding');
  });

  it('returns 304 for docs HTML when etag matches', async () => {
    const router = makeRouter().router;
    router.route({ method: 'GET', path: '/health', expose: true }, async () => ({ ok: true }));

    const server = new VectorServer(router, {
      development: true,
      openapi: {
        enabled: true,
        path: '/openapi.json',
        docs: {
          enabled: true,
          path: '/docs',
        },
      },
    });

    const firstResponse = (server as any).tryHandleOpenAPIRequest(new Request('http://localhost/docs')) as Response;
    const etag = firstResponse.headers.get('etag');
    expect(etag).toBeTruthy();

    const secondResponse = (server as any).tryHandleOpenAPIRequest(
      new Request('http://localhost/docs', { headers: { 'if-none-match': etag! } })
    ) as Response;

    expect(secondResponse.status).toBe(304);
    expect(secondResponse.headers.get('etag')).toBe(etag);
    expect(secondResponse.headers.get('cache-control')).toBe('public, max-age=0, must-revalidate');
  });

  it('serves hashed docs JS and precompiled CSS assets for docs UI', async () => {
    const router = makeRouter().router;
    router.route({ method: 'GET', path: '/health', expose: true }, async () => ({ ok: true }));

    const server = new VectorServer(router, {
      development: true,
      openapi: {
        enabled: true,
        path: '/openapi.json',
        docs: {
          enabled: true,
          path: '/docs',
        },
      },
    });

    const html = await requestDocs(server)!.text();
    expect(html).not.toContain('tailwindcdn.js');

    const scriptResponse = requestAsset(server, parseVersionedAssetUrl(html, 'docs.js'));
    expect(scriptResponse.status).toBe(200);
    expect(scriptResponse.headers.get('content-type')).toContain('application/javascript');
    expect(scriptResponse.headers.get('cache-control')).toBe('public, max-age=31536000, immutable');
    expect(scriptResponse.headers.get('content-security-policy')).toContain("script-src 'self'");
    expect(scriptResponse.headers.get('x-content-type-options')).toBe('nosniff');

    const script = await scriptResponse.text();
    expect(script).toContain('vector-docs-auth-v1');
    expect(script).toContain('sessionStorage');
    expect(script).toContain('Remember on this device');
    // Credentials default to sessionStorage; only the opt-in flag lives in localStorage.
    expect(script).toContain('localStorage.removeItem(key)');
    expect(script).toContain('vector-docs-remember-v1');
    // Classic browser script: zero import/export statements, parses cleanly, no inline style="" attributes.
    expect(/(?:^|[;\n])\s*import\b/.test(script)).toBe(false);
    expect(/(?:^|[;\n])\s*export\b/.test(script)).toBe(false);
    expect(() => new Function(script)).not.toThrow();
    expect(script).not.toContain('style="');

    const cssResponse = requestAsset(server, parseVersionedAssetUrl(html, 'docs.css'));
    expect(cssResponse.status).toBe(200);
    expect(cssResponse.headers.get('content-type')).toContain('text/css');
    expect(cssResponse.headers.get('cache-control')).toBe('public, max-age=31536000, immutable');

    const css = await cssResponse.text();
    expect(css.length).toBeGreaterThan(1_000);
    expect(css).not.toContain('@import');
    expect(css).not.toContain('@theme');
    expect(css).toContain('.param-depth-0');
    expect(css).toContain('.param-depth-10');

    // Unversioned fallback paths answer with must-revalidate, not immutable (OAPI-10).
    const unversionedJs = requestAsset(server, '/_vector/openapi/docs.js');
    expect(unversionedJs.status).toBe(200);
    expect(unversionedJs.headers.get('cache-control')).toBe('public, max-age=0, must-revalidate');
  });

  it('answers 404 with no-store for missing docs assets', async () => {
    const router = makeRouter().router;
    router.route({ method: 'GET', path: '/health', expose: true }, async () => ({ ok: true }));

    const server = new VectorServer(router, {
      development: true,
      openapi: {
        enabled: true,
        path: '/openapi.json',
        docs: {
          enabled: true,
          path: '/docs',
        },
      },
    });

    const html = await requestDocs(server)!.text();
    const base = parseVersionedAssetUrl(html, 'docs.js').replace(/\/docs\.js$/, '');

    const missing = (server as any).tryHandleOpenAPIRequest(
      new Request(`http://localhost${base}/missing.js`)
    ) as Response;
    expect(missing).toBeInstanceOf(Response);
    expect(missing.status).toBe(404);
    expect(missing.headers.get('cache-control')).toBe('no-store');
    expect(missing.headers.get('x-content-type-options')).toBe('nosniff');
    expect(missing.headers.get('referrer-policy')).toBe('no-referrer');

    const missingLegacy = (server as any).tryHandleOpenAPIRequest(
      new Request('http://localhost/_vector/openapi/does-not-exist.svg')
    ) as Response;
    expect(missingLegacy).toBeNull();
  });

  it('serves local logo assets for docs UI', async () => {
    const router = makeRouter().router;
    router.route({ method: 'GET', path: '/health', expose: true }, async () => ({ ok: true }));

    const server = new VectorServer(router, {
      development: true,
      openapi: {
        enabled: true,
        path: '/openapi.json',
        docs: {
          enabled: true,
          path: '/docs',
        },
      },
    });

    const html = await requestDocs(server)!.text();
    const darkLogoResponse = requestAsset(server, parseVersionedAssetUrl(html, 'logo_dark.svg'));
    const whiteLogoResponse = requestAsset(server, parseVersionedAssetUrl(html, 'logo_white.svg'));

    expect(darkLogoResponse).toBeInstanceOf(Response);
    expect(darkLogoResponse.status).toBe(200);
    expect(darkLogoResponse.headers.get('content-type')).toContain('image/svg+xml');
    expect(darkLogoResponse.headers.get('cache-control')).toBe('public, max-age=31536000, immutable');

    expect(whiteLogoResponse).toBeInstanceOf(Response);
    expect(whiteLogoResponse.status).toBe(200);
    expect(whiteLogoResponse.headers.get('content-type')).toContain('image/svg+xml');
    expect(whiteLogoResponse.headers.get('cache-control')).toBe('public, max-age=31536000, immutable');

    const darkLogoSvg = await darkLogoResponse.text();
    const whiteLogoSvg = await whiteLogoResponse.text();
    expect(darkLogoSvg).toContain('fill="#111"');
    expect(whiteLogoSvg).toContain('fill="#fff"');
  });

  it('serves favicon assets and manifest for docs UI', async () => {
    const router = makeRouter().router;
    router.route({ method: 'GET', path: '/health', expose: true }, async () => ({ ok: true }));

    const server = new VectorServer(router, {
      development: true,
      openapi: {
        enabled: true,
        path: '/openapi.json',
        docs: {
          enabled: true,
          path: '/docs',
        },
      },
    });

    const html = await requestDocs(server)!.text();
    const base = parseVersionedAssetUrl(html, 'docs.js').replace(/\/docs\.js$/, '');
    const appleIconResponse = requestAsset(server, `${base}/favicon/apple-touch-icon.png`);
    const faviconIcoResponse = requestAsset(server, `${base}/favicon/favicon.ico`);
    const manifestResponse = requestAsset(server, `${base}/favicon/site.webmanifest`);

    expect(appleIconResponse).toBeInstanceOf(Response);
    expect(appleIconResponse.status).toBe(200);
    expect(appleIconResponse.headers.get('content-type')).toContain('image/png');
    expect(appleIconResponse.headers.get('cache-control')).toBe('public, max-age=31536000, immutable');

    expect(faviconIcoResponse).toBeInstanceOf(Response);
    expect(faviconIcoResponse.status).toBe(200);
    expect(faviconIcoResponse.headers.get('content-type')).toContain('image/x-icon');
    expect(faviconIcoResponse.headers.get('cache-control')).toBe('public, max-age=31536000, immutable');

    expect(manifestResponse).toBeInstanceOf(Response);
    expect(manifestResponse.status).toBe(200);
    expect(manifestResponse.headers.get('content-type')).toContain('application/manifest+json');
    expect(manifestResponse.headers.get('cache-control')).toBe('public, max-age=31536000, immutable');

    const manifest = await manifestResponse.text();
    expect(manifest).toContain(`${base}/favicon/android-chrome-192x192.png`);
    expect(manifest).toContain(`${base}/favicon/android-chrome-512x512.png`);
    expect(manifest).not.toContain('__ASSET_HASH__');
  });
});
