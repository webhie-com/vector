// Audit repros for VEC-88 (route cache keys), driven through a real server started by Vector.
// These were `test.failing` repros until VEC-88 fixed them. Each has a passing control that differs
// only in the condition the bug depended on, so broken setup shows up as a failing control. Every case
// also checks that a repeated request is served from the cache, so turning caching off cannot pass them.
import { describe, expect, test } from 'bun:test';
import * as fc from 'fast-check';
import { createResponse, route } from '../../../src/index';
import { authenticate, type RouterVariant, routerMatrix, servedBy, startApp, users } from '../../harness';

// Default ~100 runs in PR CI; nightly sets FC_NUM_RUNS (e.g. 2000).
const numRuns = Number(process.env.FC_NUM_RUNS ?? 100);
// Large enough that the built-in LRU never evicts during a property run, so a re-run means a key collision.
const noEviction = { memoryCache: { maxEntries: 1_000_000 } };

/** One path segment: plain, unreserved punctuation, or non-ASCII (never `.`/`..`, which fetch resolves). */
const segmentValue = fc.oneof(
  fc.stringMatching(/^[A-Za-z0-9_~-]{1,6}$/),
  fc.constantFrom('é', '日本', 'a b', '%2F', 'a.b')
);
/** A small query alphabet, so repeated and reordered params come up often. */
const queryEntries = fc.array(fc.tuple(fc.constantFrom('a', 'b', 'c'), fc.constantFrom('1', '2', '')), {
  maxLength: 3,
});

/** Wrap `respond` so the test can count how often the route handler really ran. */
function counted<C>(respond: (ctx: C) => unknown) {
  const probe = {
    runs: 0,
    handler: (ctx: C) => {
      probe.runs += 1;
      return respond(ctx);
    },
  };
  return probe;
}

/** Echo the URL the handler ran for, and the router that served it, in headers (cached; HEAD sees them). */
const echoUrl = (ctx: { request: Request }) => {
  const { pathname, search } = new URL(ctx.request.url);
  return createResponse(
    200,
    { url: pathname + search },
    { headers: { 'x-handled-url': pathname + search, 'x-served-by': servedBy(ctx.request) } }
  );
};

type AuthedContext = { authUser?: unknown; request: Request };

/** Echo the authenticated user in the body and a header (HEAD sees the header). */
const whoami = (ctx: AuthedContext) => {
  const id = (ctx.authUser as { id: string }).id;
  return createResponse(200, { user: id }, { headers: { 'x-user': id, 'x-served-by': servedBy(ctx.request) } });
};

/** What the docs say a default key holds for a URL: its pathname and its query with params sorted. */
function defaultKeyUrl(origin: string, path: string): string {
  const url = new URL(path, origin);
  url.searchParams.sort();
  const query = url.searchParams.toString();
  return query ? `${url.pathname}?${query}` : url.pathname;
}

