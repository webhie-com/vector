import { afterEach, beforeEach, describe, expect, it, spyOn } from 'bun:test';
import { AuthManager } from '../../../src/auth/protected';
import { CacheManager } from '../../../src/cache/manager';
import { buildInputValidationPayload, validateInputSchema } from '../../../src/core/input-validation';
import { createContext } from '../../../src/core/request-pipeline';
import { getSortedRouteCacheParams } from '../../../src/core/route-cache';
import { RouteTable } from '../../../src/core/route-table';
import { VectorRouter } from '../../../src/core/router';
import { VectorServer } from '../../../src/core/server';
import { VectorError } from '../../../src/errors';
import { APIError, createResponse } from '../../../src/http';
import { MiddlewareManager } from '../../../src/middleware/manager';
import { getOpenAPIVersionedAssetBase } from '../../../src/openapi/assets';
import type { VectorRequest } from '../../../src/types';
import { setUrlParser } from '../../../src/utils/url-parse';

let middlewareManager: MiddlewareManager;
let authManager: AuthManager;
let cacheManager: CacheManager;
let router: VectorRouter;

/** Counts `new URL` constructions made through the injectable parser seam. */
let parseCount = 0;

beforeEach(() => {
  middlewareManager = new MiddlewareManager();
  authManager = new AuthManager();
  cacheManager = new CacheManager();
  router = new VectorRouter(middlewareManager, authManager, cacheManager);
  parseCount = 0;
  setUrlParser((url) => {
    parseCount += 1;
    return new URL(url);
  });
});

afterEach(() => {
  setUrlParser(null);
});

describe('VEC-16 single URL parse on the JS routing path', () => {
  it('parses the URL exactly once across handle() -> wrapHandler -> cache key', async () => {
    router.route({ method: 'GET', path: '/users/:id', expose: true, cache: 60 }, async () => ({ ok: true }));

    const response = await router.handle(new Request('http://localhost/users/7?a=1'));

    expect(response.status).toBe(200);
    expect(parseCount).toBe(1);
  });

  it('parses zero times when routing info is supplied (appFetch fast path)', async () => {
    router.route({ method: 'GET', path: '/users/:id', expose: true, cache: 60 }, async () => ({ ok: true }));

    const response = await router.handle(new Request('http://localhost/users/7?a=1'), {
      pathname: '/users/7',
      search: '?a=1',
    });

    expect(response.status).toBe(200);
    expect(parseCount).toBe(0);
  });

  it('parses exactly once across appFetch -> handle -> wrapHandler -> cache key on a real server', async () => {
    router.route(
      { method: 'GET', path: '/users/:id', expose: true, cache: 60 },
      async (context) => new Response(String(context.params.id))
    );
    const server = new VectorServer(router, { hostname: '127.0.0.1', port: 0, openapi: false });
    const started = await server.start();
    const port = started.port;

    try {
      // A trailing slash never matches Bun's native radix table, so this exercises the
      // JS fall-through: appFetch parses once and shares the result with every stage.
      const response = await fetch(`http://127.0.0.1:${String(port)}/users/7/`);
      expect(response.status).toBe(200);
      expect(await response.text()).toBe('7');
      expect(parseCount).toBe(1);
    } finally {
      await server.stop();
    }
  });

  it('reuses the supplied pathname/search for the default cache key without re-parsing', async () => {
    let handlerRuns = 0;
    router.route({ method: 'GET', path: '/items/:id', expose: true, cache: 60 }, async () => {
      handlerRuns += 1;
      return { id: handlerRuns };
    });

    const first = await router.handle(new Request('http://localhost/items/9?b=2&a=1'), {
      pathname: '/items/9',
      search: '?b=2&a=1',
    });
    const second = await router.handle(new Request('http://localhost/items/9?b=2&a=1'), {
      pathname: '/items/9',
      search: '?a=1&b=2',
    });

    expect(first.status).toBe(200);
    expect(second.status).toBe(200);
    // Same normalized key regardless of raw query order: the handler runs once (cache hit).
    expect(handlerRuns).toBe(1);
    expect(await second.json()).toEqual({ id: 1 });
  });
});

