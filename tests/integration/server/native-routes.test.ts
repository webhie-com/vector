import { describe, expect, it } from 'bun:test';
import { isNativeCompatiblePath, selectNativePaths } from '../../../src/core/native-routes';
import { useVectorApp } from '../../helpers/vector-app';

describe('isNativeCompatiblePath', () => {
  it('accepts plain segments and whole-segment params', () => {
    for (const path of ['/', '/health', '/users/:id', '/orders/:orderId/items/:itemId', '/v1.2/a-b_c~d']) {
      expect(isNativeCompatiblePath(path)).toBe(true);
    }
  });

  it('rejects syntax Bun matches differently', () => {
    for (const path of ['*', '/files/*', '/files/:path+', '/files/:name.json', '/users/', '/a/:x/:x', '/a%20b']) {
      expect(isNativeCompatiblePath(path)).toBe(false);
    }
  });
});

describe('selectNativePaths', () => {
  it('keeps routes where a static segment always wins', () => {
    const selected = selectNativePaths(['/hangars/rent', '/hangars/:hangarId', '/hangars/:hangarId/design']);
    expect([...selected].sort()).toEqual(['/hangars/:hangarId', '/hangars/:hangarId/design', '/hangars/rent']);
  });

  it('leaves crossing patterns and everything overlapping them on the JS router', () => {
    const selected = selectNativePaths(['/a/:x/c', '/a/b/:y', '/a/:x/:z', '/other/:id']);
    expect([...selected]).toEqual(['/other/:id']);
  });

  it('leaves shapes that differ only in param names on the JS router', () => {
    const selected = selectNativePaths(['/u/:id', '/u/:userId', '/u/me']);
    expect(selected.size).toBe(0);
  });

  it('excludes native routes a JS-only route could outrank', () => {
    const selected = selectNativePaths(['/static/*', '/:a/:b', '/health']);
    expect([...selected]).toEqual(['/health']);
  });

  it('ignores a bare catch-all, which ranks below every route', () => {
    const selected = selectNativePaths(['*', '/users/:id', '/health']);
    expect([...selected].sort()).toEqual(['/health', '/users/:id']);
  });

  it('excludes native routes overlapped and outranked by forced JS-only paths', () => {
    const selected = selectNativePaths(['/users/:id', '/health'], ['/users/me']);
    expect([...selected]).toEqual(['/health']);
  });
});

