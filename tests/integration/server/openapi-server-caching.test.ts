import { describe, expect, it, spyOn } from 'bun:test';
import { z } from 'zod';
import { VectorServer } from '../../../src/core/server';
import { AuthKind } from '../../../src/types';
import { assertOpenAPISemantics, assertValidOpenAPIDocument } from '../../helpers/openapi-assert';
import { makeRouter } from '../../helpers/router';

describe('OpenAPI serve pruning, normalization, caching, and server guards', () => {
  it('transitively prunes unreachable components.schemas and components.securitySchemes when docs.exposePaths filters routes', async () => {
    const PublicLeaf = z.object({ label: z.string() }).meta({ id: 'PublicLeaf' });
    const PublicMid = z.object({ leaf: PublicLeaf }).meta({ id: 'PublicMid' });
    const PublicRoot = z.object({ mid: PublicMid }).meta({ id: 'PublicRoot' });
    const PublicEnvelope = z.object({ data: PublicRoot });

    const SecretSub = z.object({ token: z.string() }).meta({ id: 'SecretSub' });
    const SecretAdmin = z.object({ secret: SecretSub }).meta({ id: 'SecretAdmin' });
    const SecretEnvelope = z.object({ admin: SecretAdmin });

    const router = makeRouter().router;
    router.route(
      {
        method: 'GET',
        path: '/public',
        expose: true,
        auth: AuthKind.ApiKey,
        schema: { output: { 200: PublicEnvelope } },
      },
      async () => ({ data: { mid: { leaf: { label: 'ok' } } } })
    );
    router.route(
      {
        method: 'GET',
        path: '/admin',
        expose: true,
        auth: AuthKind.HttpBearer,
        schema: { output: { 200: SecretEnvelope } },
      },
      async () => ({ admin: { secret: { token: 'x' } } })
    );

    const server = new VectorServer(router, {
      development: true,
      openapi: {
        enabled: true,
        path: '/openapi.json',
        docs: {
          enabled: true,
          path: '/docs',
          exposePaths: ['/public'],
        },
      },
    });

    const docsSpecRes = (server as any).tryHandleOpenAPIRequest(
      new Request('http://localhost/docs/openapi.json')
    ) as Response;
    expect(docsSpecRes.status).toBe(200);
    const docsSpec = (await docsSpecRes.json()) as Record<string, any>;

    await assertValidOpenAPIDocument(docsSpec);
    assertOpenAPISemantics(docsSpec);

    expect(Object.keys(docsSpec.paths)).toEqual(['/public']);
    expect(Object.keys(docsSpec.components.schemas).sort()).toEqual(['PublicLeaf', 'PublicMid', 'PublicRoot']);
    expect(docsSpec.components.schemas.SecretAdmin).toBeUndefined();
    expect(docsSpec.components.schemas.SecretSub).toBeUndefined();
    expect(Object.keys(docsSpec.components.securitySchemes)).toEqual(['apiKeyAuth']);
    expect(docsSpec.components.securitySchemes.bearerAuth).toBeUndefined();

    // Full /openapi.json stays intact and unmutated.
    const fullSpecRes = (server as any).tryHandleOpenAPIRequest(
      new Request('http://localhost/openapi.json')
    ) as Response;
    const fullSpec = (await fullSpecRes.json()) as Record<string, any>;
    await assertValidOpenAPIDocument(fullSpec);
    expect(Object.keys(fullSpec.paths).sort()).toEqual(['/admin', '/public']);
    expect(Object.keys(fullSpec.components.schemas).sort()).toEqual([
      'PublicLeaf',
      'PublicMid',
      'PublicRoot',
      'SecretAdmin',
      'SecretSub',
    ]);
    expect(Object.keys(fullSpec.components.securitySchemes).sort()).toEqual(['apiKeyAuth', 'bearerAuth']);
  });

  it('omits empty components when docs.exposePaths matches only routes with no schemas or auth', async () => {
    const SecretModel = z.object({ secret: z.string() }).meta({ id: 'SecretModel' });
    const SecretWrapper = z.object({ data: SecretModel });
    const router = makeRouter().router;
    router.route({ method: 'GET', path: '/health', expose: true }, async () => ({ ok: true }));
    router.route(
      {
        method: 'GET',
        path: '/admin',
        expose: true,
        auth: AuthKind.HttpBearer,
        schema: { output: { 200: SecretWrapper } },
      },
      async () => ({ data: { secret: 'hidden' } })
    );

    const server = new VectorServer(router, {
      development: true,
      openapi: {
        enabled: true,
        path: '/openapi.json',
        docs: { enabled: true, path: '/docs', exposePaths: ['/health'] },
      },
    });

    const fullSpec = (await (
      (server as any).tryHandleOpenAPIRequest(new Request('http://localhost/openapi.json')) as Response
    ).json()) as Record<string, any>;
    expect(fullSpec.components.schemas.SecretModel).toBeDefined();
    expect(fullSpec.components.securitySchemes.bearerAuth).toBeDefined();

    const docsSpecRes = (server as any).tryHandleOpenAPIRequest(
      new Request('http://localhost/docs/openapi.json')
    ) as Response;
    const docsSpec = (await docsSpecRes.json()) as Record<string, any>;
    await assertValidOpenAPIDocument(docsSpec);
    expect(Object.keys(docsSpec.paths)).toEqual(['/health']);
    expect(docsSpec.components).toBeUndefined();
  });

  it('normalizes trailing slashes on openapi.path and docs.path (except root "/")', async () => {
    const router = makeRouter().router;
    router.route({ method: 'GET', path: '/health', expose: true }, async () => ({ ok: true }));

    const server = new VectorServer(router, {
      development: true,
      openapi: {
        enabled: true,
        path: '/api/openapi.json/',
        docs: {
          enabled: true,
          path: '/docs/',
        },
      },
    });

    expect((server as any).openapiConfig.path).toBe('/api/openapi.json');
    expect((server as any).openapiConfig.docs.path).toBe('/docs');

    const docsHtmlRes = (server as any).tryHandleOpenAPIRequest(new Request('http://localhost/docs')) as Response;
    expect(docsHtmlRes).toBeInstanceOf(Response);
    expect(docsHtmlRes.status).toBe(200);
    const html = await docsHtmlRes.text();
    expect(html).toContain('data-spec-url="/docs/openapi.json"');
    expect(html).not.toContain('/docs//openapi.json');
    expect(html).toContain('href="/api/openapi.json"');

    const docsSpecRes = (server as any).tryHandleOpenAPIRequest(
      new Request('http://localhost/docs/openapi.json')
    ) as Response;
    expect(docsSpecRes).toBeInstanceOf(Response);
    expect(docsSpecRes.status).toBe(200);

    const rootDocsServer = new VectorServer(router, {
      development: true,
      openapi: {
        enabled: true,
        path: '/spec.json',
        docs: { enabled: true, path: '/' },
      },
    });
    expect((rootDocsServer as any).openapiConfig.docs.path).toBe('/');
    const rootHtml = await (
      (rootDocsServer as any).tryHandleOpenAPIRequest(new Request('http://localhost/')) as Response
    ).text();
    expect(rootHtml).toContain('data-spec-url="/openapi.json"');
    expect(rootHtml).not.toContain('//openapi.json');
  });

  it('parses Accept-Encoding q-values, emits distinct ETags and Vary: accept-encoding, and supports RFC 9110 If-None-Match', async () => {
    const router = makeRouter().router;
    router.route({ method: 'GET', path: '/health', expose: true }, async () => ({ ok: true }));

    const server = new VectorServer(router, {
      development: true,
      openapi: {
        enabled: true,
        path: '/openapi.json',
        docs: { enabled: true, path: '/docs' },
      },
    });

    // Uncompressed response emits Vary: accept-encoding and identity ETag.
    const identityRes = (server as any).tryHandleOpenAPIRequest(
      new Request('http://localhost/openapi.json')
    ) as Response;
    expect(identityRes.status).toBe(200);
    expect(identityRes.headers.get('content-encoding')).toBeNull();
    expect(identityRes.headers.get('vary')).toBe('accept-encoding');
    const identityEtag = identityRes.headers.get('etag')!;
    expect(identityEtag).toBeTruthy();

    // gzip;q=0 and gzip; q=0.0 must NOT serve gzip.
    for (const encoding of ['gzip;q=0', 'gzip; q=0.0', 'br, gzip; q=0.000', 'not-gzip']) {
      const noGzipRes = (server as any).tryHandleOpenAPIRequest(
        new Request('http://localhost/openapi.json', { headers: { 'accept-encoding': encoding } })
      ) as Response;
      expect(noGzipRes.status).toBe(200);
      expect(noGzipRes.headers.get('content-encoding')).toBeNull();
      expect(noGzipRes.headers.get('etag')).toBe(identityEtag);
      expect(noGzipRes.headers.get('vary')).toBe('accept-encoding');
    }

    // Gzipped response has distinct ETag and Vary: accept-encoding.
    const gzipRes = (server as any).tryHandleOpenAPIRequest(
      new Request('http://localhost/openapi.json', { headers: { 'accept-encoding': 'deflate, gzip;q=0.5' } })
    ) as Response;
    expect(gzipRes.status).toBe(200);
    expect(gzipRes.headers.get('content-encoding')).toBe('gzip');
    expect(gzipRes.headers.get('vary')).toBe('accept-encoding');
    const gzipEtag = gzipRes.headers.get('etag')!;
    expect(gzipEtag).toBeTruthy();
    expect(gzipEtag).not.toBe(identityEtag);

    // Distinct ETags prevent cross-encoding 304 collisions.
    const mismatchIdentityOnGzip = (server as any).tryHandleOpenAPIRequest(
      new Request('http://localhost/openapi.json', {
        headers: { 'accept-encoding': 'gzip', 'if-none-match': identityEtag },
      })
    ) as Response;
    expect(mismatchIdentityOnGzip.status).toBe(200);
    expect(mismatchIdentityOnGzip.headers.get('content-encoding')).toBe('gzip');
    expect(mismatchIdentityOnGzip.headers.get('etag')).toBe(gzipEtag);

    const mismatchGzipOnIdentity = (server as any).tryHandleOpenAPIRequest(
      new Request('http://localhost/openapi.json', {
        headers: { 'if-none-match': gzipEtag },
      })
    ) as Response;
    expect(mismatchGzipOnIdentity.status).toBe(200);
    expect(mismatchGzipOnIdentity.headers.get('content-encoding')).toBeNull();
    expect(mismatchGzipOnIdentity.headers.get('etag')).toBe(identityEtag);

    // RFC 9110 If-None-Match: *, weak comparison (W/"..."), comma-separated lists, quoted commas.
    const matchingHeaders = ['*', `W/${identityEtag}`, `"other", ${identityEtag}, "tail"`, `"a,b", W/${identityEtag}`];
    for (const inm of matchingHeaders) {
      const notModified = (server as any).tryHandleOpenAPIRequest(
        new Request('http://localhost/openapi.json', { headers: { 'if-none-match': inm } })
      ) as Response;
      expect(notModified.status).toBe(304);
      expect(notModified.headers.get('etag')).toBe(identityEtag);
      expect(notModified.headers.get('vary')).toBe('accept-encoding');
    }

    // Matching gzip ETag via weak comparison returns 304 with gzip ETag and Vary.
    const gzipNotModified = (server as any).tryHandleOpenAPIRequest(
      new Request('http://localhost/openapi.json', {
        headers: { 'accept-encoding': 'gzip', 'if-none-match': `W/${gzipEtag}` },
      })
    ) as Response;
    expect(gzipNotModified.status).toBe(304);
    expect(gzipNotModified.headers.get('etag')).toBe(gzipEtag);
    expect(gzipNotModified.headers.get('vary')).toBe('accept-encoding');
  });

  it('respects resolveDevelopmentMode and interpolates configured openapi.path in non-dev warning', () => {
    const previousNodeEnv = process.env.NODE_ENV;
    const previousVectorLogLevel = process.env.VECTOR_LOG_LEVEL;
    process.env.VECTOR_LOG_LEVEL = 'warn';
    const originalWarn = console.warn;
    const warnCalls: string[] = [];
    console.warn = (...args: any[]) => {
      warnCalls.push(args.map((arg) => String(arg)).join(' '));
    };

    try {
      const router = makeRouter().router;
      router.route({ method: 'GET', path: '/health', expose: true }, async () => ({ ok: true }));

      // NODE_ENV=development with development omitted is development mode -> NO warning.
      process.env.NODE_ENV = 'development';
      new VectorServer(router, { openapi: { enabled: true, path: '/custom-spec.json' } });
      expect(warnCalls).toEqual([]);

      // Explicit development: false overrides NODE_ENV=development -> warns with interpolated path.
      new VectorServer(router, { development: false, openapi: { enabled: true, path: '/custom-spec.json/' } });
      expect(warnCalls).toEqual(['[vector] OpenAPI is enabled outside development; /custom-spec.json is public']);
    } finally {
      console.warn = originalWarn;
      if (previousNodeEnv === undefined) {
        delete process.env.NODE_ENV;
      } else {
        process.env.NODE_ENV = previousNodeEnv;
      }
      if (previousVectorLogLevel === undefined) {
        delete process.env.VECTOR_LOG_LEVEL;
      } else {
        process.env.VECTOR_LOG_LEVEL = previousVectorLogLevel;
      }
    }
  });

  it('returns 400 (never 500) for malformed request URLs when OpenAPI is enabled', async () => {
    const router = makeRouter().router;
    router.route({ method: 'GET', path: '/health', expose: true }, async () => ({ ok: true }));

    const server = new VectorServer(router, {
      development: true,
      openapi: { enabled: true, path: '/openapi.json', docs: { enabled: true, path: '/docs' } },
    });

    const malformedRequest = {
      method: 'GET',
      url: 'http://[::1',
      headers: new Headers(),
    } as unknown as Request;

    // Direct call to tryHandleOpenAPIRequest must not throw.
    expect((server as any).tryHandleOpenAPIRequest(malformedRequest)).toBeNull();

    // End-to-end appFetch must return 400 Bad Request from router.handle(), not 500.
    let capturedFetch: ((req: Request) => Promise<Response>) | undefined;
    const serveSpy = spyOn(Bun, 'serve').mockImplementation(((options: any) => {
      capturedFetch = options.fetch;
      return {
        port: 3000,
        hostname: 'localhost',
        stop() {},
      };
    }) as unknown as typeof Bun.serve);

    try {
      await server.start();
      expect(capturedFetch).toBeDefined();
      const response = await capturedFetch!(malformedRequest);
      expect(response.status).toBe(400);
    } finally {
      server.stop();
      serveSpy.mockRestore();
    }
  });
});