describe('VEC-16 lazy validation payload headers', () => {
  function proxiedRequest(url = 'http://localhost/x', init: RequestInit = { headers: { 'x-test': '1' } }) {
    const base = new Request(url, init);
    let entriesCalls = 0;
    const headers = new Proxy(base.headers, {
      get(target, prop) {
        if (prop === 'entries') {
          return () => {
            entriesCalls += 1;
            return target.entries();
          };
        }
        const value = (target as unknown as Record<string, unknown>)[prop as string];
        return typeof value === 'function' ? (value as (...args: unknown[]) => unknown).bind(target) : value;
      },
    });
    const request = {
      method: base.method,
      url: base.url,
      body: base.body,
      headers,
      clone: () => base.clone(),
    } as unknown as Request;
    return { request, entriesCalls: () => entriesCalls };
  }

  const headerlessSchema = {
    '~standard': {
      version: 1,
      validate: (value: Record<string, unknown>) => {
        if (!value.params || typeof value.params !== 'object') {
          return { issues: [{ message: 'params must be an object', path: ['params'] }] };
        }
        return { value };
      },
    },
  };

  it('builds the payload without touching headers.entries()', async () => {
    const { request, entriesCalls } = proxiedRequest();
    const context = createContext(request as unknown as VectorRequest, {});
    const options = { method: 'GET', path: '/x', expose: true } as any;

    const payload = await buildInputValidationPayload(context, options, {
      params: { id: '1' },
      query: { a: 'b' },
      cookies: { c: 'd' },
    });

    expect(entriesCalls()).toBe(0);
    expect(payload.params).toEqual({ id: '1' });
    expect(payload.query).toEqual({ a: 'b' });
    expect(payload.cookies).toEqual({ c: 'd' });
    expect(payload.body).toBeUndefined();

    expect(payload.headers).toEqual({ 'x-test': '1' });
    expect(entriesCalls()).toBe(1);

    // Memoized: a second read does not re-copy the headers.
    expect(payload.headers).toEqual({ 'x-test': '1' });
    expect(entriesCalls()).toBe(1);
  });

  it('never calls headers.entries() during validation of a header-less schema', async () => {
    const { request, entriesCalls } = proxiedRequest();
    const context = createContext(request as unknown as VectorRequest, {});
    const options = {
      method: 'GET',
      path: '/x',
      expose: true,
      schema: { input: headerlessSchema },
    } as any;

    const result = await validateInputSchema(context, options, { params: {}, query: {}, cookies: {} }, false);

    expect(result.response).toBeNull();
    expect(result.requiresBody).toBe(false);
    expect(entriesCalls()).toBe(0);
  });
});

