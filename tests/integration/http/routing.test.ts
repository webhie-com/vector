// Path matching, method handling, `expose` and route groups through a real server (docs/routing.md
// "Path matching" and "Method Mismatch and OPTIONS"). Every request names the route that answered it
// in `x-route` and the router that matched it in `x-served-by`, so HEAD requests can be checked too.
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { z } from 'zod';
import {
  createResponse,
  type LegacyRouteEntry,
  ROUTE_GROUP_KIND,
  route,
  routeGroup,
  type VectorContext,
} from '../../../src/index';
import { authenticate, routerMatrix, servedBy, startApp, type TestApp, users } from '../../harness';

/** A GET route at `path` that echoes its path pattern, params and router in headers and body. */
const echo = (path: string, options: Partial<Parameters<typeof route>[0]> = {}) =>
  route({ method: 'GET', path, ...options }, (ctx: VectorContext) =>
    createResponse(
      200,
      { route: path, params: ctx.params },
      { headers: { 'x-route': path, 'x-served-by': servedBy(ctx.request) } }
    )
  );

/** The route pattern that answered, or the status when none did. */
async function routeFor(app: TestApp, path: string, init?: RequestInit): Promise<string | number> {
  const res = await app.fetch(path, init);
  await res.arrayBuffer();
  return res.status === 200 ? (res.headers.get('x-route') ?? 'no x-route') : res.status;
}

describe('static segments match literally', () => {
  // [route, a request regex semantics would also have matched]. `?`, `{` and `}` are left out:
  // `fetch` treats `?` as the query and percent-encodes braces.
  const cases: [string, string][] = [
    ['/m/a+b', '/m/aab'],
    ['/m/a.b', '/m/axb'],
    ['/m/(a)b', '/m/ab'],
    ['/m/a[xy]b', '/m/axb'],
    ['/m/a|b', '/m/a'],
    ['/m/a$b', '/m/a'],
    ['/v1/(legacy)', '/v1/legacy'],
  ];
  let app: TestApp;
  beforeAll(async () => {
    app = await startApp({ routes: cases.map(([path]) => echo(path)) });
  });
  afterAll(() => app.stop());

  for (const [path, lookalike] of cases) {
    // @behaviour MATCH-001 MATCH-002 MATCH-003 MATCH-008
    test(`${path} serves itself, with or without a trailing slash, and never ${lookalike}`, async () => {
      expect(await routeFor(app, path)).toBe(path);
      const slashed = await app.fetch(`${path}/`);
      expect(slashed.headers.get('x-route')).toBe(path);
      expect(slashed.headers.get('x-served-by')).toBe('js');

      expect(await routeFor(app, lookalike)).toBe(404);
      expect(await routeFor(app, `${lookalike}/`)).toBe(404);
    });
  }
});

describe('params, greedy params and wildcards', () => {
  let app: TestApp;
  beforeAll(async () => {
    app = await startApp({
      routes: [echo('/users'), echo('/users/:id'), echo('/files/:name.:ext'), echo('/docs/:path+'), echo('/assets/*')],
    });
  });
  afterAll(() => app.stop());

  const params = async (path: string) => {
    const res = await app.fetch(path);
    expect(res.status).toBe(200);
    return ((await res.json()) as { params: Record<string, string> }).params;
  };

  // @behaviour MATCH-004
  test(':name captures exactly one segment, on both routers', async () => {
    expect(await params('/users/1')).toEqual({ id: '1' });
    expect(await params('/users/1/')).toEqual({ id: '1' });
    expect(await routeFor(app, '/users/1/2')).toBe(404);
    expect(await routeFor(app, '/users/1/2/')).toBe(404);
  });

  // Every byte of the value is percent-encoded, `/` included, and each router decodes it.
  // @behaviour MATCH-009 MATCH-010
  test.each(
    routerMatrix('/decode').filter((variant) => variant.name.endsWith('percent-encoded'))
  )('$name: a param is fully percent-decoded, encoded separators included', async (variant) => {
    await using decoding = await startApp({
      routes: [
        route({ method: 'GET', path: variant.route, expose: true }, (ctx) =>
          createResponse(200, { id: ctx.params.id }, { headers: { 'x-router': servedBy(ctx.request) } })
        ),
      ],
    });

    const res = await decoding.fetch(variant.path('../../etc'));
    expect(res.headers.get('x-router')).toBe(variant.router);
    expect(await res.json()).toEqual({ id: '../../etc' });
  });

  // @behaviour MATCH-005
  test('/files/:name.:ext splits on the literal dot', async () => {
    expect(await params('/files/report.pdf')).toEqual({ name: 'report', ext: 'pdf' });
    expect(await params('/files/report.pdf/')).toEqual({ name: 'report', ext: 'pdf' });
    expect(await routeFor(app, '/files/report')).toBe(404);
  });

  // @behaviour MATCH-006
  test(':name+ captures greedily across segments', async () => {
    expect(await params('/docs/a')).toEqual({ path: 'a' });
    expect(await params('/docs/a/b/c')).toEqual({ path: 'a/b/c' });
  });

  // @behaviour MATCH-007
  test('* matches zero or more trailing segments', async () => {
    for (const path of ['/assets', '/assets/x', '/assets/x/y/z']) {
      expect(await routeFor(app, path)).toBe('/assets/*');
    }
  });

  // @behaviour MATCH-008
  test('a trailing slash is always accepted', async () => {
    for (const [path, expected] of [
      ['/users/', '/users'],
      ['/users/7/', '/users/:id'],
      ['/files/a.b/', '/files/:name.:ext'],
      ['/docs/a/b/', '/docs/:path+'],
    ]) {
      expect(await routeFor(app, path as string)).toBe(expected as string);
    }
  });
});

