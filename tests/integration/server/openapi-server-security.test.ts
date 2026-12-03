import { describe, expect, it } from 'bun:test';
import { AuthManager } from '../../../src/auth/protected';
import { CacheManager } from '../../../src/cache/manager';
import { VectorRouter } from '../../../src/core/router';
import { VectorServer } from '../../../src/core/server';
import { MiddlewareManager } from '../../../src/middleware/manager';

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

describe('OpenAPI server endpoints', () => {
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
