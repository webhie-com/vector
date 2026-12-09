// Route discovery from `routesDir` through the root entry's `startVector()` (`startApp({ entry: 'root' })`).
// Written from docs/cli-and-discovery.md (Route Discovery, Project Layout), docs/configuration.md
// (`routeExcludePatterns`, `strictRouteLoading`), docs/routing.md, README.md and CHANGELOG.md.
// Route files import the public entry (`vector-framework`, src/index.ts) by path.
import { describe, expect, test } from 'bun:test';
import { mkdir, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import type { LegacyRouteEntry } from '../../../src/index';
import { type LogEntry, startApp, tempDir } from '../../harness';

const REPO_ROOT = join(import.meta.dir, '..', '..', '..');
const VECTOR_IMPORT = JSON.stringify(join(REPO_ROOT, 'src', 'index.ts'));

/** Source of a route file exporting one `route()` per `[exportName, method, path]`, each answering `{ route: '<METHOD> <path>' }`. */
function routeFile(...routes: [exportName: string, method: string, path: string][]): string {
  const exports = routes.map(
    ([name, method, path]) =>
      `export const ${name} = route({ method: '${method}', path: '${path}' }, () => ({ route: '${method} ${path}' }));`
  );
  return `import { route } from ${VECTOR_IMPORT};\n${exports.join('\n')}\n`;
}

/** Writes `files` (relative path -> source) under a fresh routes directory. */
async function routesDir(files: Record<string, string>) {
  const dir = await tempDir('vec-discovery-');
  for (const [file, source] of Object.entries(files)) {
    await mkdir(dirname(join(dir.path, file)), { recursive: true });
    await writeFile(join(dir.path, file), source);
  }
  return dir;
}

async function answer(
  app: { fetch(path: string, init?: RequestInit): Promise<Response> },
  path: string,
  method = 'GET'
) {
  const res = await app.fetch(path, { method });
  return { status: res.status, body: res.status === 200 ? await res.json() : undefined };
}

const errorLines = (logs: LogEntry[]) => logs.filter((entry) => entry.level === 'error').map((entry) => entry.text);
const legacyWarnings = (logs: LogEntry[]) =>
  logs.filter((entry) => entry.level === 'warn' && /legacy/i.test(entry.text)).map((entry) => entry.text);

describe('discovering route files', () => {
  // @behaviour DISC-001 ROUTE-DEF-003 DISC-005 ROUTE-GROUP-004
  test('every route() export of every file under routesDir, in subdirectories too, is served at its method and path', async () => {
    await using dir = await routesDir({
      'users.ts': routeFile(
        ['list', 'GET', '/disc/users'],
        ['create', 'POST', '/disc/users'],
        ['remove', 'DELETE', '/disc/users/:id']
      ),
      'admin/stats.ts': routeFile(['stats', 'GET', '/disc/admin/stats']),
      'admin/deep/report.ts': routeFile(['report', 'GET', '/disc/report']),
      // The same export name in two files.
      'posts.ts': routeFile(['list', 'GET', '/disc/posts']),
      'comments.ts': routeFile(['list', 'GET', '/disc/comments']),
      // A route group export serves all of its routes.
      'group.ts': `import { route, routeGroup } from ${VECTOR_IMPORT};
export const orders = routeGroup([
  route({ method: 'GET', path: '/disc/orders' }, () => ({ route: 'GET /disc/orders' })),
  route({ method: 'POST', path: '/disc/orders' }, () => ({ route: 'POST /disc/orders' })),
]);
`,
      // Default-export functions are served at a path derived from the file path.
      'disc-ping.ts': 'export default () => ({ route: "default ping" });\n',
      'admin/disc-health.ts': 'export default () => ({ route: "default admin health" });\n',
    });
    await using app = await startApp({ entry: 'root', config: { routesDir: dir.path } });

    for (const [method, path, served] of [
      ['GET', '/disc/users', 'GET /disc/users'],
      ['POST', '/disc/users', 'POST /disc/users'],
      ['DELETE', '/disc/users/7', 'DELETE /disc/users/:id'],
      ['GET', '/disc/admin/stats', 'GET /disc/admin/stats'],
      ['GET', '/disc/report', 'GET /disc/report'],
      ['GET', '/disc/posts', 'GET /disc/posts'],
      ['GET', '/disc/comments', 'GET /disc/comments'],
      ['GET', '/disc/orders', 'GET /disc/orders'],
      ['POST', '/disc/orders', 'POST /disc/orders'],
      ['GET', '/disc-ping', 'default ping'],
      ['GET', '/admin/disc-health', 'default admin health'],
    ] as const) {
      expect({ method, path, ...(await answer(app, path, method)) }).toEqual({
        method,
        path,
        status: 200,
        body: { route: served },
      });
    }
    // A route answers only its own method; the file path itself is not a route.
    expect((await app.fetch('/disc/report', { method: 'POST' })).status).toBe(405);
    expect((await app.fetch('/admin/deep/report')).status).toBe(404);
  });

  // @behaviour DISC-002
  test('test, spec, __tests__, interface, type and declaration files are not loaded by default', async () => {
    const excluded = [
      'a.test.ts',
      'b.test.js',
      'c.spec.ts',
      'd.spec.js',
      'e.tests.ts',
      'f.tests.js',
      '__tests__/g.ts',
      'nested/__tests__/h.ts',
      'i.interface.ts',
      'j.type.ts',
      'k.d.ts',
    ];
    // Each excluded file would serve /excluded/<n>, and would make startup fail if it were imported.
    const files: Record<string, string> = { 'kept.ts': routeFile(['kept', 'GET', '/excluded-kept']) };
    excluded.forEach((file, i) => {
      files[file] = `${routeFile(['x', 'GET', `/excluded/${i}`])}throw new Error('${file} must not be imported');\n`;
    });
    await using dir = await routesDir(files);
    await using app = await startApp({ entry: 'root', config: { routesDir: dir.path } });

    expect((await app.fetch('/excluded-kept')).status).toBe(200);
    for (const [i, file] of excluded.entries()) {
      expect({ file, status: (await app.fetch(`/excluded/${i}`)).status }).toEqual({ file, status: 404 });
    }
  });

  // routeExcludePatterns is documented to change the exclude list, not whether the built-in patterns
  // stay (DISC-004 question); here they do: a.test.ts below is never imported either.
  // @behaviour DISC-003 DISC-004
  test('files matching a routeExcludePatterns glob are not loaded; the others are', async () => {
    await using dir = await routesDir({
      'kept.ts': routeFile(['kept', 'GET', '/patterns-kept']),
      'nested/kept.ts': routeFile(['kept', 'GET', '/patterns-nested-kept']),
      '_private.ts': routeFile(['x', 'GET', '/patterns-private']),
      'nested/_draft.ts': routeFile(['x', 'GET', '/patterns-draft']),
      'users.mock.ts': routeFile(['x', 'GET', '/patterns-mock']),
    });
    const config = { routesDir: dir.path, routeExcludePatterns: ['_*.ts', '*.mock.ts'] };
    await using app = await startApp({ entry: 'root', config });

    expect((await app.fetch('/patterns-kept')).status).toBe(200);
    expect((await app.fetch('/patterns-nested-kept')).status).toBe(200);
    for (const path of ['/patterns-private', '/patterns-draft', '/patterns-mock']) {
      expect({ path, status: (await app.fetch(path)).status }).toEqual({ path, status: 404 });
    }
    await app.stop();

    // Without the patterns, the same files are routes.
    await using unfiltered = await startApp({ entry: 'root', config: { routesDir: dir.path } });
    for (const path of ['/patterns-private', '/patterns-draft', '/patterns-mock']) {
      expect({ path, status: (await unfiltered.fetch(path)).status }).toEqual({ path, status: 200 });
    }
  });

  // VEC-139. CHANGELOG.md: route files may still export the deprecated tuple, which is registered with
  // a one-time warning. Legacy routes take the same priority order as any other route
  // (docs/performance.md): a static legacy path beats an overlapping `:param` route, and a static route
  // beats an overlapping legacy `:param` path.
  // @behaviour DISC-006 MATCH-010
  test('legacy tuples exported from route files are served in priority order, with one deprecation warning (VEC-139)', async () => {
    await using dir = await routesDir({
      'legacy.ts': `export const a = ['GET', /^\\/legacy-a$/, [() => new Response('legacy a')], '/legacy-a'];
export const b = ['GET', /^\\/legacy-b$/, [() => new Response('legacy b')], '/legacy-b'];
export const special = ['GET', /^\\/legacy-items\\/special$/, [() => new Response('legacy special')], '/legacy-items/special'];
export const thing = ['GET', /^\\/legacy-things\\/([^/]+)$/, [() => new Response('legacy thing')], '/legacy-things/:id'];
`,
      'legacy-default.ts': `export default ['GET', /^\\/legacy-default$/, [() => new Response('legacy default')], '/legacy-default'];\n`,
      'modern.ts': routeFile(
        ['modern', 'GET', '/legacy-modern'],
        ['item', 'GET', '/legacy-items/:id'],
        ['fixed', 'GET', '/legacy-things/fixed']
      ),
    });
    await using app = await startApp({ entry: 'root', config: { routesDir: dir.path } });

    for (const [path, body] of [
      ['/legacy-a', 'legacy a'],
      ['/legacy-b', 'legacy b'],
      ['/legacy-default', 'legacy default'],
      ['/legacy-items/special', 'legacy special'],
      ['/legacy-things/other', 'legacy thing'],
    ] as const) {
      const res = await app.fetch(path);
      expect({ path, status: res.status, body: await res.text() }).toEqual({ path, status: 200, body });
    }
    for (const [path, served] of [
      ['/legacy-modern', 'GET /legacy-modern'],
      ['/legacy-items/7', 'GET /legacy-items/:id'],
      ['/legacy-things/fixed', 'GET /legacy-things/fixed'],
    ] as const) {
      expect({ path, ...(await answer(app, path)) }).toEqual({ path, status: 200, body: { route: served } });
    }
    // The warning names the first tuple registered; the order files are discovered in is not specified.
    expect(legacyWarnings(app.logs)).toEqual([expect.stringMatching(/\(first: GET \/legacy-(a|default)\)/)]);
  });

  // Static routes, which is also how the servers `vector build` and `vector compile` produce register them.
  // @behaviour DISC-006
  test('legacy tuples given to the root startVector({ routes }) are served, with one deprecation warning (VEC-139)', async () => {
    const tuples: LegacyRouteEntry[] = [
      ['GET', /^\/legacy-static-a$/, [() => new Response('legacy static a')], '/legacy-static-a'],
      ['GET', /^\/legacy-static-b$/, [() => new Response('legacy static b')], '/legacy-static-b'],
    ];
    await using app = await startApp({ entry: 'root', routes: tuples });

    expect(await (await app.fetch('/legacy-static-a')).text()).toBe('legacy static a');
    expect(await (await app.fetch('/legacy-static-b')).text()).toBe('legacy static b');
    expect(legacyWarnings(app.logs)).toEqual([expect.stringContaining('(first: GET /legacy-static-a)')]);
  });

  // @behaviour DISC-011
  test('path-less legacy tuples in discovered route files warn naming method and regex and leave valid routes working (VEC-152)', async () => {
    await using dir = await routesDir({
      'tuples.ts': `export const noPath = ['GET', /^\\/disc-no-path$/, [() => new Response('nope')]];
export const emptyPath = ['POST', /^\\/disc-empty-path$/, [() => new Response('nope')], ''];
export const whitespacePath = ['PUT', /^\\/disc-ws-path$/, [() => new Response('nope')], '   '];
export const valid = ['GET', /^\\/disc-valid-legacy$/, [() => new Response('legacy ok')], '/disc-valid-legacy'];
`,
      'default-nopath.ts': `export default ['DELETE', /^\\/disc-default-nopath$/, [() => new Response('nope')]];\n`,
      'modern.ts': routeFile(['modern', 'GET', '/disc-modern']),
    });
    await using app = await startApp({ entry: 'root', config: { routesDir: dir.path } });

    expect(await (await app.fetch('/disc-valid-legacy')).text()).toBe('legacy ok');
    expect(await answer(app, '/disc-modern')).toEqual({ status: 200, body: { route: 'GET /disc-modern' } });
    expect((await app.fetch('/disc-no-path')).status).toBe(404);
    expect((await app.fetch('/disc-empty-path', { method: 'POST' })).status).toBe(404);
    expect((await app.fetch('/disc-ws-path', { method: 'PUT' })).status).toBe(404);
    expect((await app.fetch('/disc-default-nopath', { method: 'DELETE' })).status).toBe(404);

    const warnings = legacyWarnings(app.logs);
    const skipped = warnings.filter((line) => /Skipping legacy tuple route/i.test(line)).sort();
    expect(skipped).toEqual([
      expect.stringContaining('(DELETE /^\\/disc-default-nopath$/)'),
      expect.stringContaining('(GET /^\\/disc-no-path$/)'),
      expect.stringContaining('(POST /^\\/disc-empty-path$/)'),
      expect.stringContaining('(PUT /^\\/disc-ws-path$/)'),
    ]);
    const deprecation = warnings.filter((line) => /Deprecated: legacy tuple routes/i.test(line));
    expect(deprecation).toEqual([expect.stringContaining('(first: GET /disc-valid-legacy)')]);
  });
});

describe('route files that fail to import', () => {
  const brokenRoutes = () =>
    routesDir({
      'good.ts': routeFile(['good', 'GET', '/strict-good']),
      'broken-one.ts': "throw new Error('broken route one');\n",
      'nested/broken-two.ts': "throw new Error('broken route two');\n",
    });

  /** Starts a root app on the broken routes; resolves with the startup error, or null if it started. */
  async function startupError(dir: string, config: Record<string, unknown>): Promise<Error | null> {
    try {
      const app = await startApp({ entry: 'root', config: { routesDir: dir, ...config } });
      await app.stop();
      return null;
    } catch (error) {
      return error as Error;
    }
  }

  // @behaviour DISC-007
  test.each([
    ['development unset', {}],
    ['development: false', { development: false }],
  ])('outside development (%s), startup fails with one error naming every failing file', async (_name, config) => {
    await using dir = await brokenRoutes();

    const error = await startupError(dir.path, config);

    expect(error?.message).toContain(join(dir.path, 'broken-one.ts'));
    expect(error?.message).toContain(join(dir.path, 'nested', 'broken-two.ts'));
    expect(error?.message).toContain('broken route one');
    expect(error?.message).toContain('broken route two');
    expect(error?.message).not.toContain('good.ts');
  });

  // @behaviour DISC-008
  test('in development, each failing file is logged and the server starts with the routes that loaded', async () => {
    await using dir = await brokenRoutes();
    await using app = await startApp({ entry: 'root', config: { routesDir: dir.path, development: true } });

    expect((await app.fetch('/strict-good')).status).toBe(200);
    const errors = errorLines(app.logs);
    expect(errors.some((line) => line.includes('broken-one.ts') && line.includes('broken route one'))).toBe(true);
    expect(errors.some((line) => line.includes('broken-two.ts') && line.includes('broken route two'))).toBe(true);
  });

  // @behaviour DISC-009
  test('strictRouteLoading: false outside development starts with the routes that loaded and logs the failures', async () => {
    await using dir = await brokenRoutes();
    const config = { routesDir: dir.path, development: false, strictRouteLoading: false };
    await using app = await startApp({ entry: 'root', config });

    expect((await app.fetch('/strict-good')).status).toBe(200);
    expect(errorLines(app.logs).filter((line) => line.includes('broken-')).length).toBeGreaterThanOrEqual(2);
  });

  // @behaviour DISC-009
  test('strictRouteLoading: true in development fails startup naming every failing file', async () => {
    await using dir = await brokenRoutes();

    const error = await startupError(dir.path, { development: true, strictRouteLoading: true });

    expect(error?.message).toContain(join(dir.path, 'broken-one.ts'));
    expect(error?.message).toContain(join(dir.path, 'nested', 'broken-two.ts'));
  });
});

describe('the bundled examples', () => {
  // @behaviour DISC-010
  test('examples/routes as routesDir starts without import errors and serves every exported route', async () => {
    await using app = await startApp({
      entry: 'root',
      config: { routesDir: join(REPO_ROOT, 'examples', 'routes'), openapi: true },
    });

    const spec = (await (await app.fetch('/openapi.json')).json()) as { paths: Record<string, unknown> };
    expect(Object.keys(spec.paths).sort()).toEqual([
      '/commerce/checkout/{tenantId}',
      '/events',
      '/events/legacy',
      '/events/{eventId}',
      '/graphql',
      '/health',
      '/reservations',
    ]);
    expect(await (await app.fetch('/health')).json()).toMatchObject({ status: 'healthy' });
    expect((await app.fetch('/events?city=Chicago')).status).toBe(200);
    expect((await app.fetch('/events/legacy?city=Chicago')).status).toBe(200);
    expect(await (await app.fetch('/events/evt_jazz_night')).json()).toMatchObject({ id: 'evt_jazz_night' });
    // Registered and validating: an empty body is a 422 from the route, not a 404 or 405.
    expect(
      (
        await app.fetch('/reservations', {
          method: 'POST',
          body: '{}',
          headers: { 'content-type': 'application/json' },
        })
      ).status
    ).toBe(422);
    expect(
      (
        await app.fetch('/commerce/checkout/acme', {
          method: 'POST',
          body: '{}',
          headers: { 'content-type': 'application/json' },
        })
      ).status
    ).toBe(422);
    const graphql = await app.fetch('/graphql', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ query: '{ __typename }' }),
    });
    expect(await graphql.json()).toEqual({ data: { __typename: 'Query' } });
    expect(errorLines(app.logs)).toEqual([]);
  });
});
