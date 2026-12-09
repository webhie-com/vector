import { describe, expect, it, spyOn } from 'bun:test';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { z } from 'zod';
import { ConfigLoader } from '../../../src/core/config-loader';
import {
  extractAuthHandler,
  extractCacheHandler,
  normalizeCorsConfig,
  normalizePort,
  normalizeVectorConfig,
} from '../../../src/core/config-normalizer';
import {
  isLegacyRouteEntry,
  isRouteDefinition,
  isStaticRouteModuleDescriptor,
  normalizeDefaultRoutePath,
  registerStaticRoutes,
} from '../../../src/core/static-routes';
import { Vector } from '../../../src/core/vector';
import { VectorRuntime } from '../../../src/core/vector-runtime';
import { createResponse, depRoute, route, routeGroup } from '../../../src/http';
import { startVector } from '../../../src/start-vector';
import { startVector as startStaticVector } from '../../../src/static';
import { AuthKind, type LegacyRouteEntry, ROUTE_GROUP_KIND, type VectorConfigSchema } from '../../../src/types';
import { setLogSink } from '../../../src/utils/logger';
import { tempDir } from '../../helpers/tmp';

describe('config-normalizer', () => {
  it('normalizes VectorConfigSchema fields, string ports, boolean cors, and after -> finally', () => {
    const beforeFn = () => {};
    const afterFn = (res: Response) => res;
    const authFn = () => ({ id: 'u1' });
    const cacheFn = async (_k: string, factory: () => Promise<unknown>) => factory();

    const schema: VectorConfigSchema = {
      port: '4321',
      hostname: '127.0.0.1',
      reusePort: true,
      development: false,
      routesDir: './api',
      routeExcludePatterns: ['*.skip.ts'],
      strictRouteLoading: true,
      idleTimeout: 30,
      maxRequestBodySize: 2048,
      defaults: { route: { auth: AuthKind.HttpBearer, expose: true } },
      cors: true,
      before: [beforeFn],
      after: [afterFn],
      auth: authFn,
      cache: cacheFn,
      openapi: { enabled: true },
    };

    const normalized = normalizeVectorConfig(schema);
    expect(normalized.port).toBe(4321);
    expect(normalized.hostname).toBe('127.0.0.1');
    expect(normalized.reusePort).toBe(true);
    expect(normalized.development).toBe(false);
    expect(normalized.routesDir).toBe('./api');
    expect(normalized.routeExcludePatterns).toEqual(['*.skip.ts']);
    expect(normalized.strictRouteLoading).toBe(true);
    expect(normalized.idleTimeout).toBe(30);
    expect(normalized.maxRequestBodySize).toBe(2048);
    expect(normalized.defaults).toEqual({ route: { auth: AuthKind.HttpBearer, expose: true } });
    expect(normalized.cors).toEqual({
      origin: '*',
      credentials: false,
      allowHeaders: 'Content-Type, Authorization',
      allowMethods: 'GET, POST, PUT, PATCH, DELETE, OPTIONS',
      exposeHeaders: 'Authorization',
      maxAge: 86400,
    });
    expect(normalized.before).toEqual([beforeFn]);
    expect(normalized.finally).toEqual([afterFn]);
    expect(extractAuthHandler(schema)).toBe(authFn);
    expect(extractCacheHandler(schema)).toBe(cacheFn);
  });

  it('combines after + finally when both are provided, preserves cors: false, and leaves omitted fields undefined', () => {
    const a = (res: Response) => res;
    const f = (res: Response) => res;
    const combined = normalizeVectorConfig({ after: [a], finally: [f], cors: false });
    expect(combined.finally).toEqual([a, f]);
    expect(combined.cors).toBe(false);
    expect('routesDir' in combined).toBe(false);
    expect('autoDiscover' in combined).toBe(false);

    expect(normalizeVectorConfig(null)).toEqual({});
    expect(normalizeVectorConfig(undefined)).toEqual({});
    expect(extractAuthHandler(null)).toBeUndefined();
    expect(extractCacheHandler(undefined)).toBeUndefined();
    expect(normalizeCorsConfig(undefined)).toBeUndefined();
  });

  it('validates port bounds and rejects non-integer port strings', () => {
    expect(normalizePort(undefined)).toBeUndefined();
    expect(normalizePort(null)).toBeUndefined();
    expect(normalizePort(0)).toBe(0);
    expect(normalizePort('65535')).toBe(65535);
    for (const bad of ['', '   ', '-1', '65536', '3000abc', 3.14, Number.NaN, {} as any]) {
      expect(() => normalizePort(bad)).toThrow(/Invalid port/);
    }
  });
});