describe('equally specific routes', () => {
  // `/x/:B` sorts before `/x/:b` by code point ('B' is U+0042, 'b' U+0062), while locale-aware
  // collation puts lowercase first; likewise 'Z' (U+005A) before 'a'.
  for (const [winner, loser] of [
    ['/x/:B', '/x/:b'],
    ['/y/:Z', '/y/:a'],
  ] as const) {
    // @behaviour MATCH-011
    test(`${winner} wins over ${loser} by code-point order, whichever is registered first`, async () => {
      for (const order of [
        [winner, loser],
        [loser, winner],
      ]) {
        await using app = await startApp({ routes: order.map((path) => echo(path)) });
        const base = winner.slice(0, 2);
        expect(await routeFor(app, `${base}/1`)).toBe(winner);
        expect(await routeFor(app, `${base}/1/`)).toBe(winner);
      }
    });
  }
});

// @behaviour MATCH-007 MATCH-010
test('a method only a less specific route registers falls through to it, and a root * catches the rest', async () => {
  await using app = await startApp({
    routes: [
      echo('/users/:id'),
      route({ method: 'POST', path: '/:resource/:id' }, (ctx) =>
        createResponse(200, { resource: ctx.params.resource }, { headers: { 'x-route': '/:resource/:id' } })
      ),
      route({ method: 'GET', path: '*', rawResponse: true }, () => new Response('custom 404', { status: 404 })),
    ],
  });

  expect(await routeFor(app, '/users/a%20b')).toBe('/users/:id');
  for (const path of ['/users/7', '/users/7/']) {
    const res = await app.fetch(path, { method: 'POST' });
    expect(await res.json()).toEqual({ resource: 'users' });
  }
  const missing = await app.fetch('/nope/missing/deep');
  expect(missing.status).toBe(404);
  expect(await missing.text()).toBe('custom 404');

  // The same for a literal path: GET /users/me does not stop POST /users/me reaching /users/:id.
  await using literal = await startApp({
    routes: [echo('/users/me'), echo('/users/:id', { method: 'POST' })],
  });
  for (const path of ['/users/me', '/users/me/']) {
    expect(await routeFor(literal, path)).toBe('/users/me');
    expect(await routeFor(literal, path, { method: 'POST' })).toBe('/users/:id');
  }
});

