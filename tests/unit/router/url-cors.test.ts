import { beforeEach, describe, expect, it } from 'bun:test';
import { rmSync } from 'node:fs';
import { join } from 'node:path';
import { AuthManager } from '../../../src/auth/protected';
import { CacheManager } from '../../../src/cache/manager';
import { STATIC_RESPONSES } from '../../../src/constants';
import { ConfigLoader } from '../../../src/core/config-loader';
import { applyCors, buildStaticCorsEntries, normalizeCorsOptions } from '../../../src/core/cors-runtime';
import { VectorRouter } from '../../../src/core/router';
import { VectorServer } from '../../../src/core/server';
import { MiddlewareManager } from '../../../src/middleware/manager';
import { cors, withMutableHeaders } from '../../../src/utils/cors';

let router: VectorRouter;
let middlewareManager: MiddlewareManager;
let authManager: AuthManager;
let cacheManager: CacheManager;

beforeEach(() => {
  middlewareManager = new MiddlewareManager();
  authManager = new AuthManager();
  cacheManager = new CacheManager();
  router = new VectorRouter(middlewareManager, authManager, cacheManager);
});
describe('Request URL handling', () => {
  it('should return 404 for unmatched routes', async () => {
    const response = await router.handle(new Request('http://localhost/no-such-route'));
    expect(response.status).toBe(404);
    const body = (await response.json()) as { error: boolean };
    expect(body.error).toBe(true);
  });

  it('should return 400 for malformed request URLs', async () => {
    const malformedRequest = {
      url: 'http://%',
      method: 'GET',
      headers: new Headers(),
    } as unknown as Request;

    const response = await router.handle(malformedRequest);
    expect(response.status).toBe(400);
  });

  it('should not throw when params is readonly on request objects', async () => {
    router.route({ method: 'GET', path: '/users/:id', expose: true }, async () => ({ ok: true }));

    const request = new Request('http://localhost/users/123');
    Object.defineProperty(request, 'params', {
      value: {},
      writable: false,
      configurable: true,
    });

    const response = await router.handle(request);
    expect(response.status).toBe(200);
  });
});