describe('static-routes helper', () => {
  it('identifies route definitions, legacy tuples, and module descriptors accurately', () => {
    const def = route({ method: 'GET', path: '/ok' }, () => ({ ok: true }));
    const legacy: LegacyRouteEntry = ['GET', /^\/legacy$/, [() => new Response('legacy')], '/legacy'];
    const descriptor = { defaultPath: '/health', module: { default: () => 'ok' } };

    expect(isRouteDefinition(def)).toBe(true);
    expect(isRouteDefinition(legacy)).toBe(false);
    expect(isRouteDefinition(null)).toBe(false);

    expect(isLegacyRouteEntry(legacy)).toBe(true);
    expect(isLegacyRouteEntry(['GET', /^\/a$/, []])).toBe(false);
    expect(isLegacyRouteEntry(def)).toBe(false);

    expect(isStaticRouteModuleDescriptor(descriptor)).toBe(true);
    expect(isStaticRouteModuleDescriptor({ defaultPath: '/x', module: {}, extra: 1 })).toBe(false);
    expect(isStaticRouteModuleDescriptor(def)).toBe(false);

    expect(normalizeDefaultRoutePath('health')).toBe('/health');
    expect(normalizeDefaultRoutePath('/health')).toBe('/health');
    expect(normalizeDefaultRoutePath('/')).toBe('/');
    expect(normalizeDefaultRoutePath('  ')).toBe('/');
  });

  it('registers RouteDefinition, depRoute, LegacyRouteEntry, namespace objects, and { defaultPath, module } descriptors', async () => {
    const runtime = new VectorRuntime();
    const router = runtime.getRouter();

    const directRoute = route(
      {
        method: 'POST',
        path: '/validated',
        schema: { input: z.object({ body: z.object({ count: z.number() }) }) },
      },
      (ctx) => ({ doubled: ctx.validatedInput.body.count * 2 })
    );
    const deprecatedRoute = depRoute({ method: 'GET', path: '/old' }, () => ({ deprecated: true }));
    const directLegacy: LegacyRouteEntry = [
      'GET',
      /^\/direct-legacy$/,
      [() => new Response('direct-legacy')],
      '/direct-legacy',
    ];
    const noPathLegacy: LegacyRouteEntry = ['GET', /^\/no-path$/, [() => new Response('nope')]];

    const namespaceModA = {
      list: route({ method: 'GET', path: '/mod-a' }, () => ({ from: 'a' })),
      helper: () => 'ignored',
      constant: 42,
      default: route({ method: 'GET', path: '/mod-a-default' }, () => ({ from: 'a-default' })),
    };
    const namespaceModB = {
      list: route({ method: 'GET', path: '/mod-b' }, () => ({ from: 'b' })),
      legacyExport: [
        'GET',
        /^\/mod-b-legacy$/,
        [() => new Response('mod-b-legacy')],
        '/mod-b-legacy',
      ] as LegacyRouteEntry,
    };
    const descriptorWithDefaultFn = {
      defaultPath: '/fn-default',
      module: {
        default: () => createResponse(200, { from: 'default-fn' }),
        named: route({ method: 'GET', path: '/fn-named' }, () => ({ from: 'fn-named' })),
      },
    };
    const descriptorWithDefaultLegacy = {
      defaultPath: '/legacy-default',
      module: {
        default: [
          'GET',
          /^\/legacy-default$/,
          [() => new Response('legacy-default-ok')],
          '/legacy-default',
        ] as LegacyRouteEntry,
      },
    };

    registerStaticRoutes(router, [
      directRoute,
      deprecatedRoute,
      directLegacy,
      noPathLegacy,
      namespaceModA,
      namespaceModB,
      descriptorWithDefaultFn,
      descriptorWithDefaultLegacy,
    ]);
    // Non-object entries are safely ignored at runtime.
    registerStaticRoutes(router, [null as any]);

    const postRes = await router.handle(
      new Request('http://localhost/validated', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ count: 21 }),
      })
    );
    expect(postRes.status).toBe(200);
    expect(await postRes.json()).toEqual({ doubled: 42 });

    expect(await (await router.handle(new Request('http://localhost/old'))).json()).toEqual({ deprecated: true });
    expect(await (await router.handle(new Request('http://localhost/direct-legacy'))).text()).toBe('direct-legacy');
    expect(await (await router.handle(new Request('http://localhost/mod-a'))).json()).toEqual({ from: 'a' });
    expect(await (await router.handle(new Request('http://localhost/mod-a-default'))).json()).toEqual({
      from: 'a-default',
    });
    expect(await (await router.handle(new Request('http://localhost/mod-b'))).json()).toEqual({ from: 'b' });
    expect(await (await router.handle(new Request('http://localhost/mod-b-legacy'))).text()).toBe('mod-b-legacy');
    expect(await (await router.handle(new Request('http://localhost/fn-default'))).json()).toEqual({
      from: 'default-fn',
    });
    expect(await (await router.handle(new Request('http://localhost/fn-named'))).json()).toEqual({ from: 'fn-named' });
    expect(await (await router.handle(new Request('http://localhost/legacy-default'))).text()).toBe(
      'legacy-default-ok'
    );
  });

  // @behaviour DISC-011
  it('warns naming method and regex when skipping path-less legacy tuples across direct, namespace, and descriptor inputs (VEC-152)', async () => {
    const runtime = new VectorRuntime();
    const router = runtime.getRouter();

    const warnings: string[] = [];
    const previousLevel = process.env.VECTOR_LOG_LEVEL;
    process.env.VECTOR_LOG_LEVEL = 'warn';
    setLogSink({ debug() {}, info() {}, warn: (message) => void warnings.push(message), error() {} });

    try {
      const okHandler = () => new Response('ok');
      const skipHandler = () => new Response('skipped');

      // Direct path-less tuples (omitted, undefined, empty, whitespace, lowercase method)
      const omitted: LegacyRouteEntry = ['get', /^\/omitted$/, [skipHandler]];
      const explicitUndefined: LegacyRouteEntry = ['POST', /^\/explicit-undef$/, [skipHandler], undefined];
      const emptyPath: LegacyRouteEntry = ['DELETE', /^\/empty-path$/, [skipHandler], ''];
      const whitespacePath: LegacyRouteEntry = ['PATCH', /^\/ws-path$/i, [skipHandler], '   '];
      const validLegacyA: LegacyRouteEntry = ['GET', /^\/valid-a$/, [okHandler], '/valid-a'];
      const validLegacyB: LegacyRouteEntry = ['POST', /^\/valid-b$/, [okHandler], '/valid-b'];

      registerStaticRoutes(router, [
        omitted,
        validLegacyA,
        explicitUndefined,
        validLegacyB,
        emptyPath,
        whitespacePath,
        {
          default: ['PUT', /^\/ns-default-nopath$/, [skipHandler]] as LegacyRouteEntry,
          named: ['GET', /^\/ns-named-nopath$/, [skipHandler], ''] as LegacyRouteEntry,
        },
        {
          defaultPath: '/should-not-fallback',
          module: {
            default: ['HEAD', /^\/desc-default-nopath$/, [skipHandler]] as LegacyRouteEntry,
            named: ['OPTIONS', /^\/desc-named-nopath$/, [skipHandler]] as LegacyRouteEntry,
          },
        },
      ]);

      // Malformed direct call is still ignored without throwing or logging a misleading path warning.
      router.addLegacyRoute([123, /^\/bad$/, [skipHandler]] as unknown as LegacyRouteEntry);
      router.addLegacyRoute(['GET', /^\/bad2$/, []] as unknown as LegacyRouteEntry);
    } finally {
      setLogSink(null);
      if (previousLevel === undefined) {
        delete process.env.VECTOR_LOG_LEVEL;
      } else {
        process.env.VECTOR_LOG_LEVEL = previousLevel;
      }
    }

    // Valid sibling legacy routes still work and emit only one deprecation warning.
    expect(await (await router.handle(new Request('http://localhost/valid-a'))).text()).toBe('ok');
    expect(await (await router.handle(new Request('http://localhost/valid-b', { method: 'POST' }))).text()).toBe('ok');

    // Skipped path-less routes are not registered (nor does a descriptor fall back to defaultPath).
    expect((await router.handle(new Request('http://localhost/omitted'))).status).toBe(404);
    expect((await router.handle(new Request('http://localhost/should-not-fallback'))).status).toBe(404);
    expect(router.getRouteDefinitions().map((d) => `${d.method} ${d.path}`)).toEqual(['GET /valid-a', 'POST /valid-b']);

    const deprecationWarnings = warnings.filter((w) => /Deprecated: legacy tuple routes/i.test(w));
    expect(deprecationWarnings).toEqual([expect.stringContaining('(first: GET /valid-a)')]);

    const skippedWarnings = warnings.filter((w) => /Skipping legacy tuple route/i.test(w));
    expect(skippedWarnings).toEqual([
      expect.stringContaining('(GET /^\\/omitted$/)'),
      expect.stringContaining('(POST /^\\/explicit-undef$/)'),
      expect.stringContaining('(DELETE /^\\/empty-path$/)'),
      expect.stringContaining('(PATCH /^\\/ws-path$/i)'),
      expect.stringContaining('(PUT /^\\/ns-default-nopath$/)'),
      expect.stringContaining('(GET /^\\/ns-named-nopath$/)'),
      expect.stringContaining('(HEAD /^\\/desc-default-nopath$/)'),
      expect.stringContaining('(OPTIONS /^\\/desc-named-nopath$/)'),
    ]);
  });

  // @behaviour DISC-011
  it('does not emit the deprecation warning when only path-less legacy tuples are given (VEC-152)', () => {
    const runtime = new VectorRuntime();
    const router = runtime.getRouter();

    const warnings: string[] = [];
    const previousLevel = process.env.VECTOR_LOG_LEVEL;
    process.env.VECTOR_LOG_LEVEL = 'warn';
    setLogSink({ debug() {}, info() {}, warn: (message) => void warnings.push(message), error() {} });

    try {
      router.addLegacyRoute(['GET', /^\/only-skipped$/, [() => new Response('nope')]]);
    } finally {
      setLogSink(null);
      if (previousLevel === undefined) {
        delete process.env.VECTOR_LOG_LEVEL;
      } else {
        process.env.VECTOR_LOG_LEVEL = previousLevel;
      }
    }

    expect(router.getRouteDefinitions()).toEqual([]);
    expect(warnings).toEqual([
      expect.stringMatching(/Skipping legacy tuple route \(GET \/\^\\\/only-skipped\$\/\).*missing path/i),
    ]);
  });

  it('registers RouteGroupDefinition directly, via duck-typing, inside namespace modules, and inside { defaultPath, module } descriptors', async () => {
    const runtime = new VectorRuntime();
    const router = runtime.getRouter();

    const directGroup = routeGroup([
      route({ method: 'GET', path: '/direct-g' }, () => ({ via: 'direct-get' })),
      route({ method: 'POST', path: '/direct-g' }, () => ({ via: 'direct-post' })),
    ]);

    expect(isStaticRouteModuleDescriptor(directGroup)).toBe(false);

    const duckTypedDirect = {
      kind: ROUTE_GROUP_KIND,
      routes: [
        route({ method: 'GET', path: '/duck-g' }, () => ({ via: 'duck-get' })),
        'invalid-member',
        route({ method: 'POST', path: '/duck-g' }, () => ({ via: 'duck-post' })),
      ],
    };

    const namespaceWithGroup = {
      default: routeGroup([
        route({ method: 'GET', path: '/ns-default-g' }, () => ({ via: 'ns-def-get' })),
        route({ method: 'POST', path: '/ns-default-g' }, () => ({ via: 'ns-def-post' })),
      ]),
      namedGroup: routeGroup([
        route({ method: 'GET', path: '/ns-named-g' }, () => ({ via: 'ns-named-get' })),
        route({ method: 'POST', path: '/ns-named-g' }, () => ({ via: 'ns-named-post' })),
      ]),
      plain: route({ method: 'GET', path: '/ns-plain' }, () => ({ via: 'ns-plain' })),
    };

    const descriptorWithGroup = {
      defaultPath: '/desc',
      module: {
        gql: routeGroup([
          route({ method: 'GET', path: '/desc-gql' }, () => ({ via: 'desc-get' })),
          route({ method: 'POST', path: '/desc-gql' }, () => ({ via: 'desc-post' })),
        ]),
        default: routeGroup([route({ method: 'PUT', path: '/desc-def' }, () => ({ via: 'desc-def-put' }))]),
      },
    };

    const warnings: string[] = [];
    const previousLevel = process.env.VECTOR_LOG_LEVEL;
    process.env.VECTOR_LOG_LEVEL = 'warn';
    setLogSink({
      debug: () => {},
      info: () => {},
      warn: (message) => {
        warnings.push(message);
      },
      error: () => {},
    });

    try {
      registerStaticRoutes(router, [directGroup, duckTypedDirect as any, namespaceWithGroup, descriptorWithGroup]);
    } finally {
      setLogSink(null);
      if (previousLevel === undefined) {
        delete process.env.VECTOR_LOG_LEVEL;
      } else {
        process.env.VECTOR_LOG_LEVEL = previousLevel;
      }
    }

    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain('index 1');

    expect(await (await router.handle(new Request('http://localhost/direct-g'))).json()).toEqual({ via: 'direct-get' });
    expect(await (await router.handle(new Request('http://localhost/direct-g', { method: 'POST' }))).json()).toEqual({
      via: 'direct-post',
    });
    expect(await (await router.handle(new Request('http://localhost/duck-g'))).json()).toEqual({ via: 'duck-get' });
    expect(await (await router.handle(new Request('http://localhost/duck-g', { method: 'POST' }))).json()).toEqual({
      via: 'duck-post',
    });
    expect(await (await router.handle(new Request('http://localhost/ns-default-g'))).json()).toEqual({
      via: 'ns-def-get',
    });
    expect(
      await (await router.handle(new Request('http://localhost/ns-default-g', { method: 'POST' }))).json()
    ).toEqual({ via: 'ns-def-post' });
    expect(await (await router.handle(new Request('http://localhost/ns-named-g'))).json()).toEqual({
      via: 'ns-named-get',
    });
    expect(await (await router.handle(new Request('http://localhost/ns-named-g', { method: 'POST' }))).json()).toEqual({
      via: 'ns-named-post',
    });
    expect(await (await router.handle(new Request('http://localhost/ns-plain'))).json()).toEqual({ via: 'ns-plain' });
    expect(await (await router.handle(new Request('http://localhost/desc-gql'))).json()).toEqual({ via: 'desc-get' });
    expect(await (await router.handle(new Request('http://localhost/desc-gql', { method: 'POST' }))).json()).toEqual({
      via: 'desc-post',
    });
    expect(await (await router.handle(new Request('http://localhost/desc-def', { method: 'PUT' }))).json()).toEqual({
      via: 'desc-def-put',
    });
  });
});