describe('VEC-84 RouteTable, CORS state, and cache key invariants', () => {
  it('defers RouteTable sorting and bucket index rebuilds until first read', () => {
    const table = new RouteTable();
    const rebuildSpy = spyOn(table as any, 'rebuildMatcherIndex');
    try {
      table.getOrCreateMethodMap('/a/*').GET = () => new Response('wild');
      table.getOrCreateMethodMap('/a/:id').GET = () => new Response('param');
      table.getOrCreateMethodMap('/a/exact').GET = () => new Response('exact');

      // Zero index rebuilds during bulk registration.
      expect(rebuildSpy).toHaveBeenCalledTimes(0);

      // First read triggers exactly one sort + bucket rebuild.
      expect(table.routeMatchers.map((m) => m.path)).toEqual(['/a/exact', '/a/:id', '/a/*']);
      expect(rebuildSpy).toHaveBeenCalledTimes(1);

      // Subsequent reads do not rebuild again.
      expect(table.collectAllowedMethods('/a/exact', 'POST')).toEqual(['GET', 'HEAD', 'OPTIONS']);
      expect([...table.candidates('/a/exact', 'GET')].length).toBeGreaterThan(0);
      expect(rebuildSpy).toHaveBeenCalledTimes(1);
    } finally {
      rebuildSpy.mockRestore();
    }
  });

  it('collectAllowedMethods only probes the matching segment-count bucket plus multiSegmentMatchers', () => {
    const table = new RouteTable();
    table.getOrCreateMethodMap('/one').GET = () => new Response('1');
    table.getOrCreateMethodMap('/two/:id').POST = () => new Response('2');
    table.getOrCreateMethodMap('/three/a/b').PUT = () => new Response('3');
    table.getOrCreateMethodMap('/files/:path+').DELETE = () => new Response('greedy');

    // Warm matcher index, then spy on each matcher's regex.test.
    const matchers = table.routeMatchers;
    const testSpies = new Map<string, ReturnType<typeof spyOn>>();
    for (const matcher of matchers) {
      testSpies.set(matcher.path, spyOn(matcher.regex, 'test'));
    }

    try {
      // Request has 2 segments (`/two/42`): should NOT test 1-segment `/one` or 3-segment `/three/a/b`.
      const allowed = table.collectAllowedMethods('/two/42', 'GET');
      expect(allowed).toEqual(['OPTIONS', 'POST']);
      expect(testSpies.get('/one')).not.toHaveBeenCalled();
      expect(testSpies.get('/three/a/b')).not.toHaveBeenCalled();
      expect(testSpies.get('/two/:id')).toHaveBeenCalledTimes(1);
      expect(testSpies.get('/files/:path+')).toHaveBeenCalledTimes(1);

      // Greedy route still matched across arbitrary segment counts.
      expect(table.collectAllowedMethods('/files/a/b/c/d', 'GET')).toEqual(['DELETE', 'OPTIONS']);
    } finally {
      for (const spy of testSpies.values()) {
        spy.mockRestore();
      }
    }
  });

  it('reuses cached CorsRuntimeState objects on VectorRouter and VectorServer across accesses', () => {
    const server = new VectorServer(router, {
      cors: { origin: ['https://a.example', 'https://b.example'], credentials: true },
    });

    const routerState1 = (router as any).corsState;
    const routerState2 = (router as any).corsState;
    expect(routerState1).toBe(routerState2);

    const serverState1 = (server as any).corsState;
    const serverState2 = (server as any).corsState;
    expect(serverState1).toBe(serverState2);

    // Updating CORS headers replaces the cached state object.
    router.setCorsHeaders([['access-control-allow-origin', '*']]);
    const routerState3 = (router as any).corsState;
    expect(routerState3).not.toBe(routerState1);
    expect((router as any).corsState).toBe(routerState3);
  });

  it('orders route cache params deterministically by UTF-16 code point', () => {
    const sorted = getSortedRouteCacheParams({
      params: { b: '2', Z: '0', a: '1' },
    } as any);
    expect(sorted).toEqual([
      ['Z', '0'],
      ['a', '1'],
      ['b', '2'],
    ]);
  });
});

