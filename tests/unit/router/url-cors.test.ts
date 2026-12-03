import { beforeEach, describe, expect, it } from 'bun:test';
import { rmSync } from 'node:fs';
import { join } from 'node:path';
import { AuthManager } from '../../../src/auth/protected';
import { CacheManager } from '../../../src/cache/manager';
import { STATIC_RESPONSES } from '../../../src/constants';
import { ConfigLoader } from '../../../src/core/config-loader';
import { VectorRouter } from '../../../src/core/router';
import { VectorServer } from '../../../src/core/server';
import { MiddlewareManager } from '../../../src/middleware/manager';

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
});