describe('startVector static config + static routes', () => {
  it('skips ConfigLoader.load() when static config is passed without configPath and applies defaults.route before route registration', async () => {
    const loadSpy = spyOn(ConfigLoader.prototype, 'load');
    const lifecycle: string[] = [];

    const secretRoute = route({ method: 'GET', path: '/secret' }, (ctx) => ({
      user: ctx.authUser === true ? undefined : ctx.authUser?.id,
      trace: ctx.state.trace,
    }));

    try {
      const app = await startVector({
        config: {
          port: '0',
          hostname: '127.0.0.1',
          cors: true,
          defaults: { route: { auth: true, expose: true } },
          auth: async (ctx) => {
            if (ctx.request.headers.get('authorization') !== 'Bearer ok') {
              throw new Error('unauthorized');
            }
            return { id: 'static-user' };
          },
          before: [
            (ctx) => {
              ctx.state.trace = 'from-before';
            },
          ],
          after: [
            (res) => {
              const next = new Response(res.body, res);
              next.headers.set('x-after', 'applied');
              return next;
            },
          ],
          startup: () => {
            lifecycle.push('startup');
          },
          shutdown: () => {
            lifecycle.push('shutdown');
          },
          openapi: { enabled: true },
        },
        routes: [secretRoute],
      });

      expect(loadSpy).not.toHaveBeenCalled();
      expect(app.config.autoDiscover).toBe(false);
      expect(lifecycle).toEqual(['startup']);

      const base = `http://127.0.0.1:${app.config.port}`;
      const unauth = await fetch(`${base}/secret`);
      expect(unauth.status).toBe(401);
      expect(unauth.headers.get('access-control-allow-origin')).toBe('*');

      const authRes = await fetch(`${base}/secret`, { headers: { authorization: 'Bearer ok' } });
      expect(authRes.status).toBe(200);
      expect(authRes.headers.get('x-after')).toBe('applied');
      expect(await authRes.json()).toEqual({ user: 'static-user', trace: 'from-before' });

      // A second app serves only its own static routes.
      const restarted = await startVector({
        config: {
          port: 0,
          hostname: '127.0.0.1',
          openapi: false,
        },
        routes: [route({ method: 'GET', path: '/v2' }, () => ({ v: 2 }))],
      });
      const restartedBase = `http://127.0.0.1:${restarted.config.port}`;
      expect((await fetch(`${restartedBase}/v2`)).status).toBe(200);
      expect((await fetch(`${restartedBase}/secret`)).status).toBe(404);

      await restarted.shutdown();
      await app.shutdown();
    } finally {
      loadSpy.mockRestore();
    }
  });

  it('skips ConfigLoader.load() when loadConfigFile: false and respects explicit protectedHandler/cacheHandler overrides', async () => {
    const loadSpy = spyOn(ConfigLoader.prototype, 'load');
    let cacheCalls = 0;

    try {
      const app = await startVector({
        loadConfigFile: false,
        config: {
          port: 0,
          hostname: '127.0.0.1',
          openapi: false,
          auth: async () => ({ id: 'from-config' }),
          cache: async (_k, factory) => factory(),
        },
        protectedHandler: async () => ({ id: 'from-override' }),
        cacheHandler: async (_k, factory) => {
          cacheCalls += 1;
          return factory();
        },
        routes: [
          route({ method: 'GET', path: '/me', auth: true, cache: 30 }, (ctx) => ({
            id: ctx.authUser === true ? undefined : ctx.authUser?.id,
          })),
        ],
      });

      expect(loadSpy).not.toHaveBeenCalled();
      const res = await fetch(`http://127.0.0.1:${app.config.port}/me`);
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ id: 'from-override' });
      expect(cacheCalls).toBe(1);

      await app.shutdown();
    } finally {
      loadSpy.mockRestore();
    }
  });

  it('fails fast at startup when defaults.route.auth is true on static routes without an auth handler', async () => {
    await expect(
      startVector({
        config: {
          port: 0,
          hostname: '127.0.0.1',
          defaults: { route: { auth: true } },
          openapi: false,
        },
        routes: [route({ method: 'GET', path: '/needs-auth' }, () => ({ ok: true }))],
      })
    ).rejects.toThrow('Route GET /needs-auth has auth enabled but no auth handler is configured');
  });

  it('allows protectedHandler: null and cacheHandler: null to explicitly clear config.auth and config.cache', async () => {
    let configCacheCalls = 0;
    const config = {
      port: 0,
      hostname: '127.0.0.1',
      openapi: false,
      auth: async () => ({ id: 'should-be-cleared' }),
      cache: async (_k: string, factory: () => Promise<unknown>) => {
        configCacheCalls += 1;
        return factory();
      },
    };

    // No auth handler is left, so an auth route fails startup.
    await expect(
      startVector({
        config,
        protectedHandler: null,
        routes: [route({ method: 'GET', path: '/private', auth: true }, () => ({ ok: true }))],
      })
    ).rejects.toThrow('Route GET /private has auth enabled but no auth handler is configured');

    const app = await startVector({
      config,
      protectedHandler: null,
      cacheHandler: null,
      routes: [route({ method: 'GET', path: '/open', cache: 30 }, () => ({ ok: true }))],
    });

    try {
      const res = await fetch(`http://127.0.0.1:${app.config.port}/open`);
      expect(res.status).toBe(200);
      expect(configCacheCalls).toBe(0); // the built-in memory cache served the route
    } finally {
      await app.shutdown();
    }
  });

  it('re-registers static routes cleanly without duplication on parameterless vector.startServer() restart', async () => {
    const vector = new Vector();
    const s1 = await vector.startServer({
      port: 0,
      hostname: '127.0.0.1',
      openapi: false,
      routes: [route({ method: 'GET', path: '/repeat' }, () => ({ ok: true }))],
    });
    expect(s1.port).toBeGreaterThan(0);
    expect(vector.getRouter().getRouteDefinitions()).toHaveLength(1);

    const s2 = await vector.startServer();
    try {
      expect(s2.port).toBeGreaterThan(0);
      expect(vector.getRouter().getRouteDefinitions()).toHaveLength(1);
      const res = await fetch(`http://127.0.0.1:${s2.port}/repeat`);
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ ok: true });
    } finally {
      await vector.shutdown();
    }
  });

  it('applies CORS headers to legacy tuple routes and keeps auth disabled on legacy tuples under defaults.route.auth', async () => {
    const legacyTuple: LegacyRouteEntry = ['GET', /^\/legacy-cors$/, [() => new Response('legacy-ok')], '/legacy-cors'];
    const app = await startVector({
      config: {
        port: 0,
        hostname: '127.0.0.1',
        cors: true,
        defaults: { route: { auth: true } },
        openapi: false,
      },
      routes: [legacyTuple],
    });

    try {
      const res = await fetch(`http://127.0.0.1:${app.config.port}/legacy-cors`, {
        headers: { origin: 'https://client.example' },
      });
      expect(res.status).toBe(200);
      expect(res.headers.get('access-control-allow-origin')).toBe('*');
      expect(await res.text()).toBe('legacy-ok');
    } finally {
      await app.shutdown();
    }
  });

  it('honors mutateConfig setting autoDiscover: true even when disk config omitted autoDiscover and static routes were passed', async () => {
    const app = await startVector({
      configPath: './tests/fixtures/configs/port-string.mjs',
      routes: [route({ method: 'GET', path: '/static-only' }, () => ({ static: true }))],
      config: { port: 0, hostname: '127.0.0.1', routesDir: './tests/fixtures/routes', openapi: false },
      protectedHandler: async () => ({ id: 'u1' }),
      mutateConfig: (cfg) => ({ ...cfg, autoDiscover: true }),
    });

    try {
      expect(app.config.autoDiscover).toBe(true);
      const base = `http://127.0.0.1:${app.config.port}`;
      expect((await fetch(`${base}/static-only`)).status).toBe(200);
      expect((await fetch(`${base}/hello`)).status).toBe(200);
    } finally {
      await app.shutdown();
    }
  });

  it('honors mutateConfig setting autoDiscover: true when static routes are declared inside the disk config file', async () => {
    await using tmp = await tempDir('vec-disk-static-mutate-');
    const dir = tmp.path;
    const cfgPath = join(dir, 'vector.config.mjs');
    await writeFile(
      cfgPath,
      `export default {
        routesDir: './tests/fixtures/routes',
        routes: [{ entry: { method: 'GET', path: '/from-disk-cfg' }, options: { method: 'GET', path: '/from-disk-cfg' }, handler: () => ({ disk: true }) }],
      };\n`
    );

    const app = await startVector({
      configPath: cfgPath,
      config: { port: 0, hostname: '127.0.0.1', openapi: false },
      protectedHandler: async () => ({ id: 'u1' }),
      mutateConfig: (cfg) => ({ ...cfg, autoDiscover: true }),
    });

    try {
      expect(app.config.autoDiscover).toBe(true);
      const base = `http://127.0.0.1:${app.config.port}`;
      expect((await fetch(`${base}/from-disk-cfg`)).status).toBe(200);
      expect((await fetch(`${base}/hello`)).status).toBe(200);
    } finally {
      await app.shutdown();
    }
  });
});