describe('CORE-1: default cache key on natively-routed routes (VEC-88)', () => {
  for (const variant of routerMatrix('/u')) {
    // Bun's native router used to lose the pathname/query; the JS-router variants were the control.
    if (variant.router === 'native') {
      // The repros below rely on this; checked separately so router drift fails on its own.
      test(`control: ${variant.name}: a cache: 60 route is served by Bun's native router`, async () => {
        await using app = await startApp({
          routes: [route({ method: 'GET', path: variant.route, expose: true, cache: 60 }, echoUrl)],
        });

        const response = await app.fetch(variant.path('1'), { method: variant.method });
        expect(response.status).toBe(200);
        expect(response.headers.get('x-served-by')).toBe('native');
      });
    }

    // @behaviour CACHE-001 CACHE-023
    test(`${variant.name}: each URL of a cache: 60 route gets its own handler output`, async () => {
      const echo = counted(echoUrl);
      await using app = await startApp({
        routes: [route({ method: 'GET', path: variant.route, expose: true, cache: 60 }, echo.handler)],
      });
      const request = (path: string) => app.fetch(path, { method: variant.method });

      const first = await request(variant.path('1'));
      expect(first.headers.get('x-served-by')).toBe(variant.router);
      expect(first.headers.get('x-handled-url')).toBe(variant.path('1'));
      expect((await request(variant.path('1'))).headers.get('x-handled-url')).toBe(variant.path('1'));
      expect(echo.runs).toBe(1); // the repeat came from the cache

      for (const path of [variant.path('2'), `${variant.path('1')}?a=1`, `${variant.path('1')}?a=2`]) {
        expect((await request(path)).headers.get('x-handled-url')).toBe(path);
      }
      expect(echo.runs).toBe(4);
    });

    // @behaviour CACHE-023
    test(`${variant.name}: reordered query params share one entry`, async () => {
      const echo = counted(echoUrl);
      await using app = await startApp({
        routes: [route({ method: 'GET', path: variant.route, expose: true, cache: 60 }, echo.handler)],
      });
      const request = (path: string) => app.fetch(path, { method: variant.method });

      const first = await request(`${variant.path('1')}?b=2&a=1`);
      expect(first.headers.get('x-served-by')).toBe(variant.router);
      const reordered = await request(`${variant.path('1')}?a=1&b=2`);
      expect(reordered.headers.get('x-handled-url')).toBe(`${variant.path('1')}?b=2&a=1`);
      expect(echo.runs).toBe(1);
    });

    // @behaviour CACHE-001 CACHE-023
    test(`${variant.name}: any two URLs get separate entries unless pathname and sorted query match`, async () => {
      const echo = counted(echoUrl);
      await using app = await startApp({
        routes: [route({ method: 'GET', path: variant.route, expose: true, cache: 60 }, echo.handler)],
        config: noEviction,
      });
      const distinctKeys = new Set<string>();

      await fc.assert(
        fc.asyncProperty(segmentValue, queryEntries, async (value, entries) => {
          const query = entries.map(([name, val]) => `${name}=${val}`).join('&');
          const path = query ? `${variant.path(value)}?${query}` : variant.path(value);
          const expected = defaultKeyUrl(app.url, path);
          distinctKeys.add(expected);

          const response = await app.fetch(path, { method: variant.method });

          expect(response.headers.get('x-served-by')).toBe(variant.router);
          // A hit for an equivalent URL may echo a different param order, never a different URL.
          expect(defaultKeyUrl(app.url, response.headers.get('x-handled-url') ?? '')).toBe(expected);
          expect(echo.runs).toBe(distinctKeys.size);
        }),
        { numRuns }
      );
    });
  }

  // @behaviour CACHE-001 CACHE-023
  test('static native route: /items?a=1 and /items?a=2 get their own handler output', async () => {
    const echo = counted(echoUrl);
    await using app = await startApp({
      routes: [route({ method: 'GET', path: '/items', expose: true, cache: 60 }, echo.handler)],
    });

    const first = await app.fetch('/items?a=1');
    expect(first.headers.get('x-served-by')).toBe('native');
    expect(await first.json()).toEqual({ url: '/items?a=1' });
    expect(await (await app.fetch('/items?a=1')).json()).toEqual({ url: '/items?a=1' });
    expect(echo.runs).toBe(1); // the repeat came from the cache
    expect(await (await app.fetch('/items?a=2')).json()).toEqual({ url: '/items?a=2' });
    expect(await (await app.fetch('/items')).json()).toEqual({ url: '/items' });
    expect(echo.runs).toBe(3);
  });
});

