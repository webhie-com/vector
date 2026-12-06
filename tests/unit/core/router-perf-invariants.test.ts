import { afterEach, beforeEach, describe, expect, it, spyOn } from 'bun:test';
import { AuthManager } from '../../../src/auth/protected';
import { CacheManager } from '../../../src/cache/manager';
import { buildInputValidationPayload, validateInputSchema } from '../../../src/core/input-validation';
import { createContext } from '../../../src/core/request-pipeline';
import { getSortedRouteCacheParams } from '../../../src/core/route-cache';
import { RouteTable } from '../../../src/core/route-table';
import { VectorRouter } from '../../../src/core/router';
import { VectorServer } from '../../../src/core/server';
import { MiddlewareManager } from '../../../src/middleware/manager';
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