describe('the native and JS routers pick the same route', () => {
  // Overlapping route sets of different shapes. A trailing slash sends a request to the JS router,
  // so `path` and `path/` must be answered by the same route whichever router took `path`.
  const sets: { routes: string[]; requests: string[] }[] = [
    {
      routes: ['/hangars/rent', '/hangars/:hangarId', '/hangars/:hangarId/design'],
      requests: ['/hangars/rent', '/hangars/7', '/hangars/7/design', '/hangars/rent/design'],
    },
    { routes: ['/a/:x/c', '/a/b/:y', '/a/:x/:z', '/other/:id'], requests: ['/a/b/c', '/a/q/c', '/a/b/q', '/a/q/q'] },
    { routes: ['/u/:id', '/u/:userId', '/u/me'], requests: ['/u/me', '/u/1'] },
    { routes: ['/static/*', '/:a/:b', '/health'], requests: ['/static/x', '/static/x/y', '/x/y', '/health'] },
    { routes: ['*', '/users/:id', '/health'], requests: ['/users/1', '/health', '/zzz/q'] },
    { routes: ['/files/report.:ext', '/files/:name'], requests: ['/files/report.pdf', '/files/other'] },
  ];
  for (const { routes, requests } of sets) {
    // @behaviour MATCH-010 MATCH-008
    test(`routes ${routes.join(' ')}`, async () => {
      await using app = await startApp({ routes: routes.map((path) => echo(path)) });
      for (const path of requests) {
        const direct = await routeFor(app, path);
        expect(typeof direct).toBe('string');
        expect(await routeFor(app, `${path}/`)).toBe(direct);
      }
    });
  }
});

// A legacy tuple's handler may return nothing to fall through, which only the JS router supports, so
// its path stays off Bun's native router. A native route overlapping it must stay off too, or Bun
// would answer the legacy path with the param route.
// @behaviour MATCH-010 PROG-011
test('a legacy tuple route keeps priority over an overlapping param route, on both routers', async () => {
  const legacy: LegacyRouteEntry = ['GET', /^\/items\/special\/?$/, [() => new Response('legacy')], '/items/special'];
  await using app = await startApp({
    routes: [
      route({ method: 'GET', path: '/items/:id', expose: true }, (ctx) =>
        createResponse(200, { id: ctx.params.id }, { headers: { 'x-router': servedBy(ctx.request) } })
      ),
      // A native-eligible handler on the legacy path does not make the path native.
      route({ method: 'POST', path: '/items/special', expose: true }, () => ({ posted: true })),
      legacy,
    ],
  });

  expect(await (await app.fetch('/items/special', { method: 'POST' })).json()).toEqual({ posted: true });
  for (const path of ['/items/special', '/items/special/']) {
    const res = await app.fetch(path);
    expect({ path, status: res.status, body: await res.text() }).toEqual({ path, status: 200, body: 'legacy' });
  }
  const param = await app.fetch('/items/42');
  expect(await param.json()).toEqual({ id: '42' });
  // Kept off the native router because the legacy route overlaps it.
  expect(param.headers.get('x-router')).toBe('js');
});

// Registering the same method and path twice keeps the later route (methods compare
// case-insensitively), whether both are in one group or a group collides with a plain route; the
// earlier handler is gone from both routers. Untagged: not a documented behaviour yet (VEC-133).
describe.each(routerMatrix('/dup'))('a route registered twice, $name', (variant) => {
  const answer = (version: string) => () => createResponse(200, { version }, { headers: { 'x-version': version } });

  test('inside one group, the later route serves', async () => {
    const group = routeGroup([
      route({ method: 'GET', path: variant.route, expose: true }, answer('first')),
      route({ method: 'get', path: variant.route, expose: true }, answer('second')),
    ]);
    await using app = await startApp({ routes: [group] });

    const res = await app.fetch(variant.path('1'), { method: variant.method });
    expect(res.status).toBe(200);
    expect(res.headers.get('x-version')).toBe('second');
  });

  test('a group route colliding with an earlier plain route serves instead of it', async () => {
    const plain = route({ method: 'GET', path: variant.route, expose: true }, answer('plain'));
    const group = routeGroup([route({ method: 'GET', path: variant.route, expose: true }, answer('group'))]);
    await using app = await startApp({ routes: [plain, group] });

    const res = await app.fetch(variant.path('1'), { method: variant.method });
    expect(res.headers.get('x-version')).toBe('group');
  });
});

// @behaviour OAS-006
test('the OpenAPI document keeps its path ahead of a param route that would match it', async () => {
  await using app = await startApp({ routes: [echo('/:slug')], config: { openapi: { enabled: true } } });
  const doc = await app.fetch('/openapi.json');
  expect(doc.status).toBe(200);
  expect(((await doc.json()) as { openapi: string }).openapi).toMatch(/^3\./);
  expect(await routeFor(app, '/about')).toBe('/:slug');
});