describe('CACHE-1: function cache keys drop user identity (VEC-88)', () => {
  /** Alice twice (the repeat must be a cache hit), then bob, who must get his own response. */
  async function expectPerUserCache(
    request: (headers: Record<string, string>) => Promise<Response>,
    runs: () => number
  ) {
    expect((await request(users.alice.headers)).headers.get('x-user')).toBe('alice');
    expect((await request(users.alice.headers)).headers.get('x-user')).toBe('alice');
    expect(runs()).toBe(1); // the repeat came from the cache
    expect((await request(users.bob.headers)).headers.get('x-user')).toBe('bob');
    expect(runs()).toBe(2);
  }

  /** With `shared: true`, bob is served the entry alice's request stored. */
  async function expectSharedCache(
    request: (headers: Record<string, string>) => Promise<Response>,
    runs: () => number
  ) {
    expect((await request(users.alice.headers)).headers.get('x-user')).toBe('alice');
    expect((await request(users.bob.headers)).headers.get('x-user')).toBe('alice');
    expect(runs()).toBe(1);
  }

  /** The docs-recommended `POST /search` keyed on the parsed body. */
  function searchRoute(shared: boolean, handler: (ctx: AuthedContext) => unknown) {
    return route(
      {
        method: 'POST',
        path: '/search',
        expose: true,
        auth: true,
        cache: { ttl: 60, key: (ctx) => JSON.stringify(ctx.content), shared },
      },
      handler
    );
  }

  /** `POST <path>` searching for shoes, as the user whose `headers` are given. */
  const postSearch =
    (app: { fetch: (path: string, init?: RequestInit) => Promise<Response> }, path: string) =>
    (headers: Record<string, string>) =>
      app.fetch(path, {
        method: 'POST',
        headers: { ...headers, 'content-type': 'application/json' },
        body: JSON.stringify({ q: 'shoes' }),
      });

  // @behaviour CACHE-030
  test('control: a default-key cache on the same auth route keeps alice and bob apart', async () => {
    const probe = counted(whoami);
    await using app = await startApp({
      routes: [route({ method: 'GET', path: '/profile', expose: true, auth: true, cache: 60 }, probe.handler)],
      config: { auth: authenticate },
    });

    await expectPerUserCache(
      (headers) => app.fetch('/profile', { headers }),
      () => probe.runs
    );
  });

  const profileRoute = (variant: RouterVariant, shared: boolean, handler: (ctx: AuthedContext) => unknown) =>
    route(
      {
        method: 'GET',
        path: variant.route,
        expose: true,
        auth: true,
        cache: { ttl: 60, key: () => 'profile', shared },
      },
      handler
    );

  for (const variant of routerMatrix('/profile')) {
    // @behaviour CACHE-038
    test(`${variant.name}: auth route with key: () => 'profile': bob gets his own response, not alice's`, async () => {
      const probe = counted(whoami);
      await using app = await startApp({
        routes: [profileRoute(variant, false, probe.handler)],
        config: { auth: authenticate },
      });
      const request = (headers: Record<string, string>) =>
        app.fetch(variant.path('me'), { method: variant.method, headers });

      expect((await request(users.alice.headers)).headers.get('x-served-by')).toBe(variant.router);
      expect(probe.runs).toBe(1);
      expect((await request(users.alice.headers)).headers.get('x-user')).toBe('alice');
      expect((await request(users.bob.headers)).headers.get('x-user')).toBe('bob');
      expect(probe.runs).toBe(2);
    });

    // @behaviour CACHE-035
    test(`${variant.name}: auth route with key: () => 'profile' and shared: true: bob gets alice's entry`, async () => {
      const probe = counted(whoami);
      await using app = await startApp({
        routes: [profileRoute(variant, true, probe.handler)],
        config: { auth: authenticate },
      });

      await expectSharedCache(
        (headers) => app.fetch(variant.path('me'), { method: variant.method, headers }),
        () => probe.runs
      );
    });
  }

  for (const [router, path] of [
    ['native', '/search'],
    ['js', '/search/'],
  ] as const) {
    // @behaviour CACHE-028 CACHE-038
    test(`docs-recommended POST /search keyed on ctx.content (${router} router, ${path}): bob gets his own response`, async () => {
      const probe = counted(whoami);
      await using app = await startApp({
        routes: [searchRoute(false, probe.handler)],
        config: { auth: authenticate },
      });

      const request = postSearch(app, path);

      expect((await request(users.alice.headers)).headers.get('x-served-by')).toBe(router);
      expect((await request(users.alice.headers)).headers.get('x-user')).toBe('alice');
      expect(probe.runs).toBe(1); // the repeat came from the cache
      expect((await request(users.bob.headers)).headers.get('x-user')).toBe('bob');
      expect(probe.runs).toBe(2);
    });

    // @behaviour CACHE-028 CACHE-035
    test(`POST /search keyed on ctx.content with shared: true (${router} router, ${path}): bob gets alice's entry`, async () => {
      const probe = counted(whoami);
      await using app = await startApp({
        routes: [searchRoute(true, probe.handler)],
        config: { auth: authenticate },
      });

      await expectSharedCache(postSearch(app, path), () => probe.runs);
    });
  }
});