describe('vector-framework/static entrypoint', () => {
  it('boots static config + static routes cleanly without dynamic discovery', async () => {
    let shutdownRan = false;
    const app = await startStaticVector({
      config: {
        port: 0,
        hostname: '127.0.0.1',
        cors: { origin: 'https://static.example', credentials: true },
        defaults: { route: { auth: true, expose: true } },
        auth: async (ctx) => {
          if (ctx.request.headers.get('x-token') !== 'secret') {
            throw new Error('denied');
          }
          return { id: 'u-static' };
        },
        after: [
          (res) => {
            const copy = new Response(res.body, res);
            copy.headers.set('x-static-runtime', '1');
            return copy;
          },
        ],
        openapi: { enabled: true },
        shutdown: () => {
          shutdownRan = true;
        },
      },
      routes: [
        route({ method: 'GET', path: '/protected' }, (ctx) => ({
          who: ctx.authUser === true ? undefined : ctx.authUser?.id,
        })),
        route({ method: 'GET', path: '/public', auth: false }, () => ({ open: true })),
      ],
    });

    const base = `http://127.0.0.1:${app.config.port}`;
    try {
      const denied = await fetch(`${base}/protected`, { headers: { origin: 'https://static.example' } });
      expect(denied.status).toBe(401);
      expect(denied.headers.get('access-control-allow-origin')).toBe('https://static.example');

      const ok = await fetch(`${base}/protected`, { headers: { 'x-token': 'secret' } });
      expect(ok.status).toBe(200);
      expect(ok.headers.get('x-static-runtime')).toBe('1');
      expect(await ok.json()).toEqual({ who: 'u-static' });

      const spec = await fetch(`${base}/openapi.json`);
      expect(spec.status).toBe(200);
      const doc = (await spec.json()) as { paths: Record<string, unknown> };
      expect(Object.keys(doc.paths).sort()).toEqual(['/protected', '/public']);
    } finally {
      await app.shutdown();
    }

    expect(shutdownRan).toBe(true);
  });

  it('rejects disk config loading, autoDiscover: true, and checkpoint gateway with clear errors', async () => {
    await expect(startStaticVector({ configPath: './vector.config.ts' })).rejects.toThrow(
      /not supported in 'vector-framework\/static'/
    );
    await expect(startStaticVector({ loadConfigFile: true })).rejects.toThrow(
      /not supported in 'vector-framework\/static'/
    );
    await expect(
      startStaticVector({
        autoDiscover: true,
        config: { port: 0, hostname: '127.0.0.1', openapi: false },
      })
    ).rejects.toThrow(/Dynamic route discovery .* is not available in 'vector-framework\/static'/);
    await expect(
      startStaticVector({
        config: {
          port: 0,
          hostname: '127.0.0.1',
          openapi: false,
          experimental: { checkpoints: true },
          checkpoint: { enabled: true },
        },
        routes: [],
      })
    ).rejects.toThrow(/Checkpoint gateway is not available in 'vector-framework\/static'/);
  });
});