describe('native routing through Bun.serve', () => {
  const app = useVectorApp();
  let baseUrl = '';

  async function start(register: () => void, config: Record<string, unknown> = {}) {
    register();
    const server = await app.vector.startServer({
      port: 0,
      hostname: '127.0.0.1',
      autoDiscover: false,
      reusePort: false,
      openapi: false,
      ...config,
    } as any);
    baseUrl = `http://127.0.0.1:${server.port}`;
  }

  it('serves params decoded, falls through for missing methods, and keeps the catch-all', async () => {
    expect.hasAssertions();
    await start(() => {
      app.vector.addRoute({ method: 'GET', path: '/users/:id', auth: false }, async (ctx: any) => ({
        id: ctx.params.id,
      }));
      app.vector.addRoute({ method: 'POST', path: '/:resource/:id', auth: false }, async (ctx: any) => ({
        resource: ctx.params.resource,
      }));
      app.vector.addRoute(
        { method: 'GET', path: '*', auth: false, rawResponse: true },
        async () => new Response('custom 404', { status: 404 })
      );
    });

    expect(await (await fetch(`${baseUrl}/users/a%20b`)).json()).toEqual({ id: 'a b' });
    // No POST on /users/:id: Bun falls through to the JS router, which finds /:resource/:id.
    expect(await (await fetch(`${baseUrl}/users/7`, { method: 'POST' })).json()).toEqual({ resource: 'users' });
    const missing = await fetch(`${baseUrl}/nope/missing/deep`);
    expect(missing.status).toBe(404);
    expect(await missing.text()).toBe('custom 404');
  });

  it("parses cookies from the header on native routes, not from Bun's CookieMap", async () => {
    expect.hasAssertions();
    await start(() => {
      app.vector.addRoute({ method: 'GET', path: '/me/:id', auth: false }, async (ctx: any) => ({
        cookies: ctx.cookies,
        query: ctx.query,
      }));
    });

    const res = await fetch(`${baseUrl}/me/1?tag=a&tag=b`, {
      headers: { cookie: 'session=first; encoded=a%20b; session=second' },
    });
    expect(await res.json()).toEqual({
      cookies: { session: 'second', encoded: 'a%20b' },
      query: { tag: ['a', 'b'] },
    });
  });

  it('answers CORS preflight for native routes', async () => {
    expect.hasAssertions();
    await start(
      () => {
        app.vector.addRoute({ method: 'GET', path: '/users/:id', auth: false }, async () => ({ ok: true }));
      },
      { cors: { origin: ['https://app.example.com'], credentials: true } }
    );

    const preflight = await fetch(`${baseUrl}/users/1`, {
      method: 'OPTIONS',
      headers: { origin: 'https://app.example.com' },
    });
    expect(preflight.status).toBe(204);
    expect(preflight.headers.get('access-control-allow-origin')).toBe('https://app.example.com');

    const res = await fetch(`${baseUrl}/users/1`, { headers: { origin: 'https://app.example.com' } });
    expect(res.headers.get('access-control-allow-origin')).toBe('https://app.example.com');
    expect(res.headers.get('access-control-allow-credentials')).toBe('true');
    expect(res.headers.get('vary')).toBe('Origin');
  });

  it('picks up routes added after the server started', async () => {
    expect.hasAssertions();
    await start(() => {
      app.vector.addRoute({ method: 'GET', path: '/users/:id', auth: false }, async () => ({ route: 'param' }));
    });
    expect(await (await fetch(`${baseUrl}/users/me`)).json()).toEqual({ route: 'param' });

    app.vector.addRoute({ method: 'GET', path: '/users/me', auth: false }, async () => ({ route: 'me' }));
    await Promise.resolve();

    expect(await (await fetch(`${baseUrl}/users/me`)).json()).toEqual({ route: 'me' });
    expect(await (await fetch(`${baseUrl}/users/2`)).json()).toEqual({ route: 'param' });
  });

  it('keeps the OpenAPI document ahead of a native param route', async () => {
    expect.hasAssertions();
    await start(
      () => {
        app.vector.addRoute({ method: 'GET', path: '/:slug', auth: false }, async () => ({ route: 'slug' }));
      },
      { openapi: { enabled: true } }
    );

    const doc = (await (await fetch(`${baseUrl}/openapi.json`)).json()) as { openapi: string };
    expect(doc.openapi).toBeDefined();
    expect(await (await fetch(`${baseUrl}/about`)).json()).toEqual({ route: 'slug' });
  });

  it('keeps static Response and overlapping param routes native under static CORS while preserving OPTIONS preflight', async () => {
    expect.hasAssertions();
    const originalStatic = new Response('static-me', { headers: { vary: 'Accept-Encoding' } });
    const originalRedirect = Response.redirect('https://example.com/target', 302);
    await start(
      () => {
        app.vector.getRouter().addStaticRoute('/users/me', originalStatic);
        app.vector.getRouter().addStaticRoute('/redir', originalRedirect);
        app.vector.addRoute({ method: 'GET', path: '/users/:id', auth: false }, async (ctx: any) => ({
          id: ctx.params.id,
        }));
        app.vector.addRoute({ method: 'GET', path: '/health', auth: false }, async () => ({ ok: true }));
      },
      { cors: { origin: 'https://app.example.com' } }
    );

    const nativeWithCors = app.vector.getRouter().getNativeRoutes({ corsEnabled: true });
    expect(Object.keys(nativeWithCors).sort()).toEqual(['/health', '/redir', '/users/:id', '/users/me']);

    // Bound as a non-OPTIONS method map so OPTIONS preflight falls through to appFetch.
    const staticMap = nativeWithCors['/users/me'] as Record<string, unknown>;
    expect(Object.keys(staticMap).sort()).toEqual(['DELETE', 'GET', 'HEAD', 'PATCH', 'POST', 'PUT']);
    expect(staticMap.OPTIONS).toBeUndefined();
    expect(staticMap.GET).toBeInstanceOf(Response);
    const stamped = staticMap.GET as Response;
    expect(stamped).not.toBe(originalStatic);
    expect(stamped.headers.get('access-control-allow-origin')).toBe('https://app.example.com');
    expect(stamped.headers.get('vary')).toBe('Accept-Encoding, Origin');
    // Original static response stays untouched for non-CORS callers.
    expect(originalStatic.headers.get('access-control-allow-origin')).toBeNull();
    expect(originalStatic.headers.get('vary')).toBe('Accept-Encoding');

    // Repeated GET, HEAD, and mutation methods all serve natively with static CORS headers.
    for (let i = 0; i < 2; i += 1) {
      const staticRes = await fetch(`${baseUrl}/users/me`, {
        headers: { origin: 'https://app.example.com' },
      });
      expect(staticRes.status).toBe(200);
      expect(await staticRes.text()).toBe('static-me');
      expect(staticRes.headers.get('access-control-allow-origin')).toBe('https://app.example.com');
      expect(staticRes.headers.get('vary')).toBe('Accept-Encoding, Origin');
    }

    const headRes = await fetch(`${baseUrl}/users/me`, {
      method: 'HEAD',
      headers: { origin: 'https://app.example.com' },
    });
    expect(headRes.status).toBe(200);
    expect(await headRes.text()).toBe('');
    expect(headRes.headers.get('access-control-allow-origin')).toBe('https://app.example.com');

    for (const method of ['POST', 'PUT', 'PATCH', 'DELETE']) {
      const res = await fetch(`${baseUrl}/users/me`, {
        method,
        headers: { origin: 'https://app.example.com' },
      });
      expect(res.status).toBe(200);
      expect(await res.text()).toBe('static-me');
      expect(res.headers.get('access-control-allow-origin')).toBe('https://app.example.com');
    }

    // OPTIONS CORS preflight (allowed origin) falls through to appFetch -> 204 with preflight headers.
    const allowedPreflight = await fetch(`${baseUrl}/users/me`, {
      method: 'OPTIONS',
      headers: {
        origin: 'https://app.example.com',
        'access-control-request-method': 'GET',
      },
    });
    expect(allowedPreflight.status).toBe(204);
    expect(await allowedPreflight.text()).toBe('');
    expect(allowedPreflight.headers.get('access-control-allow-origin')).toBe('https://app.example.com');
    expect(allowedPreflight.headers.get('access-control-allow-methods')).toBeTruthy();
    expect(allowedPreflight.headers.get('vary')).toBe('Origin');

    // OPTIONS CORS preflight (disallowed origin) -> 204 WITHOUT access-control-allow-origin.
    const disallowedPreflight = await fetch(`${baseUrl}/users/me`, {
      method: 'OPTIONS',
      headers: {
        origin: 'https://evil.example.com',
        'access-control-request-method': 'GET',
      },
    });
    expect(disallowedPreflight.status).toBe(204);
    expect(await disallowedPreflight.text()).toBe('');
    expect(disallowedPreflight.headers.get('access-control-allow-origin')).toBeNull();
    expect(disallowedPreflight.headers.get('vary')).toBe('Origin');

    // 302 static redirect: GET/HEAD return 302 + Location + static CORS, while OPTIONS preflight returns 204.
    const redirGet = await fetch(`${baseUrl}/redir`, {
      redirect: 'manual',
      headers: { origin: 'https://app.example.com' },
    });
    expect(redirGet.status).toBe(302);
    expect(redirGet.headers.get('location')).toBe('https://example.com/target');
    expect(redirGet.headers.get('access-control-allow-origin')).toBe('https://app.example.com');

    const redirHead = await fetch(`${baseUrl}/redir`, {
      method: 'HEAD',
      redirect: 'manual',
      headers: { origin: 'https://app.example.com' },
    });
    expect(redirHead.status).toBe(302);
    expect(redirHead.headers.get('location')).toBe('https://example.com/target');
    expect(redirHead.headers.get('access-control-allow-origin')).toBe('https://app.example.com');

    const redirPreflight = await fetch(`${baseUrl}/redir`, {
      method: 'OPTIONS',
      headers: {
        origin: 'https://app.example.com',
        'access-control-request-method': 'GET',
      },
    });
    expect(redirPreflight.status).toBe(204);
    expect(redirPreflight.headers.get('location')).toBeNull();
    expect(redirPreflight.headers.get('access-control-allow-origin')).toBe('https://app.example.com');

    // Bare OPTIONS (non-preflight) falls through to router.handle() and returns the static response + static CORS.
    const bareOptions = await fetch(`${baseUrl}/users/me`, { method: 'OPTIONS' });
    expect(bareOptions.status).toBe(200);
    expect(await bareOptions.text()).toBe('static-me');
    expect(bareOptions.headers.get('access-control-allow-origin')).toBe('https://app.example.com');

    const paramRes = await fetch(`${baseUrl}/users/42`, {
      headers: { origin: 'https://app.example.com' },
    });
    expect(paramRes.status).toBe(200);
    expect(await paramRes.json()).toEqual({ id: '42' });
    expect(paramRes.headers.get('access-control-allow-origin')).toBe('https://app.example.com');
  });

  it('keeps overlapping param routes off Bun native when a static Response stays on JS under dynamic CORS', async () => {
    expect.hasAssertions();
    await start(
      () => {
        app.vector.getRouter().addStaticRoute('/users/me', new Response('static-me'));
        app.vector.addRoute({ method: 'GET', path: '/users/:id', auth: false }, async (ctx: any) => ({
          id: ctx.params.id,
        }));
        app.vector.addRoute({ method: 'GET', path: '/health', auth: false }, async () => ({ ok: true }));
      },
      { cors: { origin: ['https://app.example.com', 'https://other.example.com'] } }
    );

    const nativeWithCors = app.vector.getRouter().getNativeRoutes({ corsEnabled: true });
    expect(Object.keys(nativeWithCors)).toEqual(['/health']);

    const nativeWithoutCors = app.vector.getRouter().getNativeRoutes({ corsEnabled: false });
    expect(Object.keys(nativeWithoutCors).sort()).toEqual(['/health', '/users/:id', '/users/me']);

    const staticRes = await fetch(`${baseUrl}/users/me`, {
      headers: { origin: 'https://app.example.com' },
    });
    expect(staticRes.status).toBe(200);
    expect(await staticRes.text()).toBe('static-me');
    expect(staticRes.headers.get('access-control-allow-origin')).toBe('https://app.example.com');

    const paramRes = await fetch(`${baseUrl}/users/42`, {
      headers: { origin: 'https://other.example.com' },
    });
    expect(paramRes.status).toBe(200);
    expect(await paramRes.json()).toEqual({ id: '42' });
    expect(paramRes.headers.get('access-control-allow-origin')).toBe('https://other.example.com');
  });

  it('excludes overlapping param routes when a more specific route has non-native-eligible handlers', () => {
    const router = app.vector.getRouter();
    router.route({ method: 'GET', path: '/items/:id', auth: false }, async () => ({ route: 'param' }));
    router.route({ method: 'GET', path: '/health', auth: false }, async () => ({ ok: true }));

    // Simulate a legacy (non-native-eligible) method entry registered directly in the route table.
    const table = router.getRouteTable();
    table['/items/special'] = { GET: () => new Response('legacy') } as any;

    const native = router.getNativeRoutes({ corsEnabled: false });
    expect(Object.keys(native)).toEqual(['/health']);
  });
});