describe('VEC-88: cache.key functions must return a non-empty string or a finite number', () => {
  const invalidResults: [label: string, result: () => unknown][] = [
    ['undefined', () => undefined],
    ['null', () => null],
    ["''", () => ''],
    ['an object', () => ({ q: 'shoes' })],
    ['an array', () => ['shoes']],
    ['a Promise (async key)', async () => 'shoes'],
    ['NaN', () => Number.NaN],
    ['Infinity', () => Number.POSITIVE_INFINITY],
    ['true', () => true],
  ];

  /** Two GET routes whose key function returns `result()`, behind a custom cache handler that records its calls. */
  async function appWithKey(result: () => unknown) {
    const cacheCalls: string[] = [];
    const store = new Map<string, unknown>();
    const runs = { a: 0, b: 0 };
    const key = (() => result()) as unknown as () => string;
    const app = await startApp({
      routes: [
        route({ method: 'GET', path: '/a', expose: true, cache: { ttl: 60, key } }, () => ({ run: ++runs.a })),
        route({ method: 'GET', path: '/b', expose: true, cache: { ttl: 60, key } }, () => ({ run: ++runs.b })),
      ],
      config: {
        cache: async (cacheKey, factory) => {
          cacheCalls.push(cacheKey);
          if (!store.has(cacheKey)) {
            store.set(cacheKey, await factory());
          }
          return store.get(cacheKey);
        },
      },
    });
    const warningsFor = (routeKey: string) =>
      app.logs.filter((entry) => entry.level === 'warn' && entry.text.includes(`cache bypassed for ${routeKey}`));
    return Object.assign(app, { cacheCalls, runs, warningsFor });
  }

  for (const [label, result] of invalidResults) {
    // @behaviour CACHE-037
    test(`a key function returning ${label} skips the cache for that request and warns once per route`, async () => {
      await using app = await appWithKey(result);

      for (let i = 1; i <= 3; i += 1) {
        expect(await (await app.fetch('/a')).json()).toEqual({ run: i });
        expect(await (await app.fetch('/b')).json()).toEqual({ run: i });
      }

      expect(app.cacheCalls).toEqual([]); // no cache read or write at all
      expect(app.warningsFor('GET /a')).toHaveLength(1);
      expect(app.warningsFor('GET /b')).toHaveLength(1);
    });
  }

  for (const [label, value] of [
    ["'shoes'", 'shoes'],
    ['0', 0],
    ['-1.5', -1.5],
  ] as const) {
    // @behaviour CACHE-037
    test(`control: a key function returning ${label} is cached without a warning`, async () => {
      await using app = await appWithKey(() => value);

      expect(await (await app.fetch('/a')).json()).toEqual({ run: 1 });
      expect(await (await app.fetch('/a')).json()).toEqual({ run: 1 });

      expect(app.cacheCalls).toHaveLength(2);
      expect(app.warningsFor('GET /a')).toEqual([]);
    });
  }

  // @behaviour CACHE-037
  test('only the requests whose key is invalid skip the cache (key: (ctx) => ctx.query.q)', async () => {
    let runs = 0;
    await using app = await startApp({
      routes: [
        route(
          { method: 'GET', path: '/search', expose: true, cache: { ttl: 60, key: (ctx) => ctx.query.q as string } },
          () => ({ run: ++runs })
        ),
      ],
    });

    expect(await (await app.fetch('/search?q=shoes')).json()).toEqual({ run: 1 });
    expect(await (await app.fetch('/search?q=shoes')).json()).toEqual({ run: 1 });
    expect(await (await app.fetch('/search')).json()).toEqual({ run: 2 });
    expect(await (await app.fetch('/search')).json()).toEqual({ run: 3 });
    expect(await (await app.fetch('/search?q=shoes')).json()).toEqual({ run: 1 });
    expect(
      app.logs.filter((entry) => entry.level === 'warn' && entry.text.includes('cache bypassed for GET /search'))
    ).toHaveLength(1);
  });
});