describe('unknown paths', () => {
  let app: TestApp;
  beforeAll(async () => {
    app = await startApp({ routes: [echo('/known'), echo('/known/:id')] });
  });
  afterAll(() => app.stop());

  // @behaviour MATCH-012 METHOD-004
  test('GET and OPTIONS to an unknown path answer 404 with the error body', async () => {
    for (const [path, method] of [
      ['/unknown', 'GET'],
      ['/known/1/2', 'GET'],
      ['/unknown', 'OPTIONS'],
    ] as const) {
      const res = await app.fetch(path, { method });
      expect(res.status).toBe(404);
      expect(res.headers.get('content-type')).toContain('application/json');
      expect(await res.json()).toMatchObject({ error: true, statusCode: 404, message: 'Not Found' });
    }
  });

  // Control for the repro below: thrown errors and 405s do carry the documented timestamp.
  // @behaviour ERR-001
  test('control: a 405 carries the full error body with an ISO-8601 timestamp', async () => {
    const res = await app.fetch('/known', { method: 'DELETE' });
    expect(res.status).toBe(405);
    const body = (await res.json()) as { timestamp: string };
    expect(new Date(body.timestamp).toISOString()).toBe(body.timestamp);
  });

  // CORE-7 (VEC-106): unmatched-route 404 carries the standard error body including ISO-8601 timestamp.
  // @behaviour ERR-001 MATCH-012
  test('the 404 for an unknown path carries the ISO-8601 timestamp of the error body (VEC-106)', async () => {
    const res = await app.fetch('/unknown');
    expect(res.status).toBe(404);
    expect(res.headers.get('content-type')).toContain('application/json');
    const body = (await res.json()) as {
      error?: boolean;
      message?: string;
      statusCode?: number;
      timestamp?: string;
    };
    expect(body).toMatchObject({ error: true, message: 'Not Found', statusCode: 404 });
    expect(typeof body.timestamp).toBe('string');
    expect(new Date(body.timestamp as string).toISOString()).toBe(body.timestamp as string);
  });
});

describe.each(
  routerMatrix('/items').filter((variant) => variant.method === 'GET')
)('method handling on a GET-only route, $name', (variant) => {
  let app: TestApp;
  const runs = { count: 0 };
  beforeAll(async () => {
    app = await startApp({
      routes: [
        route({ method: 'GET', path: variant.route }, (ctx) => {
          runs.count += 1;
          return createResponse(
            200,
            { ok: true },
            { headers: { 'x-custom': 'get-handler', 'x-served-by': servedBy(ctx.request) } }
          );
        }),
      ],
    });
  });
  afterAll(() => app.stop());

  // @behaviour METHOD-001 METHOD-002
  test('another method answers 405 with Allow: GET, HEAD, OPTIONS', async () => {
    for (const method of ['POST', 'PUT', 'PATCH', 'DELETE']) {
      const res = await app.fetch(variant.path('1'), { method });
      expect(res.status).toBe(405);
      expect(res.headers.get('allow')).toBe('GET, HEAD, OPTIONS');
      expect(await res.json()).toMatchObject({ error: true, statusCode: 405 });
    }
  });

  // @behaviour METHOD-003
  test('OPTIONS answers 204 with the Allow header and never runs the GET handler', async () => {
    const before = runs.count;
    const res = await app.fetch(variant.path('1'), { method: 'OPTIONS' });
    expect(res.status).toBe(204);
    expect(res.headers.get('allow')).toBe('GET, HEAD, OPTIONS');
    expect(await res.text()).toBe('');
    expect(runs.count).toBe(before);
  });

  // @behaviour METHOD-005 MATCH-010
  test('HEAD is answered by the GET route with the same status and headers and no body', async () => {
    const get = await app.fetch(variant.path('1'));
    const head = await app.fetch(variant.path('1'), { method: 'HEAD' });
    expect(head.status).toBe(get.status);
    for (const name of ['content-type', 'x-custom', 'x-served-by']) {
      expect(head.headers.get(name)).toBe(get.headers.get(name));
    }
    expect(head.headers.get('x-served-by')).toBe(variant.router);
    expect(await head.text()).toBe('');
    await get.arrayBuffer();
  });

  // VEC-130: HEAD reported `content-length: 0` instead of the GET body's length.
  // @behaviour METHOD-005
  test('HEAD carries the content-length a GET gets (VEC-130)', async () => {
    const get = await app.fetch(variant.path('1'));
    const head = await app.fetch(variant.path('1'), { method: 'HEAD' });
    expect(Number(get.headers.get('content-length'))).toBeGreaterThan(0);
    expect(head.headers.get('content-length')).toBe(get.headers.get('content-length'));
    await get.arrayBuffer();
  });
});

