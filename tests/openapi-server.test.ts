import { describe, expect, it } from 'bun:test';
import { z } from 'zod';
import { AuthManager } from '../src/auth/protected';
import { CacheManager } from '../src/cache/manager';
import { VectorRouter } from '../src/core/router';
import { VectorServer } from '../src/core/server';
import { MiddlewareManager } from '../src/middleware/manager';
import { AuthKind, OpenApiSecuritySchemeType } from '../src/types';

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

function makeRouter() {
  const middleware = new MiddlewareManager();
  const auth = new AuthManager();
  const cache = new CacheManager();
  return new VectorRouter(middleware, auth, cache);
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
  it('serves /openapi.json in development by default and keeps /docs disabled', async () => {
    const router = makeRouter();
    router.route({ method: 'GET', path: '/health', expose: true }, async () => ({ ok: true }));

    const server = new VectorServer(router, {
      development: true,
    });

    const openapiResponse = (server as any).tryHandleOpenAPIRequest(
      new Request('http://localhost/openapi.json')
    ) as Response;

    expect(openapiResponse).toBeInstanceOf(Response);
    expect(openapiResponse.status).toBe(200);

    const spec = (await openapiResponse.json()) as SpecDocument;
    expect(spec.paths['/health']).toBeDefined();

    const docsResponse = (server as any).tryHandleOpenAPIRequest(new Request('http://localhost/docs'));
    expect(docsResponse).toBeNull();
  });

  it('publishes security metadata in /openapi.json for auth-enabled routes', async () => {
    const router = makeRouter();
    router.setRouteBooleanDefaults({ auth: AuthKind.ApiKey });
    router.route({ method: 'GET', path: '/secure', expose: true, auth: AuthKind.HttpBearer }, async () => ({
      ok: true,
    }));
    router.route({ method: 'GET', path: '/secure-true', expose: true, auth: true }, async () => ({ ok: true }));
    router.route({ method: 'GET', path: '/secure-default', expose: true }, async () => ({ ok: true }));

    const server = new VectorServer(router, {
      development: true,
      openapi: {
        enabled: true,
        path: '/openapi.json',
        auth: {
          securitySchemeNames: {
            [AuthKind.HttpBearer]: 'jwtAuth',
          },
          securitySchemes: {
            [AuthKind.HttpBearer]: {
              type: OpenApiSecuritySchemeType.Http,
              scheme: 'bearer',
              bearerFormat: 'AccessToken',
            },
          },
        },
      },
    });

    const openapiResponse = (server as any).tryHandleOpenAPIRequest(
      new Request('http://localhost/openapi.json')
    ) as Response;
    expect(openapiResponse.status).toBe(200);

    const spec = (await openapiResponse.json()) as SpecDocument;
    expect(spec.paths['/secure']).toBeDefined();
    expect(spec.paths['/secure-true']).toBeDefined();
    expect(spec.paths['/secure-default']).toBeDefined();
    expect(spec.paths['/secure']!.get!.security).toEqual([{ jwtAuth: [] }]);
    expect(spec.paths['/secure-true']!.get!.security).toEqual([{ apiKeyAuth: [] }]);
    expect(spec.paths['/secure-default']!.get!.security).toEqual([{ apiKeyAuth: [] }]);
    expect(spec.components.securitySchemes.jwtAuth).toEqual(
      expect.objectContaining({
        type: OpenApiSecuritySchemeType.Http,
        scheme: 'bearer',
        bearerFormat: 'AccessToken',
      })
    );
  });

  it('suppresses openapi conversion warnings when not in debug logging mode', async () => {
    const previousNodeEnv = process.env.NODE_ENV;
    const previousLogLevel = process.env.LOG_LEVEL;
    process.env.NODE_ENV = 'development';
    delete process.env.LOG_LEVEL;

    const originalWarn = console.warn;
    const warnCalls: string[] = [];
    console.warn = (...args: any[]) => {
      warnCalls.push(args.map((arg) => String(arg)).join(' '));
    };

    try {
      const router = makeRouter();
      const throwingOutputSchema = {
        '~standard': {
          version: 1 as const,
          vendor: 'test',
          validate: async (value: unknown) => ({ value }),
          jsonSchema: {
            input: () => ({ type: 'object' }),
            output: () => {
              throw new Error('not supported');
            },
          },
        },
      };

      router.route(
        {
          method: 'GET',
          path: '/warn',
          expose: true,
          schema: {
            output: {
              200: throwingOutputSchema as any,
            },
          },
        },
        async () => ({ ok: true })
      );

      const server = new VectorServer(router, {
        development: true,
        openapi: {
          enabled: true,
          path: '/openapi.json',
        },
      });

      const response = (server as any).tryHandleOpenAPIRequest(new Request('http://localhost/openapi.json'));
      expect(response).toBeInstanceOf(Response);
      expect(warnCalls.length).toBe(0);
    } finally {
      console.warn = originalWarn;
      if (previousNodeEnv === undefined) {
        delete process.env.NODE_ENV;
      } else {
        process.env.NODE_ENV = previousNodeEnv;
      }
      if (previousLogLevel === undefined) {
        delete process.env.LOG_LEVEL;
      } else {
        process.env.LOG_LEVEL = previousLogLevel;
      }
    }
  });

  it('logs openapi conversion warnings in development when LOG_LEVEL=DEBUG', async () => {
    const previousNodeEnv = process.env.NODE_ENV;
    const previousLogLevel = process.env.LOG_LEVEL;
    const previousVectorLogLevel = process.env.VECTOR_LOG_LEVEL;
    process.env.NODE_ENV = 'development';
    process.env.LOG_LEVEL = 'DEBUG';
    process.env.VECTOR_LOG_LEVEL = 'debug';

    const originalWarn = console.warn;
    const warnCalls: string[] = [];
    console.warn = (...args: any[]) => {
      warnCalls.push(args.map((arg) => String(arg)).join(' '));
    };

    try {
      const router = makeRouter();
      const throwingOutputSchema = {
        '~standard': {
          version: 1 as const,
          vendor: 'test',
          validate: async (value: unknown) => ({ value }),
          jsonSchema: {
            input: () => ({ type: 'object' }),
            output: () => {
              throw new Error('not supported');
            },
          },
        },
      };

      router.route(
        {
          method: 'GET',
          path: '/warn-debug',
          expose: true,
          schema: {
            output: {
              200: throwingOutputSchema as any,
            },
          },
        },
        async () => ({ ok: true })
      );

      const server = new VectorServer(router, {
        development: true,
        openapi: {
          enabled: true,
          path: '/openapi.json',
        },
      });

      const response = (server as any).tryHandleOpenAPIRequest(new Request('http://localhost/openapi.json'));
      expect(response).toBeInstanceOf(Response);
      expect(warnCalls.some((msg) => msg.includes('Failed output schema conversion for /warn-debug (200)'))).toBe(true);
    } finally {
      console.warn = originalWarn;
      if (previousNodeEnv === undefined) {
        delete process.env.NODE_ENV;
      } else {
        process.env.NODE_ENV = previousNodeEnv;
      }
      if (previousLogLevel === undefined) {
        delete process.env.LOG_LEVEL;
      } else {
        process.env.LOG_LEVEL = previousLogLevel;
      }
      if (previousVectorLogLevel === undefined) {
        delete process.env.VECTOR_LOG_LEVEL;
      } else {
        process.env.VECTOR_LOG_LEVEL = previousVectorLogLevel;
      }
    }
  });

  it('disables /openapi.json by default in production', () => {
    const router = makeRouter();
    router.route({ method: 'GET', path: '/health', expose: true }, async () => ({ ok: true }));

    const server = new VectorServer(router, {
      development: false,
    });

    const response = (server as any).tryHandleOpenAPIRequest(new Request('http://localhost/openapi.json'));

    expect(response).toBeNull();
  });

  it('throws at startup for an unknown openapi target', () => {
    const router = makeRouter();

    expect(
      () =>
        new VectorServer(router, {
          development: true,
          openapi: { enabled: true, target: 'openapi-3.2' as any },
        })
    ).toThrow(/Invalid openapi\.target "openapi-3.2"/);

    expect(
      () =>
        new VectorServer(router, {
          development: true,
          openapi: { enabled: true, target: 'draft-2020-12' },
        })
    ).not.toThrow();
  });

  it('serves custom docs UI HTML when docs are enabled', async () => {
    const router = makeRouter();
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
    const router = makeRouter();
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
    expect(js).toContain('applyAuthCookies(selected)');
    expect(js).toContain('clearAuthCookies(selected)');
    expect(js).toContain('credentials:"same-origin"');
  });

  it('renders response schemas in docs UI for routes with schema.output', async () => {
    const router = makeRouter();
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
    const router = makeRouter();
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
    const router = makeRouter();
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
    const router = makeRouter();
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
    const router = makeRouter();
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
    const router = makeRouter();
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
    const router = makeRouter();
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
    const router = makeRouter();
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
    const router = makeRouter();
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

    const cssResponse = requestAsset(server, parseVersionedAssetUrl(html, 'docs.css'));
    expect(cssResponse.status).toBe(200);
    expect(cssResponse.headers.get('content-type')).toContain('text/css');
    expect(cssResponse.headers.get('cache-control')).toBe('public, max-age=31536000, immutable');

    const css = await cssResponse.text();
    expect(css.length).toBeGreaterThan(1_000);
    expect(css).not.toContain('@import');
    expect(css).not.toContain('@theme');

    // Unversioned fallback paths answer with must-revalidate, not immutable (OAPI-10).
    const unversionedJs = requestAsset(server, '/_vector/openapi/docs.js');
    expect(unversionedJs.status).toBe(200);
    expect(unversionedJs.headers.get('cache-control')).toBe('public, max-age=0, must-revalidate');
  });

  it('answers 404 with no-store for missing docs assets', async () => {
    const router = makeRouter();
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
    const router = makeRouter();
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
    const router = makeRouter();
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

  it('keeps user /docs route in OpenAPI spec when docs UI is disabled', async () => {
    const router = makeRouter();
    router.route({ method: 'GET', path: '/docs', expose: true }, async () => ({ ok: true }));

    const server = new VectorServer(router, {
      development: true,
      openapi: {
        enabled: true,
        path: '/openapi.json',
        docs: {
          enabled: false,
          path: '/docs',
        },
      },
    });

    const openapiResponse = (server as any).tryHandleOpenAPIRequest(
      new Request('http://localhost/openapi.json')
    ) as Response;

    const spec = (await openapiResponse.json()) as SpecDocument;
    expect(spec.paths['/docs']).toBeDefined();

    const docsResponse = (server as any).tryHandleOpenAPIRequest(new Request('http://localhost/docs'));
    expect(docsResponse).toBeNull();
  });

  it('rejects user route conflicts with reserved openapi path', () => {
    const router = makeRouter();
    router.route({ method: 'GET', path: '/openapi.json', expose: true }, async () => ({ ok: true }));

    const server = new VectorServer(router, {
      development: true,
      openapi: {
        enabled: true,
        path: '/openapi.json',
        docs: {
          enabled: false,
          path: '/docs',
        },
      },
    });

    expect(() => (server as any).validateReservedOpenAPIPaths()).toThrow(/reserved path conflict/i);
  });

  it('rejects user route conflicts with reserved docs path when docs are enabled', () => {
    const router = makeRouter();
    router.route({ method: 'GET', path: '/docs', expose: true }, async () => ({ ok: true }));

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

    expect(() => (server as any).validateReservedOpenAPIPaths()).toThrow(/reserved path conflict/i);
  });

  it('does not reject /docs route when docs UI is disabled', () => {
    const router = makeRouter();
    router.route({ method: 'GET', path: '/docs', expose: true }, async () => ({ ok: true }));

    const server = new VectorServer(router, {
      development: true,
      openapi: {
        enabled: true,
        path: '/openapi.json',
        docs: {
          enabled: false,
          path: '/docs',
        },
      },
    });

    expect(() => (server as any).validateReservedOpenAPIPaths()).not.toThrow();
  });

  it('rejects user route conflicts with reserved docs asset path when docs are enabled', () => {
    const router = makeRouter();
    router.route({ method: 'GET', path: '/_vector/openapi/docs.js', expose: true }, async () => ({ ok: true }));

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

    expect(() => (server as any).validateReservedOpenAPIPaths()).toThrow(/reserved path conflict/i);
  });

  it('rejects user route conflicts with reserved logo asset paths when docs are enabled', () => {
    const router = makeRouter();
    router.route({ method: 'GET', path: '/_vector/openapi/logo_dark.svg', expose: true }, async () => ({ ok: true }));
    router.route({ method: 'GET', path: '/_vector/openapi/logo_white.svg', expose: true }, async () => ({ ok: true }));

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

    expect(() => (server as any).validateReservedOpenAPIPaths()).toThrow(/reserved path conflict/i);
  });

  it('rejects user route conflicts with reserved favicon asset paths when docs are enabled', () => {
    const router = makeRouter();
    router.route({ method: 'GET', path: '/_vector/openapi/favicon/site.webmanifest', expose: true }, async () => ({
      ok: true,
    }));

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

    expect(() => (server as any).validateReservedOpenAPIPaths()).toThrow(/reserved path conflict/i);
  });

  it('rejects static route conflicts with reserved openapi path', () => {
    const router = makeRouter();
    router.addStaticRoute('/openapi.json', new Response('shadow'));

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

    expect(() => (server as any).validateReservedOpenAPIPaths()).toThrow(/reserved path conflict/i);
  });

  it('rejects static route conflicts with reserved docs path when docs are enabled', () => {
    const router = makeRouter();
    router.addStaticRoute('/docs', new Response('shadow'));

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

    expect(() => (server as any).validateReservedOpenAPIPaths()).toThrow(/reserved path conflict/i);
  });

  it('rejects static route conflicts with reserved docs asset path when docs are enabled', () => {
    const router = makeRouter();
    router.addStaticRoute('/_vector/openapi/docs.js', new Response('shadow'));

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

    expect(() => (server as any).validateReservedOpenAPIPaths()).toThrow(/reserved path conflict/i);
  });

  it('rejects static route conflicts with reserved logo asset paths when docs are enabled', () => {
    const router = makeRouter();
    router.addStaticRoute('/_vector/openapi/logo_dark.svg', new Response('shadow'));
    router.addStaticRoute('/_vector/openapi/logo_white.svg', new Response('shadow'));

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

    expect(() => (server as any).validateReservedOpenAPIPaths()).toThrow(/reserved path conflict/i);
  });

  it('rejects static route conflicts with reserved favicon asset paths when docs are enabled', () => {
    const router = makeRouter();
    router.addStaticRoute('/_vector/openapi/favicon/site.webmanifest', new Response('shadow'));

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

    expect(() => (server as any).validateReservedOpenAPIPaths()).toThrow(/reserved path conflict/i);
  });

  it('is disabled by default when development is undefined and NODE_ENV unset', () => {
    const previousNodeEnv = process.env.NODE_ENV;
    delete process.env.NODE_ENV;

    try {
      const router = makeRouter();
      router.route({ method: 'GET', path: '/health', expose: true }, async () => ({ ok: true }));

      const server = new VectorServer(router, {});

      expect((server as any).openapiConfig.enabled).toBe(false);
      expect((server as any).tryHandleOpenAPIRequest(new Request('http://localhost/openapi.json'))).toBeNull();
    } finally {
      if (previousNodeEnv === undefined) {
        delete process.env.NODE_ENV;
      } else {
        process.env.NODE_ENV = previousNodeEnv;
      }
    }
  });

  it('returns 404 for GET /openapi.json over HTTP when unconfigured and NODE_ENV is unset', async () => {
    const previousNodeEnv = process.env.NODE_ENV;
    delete process.env.NODE_ENV;

    const router = makeRouter();
    router.route({ method: 'GET', path: '/health', expose: true }, async () => ({ ok: true }));
    const server = new VectorServer(router, { port: 0, hostname: '127.0.0.1' });

    let bunServer: Awaited<ReturnType<VectorServer['start']>> | undefined;
    try {
      bunServer = await server.start();
      const openapiRes = await fetch(`http://127.0.0.1:${bunServer.port}/openapi.json`);
      expect(openapiRes.status).toBe(404);
      expect((await fetch(`http://127.0.0.1:${bunServer.port}/health`)).status).toBe(200);
    } finally {
      bunServer?.stop();
      if (previousNodeEnv === undefined) {
        delete process.env.NODE_ENV;
      } else {
        process.env.NODE_ENV = previousNodeEnv;
      }
    }
  });

  it('warns when enabled outside development and stays silent with development: true', () => {
    const router = makeRouter();
    router.route({ method: 'GET', path: '/health', expose: true }, async () => ({ ok: true }));

    const previousVectorLogLevel = process.env.VECTOR_LOG_LEVEL;
    process.env.VECTOR_LOG_LEVEL = 'warn';
    const originalWarn = console.warn;
    const warnCalls: string[] = [];
    console.warn = (...args: any[]) => {
      warnCalls.push(args.map((arg) => String(arg)).join(' '));
    };

    try {
      const forced = new VectorServer(router, { openapi: true });
      expect((forced as any).openapiConfig.enabled).toBe(true);
      expect(warnCalls).toEqual(['[vector] OpenAPI is enabled outside development; /openapi.json is public']);

      new VectorServer(router, { openapi: { enabled: true } });
      expect(warnCalls.length).toBe(2);

      new VectorServer(router, { development: true, openapi: { enabled: true } });
      new VectorServer(router, { development: true });
      expect(warnCalls.length).toBe(2);
    } finally {
      console.warn = originalWarn;
      if (previousVectorLogLevel === undefined) {
        delete process.env.VECTOR_LOG_LEVEL;
      } else {
        process.env.VECTOR_LOG_LEVEL = previousVectorLogLevel;
      }
    }
  });

  it('serves openapi: false routes at runtime while omitting them from spec and docs HTML', async () => {
    const router = makeRouter();
    router.route({ method: 'GET', path: '/secret-internal', expose: true, openapi: false }, async () => ({ ok: true }));
    router.route({ method: 'GET', path: '/public', expose: true }, async () => ({ ok: true }));

    const server = new VectorServer(router, {
      port: 0,
      hostname: '127.0.0.1',
      development: true,
      openapi: {
        enabled: true,
        path: '/openapi.json',
        docs: { enabled: true, path: '/docs' },
      },
    });

    let bunServer: Awaited<ReturnType<VectorServer['start']>> | undefined;
    try {
      bunServer = await server.start();
      const base = `http://127.0.0.1:${bunServer.port}`;

      const runtimeRes = await fetch(`${base}/secret-internal`);
      expect(runtimeRes.status).toBe(200);

      const spec = (await (await fetch(`${base}/openapi.json`)).json()) as SpecDocument;
      expect(spec.paths['/secret-internal']).toBeUndefined();
      expect(spec.paths['/public']).toBeDefined();

      const docsSpec = (await (await fetch(`${base}/docs/openapi.json`)).json()) as SpecDocument;
      expect(docsSpec.paths['/secret-internal']).toBeUndefined();
      expect(docsSpec.paths['/public']).toBeDefined();
    } finally {
      bunServer?.stop();
    }
  });

  it('invalidates cached spec and docs HTML when routes are added after start', async () => {
    const router = makeRouter();
    router.route({ method: 'GET', path: '/health', expose: true }, async () => ({ ok: true }));

    const server = new VectorServer(router, {
      port: 0,
      hostname: '127.0.0.1',
      development: true,
      openapi: {
        enabled: true,
        path: '/openapi.json',
        docs: { enabled: true, path: '/docs' },
      },
    });

    let bunServer: Awaited<ReturnType<VectorServer['start']>> | undefined;
    try {
      bunServer = await server.start();
      const base = `http://127.0.0.1:${bunServer.port}`;

      const firstSpec = (await (await fetch(`${base}/openapi.json`)).json()) as SpecDocument;
      expect(firstSpec.paths['/late-route']).toBeUndefined();
      const firstDocs = (await (await fetch(`${base}/docs/openapi.json`)).json()) as SpecDocument;
      expect(firstDocs.paths['/late-route']).toBeUndefined();

      router.route({ method: 'GET', path: '/late-route', expose: true }, async () => ({ late: true }));

      const secondSpec = (await (await fetch(`${base}/openapi.json`)).json()) as SpecDocument;
      expect(secondSpec.paths['/late-route']).toBeDefined();
      const secondDocs = (await (await fetch(`${base}/docs/openapi.json`)).json()) as SpecDocument;
      expect(secondDocs.paths['/late-route']).toBeDefined();
    } finally {
      bunServer?.stop();
    }
  });

  it('serves /openapi.json with an etag and answers 304 on If-None-Match', async () => {
    const router = makeRouter();
    router.route({ method: 'GET', path: '/health', expose: true }, async () => ({ ok: true }));

    const server = new VectorServer(router, {
      port: 0,
      hostname: '127.0.0.1',
      development: true,
      openapi: {
        enabled: true,
        path: '/openapi.json',
      },
    });

    let bunServer: Awaited<ReturnType<VectorServer['start']>> | undefined;
    try {
      bunServer = await server.start();
      const base = `http://127.0.0.1:${bunServer.port}`;

      const firstRes = await fetch(`${base}/openapi.json`);
      const etag = firstRes.headers.get('etag');
      expect(etag).toBeTruthy();
      expect(firstRes.headers.get('content-type')).toBe('application/json; charset=utf-8');
      expect(firstRes.headers.get('cache-control')).toBe('public, max-age=0, must-revalidate');

      const secondRes = await fetch(`${base}/openapi.json`, { headers: { 'if-none-match': etag! } });
      expect(secondRes.status).toBe(304);
      expect(secondRes.headers.get('etag')).toBe(etag);
      expect(await secondRes.text()).toBe('');
    } finally {
      bunServer?.stop();
    }
  });

  it('answers HEAD for /openapi.json and /docs with GET headers and empty body', async () => {
    const router = makeRouter();
    router.route({ method: 'GET', path: '/health', expose: true }, async () => ({ ok: true }));

    const server = new VectorServer(router, {
      port: 0,
      hostname: '127.0.0.1',
      development: true,
      openapi: {
        enabled: true,
        path: '/openapi.json',
        docs: { enabled: true, path: '/docs' },
      },
    });

    let bunServer: Awaited<ReturnType<VectorServer['start']>> | undefined;
    try {
      bunServer = await server.start();
      const base = `http://127.0.0.1:${bunServer.port}`;

      const getSpec = await fetch(`${base}/openapi.json`);
      const headSpec = await fetch(`${base}/openapi.json`, { method: 'HEAD' });
      expect(headSpec.status).toBe(200);
      expect(headSpec.headers.get('content-type')).toBe(getSpec.headers.get('content-type'));
      expect(headSpec.headers.get('etag')).toBe(getSpec.headers.get('etag'));
      expect(await headSpec.text()).toBe('');

      const getDocs = await fetch(`${base}/docs`);
      const headDocs = await fetch(`${base}/docs`, { method: 'HEAD' });
      expect(headDocs.status).toBe(200);
      expect(headDocs.headers.get('content-type')).toBe(getDocs.headers.get('content-type'));
      expect(headDocs.headers.get('etag')).toBe(getDocs.headers.get('etag'));
      expect(await headDocs.text()).toBe('');
    } finally {
      bunServer?.stop();
    }
  });

  it('logs reserved path conflicts for routes added after start while built-ins keep answering', async () => {
    const router = makeRouter();
    router.route({ method: 'GET', path: '/health', expose: true }, async () => ({ ok: true }));

    const server = new VectorServer(router, {
      port: 0,
      hostname: '127.0.0.1',
      development: true,
      openapi: {
        enabled: true,
        path: '/openapi.json',
        docs: { enabled: true, path: '/docs' },
      },
    });

    const originalError = console.error;
    const previousVectorLogLevel = process.env.VECTOR_LOG_LEVEL;
    // Explicit level mirrors tests/logger.test.ts: an unset VECTOR_LOG_LEVEL combined with
    // bun test's console interception swallows the sink call.
    process.env.VECTOR_LOG_LEVEL = 'error';
    const errorCalls: string[] = [];
    console.error = (...args: any[]) => {
      errorCalls.push(args.map((arg) => String(arg)).join(' '));
    };

    let bunServer: Awaited<ReturnType<VectorServer['start']>> | undefined;
    try {
      bunServer = await server.start();
      const base = `http://127.0.0.1:${bunServer.port}`;

      router.route({ method: 'GET', path: '/openapi.json', expose: true }, async () => ({ hijacked: true }));

      expect(errorCalls.some((message) => /reserved path conflict/i.test(message))).toBe(true);

      const specRes = await fetch(`${base}/openapi.json`);
      expect(specRes.status).toBe(200);
      const spec = (await specRes.json()) as SpecDocument;
      expect(spec.openapi).toBeDefined();
      expect(spec.paths['/openapi.json']).toBeUndefined();
    } finally {
      console.error = originalError;
      if (previousVectorLogLevel === undefined) {
        delete process.env.VECTOR_LOG_LEVEL;
      } else {
        process.env.VECTOR_LOG_LEVEL = previousVectorLogLevel;
      }
      bunServer?.stop();
    }
  });
  it('never emits inline <script> tags even when the spec contains script markup (OAPI-09)', async () => {
    const router = makeRouter();
    router.route({ method: 'GET', path: '/health', expose: true }, async () => ({ ok: true }));

    const server = new VectorServer(router, {
      development: true,
      openapi: {
        enabled: true,
        path: '/openapi.json',
        info: { title: '<script>alert(1)</script> and <!--<script> weird' },
        docs: { enabled: true, path: '/docs' },
      },
    });

    const html = await requestDocs(server)!.text();
    expect((html.match(/<script/g) || []).length).toBe(1);
    expect((html.match(/<\/script/g) || []).length).toBe(1);
    // Hostile title text is escaped, not interpreted.
    expect(html).toContain('&lt;script&gt;alert(1)&lt;/script&gt;');
    expect(html).not.toContain('<script>alert(1)</script>');

    // The docs JSON endpoint returns the raw (JSON-escaped) spec.
    const docsSpec = (await requestAsset(server, '/docs/openapi.json').json()) as SpecDocument;
    expect(docsSpec.info?.title).toBe('<script>alert(1)</script> and <!--<script> weird');
  });

  it('keeps docs HTML size independent of route count (OAPI-09/OAPI-11)', async () => {
    const smallRouter = makeRouter();
    smallRouter.route({ method: 'GET', path: '/health', expose: true }, async () => ({ ok: true }));
    const smallServer = new VectorServer(smallRouter, {
      development: true,
      openapi: { enabled: true, path: '/openapi.json', docs: { enabled: true, path: '/docs' } },
    });

    const bigRouter = makeRouter();
    for (let i = 0; i < 200; i += 1) {
      bigRouter.route({ method: 'GET', path: `/route-${String(i)}`, expose: true }, async () => ({ ok: true }));
    }
    const bigServer = new VectorServer(bigRouter, {
      development: true,
      openapi: { enabled: true, path: '/openapi.json', docs: { enabled: true, path: '/docs' } },
    });

    const smallHtml = await requestDocs(smallServer)!.text();
    const bigHtml = await requestDocs(bigServer)!.text();
    expect(bigHtml).toBe(smallHtml);
  });

  it('renders the <title> from the spec info.title (OAPI-11)', async () => {
    const router = makeRouter();
    router.route({ method: 'GET', path: '/health', expose: true }, async () => ({ ok: true }));

    const server = new VectorServer(router, {
      development: true,
      openapi: {
        enabled: true,
        path: '/openapi.json',
        info: { title: 'My Custom API' },
        docs: { enabled: true, path: '/docs' },
      },
    });

    const html = await requestDocs(server)!.text();
    expect(html).toContain('<title>My Custom API</title>');
    expect(html).not.toContain('Vector API Documentation');
  });

  it('serves the docs spec endpoint with etag and security headers', async () => {
    const router = makeRouter();
    router.route({ method: 'GET', path: '/health', expose: true }, async () => ({ ok: true }));

    const server = new VectorServer(router, {
      development: true,
      openapi: { enabled: true, path: '/openapi.json', docs: { enabled: true, path: '/docs' } },
    });

    const first = requestAsset(server, '/docs/openapi.json');
    const etag = first.headers.get('etag');
    expect(etag).toBeTruthy();
    expect(first.headers.get('cache-control')).toBe('public, max-age=0, must-revalidate');
    expect(first.headers.get('x-content-type-options')).toBe('nosniff');
    expect(first.headers.get('referrer-policy')).toBe('no-referrer');

    const second = (server as any).tryHandleOpenAPIRequest(
      new Request('http://localhost/docs/openapi.json', { headers: { 'if-none-match': etag! } })
    ) as Response;
    expect(second.status).toBe(304);
    expect(second.headers.get('etag')).toBe(etag);
  });
});