describe('GAP-2: string cache keys on * wildcard routes (VEC-88)', () => {
  /** /files/a twice (the repeat must be a cache hit), then /files/b, which must get its own entry. */
  async function expectPerPathCache(fetchPath: (path: string) => Promise<Response>, runs: () => number) {
    expect(await (await fetchPath('/files/a')).json()).toEqual({ url: '/files/a' });
    expect(await (await fetchPath('/files/a')).json()).toEqual({ url: '/files/a' });
    expect(runs()).toBe(1); // the repeat came from the cache
    expect(await (await fetchPath('/files/b')).json()).toEqual({ url: '/files/b' });
    expect(await (await fetchPath('/files/a/b')).json()).toEqual({ url: '/files/a/b' });
    expect(runs()).toBe(3);
  }

  // @behaviour CACHE-024 CACHE-026
  test('control: a string key on a :name+ route keeps /files/a and /files/b apart', async () => {
    const echo = counted(echoUrl);
    await using app = await startApp({
      routes: [
        route({ method: 'GET', path: '/files/:name+', expose: true, cache: { ttl: 60, key: 'files' } }, echo.handler),
      ],
    });

    await expectPerPathCache(
      (path) => app.fetch(path),
      () => echo.runs
    );
  });

  // @behaviour CACHE-024 MATCH-013
  test('GET /files/* with a string key: /files/b gets its own entry, not /files/a', async () => {
    const echo = counted(echoUrl);
    await using app = await startApp({
      routes: [
        route({ method: 'GET', path: '/files/*', expose: true, cache: { ttl: 60, key: 'files' } }, echo.handler),
      ],
    });

    await expectPerPathCache(
      (path) => app.fetch(path),
      () => echo.runs
    );
  });

  // @behaviour CACHE-024
  test('GET /files/* with a string key: the query string is still not part of the key', async () => {
    const echo = counted(echoUrl);
    await using app = await startApp({
      routes: [
        route({ method: 'GET', path: '/files/*', expose: true, cache: { ttl: 60, key: 'files' } }, echo.handler),
      ],
    });

    expect(await (await app.fetch('/files/a?v=1')).json()).toEqual({ url: '/files/a?v=1' });
    expect(await (await app.fetch('/files/a?v=2')).json()).toEqual({ url: '/files/a?v=1' });
    expect(echo.runs).toBe(1);
  });
});