describe('Allow lists every registered method, sorted', () => {
  let app: TestApp;
  const ok = (method: string, path: string) => route({ method, path }, () => ({ method }));
  beforeAll(async () => {
    app = await startApp({
      routes: [
        ok('POST', '/multi'),
        ok('GET', '/multi'),
        ok('PATCH', '/multi'),
        ok('PUT', '/writes'),
        ok('DELETE', '/writes'),
        ok('POST', '/post-only'),
      ],
    });
  });
  afterAll(() => app.stop());

  // @behaviour METHOD-002 METHOD-003
  test('405 and implicit OPTIONS carry the same sorted Allow, on both routers', async () => {
    for (const [path, wrongMethod, allow] of [
      ['/multi', 'DELETE', 'GET, HEAD, OPTIONS, PATCH, POST'],
      ['/writes', 'GET', 'DELETE, OPTIONS, PUT'],
      ['/post-only', 'GET', 'OPTIONS, POST'],
    ] as const) {
      for (const requestPath of [path, `${path}/`]) {
        const rejected = await app.fetch(requestPath, { method: wrongMethod });
        expect(rejected.status).toBe(405);
        expect(rejected.headers.get('allow')).toBe(allow);
        const options = await app.fetch(requestPath, { method: 'OPTIONS' });
        expect(options.status).toBe(204);
        expect(options.headers.get('allow')).toBe(allow);
      }
    }
  });
});

describe('explicit OPTIONS routes', () => {
  // @behaviour METHOD-006
  test('handle non-preflight OPTIONS requests themselves, with and without CORS', async () => {
    const options = route({ method: 'OPTIONS', path: '/opt' }, (ctx) =>
      createResponse(200, { own: true }, { headers: { 'x-own': servedBy(ctx.request) } })
    );
    for (const cors of [undefined, { origin: ['https://app.example'] }]) {
      await using app = await startApp({ routes: [options, echo('/opt')], config: { cors } });
      for (const path of ['/opt', '/opt/']) {
        const res = await app.fetch(path, { method: 'OPTIONS', headers: { origin: 'https://app.example' } });
        expect(res.status).toBe(200);
        expect(res.headers.get('x-own')).not.toBeNull();
        expect(await res.json()).toEqual({ own: true });
      }
    }
  });
});

// @behaviour METHOD-007
test('after middleware and CORS headers apply to 405 and implicit OPTIONS 204 responses', async () => {
  await using app = await startApp({
    routes: [echo('/only-get')],
    config: {
      cors: { origin: ['https://app.example'] },
      after: [
        (response) => {
          response.headers.set('x-after', 'ran');
          return response;
        },
      ],
    },
  });
  const origin = { origin: 'https://app.example' };
  for (const path of ['/only-get', '/only-get/']) {
    const rejected = await app.fetch(path, { method: 'DELETE', headers: origin });
    expect(rejected.status).toBe(405);
    expect(rejected.headers.get('x-after')).toBe('ran');
    expect(rejected.headers.get('access-control-allow-origin')).toBe('https://app.example');

    const options = await app.fetch(path, { method: 'OPTIONS', headers: origin });
    expect(options.status).toBe(204);
    expect(options.headers.get('allow')).toBe('GET, HEAD, OPTIONS');
    expect(options.headers.get('x-after')).toBe('ran');
    expect(options.headers.get('access-control-allow-origin')).toBe('https://app.example');
  }
});