describe('VEC-65 per-route pipeline specialization', () => {
  it('returns a synchronous Response on fast-path sync handlers and skips executeBefore/executeFinally', async () => {
    const beforeSpy = spyOn(middlewareManager, 'executeBefore');
    const finallySpy = spyOn(middlewareManager, 'executeFinally');

    try {
      router.setCorsHeaders([['access-control-allow-origin', '*']]);
      router.route({ method: 'GET', path: '/fast', expose: true }, (ctx) => ({
        ok: true,
        q: ctx.query.x ?? null,
      }));
      router.route({ method: 'POST', path: '/fast-raw', expose: true, rawRequest: true }, () => ({ raw: true }));

      const native = router.getNativeRoutes({ corsEnabled: true });
      const getHandler = (native['/fast'] as Record<string, (req: Request) => Response | Promise<Response>>).GET!;
      const postHandler = (native['/fast-raw'] as Record<string, (req: Request) => Response | Promise<Response>>).POST!;

      // Sync handler takes the dedicated fast path with zero Promise allocation.
      const syncResult = getHandler(new Request('http://localhost/fast?x=hello'));
      expect(syncResult).toBeInstanceOf(Response);
      const syncRes = syncResult as Response;
      expect(syncRes.status).toBe(200);
      expect(syncRes.headers.get('content-type')).toBe('application/json');
      expect(syncRes.headers.get('access-control-allow-origin')).toBe('*');
      expect(await syncRes.json()).toEqual({ ok: true, q: 'hello' });

      // HEAD on a fast-path GET route gets the GET response with CORS; Bun's server drops the body
      // on the wire and sends its Content-Length (VEC-130).
      const headResult = getHandler(new Request('http://localhost/fast', { method: 'HEAD' }));
      expect(headResult).toBeInstanceOf(Response);
      const headRes = headResult as Response;
      expect(headRes.status).toBe(200);
      expect(headRes.headers.get('content-type')).toBe('application/json');
      expect(headRes.headers.get('access-control-allow-origin')).toBe('*');
      expect(await headRes.json()).toEqual({ ok: true, q: null });

      // POST with rawRequest: true and no bodyLimit also takes the sync fast path.
      const rawPostResult = postHandler(new Request('http://localhost/fast-raw', { method: 'POST' }));
      expect(rawPostResult).toBeInstanceOf(Response);
      expect(await (rawPostResult as Response).json()).toEqual({ raw: true });

      expect(beforeSpy).not.toHaveBeenCalled();
      expect(finallySpy).not.toHaveBeenCalled();
    } finally {
      beforeSpy.mockRestore();
      finallySpy.mockRestore();
    }
  });

  it('guards executeBefore/executeFinally on full-pipeline routes when no middleware is registered', async () => {
    const beforeSpy = spyOn(middlewareManager, 'executeBefore');
    const finallySpy = spyOn(middlewareManager, 'executeFinally');

    try {
      router.route({ method: 'POST', path: '/items', expose: true }, async (ctx) => ({
        received: ctx.content,
      }));
      router.route({ method: 'GET', path: '/cached', expose: true, cache: 60 }, async () => ({ cached: true }));

      const postRes = await router.handle(
        new Request('http://localhost/items', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ name: 'widget' }),
        })
      );
      expect(postRes.status).toBe(200);
      expect(await postRes.json()).toEqual({ received: { name: 'widget' } });

      const cachedRes = await router.handle(new Request('http://localhost/cached'));
      expect(cachedRes.status).toBe(200);
      expect(await cachedRes.json()).toEqual({ cached: true });

      const notFoundRes = await router.handle(new Request('http://localhost/does-not-exist'));
      expect(notFoundRes.status).toBe(404);

      expect(beforeSpy).not.toHaveBeenCalled();
      expect(finallySpy).not.toHaveBeenCalled();
    } finally {
      beforeSpy.mockRestore();
      finallySpy.mockRestore();
    }
  });

  it('matches full-pipeline error handling on fast-path sync and async routes with CORS', async () => {
    router.setCorsHeaders([['access-control-allow-origin', 'https://app.example.com']]);

    router.route({ method: 'GET', path: '/throw-response-sync', expose: true }, () => {
      throw APIError.conflict('already exists');
    });
    router.route({ method: 'GET', path: '/throw-response-async', expose: true }, async () => {
      throw APIError.conflict('already exists');
    });
    router.route({ method: 'GET', path: '/throw-vector-sync', expose: true }, () => {
      throw new VectorError('missing item', 'NOT_FOUND', 404);
    });
    router.route({ method: 'GET', path: '/throw-vector-async', expose: true }, async () => {
      throw new VectorError('missing item', 'NOT_FOUND', 404);
    });
    router.route({ method: 'GET', path: '/throw-error-sync', expose: true }, () => {
      throw new Error('sensitive db detail');
    });
    router.route({ method: 'GET', path: '/throw-error-async', expose: true }, async () => {
      throw new Error('sensitive db detail');
    });

    router.setDevelopmentMode(false);
    for (const path of ['/throw-response-sync', '/throw-response-async']) {
      const res = await router.handle(new Request(`http://localhost${path}`));
      expect(res.status).toBe(409);
      expect(res.headers.get('access-control-allow-origin')).toBe('https://app.example.com');
      expect((await res.json()) as Record<string, unknown>).toMatchObject({
        error: true,
        message: 'already exists',
        statusCode: 409,
      });
    }

    for (const path of ['/throw-vector-sync', '/throw-vector-async']) {
      const res = await router.handle(new Request(`http://localhost${path}`));
      expect(res.status).toBe(404);
      expect(res.headers.get('access-control-allow-origin')).toBe('https://app.example.com');
      expect((await res.json()) as Record<string, unknown>).toMatchObject({
        error: true,
        message: 'missing item',
        statusCode: 404,
      });
    }

    for (const path of ['/throw-error-sync', '/throw-error-async']) {
      const prodRes = await router.handle(new Request(`http://localhost${path}`));
      expect(prodRes.status).toBe(500);
      expect(prodRes.headers.get('access-control-allow-origin')).toBe('https://app.example.com');
      expect((await prodRes.json()) as Record<string, unknown>).toMatchObject({
        error: true,
        message: 'Internal Server Error',
        statusCode: 500,
      });
    }

    router.setDevelopmentMode(true);
    for (const path of ['/throw-error-sync', '/throw-error-async']) {
      const devRes = await router.handle(new Request(`http://localhost${path}`));
      expect(devRes.status).toBe(500);
      expect(devRes.headers.get('access-control-allow-origin')).toBe('https://app.example.com');
      expect((await devRes.json()) as Record<string, unknown>).toMatchObject({
        error: true,
        message: 'sensitive db detail',
        statusCode: 500,
      });
    }
  });

  it('honors late-added before/finally middleware and late-added checkpointGateway on fast-path routes', async () => {
    router.route({ method: 'GET', path: '/late-hooks', expose: true }, (ctx) => ({
      source: 'live',
      fromBefore: ctx.state.tag ?? null,
    }));

    // Baseline fast path (no middleware, no checkpoint gateway).
    const baseRes = await router.handle(new Request('http://localhost/late-hooks'));
    expect(await baseRes.json()).toEqual({ source: 'live', fromBefore: null });

    // Late-added before middleware runs on the already-registered fast-path route.
    middlewareManager.addBefore((ctx) => {
      ctx.state.tag = 'before-ran';
    });
    const withBefore = await router.handle(new Request('http://localhost/late-hooks'));
    expect(await withBefore.json()).toEqual({ source: 'live', fromBefore: 'before-ran' });

    // Late-added finally middleware runs too.
    middlewareManager.addFinally((res) => {
      res.headers.set('x-finally', 'applied');
      return res;
    });
    const withBoth = await router.handle(new Request('http://localhost/late-hooks'));
    expect(withBoth.headers.get('x-finally')).toBe('applied');
    expect(await withBoth.json()).toEqual({ source: 'live', fromBefore: 'before-ran' });

    // Clearing middleware restores the sync fast path.
    middlewareManager.clear();
    const native = router.getNativeRoutes({ corsEnabled: false });
    const handler = (native['/late-hooks'] as Record<string, (req: Request) => Response | Promise<Response>>).GET!;
    const afterClear = handler(new Request('http://localhost/late-hooks'));
    expect(afterClear).toBeInstanceOf(Response);
    expect((afterClear as Response).headers.get('x-finally')).toBeNull();

    // Late-added checkpoint gateway intercepts the already-registered fast-path route.
    router.setCheckpointGateway({
      handle: async () => Response.json({ source: 'checkpoint' }),
      getRequestedVersion: (req: Request) => req.headers.get('x-vector-checkpoint-version'),
    } as any);
    const viaGateway = await router.handle(
      new Request('http://localhost/late-hooks', { headers: { 'x-vector-checkpoint-version': '1.0.0' } })
    );
    expect(await viaGateway.json()).toEqual({ source: 'checkpoint' });
  });

  it('re-wraps pre-registered routes when setRouteBooleanDefaults changes auth, expose, or rawResponse', async () => {
    authManager.setProtectedHandler(async (ctx) => {
      if (!ctx.request.headers.get('authorization')) {
        throw new Error('missing');
      }
      return { id: 'u1' } as any;
    });

    router.route({ method: 'GET', path: '/pre-reg' }, () => 'plain-or-json');

    // Initially exposed, no auth, JSON response (fast path).
    const beforeDefaults = await router.handle(new Request('http://localhost/pre-reg'));
    expect(beforeDefaults.status).toBe(200);
    expect(beforeDefaults.headers.get('content-type')).toBe('application/json');
    expect(await beforeDefaults.json()).toBe('plain-or-json');

    // Applying defaults.route updates and re-wraps the already-registered route.
    router.setRouteBooleanDefaults({ auth: true, rawResponse: true });

    const unauth = await router.handle(new Request('http://localhost/pre-reg'));
    expect(unauth.status).toBe(401);

    const authed = await router.handle(
      new Request('http://localhost/pre-reg', { headers: { authorization: 'Bearer ok' } })
    );
    expect(authed.status).toBe(200);
    expect(authed.headers.get('content-type')).toBe('text/plain;charset=utf-8');
    expect(await authed.text()).toBe('plain-or-json');

    // Applying expose: false to another pre-registered route blocks it with 403.
    const router2 = new VectorRouter(new MiddlewareManager(), new AuthManager(), new CacheManager());
    router2.route({ method: 'GET', path: '/hidden-later' }, () => ({ ok: true }));
    router2.setRouteBooleanDefaults({ expose: false });
    const forbidden = await router2.handle(new Request('http://localhost/hidden-later'));
    expect(forbidden.status).toBe(403);
  });
});