describe('CORS behavior', () => {
  it('applies CORS headers for array origin configuration on matched routes', async () => {
    router.route({ method: 'GET', path: '/cors-array', expose: true }, async () => ({
      ok: true,
    }));
    new VectorServer(router, {
      cors: {
        origin: ['https://app.example.com'],
        credentials: true,
      },
    });

    const response = await router.handle(
      new Request('http://localhost/cors-array', {
        headers: { origin: 'https://app.example.com' },
      })
    );

    expect(response.headers.get('access-control-allow-origin')).toBe('https://app.example.com');
    expect(response.headers.get('access-control-allow-credentials')).toBe('true');
    expect(response.headers.get('vary')).toContain('Origin');

    const rejected = await router.handle(
      new Request('http://localhost/cors-array', {
        headers: { origin: 'https://b.com' },
      })
    );
    expect(rejected.headers.get('access-control-allow-origin')).toBeNull();
    expect(rejected.headers.get('access-control-allow-credentials')).toBeNull();
  });

  it('throws when wildcard origin is combined with credentials', () => {
    expect(
      () =>
        new VectorServer(router, {
          cors: {
            origin: '*',
            credentials: true,
          },
        })
    ).toThrow('[vector] cors: origin "*" cannot be combined with credentials: true.');
  });

  it('treats OPTIONS as preflight only with Origin and Access-Control-Request-Method', () => {
    const server = new VectorServer(router, { cors: { origin: 'https://a.com' } });

    const preflight = new Request('http://localhost/h', {
      method: 'OPTIONS',
      headers: { origin: 'https://a.com', 'access-control-request-method': 'POST' },
    });
    const bareWithOrigin = new Request('http://localhost/h', {
      method: 'OPTIONS',
      headers: { origin: 'https://a.com' },
    });
    const bareWithMethod = new Request('http://localhost/h', {
      method: 'OPTIONS',
      headers: { 'access-control-request-method': 'POST' },
    });

    expect((server as any).isCorsPreflightRequest(preflight)).toBe(true);
    expect((server as any).isCorsPreflightRequest(bareWithOrigin)).toBe(false);
    expect((server as any).isCorsPreflightRequest(bareWithMethod)).toBe(false);
  });

  it('answers true preflights and routes bare OPTIONS when CORS is enabled', async () => {
    router.route({ method: 'GET', path: '/cors-options', expose: true }, async () => ({ ok: true }));
    const server = new VectorServer(router, { cors: { origin: '*' }, port: 0 });
    await server.start();

    try {
      const preflight = await fetch(`${server.getUrl()}/cors-options`, {
        method: 'OPTIONS',
        headers: { origin: 'https://a.com', 'access-control-request-method': 'POST' },
      });
      expect(preflight.status).toBe(204);
      expect(preflight.headers.get('access-control-allow-origin')).toBe('*');

      const bareKnown = await fetch(`${server.getUrl()}/cors-options`, {
        method: 'OPTIONS',
        headers: { origin: 'https://a.com' },
      });
      expect(bareKnown.status).toBe(204);
      expect(bareKnown.headers.get('Allow')).toBe('GET, HEAD, OPTIONS');

      const bareUnknown = await fetch(`${server.getUrl()}/nope`, {
        method: 'OPTIONS',
        headers: { origin: 'https://a.com' },
      });
      expect(bareUnknown.status).toBe(404);
    } finally {
      server.stop();
    }
  });

  it('serves wildcard origin without credentials when cors: true comes from ConfigLoader', async () => {
    const tempPath = join(process.cwd(), `.tmp.vector.config.cors-true.${Date.now()}.mjs`);
    await Bun.write(tempPath, 'export default { cors: true };');
    let config;
    try {
      config = await new ConfigLoader(tempPath).load();
    } finally {
      rmSync(tempPath, { force: true });
    }

    router.route({ method: 'GET', path: '/cors-true', expose: true }, async () => ({
      ok: true,
    }));
    new VectorServer(router, config);

    const response = await router.handle(
      new Request('http://localhost/cors-true', {
        headers: { origin: 'https://evil.example' },
      })
    );

    expect(response.headers.get('access-control-allow-origin')).toBe('*');
    expect(response.headers.get('access-control-allow-credentials')).toBeNull();
  });

  it('omits the credentials header for an explicit origin unless credentials: true', async () => {
    router.route({ method: 'GET', path: '/cors-explicit', expose: true }, async () => ({
      ok: true,
    }));
    new VectorServer(router, {
      cors: {
        origin: 'https://a.com',
      },
    });

    const withoutCredentials = await router.handle(
      new Request('http://localhost/cors-explicit', {
        headers: { origin: 'https://a.com' },
      })
    );
    expect(withoutCredentials.headers.get('access-control-allow-origin')).toBe('https://a.com');
    expect(withoutCredentials.headers.get('access-control-allow-credentials')).toBeNull();

    router.route({ method: 'GET', path: '/cors-explicit-cred', expose: true }, async () => ({
      ok: true,
    }));
    new VectorServer(router, {
      cors: {
        origin: 'https://a.com',
        credentials: true,
      },
    });

    const withCredentials = await router.handle(
      new Request('http://localhost/cors-explicit-cred', {
        headers: { origin: 'https://a.com' },
      })
    );
    expect(withCredentials.headers.get('access-control-allow-origin')).toBe('https://a.com');
    expect(withCredentials.headers.get('access-control-allow-credentials')).toBe('true');
  });

  it('uses middleware-mutated request headers for dynamic CORS decisions', async () => {
    expect.hasAssertions();
    middlewareManager.addBefore((ctx) => {
      const headers = new Headers(ctx.request.headers);
      headers.set('origin', 'https://allowed.example');
      ctx.request = new Request(ctx.request.url, {
        method: ctx.request.method,
        headers,
      }) as any;
    });

    router.route({ method: 'GET', path: '/cors-mutated-origin', expose: true }, async () => ({
      ok: true,
    }));
    new VectorServer(router, {
      cors: {
        origin: ['https://allowed.example'],
        credentials: true,
      },
    });

    const response = await router.handle(
      new Request('http://localhost/cors-mutated-origin', {
        headers: { origin: 'https://blocked.example' },
      })
    );

    expect(response.headers.get('access-control-allow-origin')).toBe('https://allowed.example');
    expect(response.headers.get('access-control-allow-credentials')).toBe('true');
  });

  it('applies equivalent CORS headers for live and checkpoint requests on same route', async () => {
    expect.hasAssertions();
    middlewareManager.addBefore((ctx) => {
      const headers = new Headers(ctx.request.headers);
      headers.set('origin', 'https://allowed.example');
      ctx.request = new Request(ctx.request.url, {
        method: ctx.request.method,
        headers,
      }) as any;
    });

    router.route({ method: 'GET', path: '/cors-parity', expose: true }, async () => ({ source: 'live' }));
    router.setCheckpointGateway({
      handle: async (request: Request) => {
        if (!request.headers.get('x-vector-checkpoint-version')) {
          return null;
        }
        return Response.json({ source: 'checkpoint' });
      },
    } as any);

    new VectorServer(router, {
      cors: {
        origin: ['https://allowed.example'],
        credentials: true,
      },
    });

    const liveResponse = await router.handle(
      new Request('http://localhost/cors-parity', {
        headers: { origin: 'https://blocked.example' },
      })
    );

    const checkpointResponse = await router.handle(
      new Request('http://localhost/cors-parity', {
        headers: {
          origin: 'https://blocked.example',
          'x-vector-checkpoint-version': '1.0.0',
        },
      })
    );

    expect(liveResponse.headers.get('access-control-allow-origin')).toBe('https://allowed.example');
    expect(checkpointResponse.headers.get('access-control-allow-origin')).toBe('https://allowed.example');
    expect(liveResponse.headers.get('access-control-allow-credentials')).toBe('true');
    expect(checkpointResponse.headers.get('access-control-allow-credentials')).toBe('true');
  });

  it('applies CORS headers to fallback 404 responses', () => {
    const server = new VectorServer(router, {
      cors: {
        origin: ['https://app.example.com'],
        credentials: true,
      },
    });
    const request = new Request('http://localhost/no-route', {
      headers: { origin: 'https://app.example.com' },
    });

    const response = (server as any).applyCors(STATIC_RESPONSES.NOT_FOUND.clone(), request) as Response;

    expect(response.status).toBe(404);
    expect(response.headers.get('access-control-allow-origin')).toBe('https://app.example.com');
    expect(response.headers.get('access-control-allow-credentials')).toBe('true');
  });

  it('applies static CORS headers to server error responses without request context', () => {
    const server = new VectorServer(router, {
      cors: {
        origin: 'https://app.example.com',
        credentials: true,
      },
    });

    const response = (server as any).applyCors(new Response('Internal Server Error', { status: 500 })) as Response;

    expect(response.status).toBe(500);
    expect(response.headers.get('access-control-allow-origin')).toBe('https://app.example.com');
    expect(response.headers.get('access-control-allow-credentials')).toBe('true');
  });

  // VEC-14 inverted: `finally` now runs for auth-failure 401 short-circuits (previously skipped).
  it('applies CORS headers and runs finally when auth fails', async () => {
    expect.hasAssertions();
    let finallyExecuted = false;
    middlewareManager.addFinally((response) => {
      finallyExecuted = true;
      response.headers.set('x-after-ran', '1');
      return response;
    });
    authManager.setProtectedHandler(async () => {
      throw new Error('Invalid token');
    });

    router.route({ method: 'GET', path: '/cors-auth-fail', expose: true, auth: true }, async () => ({
      ok: true,
    }));
    new VectorServer(router, {
      cors: {
        origin: ['https://app.example.com'],
        credentials: true,
      },
    });

    const response = await router.handle(
      new Request('http://localhost/cors-auth-fail', {
        headers: { origin: 'https://app.example.com' },
      })
    );

    expect(response.status).toBe(401);
    expect(response.headers.get('access-control-allow-origin')).toBe('https://app.example.com');
    expect(response.headers.get('access-control-allow-credentials')).toBe('true');
    expect(response.headers.get('x-after-ran')).toBe('1');
    expect(finallyExecuted).toBe(true);
  });

  // VEC-14 inverted: `finally` now runs for before-middleware short-circuits (previously skipped).
  it('applies CORS headers and runs finally when before middleware short-circuits', async () => {
    expect.hasAssertions();
    let finallyExecuted = false;
    middlewareManager.addBefore(() => new Response('blocked', { status: 429 }));
    middlewareManager.addFinally((response) => {
      finallyExecuted = true;
      response.headers.set('x-after-ran', '1');
      return response;
    });

    router.route({ method: 'GET', path: '/cors-before-block', expose: true }, async () => ({
      ok: true,
    }));
    new VectorServer(router, {
      cors: {
        origin: ['https://app.example.com'],
        credentials: true,
      },
    });

    const response = await router.handle(
      new Request('http://localhost/cors-before-block', {
        headers: { origin: 'https://app.example.com' },
      })
    );

    expect(response.status).toBe(429);
    expect(await response.text()).toBe('blocked');
    expect(response.headers.get('access-control-allow-origin')).toBe('https://app.example.com');
    expect(response.headers.get('access-control-allow-credentials')).toBe('true');
    expect(response.headers.get('x-after-ran')).toBe('1');
    expect(finallyExecuted).toBe(true);
  });

  it('applies CORS headers when route exposure rejects the request', async () => {
    router.route({ method: 'GET', path: '/cors-hidden', expose: false }, async () => ({
      ok: true,
    }));
    new VectorServer(router, {
      cors: {
        origin: ['https://app.example.com'],
        credentials: true,
      },
    });

    const response = await router.handle(
      new Request('http://localhost/cors-hidden', {
        headers: { origin: 'https://app.example.com' },
      })
    );

    expect(response.status).toBe(403);
    expect(response.headers.get('access-control-allow-origin')).toBe('https://app.example.com');
    expect(response.headers.get('access-control-allow-credentials')).toBe('true');
  });

  it('applies CORS headers to malformed URL bad-request responses', async () => {
    new VectorServer(router, {
      cors: {
        origin: 'https://app.example.com',
        credentials: true,
      },
    });

    const malformedRequest = {
      url: 'http://%',
      method: 'GET',
      headers: new Headers({ origin: 'https://app.example.com' }),
    } as unknown as Request;

    const response = await router.handle(malformedRequest);

    expect(response.status).toBe(400);
    expect(response.headers.get('access-control-allow-origin')).toBe('https://app.example.com');
    expect(response.headers.get('access-control-allow-credentials')).toBe('true');
  });

  it('sets Vary: Origin unconditionally on preflight and corsify whenever origin !== "*"', () => {
    const origins: Array<string | string[] | ((origin: string) => boolean)> = [
      'https://allowed.example',
      ['https://allowed.example'],
      (origin) => origin === 'https://allowed.example',
    ];

    for (const origin of origins) {
      const cfg = normalizeCorsOptions({ origin });
      const { preflight, corsify } = cors(cfg);

      // Disallowed Origin -> no ACAO, but Vary: Origin MUST still be set
      const rejectedReq = new Request('http://localhost/r', {
        method: 'OPTIONS',
        headers: { origin: 'https://evil.example', 'access-control-request-method': 'GET' },
      });
      const rejectedPreflight = preflight(rejectedReq);
      expect(rejectedPreflight.headers.get('access-control-allow-origin')).toBeNull();
      expect(rejectedPreflight.headers.get('vary')).toBe('Origin');

      const rejectedCors = corsify(new Response('ok', { headers: { vary: 'Accept-Encoding' } }), rejectedReq);
      expect(rejectedCors.headers.get('access-control-allow-origin')).toBeNull();
      expect(rejectedCors.headers.get('vary')).toBe('Accept-Encoding, Origin');

      // Missing Origin header -> Vary: Origin MUST still be set
      const noOriginReq = new Request('http://localhost/r');
      const noOriginPreflight = preflight(noOriginReq);
      expect(noOriginPreflight.headers.get('vary')).toBe('Origin');

      const noOriginCors = corsify(new Response('ok'), noOriginReq);
      expect(noOriginCors.headers.get('vary')).toBe('Origin');
    }

    // Wildcard origin '*' must NOT add Vary: Origin
    const wildcard = cors(normalizeCorsOptions({ origin: '*' }));
    const wildcardPreflight = wildcard.preflight(
      new Request('http://localhost/r', { headers: { origin: 'https://any.example' } })
    );
    expect(wildcardPreflight.headers.get('vary')).toBeNull();
    const wildcardCors = wildcard.corsify(
      new Response('ok'),
      new Request('http://localhost/r', { headers: { origin: 'https://any.example' } })
    );
    expect(wildcardCors.headers.get('vary')).toBeNull();
  });

  it('merges Vary: Origin on static CORS entries without overwriting existing Vary headers', () => {
    const cfg = normalizeCorsOptions({ origin: 'https://single.example' });
    const entries = buildStaticCorsEntries(cfg);
    expect(entries).not.toBeNull();

    const response = applyCors(new Response('ok', { headers: { vary: 'Accept-Encoding' } }), undefined, {
      entries,
      handler: null,
    });
    expect(response.headers.get('access-control-allow-origin')).toBe('https://single.example');
    expect(response.headers.get('vary')).toBe('Accept-Encoding, Origin');
  });

  it('handles immutable response headers in both corsify() and applyCors()', async () => {
    function makeImmutableResponse(body: string, status = 200): Response {
      const base = new Response(body, {
        status,
        statusText: 'OK',
        headers: { 'x-existing': 'kept', vary: 'Accept-Encoding' },
      });
      const immutableHeaders = new Proxy(base.headers, {
        get(target, prop) {
          if (prop === 'set' || prop === 'append' || prop === 'delete') {
            return () => {
              throw new TypeError('Headers are immutable');
            };
          }
          const value = Reflect.get(target, prop, target);
          return typeof value === 'function' ? value.bind(target) : value;
        },
      });
      Object.defineProperty(base, 'headers', { value: immutableHeaders, configurable: true });
      return base;
    }

    // Dynamic corsify() with immutable headers
    const dynamic = cors(normalizeCorsOptions({ origin: ['https://app.example.com'], credentials: true }));
    const dynamicRes = dynamic.corsify(
      makeImmutableResponse('hello-dynamic'),
      new Request('http://localhost/p', { headers: { origin: 'https://app.example.com' } })
    );
    expect(dynamicRes.headers.get('access-control-allow-origin')).toBe('https://app.example.com');
    expect(dynamicRes.headers.get('access-control-allow-credentials')).toBe('true');
    expect(dynamicRes.headers.get('vary')).toBe('Accept-Encoding, Origin');
    expect(dynamicRes.headers.get('x-existing')).toBe('kept');
    expect(await dynamicRes.text()).toBe('hello-dynamic');

    // Static applyCors() with immutable headers
    const staticEntries = buildStaticCorsEntries(normalizeCorsOptions({ origin: 'https://app.example.com' }));
    const staticRes = applyCors(makeImmutableResponse('hello-static'), undefined, {
      entries: staticEntries,
      handler: null,
    });
    expect(staticRes.headers.get('access-control-allow-origin')).toBe('https://app.example.com');
    expect(staticRes.headers.get('vary')).toBe('Accept-Encoding, Origin');
    expect(staticRes.headers.get('x-existing')).toBe('kept');
    expect(await staticRes.text()).toBe('hello-static');
  });

  it('respects falsy explicit values in normalizeCorsOptions (maxAge: 0, empty strings)', async () => {
    const normalized = normalizeCorsOptions({
      origin: '',
      maxAge: 0,
      allowHeaders: '',
      allowMethods: '',
      exposeHeaders: '',
    });

    expect(normalized.origin).toBe('');
    expect(normalized.maxAge).toBe(0);
    expect(normalized.allowHeaders).toBe('');
    expect(normalized.allowMethods).toBe('');
    expect(normalized.exposeHeaders).toBe('');

    // Empty string origin must NOT build static entries and must allow NO origins
    expect(buildStaticCorsEntries(normalized)).toBeNull();

    router.route({ method: 'GET', path: '/empty-origin', expose: true }, async () => ({ ok: true }));
    new VectorServer(router, {
      cors: {
        origin: '',
        maxAge: 0,
        exposeHeaders: '',
      },
    });

    const response = await router.handle(
      new Request('http://localhost/empty-origin', { headers: { origin: 'https://any.example' } })
    );
    expect(response.headers.get('access-control-allow-origin')).toBeNull();
    expect(response.headers.get('vary')).toBe('Origin');

    // maxAge: 0 and explicit empty exposeHeaders/allowHeaders/allowMethods are preserved on allowed origin
    const zeroMaxAge = cors(
      normalizeCorsOptions({
        origin: 'https://app.example',
        maxAge: 0,
        exposeHeaders: '',
        allowHeaders: '',
        allowMethods: '',
      })
    );
    const preflightRes = zeroMaxAge.preflight(
      new Request('http://localhost/x', {
        method: 'OPTIONS',
        headers: { origin: 'https://app.example', 'access-control-request-method': 'GET' },
      })
    );
    expect(preflightRes.headers.get('access-control-max-age')).toBe('0');
    expect(preflightRes.headers.get('access-control-expose-headers')).toBe('');
    expect(preflightRes.headers.get('access-control-allow-headers')).toBe('');
    expect(preflightRes.headers.get('access-control-allow-methods')).toBe('');
  });

  it('sends array allowHeaders, allowMethods and exposeHeaders as comma-separated header values', () => {
    const config = normalizeCorsOptions({
      origin: 'https://app.example',
      allowHeaders: ['Content-Type', 'X-Trace-Id'],
      allowMethods: ['GET', 'POST'],
      exposeHeaders: ['X-Request-Id', 'ETag'],
    });
    const request = new Request('http://localhost/x', {
      method: 'OPTIONS',
      headers: { origin: 'https://app.example', 'access-control-request-method': 'GET' },
    });

    for (const headers of [
      cors(config).preflight(request).headers,
      applyCors(new Response('ok'), request, { entries: buildStaticCorsEntries(config), handler: null }).headers,
    ]) {
      expect(headers.get('access-control-allow-headers')).toBe('Content-Type, X-Trace-Id');
      expect(headers.get('access-control-allow-methods')).toBe('GET, POST');
      expect(headers.get('access-control-expose-headers')).toBe('X-Request-Id, ETag');
    }
  });

  it('fails closed for an origin option of an unsupported type (e.g. a number from a JS config)', () => {
    for (const origin of [123, { allowed: 'https://app.example' }, true]) {
      const { preflight, corsify } = cors(normalizeCorsOptions({ origin: origin as never }));
      const request = new Request('http://localhost/x', {
        method: 'OPTIONS',
        headers: { origin: 'https://app.example', 'access-control-request-method': 'GET' },
      });
      expect(preflight(request).headers.get('access-control-allow-origin')).toBeNull();
      const response = corsify(new Response('ok'), request);
      expect(response.headers.get('access-control-allow-origin')).toBeNull();
      expect(response.headers.get('vary')).toBe('Origin');
    }
  });

  it('withMutableHeaders rethrows an error that is not a TypeError instead of copying the headers', () => {
    const failure = new RangeError('not a header problem');
    expect(() =>
      withMutableHeaders(new Response('ok'), () => {
        throw failure;
      })
    ).toThrow(failure);
  });

  it('clears stale CORS state on a reused router when cors is false or omitted', async () => {
    router.route({ method: 'GET', path: '/stale-cors', expose: true }, async () => ({ ok: true }));

    new VectorServer(router, { cors: { origin: 'https://a.com', credentials: true } });
    const withCors = await router.handle(
      new Request('http://localhost/stale-cors', { headers: { origin: 'https://a.com' } })
    );
    expect(withCors.headers.get('access-control-allow-origin')).toBe('https://a.com');

    new VectorServer(router, { cors: false });
    const disabled = await router.handle(
      new Request('http://localhost/stale-cors', { headers: { origin: 'https://a.com' } })
    );
    expect(disabled.headers.get('access-control-allow-origin')).toBeNull();
    expect(disabled.headers.get('access-control-allow-credentials')).toBeNull();

    new VectorServer(router, { cors: { origin: ['https://a.com'] } });
    const withDynamicCors = await router.handle(
      new Request('http://localhost/stale-cors', { headers: { origin: 'https://a.com' } })
    );
    expect(withDynamicCors.headers.get('access-control-allow-origin')).toBe('https://a.com');

    new VectorServer(router, {});
    const omitted = await router.handle(
      new Request('http://localhost/stale-cors', { headers: { origin: 'https://a.com' } })
    );
    expect(omitted.headers.get('access-control-allow-origin')).toBeNull();
  });

  it('returns a bare 500 instead of double-throwing when a dynamic cors.origin predicate throws', async () => {
    router.route({ method: 'GET', path: '/cors-throw', expose: true }, async () => ({ ok: true }));
    router.route({ method: 'GET', path: '/cors-throw/*', expose: true }, async () => ({ ok: true }));

    const server = new VectorServer(router, {
      port: 0,
      hostname: '127.0.0.1',
      openapi: false,
      cors: {
        origin: () => {
          throw new Error('predicate exploded');
        },
      },
    });
    await server.start();

    try {
      const nativeRes = await fetch(`${server.getUrl()}/cors-throw`, {
        headers: { origin: 'https://app.example' },
      });
      expect(nativeRes.status).toBe(500);
      expect(nativeRes.headers.get('access-control-allow-origin')).toBeNull();

      const fallbackRes = await fetch(`${server.getUrl()}/cors-throw/nested`, {
        headers: { origin: 'https://app.example' },
      });
      expect(fallbackRes.status).toBe(500);
      expect(fallbackRes.headers.get('access-control-allow-origin')).toBeNull();

      const preflightRes = await fetch(`${server.getUrl()}/cors-throw`, {
        method: 'OPTIONS',
        headers: { origin: 'https://app.example', 'access-control-request-method': 'GET' },
      });
      expect(preflightRes.status).toBe(500);
    } finally {
      await server.stop();
    }
  });

  it('runs finally middleware only once and returns 500 from direct router.handle() when cors.origin throws', async () => {
    let finallyCalls = 0;
    middlewareManager.addFinally((res) => {
      finallyCalls += 1;
      return res;
    });
    router.route({ method: 'GET', path: '/cors-throw-direct', expose: true }, async () => ({ ok: true }));
    new VectorServer(router, {
      cors: {
        origin: () => {
          throw new Error('predicate exploded');
        },
      },
    });

    const matchedRes = await router.handle(
      new Request('http://localhost/cors-throw-direct', { headers: { origin: 'https://app.example' } })
    );
    expect(matchedRes.status).toBe(500);
    expect(matchedRes.headers.get('access-control-allow-origin')).toBeNull();
    expect(finallyCalls).toBe(1);

    const unmatchedRes = await router.handle(
      new Request('http://localhost/cors-throw-missing', { headers: { origin: 'https://app.example' } })
    );
    expect(unmatchedRes.status).toBe(500);
    expect(finallyCalls).toBe(2);
  });
});