describe.each(routerMatrix('/hidden'))('expose, $name', (variant) => {
  const runs = { hidden: 0 };
  let app: TestApp;
  const open = routerMatrix('/open').find((candidate) => candidate.name === variant.name)!;
  beforeAll(async () => {
    app = await startApp({
      routes: [
        route({ method: 'GET', path: variant.route, expose: false }, () => {
          runs.hidden += 1;
          return { secret: true };
        }),
        echo(open.route),
      ],
    });
  });
  afterAll(() => app.stop());

  // @behaviour EXPOSE-001
  test('expose: false answers 403 and never runs the handler', async () => {
    const res = await app.fetch(variant.path('1'), { method: variant.method });
    expect(res.status).toBe(403);
    if (variant.method === 'GET') {
      expect(await res.json()).toMatchObject({ error: true, statusCode: 403 });
    }
    expect(runs.hidden).toBe(0);
  });

  // @behaviour EXPOSE-002
  test('a route that does not set expose is served', async () => {
    const res = await app.fetch(open.path('1'), { method: open.method });
    expect(res.status).toBe(200);
    expect(res.headers.get('x-route')).toBe(open.route);
    expect(res.headers.get('x-served-by')).toBe(open.router);
  });

  test('expose: false routes are omitted from OPTIONS and 405 Allow headers', async () => {
    const opt = await app.fetch(variant.path('1'), { method: 'OPTIONS' });
    expect(opt.status).toBe(404);
    expect(opt.headers.get('allow')).toBeNull();

    const post = await app.fetch(variant.path('1'), { method: 'POST' });
    expect(post.status).toBe(404);
    expect(post.headers.get('allow')).toBeNull();
  });
});

describe('mixed exposed and expose: false methods on the same path', () => {
  test('OPTIONS and 405 Allow list only exposed methods while direct calls to hidden methods return 403', async () => {
    let hiddenRuns = 0;
    await using app = await startApp({
      routes: [
        route({ method: 'GET', path: '/items', expose: true }, () => ({ ok: true })),
        route({ method: 'DELETE', path: '/items', expose: false }, () => {
          hiddenRuns += 1;
          return { deleted: true };
        }),
        route({ method: 'GET', path: '/items/:id', expose: true }, (ctx) => ({ id: ctx.params.id })),
        route({ method: 'DELETE', path: '/items/:id', expose: false }, () => {
          hiddenRuns += 1;
          return { deleted: true };
        }),
      ],
    });

    for (const path of ['/items', '/items/', '/items/42', '/items/42/']) {
      const del = await app.fetch(path, { method: 'DELETE' });
      expect(del.status).toBe(403);

      const opt = await app.fetch(path, { method: 'OPTIONS' });
      expect(opt.status).toBe(204);
      expect(opt.headers.get('allow')).toBe('GET, HEAD, OPTIONS');

      const post = await app.fetch(path, { method: 'POST' });
      expect(post.status).toBe(405);
      expect(post.headers.get('allow')).toBe('GET, HEAD, OPTIONS');
    }
    expect(hiddenRuns).toBe(0);
  });
});

// @behaviour ROUTE-DEF-004
test('routes with no schema, only schema.input or only schema.output serve normally', async () => {
  await using app = await startApp({
    routes: [
      route({ method: 'GET', path: '/plain' }, () => ({ kind: 'plain' })),
      route(
        { method: 'POST', path: '/input-only', schema: { input: z.object({ body: z.object({ n: z.number() }) }) } },
        (ctx) => ({
          n: ctx.validatedInput.body.n,
        })
      ),
      route(
        { method: 'GET', path: '/output-only', schema: { output: { 200: z.object({ kind: z.string() }) } } },
        () => ({
          kind: 'output',
        })
      ),
    ],
  });

  expect(await (await app.fetch('/plain')).json()).toEqual({ kind: 'plain' });
  const posted = await app.fetch('/input-only', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ n: 3 }),
  });
  expect(await posted.json()).toEqual({ n: 3 });
  expect(await (await app.fetch('/output-only')).json()).toEqual({ kind: 'output' });
});