describe('VEC-65 Response.json fast path in createResponse', () => {
  it('uses Response.json on the default JSON path while preserving exact content-type and edge cases', async () => {
    const jsonSpy = spyOn(Response, 'json');
    try {
      const undefRes = createResponse(200, undefined);
      expect(undefRes.status).toBe(200);
      expect(undefRes.headers.get('content-type')).toBe('application/json');
      expect(await undefRes.text()).toBe('null');

      const createdRes = createResponse(201, { a: 1 });
      expect(createdRes.status).toBe(201);
      expect(createdRes.headers.get('content-type')).toBe('application/json');
      expect(await createdRes.json()).toEqual({ a: 1 });

      const explicitJsonRes = createResponse(200, { b: 2 }, 'application/json');
      expect(explicitJsonRes.status).toBe(200);
      expect(explicitJsonRes.headers.get('content-type')).toBe('application/json');
      expect(await explicitJsonRes.json()).toEqual({ b: 2 });

      expect(jsonSpy).toHaveBeenCalledTimes(3);

      // Mutating headers on one response must not leak into subsequent calls.
      createdRes.headers.set('x-leaked', '1');
      const isolatedRes = createResponse(200, { c: 3 });
      expect(isolatedRes.headers.get('x-leaked')).toBeNull();
      expect(isolatedRes.headers.get('content-type')).toBe('application/json');

      // BigInt falls back to stringifyData cleanly on TypeError.
      const bigIntRes = createResponse(200, { big: 1n });
      expect(bigIntRes.status).toBe(200);
      expect(bigIntRes.headers.get('content-type')).toBe('application/json');
      expect(await bigIntRes.json()).toEqual({ big: '1' });

      // 204 stays null-body with no default content-type.
      const noContentRes = createResponse(204);
      expect(noContentRes.status).toBe(204);
      expect(noContentRes.body).toBeNull();
      expect(noContentRes.headers.get('content-type')).toBeNull();
      expect(await noContentRes.text()).toBe('');
    } finally {
      jsonSpy.mockRestore();
    }
  });
});