describe('VEC-88: `*` wildcards fill ctx.params.wildcard', () => {
  /** Echo `ctx.params` and the router that served the request. */
  const echoParams = (ctx: { params: Record<string, string>; request: Request }) =>
    createResponse(200, ctx.params, { headers: { 'x-served-by': servedBy(ctx.request) } });

  // @behaviour MATCH-013 MATCH-009
  test.each([
    ['/files/*', '/files/a', { wildcard: 'a' }],
    ['/files/*', '/files/a/b/c', { wildcard: 'a/b/c' }],
    ['/files/*', '/files/a%2Fb', { wildcard: 'a/b' }],
    ['/files/*', '/files/%C3%A9t%C3%A9', { wildcard: 'été' }],
    ['/files/*', '/files/', { wildcard: '' }],
    ['/files/*', '/files', {}],
    ['/assets/*.js', '/assets/app.js', { wildcard: 'app' }],
    ['/assets/*.js', '/assets/vendor/lib.js', { wildcard: 'vendor/lib' }],
    ['/a/*/b/*', '/a/x/b/y/z', { wildcard: 'x', wildcard2: 'y/z' }],
    ['/orgs/:org/*', '/orgs/acme/repos/1', { org: 'acme', wildcard: 'repos/1' }],
  ])('route %s serves %s with ctx.params %j', async (path, requestPath, params) => {
    await using app = await startApp({ routes: [route({ method: 'GET', path, expose: true }, echoParams)] });

    const response = await app.fetch(requestPath);

    expect(response.status).toBe(200);
    // Vector never hands `*` routes to Bun's native router, so they are always JS-routed.
    expect(response.headers.get('x-served-by')).toBe('js');
    expect(await response.json()).toEqual(params);
  });

  // @behaviour MATCH-013 MATCH-009
  test('ctx.params.wildcard is the percent-decoded rest of the path, for any path under the prefix', async () => {
    await using app = await startApp({
      routes: [route({ method: 'GET', path: '/files/*', expose: true }, echoParams)],
    });

    await fc.assert(
      fc.asyncProperty(fc.array(segmentValue, { minLength: 1, maxLength: 4 }), async (segments) => {
        const rest = segments.join('/');
        const response = await app.fetch(`/files/${rest}`);

        expect(await response.json()).toEqual({
          wildcard: decodeURIComponent(new URL(rest, 'http://x/').pathname.slice(1)),
        });
      }),
      { numRuns }
    );
  });

  // @behaviour MATCH-013 OAS-025
  test('the ctx.params names match the OpenAPI path parameters ({wildcard}, {wildcard2})', async () => {
    await using app = await startApp({
      routes: [
        route({ method: 'GET', path: '/files/*', expose: true }, echoParams),
        route({ method: 'GET', path: '/a/*/b/*', expose: true }, echoParams),
      ],
      config: { openapi: true },
    });

    const document = (await (await app.fetch('/openapi.json')).json()) as {
      paths: Record<string, { get: { parameters?: { name: string; in: string }[] } }>;
    };
    const pathParams = (template: string) =>
      (document.paths[template]?.get.parameters ?? []).filter((p) => p.in === 'path').map((p) => p.name);

    expect(pathParams('/files/{wildcard}')).toEqual(['wildcard']);
    expect(pathParams('/a/{wildcard}/b/{wildcard2}')).toEqual(['wildcard', 'wildcard2']);
    const paramNames = async (path: string) => Object.keys((await (await app.fetch(path)).json()) as object);
    expect(await paramNames('/files/x')).toEqual(['wildcard']);
    expect(await paramNames('/a/x/b/y')).toEqual(['wildcard', 'wildcard2']);
  });

  // @behaviour MATCH-014
  test.each([
    ['/x/:wildcard/*', ':wildcard'],
    ['/y/*/:wildcard', ':wildcard'],
    ['/z/*/:wildcard2', ':wildcard2'],
  ])('registering %s fails startup with an error naming %s and asking to rename it', async (path, param) => {
    const starting = startApp({ routes: [route({ method: 'GET', path, expose: true }, echoParams)] });

    await expect(starting).rejects.toThrow(`Route GET ${path} mixes "*" with the param "${param}"`);
    await expect(starting).rejects.toThrow('rename the param');
  });

  // @behaviour MATCH-014
  test('control: without a `*`, :wildcard is an ordinary param, and other names still work next to `*`', async () => {
    await using app = await startApp({
      routes: [
        route({ method: 'GET', path: '/plain/:wildcard', expose: true }, echoParams),
        route({ method: 'GET', path: '/near/:wildcards/*', expose: true }, echoParams),
      ],
    });

    expect(await (await app.fetch('/plain/a')).json()).toEqual({ wildcard: 'a' });
    expect(await (await app.fetch('/near/a/b/c')).json()).toEqual({ wildcards: 'a', wildcard: 'b/c' });
  });
});