describe('route groups passed in routes', () => {
  let app: TestApp;
  const getRuns = { count: 0 };
  beforeAll(async () => {
    const group = routeGroup([
      route({ method: 'GET', path: '/x', cache: 60 }, (ctx) => {
        getRuns.count += 1;
        return { method: 'GET', user: (ctx.authUser as { id: string }).id, trace: ctx.state.trace };
      }),
      route(
        { method: 'POST', path: '/x', schema: { input: z.object({ body: z.object({ query: z.string() }) }) } },
        (ctx) => ({
          method: 'POST',
          user: (ctx.authUser as { id: string }).id,
          trace: ctx.state.trace,
          query: ctx.validatedInput.body.query,
        })
      ),
    ]);
    // A group made by another bundle copy (for example `vector-framework/graphql`): only the shape matches.
    const foreignGroup = {
      kind: ROUTE_GROUP_KIND,
      routes: [
        route({ method: 'GET', path: '/foreign', auth: false }, () => ({ bundle: 'foreign', method: 'GET' })),
        route({ method: 'PUT', path: '/foreign', auth: false }, () => ({ bundle: 'foreign', method: 'PUT' })),
      ],
    };
    app = await startApp({
      routes: [group, foreignGroup],
      config: {
        auth: authenticate,
        defaults: { route: { auth: true } },
        before: [
          (ctx) => {
            ctx.state.trace = 'before-ran';
          },
        ],
        after: [
          (response) => {
            response.headers.set('x-after', 'ran');
            return response;
          },
        ],
      },
    });
  });
  afterAll(() => app.stop());

  const json = (body: unknown) => ({
    method: 'POST',
    headers: { ...users.alice.headers, 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });

  // @behaviour ROUTE-GROUP-004
  test('every member is served, with defaults, before, auth and after applied like plain routes', async () => {
    for (const path of ['/x', '/x/']) {
      const res = await app.fetch(path, { headers: users.alice.headers });
      expect(res.status).toBe(200);
      expect(res.headers.get('x-after')).toBe('ran');
      expect(await res.json()).toEqual({ method: 'GET', user: 'alice', trace: 'before-ran' });
    }
    const posted = await app.fetch('/x', json({ query: '{ ping }' }));
    expect(posted.status).toBe(200);
    expect(await posted.json()).toEqual({ method: 'POST', user: 'alice', trace: 'before-ran', query: '{ ping }' });

    for (const method of ['GET', 'PUT']) {
      const res = await app.fetch('/foreign', { method });
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ bundle: 'foreign', method });
    }
  });

  // @behaviour ROUTE-GROUP-004
  test('defaults.route.auth, validation and caching apply to group members', async () => {
    const anonymousGet = await app.fetch('/x');
    expect(anonymousGet.status).toBe(401);
    expect(anonymousGet.headers.get('x-after')).toBe('ran');
    expect(
      (await app.fetch('/x', { ...json({ query: '{ ping }' }), headers: { 'content-type': 'application/json' } }))
        .status
    ).toBe(401);

    const invalid = await app.fetch('/x', json({ query: 123 }));
    expect(invalid.status).toBe(422);

    const runsBefore = getRuns.count;
    await (await app.fetch('/x', { headers: users.bob.headers })).arrayBuffer();
    await (await app.fetch('/x', { headers: users.bob.headers })).arrayBuffer();
    expect(getRuns.count).toBe(runsBefore + 1);
  });

  // @behaviour ROUTE-GROUP-004 METHOD-001 METHOD-002
  test('a method no member registers answers 405 listing the members', async () => {
    const res = await app.fetch('/x', { method: 'DELETE', headers: users.alice.headers });
    expect(res.status).toBe(405);
    expect(res.headers.get('allow')).toBe('GET, HEAD, OPTIONS, POST');
  });
});

// @behaviour ROUTE-GROUP-004 AUTH-005
test('startup fails when a group member needs auth and no auth handler is configured', async () => {
  const open = route({ method: 'GET', path: '/sec', auth: false }, () => ({ open: true }));
  const direct = routeGroup([open, route({ method: 'POST', path: '/sec', auth: true }, () => ({ closed: true }))]);
  const viaDefaults = routeGroup([open, route({ method: 'PUT', path: '/sec' }, () => ({ closed: true }))]);

  await expect(startApp({ routes: [direct] })).rejects.toThrow(
    'Route POST /sec has auth enabled but no auth handler is configured (vector.config.ts → auth)'
  );
  await expect(startApp({ routes: [viaDefaults], config: { defaults: { route: { auth: true } } } })).rejects.toThrow(
    'Route PUT /sec has auth enabled but no auth handler is configured'
  );
  // Control: the same group starts once nothing requires auth.
  await using app = await startApp({ routes: [viaDefaults] });
  expect((await app.fetch('/sec', { method: 'PUT' })).status).toBe(200);
});