describe('VEC-65 static-CORS static routes and direct native OpenAPI routes', () => {
  it('stamps static CORS headers onto non-OPTIONS method maps in getNativeRoutes and handles immutable headers', async () => {
    const redirectStatic = Response.redirect('https://example.com/target', 302);
    router.addStaticRoute('/redir', redirectStatic);
    router.setCorsHeaders([
      ['access-control-allow-origin', 'https://app.example.com'],
      ['vary', 'Origin'],
    ]);

    const native = router.getNativeRoutes({ corsEnabled: true });
    const methodMap = native['/redir'] as Record<string, unknown>;
    expect(methodMap).toBeDefined();
    expect(Object.keys(methodMap).sort()).toEqual(['DELETE', 'GET', 'HEAD', 'PATCH', 'POST', 'PUT']);
    expect(methodMap.OPTIONS).toBeUndefined();
    expect(methodMap.GET).toBeInstanceOf(Response);
    const stamped = methodMap.GET as Response;
    expect(methodMap.HEAD).toBe(stamped);
    expect(methodMap.POST).toBe(stamped);
    expect(stamped.status).toBe(302);
    expect(stamped.headers.get('location')).toBe('https://example.com/target');
    expect(stamped.headers.get('access-control-allow-origin')).toBe('https://app.example.com');
    expect(stamped.headers.get('vary')).toBe('Origin');
    expect(redirectStatic.headers.get('access-control-allow-origin')).toBeNull();

    // Without CORS, the bare Response stays directly in the native table.
    const nativeNoCors = router.getNativeRoutes({ corsEnabled: false });
    expect(nativeNoCors['/redir']).toBe(redirectStatic);

    // Dynamic CORS (corsHeadersEntries === null) keeps static routes off the native table.
    router.setCorsHeaders(null);
    const nativeDynamic = router.getNativeRoutes({ corsEnabled: true });
    expect(nativeDynamic['/redir']).toBeUndefined();
  });

  it('serves static-CORS static routes natively with zero URL parses while falling through for OPTIONS preflight', async () => {
    router.addStaticRoute('/static-ok', new Response('hello', { headers: { 'content-type': 'text/plain' } }));
    router.addStaticRoute('/static-redir', Response.redirect('https://example.com/next', 302));

    const server = new VectorServer(router, {
      hostname: '127.0.0.1',
      port: 0,
      openapi: false,
      cors: { origin: 'https://app.example.com' },
    });
    const started = await server.start();
    const baseUrl = `http://127.0.0.1:${String(started.port)}`;

    try {
      // GET and HEAD on static routes hit Bun natively (0 parseUrl calls).
      const getRes = await fetch(`${baseUrl}/static-ok`);
      expect(getRes.status).toBe(200);
      expect(await getRes.text()).toBe('hello');
      expect(getRes.headers.get('access-control-allow-origin')).toBe('https://app.example.com');

      const headRes = await fetch(`${baseUrl}/static-ok`, { method: 'HEAD' });
      expect(headRes.status).toBe(200);
      expect(await headRes.text()).toBe('');
      expect(headRes.headers.get('access-control-allow-origin')).toBe('https://app.example.com');

      const redirRes = await fetch(`${baseUrl}/static-redir`, { redirect: 'manual' });
      expect(redirRes.status).toBe(302);
      expect(redirRes.headers.get('location')).toBe('https://example.com/next');
      expect(redirRes.headers.get('access-control-allow-origin')).toBe('https://app.example.com');

      expect(parseCount).toBe(0);

      // OPTIONS preflight (allowed & disallowed origins) falls through to appFetch -> 204 (not 200 or 302).
      const preflightOk = await fetch(`${baseUrl}/static-redir`, {
        method: 'OPTIONS',
        headers: { origin: 'https://app.example.com', 'access-control-request-method': 'GET' },
      });
      expect(preflightOk.status).toBe(204);
      expect(preflightOk.headers.get('access-control-allow-origin')).toBe('https://app.example.com');

      const preflightDenied = await fetch(`${baseUrl}/static-ok`, {
        method: 'OPTIONS',
        headers: { origin: 'https://blocked.example.com', 'access-control-request-method': 'GET' },
      });
      expect(preflightDenied.status).toBe(204);
      expect(preflightDenied.headers.get('access-control-allow-origin')).toBeNull();
      expect(preflightDenied.headers.get('vary')).toBe('Origin');

      // Bare OPTIONS falls through to router.handle() and serves the cloned static response + static CORS.
      const bareOptions = await fetch(`${baseUrl}/static-ok`, { method: 'OPTIONS' });
      expect(bareOptions.status).toBe(200);
      expect(await bareOptions.text()).toBe('hello');
      expect(bareOptions.headers.get('access-control-allow-origin')).toBe('https://app.example.com');
    } finally {
      await server.stop();
    }
  });

  it('binds OpenAPI, docs, and asset paths directly in buildNativeRoutes without invoking appFetch or parseUrl', async () => {
    router.route({ method: 'GET', path: '/items/:id', expose: true }, () => ({ ok: true }));
    const server = new VectorServer(router, {
      hostname: '127.0.0.1',
      port: 0,
      openapi: { enabled: true, docs: { enabled: true } },
      cors: { origin: 'https://docs.example.com' },
    });

    let appFetchCalls = 0;
    const fakeAppFetch = async () => {
      appFetchCalls += 1;
      return new Response('appFetch', { status: 500 });
    };

    const nativeRoutes = (server as any).buildNativeRoutes(fakeAppFetch) as Record<
      string,
      Record<string, (req: Request) => Response | Promise<Response>>
    >;

    const assetBase = getOpenAPIVersionedAssetBase();
    const cssPath = `${assetBase}/docs.css`;
    for (const path of ['/openapi.json', '/docs', '/docs/openapi.json', cssPath]) {
      expect(nativeRoutes[path]).toBeDefined();
      expect(typeof nativeRoutes[path]?.GET).toBe('function');
      expect(typeof nativeRoutes[path]?.HEAD).toBe('function');
      expect(nativeRoutes[path]?.GET).not.toBe(fakeAppFetch);
      expect(nativeRoutes[path]?.HEAD).not.toBe(fakeAppFetch);
    }

    const specRes = await nativeRoutes['/openapi.json']!.GET!(new Request('http://localhost/openapi.json'));
    expect(specRes.status).toBe(200);
    expect(specRes.headers.get('access-control-allow-origin')).toBe('https://docs.example.com');
    const doc = (await specRes.json()) as { openapi: string };
    expect(doc.openapi).toBeDefined();

    const headSpec = await nativeRoutes['/openapi.json']!.HEAD!(
      new Request('http://localhost/openapi.json', { method: 'HEAD' })
    );
    expect(headSpec.status).toBe(200);
    expect(headSpec.body).toBeNull();
    expect(headSpec.headers.get('etag')).toBe(specRes.headers.get('etag'));

    expect(appFetchCalls).toBe(0);
    expect(parseCount).toBe(0);
  });

  it('serves native OpenAPI/docs/assets over live Bun.serve with zero URL parses, ETag 304, gzip, CORS, and OPTIONS preflight', async () => {
    router.route({ method: 'GET', path: '/items/:id', expose: true }, () => ({ ok: true }));
    const server = new VectorServer(router, {
      hostname: '127.0.0.1',
      port: 0,
      openapi: { enabled: true, docs: { enabled: true } },
      cors: { origin: ['https://docs.example.com'], credentials: true },
    });
    const started = await server.start();
    const baseUrl = `http://127.0.0.1:${String(started.port)}`;
    const assetBase = getOpenAPIVersionedAssetBase();
    const cssPath = `${assetBase}/docs.css`;

    try {
      const originHeaders = { origin: 'https://docs.example.com' };

      // 1. GET /openapi.json (identity + CORS) -> 0 URL parses.
      const specRes = await fetch(`${baseUrl}/openapi.json`, {
        headers: { ...originHeaders, 'accept-encoding': 'identity' },
      });
      expect(specRes.status).toBe(200);
      expect(specRes.headers.get('access-control-allow-origin')).toBe('https://docs.example.com');
      expect(specRes.headers.get('access-control-allow-credentials')).toBe('true');
      const etag = specRes.headers.get('etag');
      expect(etag).toBeTruthy();
      expect(((await specRes.json()) as { openapi: string }).openapi).toBeDefined();

      // 2. HEAD /openapi.json -> empty body, matching ETag, CORS headers, 0 URL parses.
      const headRes = await fetch(`${baseUrl}/openapi.json`, {
        method: 'HEAD',
        headers: { ...originHeaders, 'accept-encoding': 'identity' },
      });
      expect(headRes.status).toBe(200);
      expect(await headRes.text()).toBe('');
      expect(headRes.headers.get('etag')).toBe(etag);
      expect(headRes.headers.get('access-control-allow-origin')).toBe('https://docs.example.com');

      // 3. ETag / If-None-Match -> 304 Not Modified with CORS headers, 0 URL parses.
      const notModified = await fetch(`${baseUrl}/openapi.json`, {
        headers: { ...originHeaders, 'accept-encoding': 'identity', 'if-none-match': etag! },
      });
      expect(notModified.status).toBe(304);
      expect(await notModified.text()).toBe('');
      expect(notModified.headers.get('access-control-allow-origin')).toBe('https://docs.example.com');

      // 4. Gzip negotiation on /docs and versioned asset -> 0 URL parses.
      const docsGzip = await fetch(`${baseUrl}/docs`, {
        headers: { ...originHeaders, 'accept-encoding': 'gzip' },
      });
      expect(docsGzip.status).toBe(200);
      expect(docsGzip.headers.get('etag')).toMatch(/-gzip"$/);
      expect(docsGzip.headers.get('access-control-allow-origin')).toBe('https://docs.example.com');
      expect(await docsGzip.text()).toContain('Vector');

      const docsSpecRes = await fetch(`${baseUrl}/docs/openapi.json`, { headers: originHeaders });
      expect(docsSpecRes.status).toBe(200);
      expect(docsSpecRes.headers.get('access-control-allow-origin')).toBe('https://docs.example.com');

      const cssRes = await fetch(`${baseUrl}${cssPath}`, {
        headers: { ...originHeaders, 'accept-encoding': 'gzip' },
      });
      expect(cssRes.status).toBe(200);
      expect(cssRes.headers.get('content-type')).toContain('text/css');
      expect(cssRes.headers.get('access-control-allow-origin')).toBe('https://docs.example.com');

      // Every single GET/HEAD OpenAPI, docs, and versioned asset hit ran natively without parseUrl.
      expect(parseCount).toBe(0);

      // 5. OPTIONS CORS preflight on OpenAPI & docs paths still falls through to appFetch -> 204 + CORS.
      for (const path of ['/openapi.json', '/docs', '/docs/openapi.json', cssPath]) {
        const preflight = await fetch(`${baseUrl}${path}`, {
          method: 'OPTIONS',
          headers: {
            origin: 'https://docs.example.com',
            'access-control-request-method': 'GET',
          },
        });
        expect(preflight.status).toBe(204);
        expect(preflight.headers.get('access-control-allow-origin')).toBe('https://docs.example.com');
        expect(preflight.headers.get('access-control-allow-credentials')).toBe('true');
      }
    } finally {
      await server.stop();
    }
  });
});
