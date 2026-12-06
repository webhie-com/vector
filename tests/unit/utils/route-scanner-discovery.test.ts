import { describe, expect, it, spyOn } from 'bun:test';
import { promises as fs, symlinkSync } from 'node:fs';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { Vector } from '../../../src/core/vector';
import { RouteScanner } from '../../../src/dev/route-scanner';
import { setLogSink } from '../../../src/utils/logger';
import { withTempDir } from '../../helpers/tmp';

/**
 * VEC-41: `RouteScanner` over a temp fixture tree (nested dirs, non-route
 * files, `__tests__` exclusion, multiple exports). `RouteGenerator` and the
 * legacy tuple entry format were removed by VEC-45.
 */
async function makeFixtureTree(): Promise<string> {
  const root = await withTempDir('vec-scanner-fixture-');

  await writeFile(join(root, 'index.ts'), `export default async () => Response.json({ ok: true });\n`);

  await mkdir(join(root, 'users'), { recursive: true });
  await writeFile(
    join(root, 'users', 'index.ts'),
    `export default async () => Response.json({ users: true });
export const getUser = { entry: { method: 'GET', path: '/users/:id' }, options: { method: 'GET', path: '/users/:id' }, handler: async () => Response.json({ id: 1 }) };
`
  );

  await writeFile(
    join(root, 'users', 'posts.ts'),
    `export const listPosts = { entry: { method: 'GET', path: '/users/posts' }, options: { method: 'GET', path: '/users/posts' }, handler: async () => Response.json([]) };
export const createPost = { entry: { method: 'POST', path: '/users/posts' }, options: { method: 'POST', path: '/users/posts' }, handler: async () => Response.json({}) };
export const notARoute = 'just a string';
`
  );

  await writeFile(join(root, 'notes.md'), '# not a route\n');
  await writeFile(join(root, 'data.json'), '{}');

  await mkdir(join(root, '__tests__'), { recursive: true });
  await writeFile(join(root, '__tests__', 'index.ts'), `export default async () => Response.json({ test: true });\n`);
  await mkdir(join(root, 'users', '__tests__'), { recursive: true });
  await writeFile(join(root, 'users', '__tests__', 'helper.ts'), `export default async () => Response.json({});\n`);

  return root;
}

describe('RouteScanner (temp fixture tree)', () => {
  it('discovers default and named route-definition exports across nested dirs', async () => {
    const root = await makeFixtureTree();

    const routes = await new RouteScanner(root).scan();
    const byKey = new Map(routes.map((r) => [`${r.method} ${r.options.path}`, r]));

    expect(routes).toHaveLength(5);
    expect(routes.map((r) => r.name).sort()).toEqual(['createPost', 'default', 'default', 'getUser', 'listPosts']);

    expect(byKey.get('GET /users/:id')?.name).toBe('getUser');
    expect(byKey.get('GET /users/posts')?.name).toBe('listPosts');
    expect(byKey.get('POST /users/posts')?.name).toBe('createPost');

    // No import failures for a clean tree.
    expect(new RouteScanner(root).errors).toEqual([]);
  });

  it('ignores non-route files and excludes __tests__ directories (top-level and nested)', async () => {
    const root = await makeFixtureTree();

    const routes = await new RouteScanner(root).scan();
    const paths = routes.map((r) => r.path);

    expect(paths).not.toContain(join(root, 'notes.md'));
    expect(paths).not.toContain(join(root, 'data.json'));
    expect(paths).not.toContain(join(root, '__tests__', 'index.ts'));
    expect(paths).not.toContain(join(root, 'users', '__tests__', 'helper.ts'));
    expect(paths.every((p) => !p.includes('__tests__'))).toBe(true);
  });

  it('returns [] for a missing routes directory and resets errors per scan', async () => {
    const root = await makeFixtureTree();
    const missing = join(root, 'does-not-exist');

    const scanner = new RouteScanner(missing);
    expect(await scanner.scan()).toEqual([]);
    expect(scanner.errors).toEqual([]);

    const existing = new RouteScanner(root);
    await existing.scan();
    expect(existing.errors).toEqual([]);
  });

  it('collects import failures in `errors` (scan still resolves with the routes that loaded)', async () => {
    const root = await withTempDir('vec-scanner-broken-');
    await writeFile(join(root, 'broken.ts'), 'export default () => { syntax ??? error };\n');
    await writeFile(join(root, 'ok.ts'), 'export default async () => new Response("ok");\n');

    const scanner = new RouteScanner(root);
    const routes = await scanner.scan();

    expect(routes.map((r) => r.name)).toEqual(['default']);
    expect(scanner.errors).toHaveLength(1);
    expect(scanner.errors[0]!.path).toBe(join(root, 'broken.ts'));
    expect(scanner.errors[0]!.error).toBeInstanceOf(Error);
  });

  it('skips dangling symlinks and symlink loops without wiping out valid routes', async () => {
    const root = await withTempDir('vec-scanner-broken-links-');
    await writeFile(join(root, 'ok.ts'), 'export default async () => new Response("ok");\n');
    symlinkSync(join(root, 'does-not-exist.ts'), join(root, 'dangling.ts'));
    symlinkSync(join(root, 'self-loop'), join(root, 'self-loop'));

    const scanner = new RouteScanner(root);
    const routes = await scanner.scan();

    expect(routes.map((r) => r.options.path)).toEqual(['/ok']);
    expect(scanner.errors).toEqual([]);
  });

  it('skips excluded directories before recursing into them', async () => {
    const root = await withTempDir('vec-scanner-prune-');
    await writeFile(join(root, 'ok.ts'), 'export default async () => new Response("ok");\n');
    await mkdir(join(root, '__tests__', 'deep'), { recursive: true });
    await writeFile(join(root, '__tests__', 'deep', 'nested.ts'), 'export default async () => new Response("no");\n');

    const readdirSpy = spyOn(fs, 'readdir');
    try {
      const routes = await new RouteScanner(root).scan();
      expect(routes.map((r) => r.options.path)).toEqual(['/ok']);
      const visitedDirs = readdirSpy.mock.calls.map((call) => String(call[0]));
      expect(visitedDirs.some((dir) => dir.includes('__tests__'))).toBe(false);
    } finally {
      readdirSpy.mockRestore();
    }
  });

  it('discovers export default route(...) definitions and ignores malformed route-like exports', async () => {
    const root = await withTempDir('vec-scanner-default-def-');
    await writeFile(
      join(root, 'default-route.ts'),
      `
export default {
  entry: { method: 'POST', path: '/default-defined' },
  options: { method: 'POST', path: '/default-defined', expose: true },
  handler: async () => ({ ok: true }),
};
export const badHandler = { entry: {}, options: { method: 'GET', path: '/bad1' }, handler: 'not-a-fn' };
export const badOptions = { entry: {}, options: null, handler: () => ({}) };
export const badMethod = { entry: {}, options: { method: 42, path: '/bad3' }, handler: () => ({}) };
export const missingPath = { entry: {}, options: { method: 'GET' }, handler: () => ({}) };
`
    );

    const scanner = new RouteScanner(root);
    const routes = await scanner.scan();

    expect(routes).toHaveLength(1);
    expect(routes[0]!.name).toBe('default');
    expect(routes[0]!.method).toBe('POST');
    expect(routes[0]!.options.path).toBe('/default-defined');

    // End-to-end check through Vector.discoverRoutes
    Vector.resetInstance();
    try {
      const vector = Vector.getInstance();
      (vector as any).config = { routesDir: root, development: false };
      await (vector as any).discoverRoutes();
      const res = await vector.getRouter().handle(new Request('http://localhost/default-defined', { method: 'POST' }));
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ ok: true });
    } finally {
      Vector.resetInstance();
    }
  });

  it('expands named, default, and duck-typed routeGroup exports and warns on invalid members', async () => {
    const root = await withTempDir('vec-scanner-group-');
    const httpImport = JSON.stringify(join(import.meta.dir, '../../../src/http.ts'));

    await writeFile(
      join(root, 'graphql.ts'),
      `
import { route, routeGroup } from ${httpImport};

export const graphql = routeGroup([
  route({ method: 'GET', path: '/graphql' }, () => ({ op: 'get' })),
  route({ method: 'POST', path: '/graphql' }, () => ({ op: 'post' })),
]);

export const health = route({ method: 'GET', path: '/health' }, () => ({ ok: true }));

export const emptyGroup = routeGroup([]);

export const duckTypedWithInvalid = {
  kind: 'vector:route-group',
  routes: [
    route({ method: 'PUT', path: '/duck' }, () => ({ duck: true })),
    null,
    'not-a-route',
    { entry: {}, options: { method: 'GET' }, handler: () => ({}) },
    routeGroup([route({ method: 'DELETE', path: '/nested-ignored' }, () => ({}))]),
  ],
};
`
    );

    await writeFile(
      join(root, 'default-group.ts'),
      `
import { route, routeGroup } from ${httpImport};

export default routeGroup([
  route({ method: 'GET', path: '/def-group' }, () => ({ from: 'default-get' })),
  route({ method: 'POST', path: '/def-group' }, () => ({ from: 'default-post' })),
]);
`
    );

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
      const scanner = new RouteScanner(root);
      const routes = await scanner.scan();

      expect(scanner.errors).toEqual([]);

      const graphqlEntries = routes.filter((r) => r.name === 'graphql');
      expect(graphqlEntries).toHaveLength(2);
      expect(graphqlEntries.map((r) => r.method)).toEqual(['GET', 'POST']);
      expect(graphqlEntries.map((r) => r.options.path)).toEqual(['/graphql', '/graphql']);
      expect(graphqlEntries[0]!.path).toBe(join(root, 'graphql.ts'));
      expect(graphqlEntries[1]!.path).toBe(join(root, 'graphql.ts'));
      expect(graphqlEntries[0]!.module).toBeDefined();
      expect(graphqlEntries[0]!.module).toBe(graphqlEntries[1]!.module);

      const defaultGroupEntries = routes.filter((r) => r.path === join(root, 'default-group.ts'));
      expect(defaultGroupEntries).toHaveLength(2);
      expect(defaultGroupEntries.map((r) => ({ name: r.name, method: r.method, path: r.options.path }))).toEqual([
        { name: 'default', method: 'GET', path: '/def-group' },
        { name: 'default', method: 'POST', path: '/def-group' },
      ]);

      const healthEntries = routes.filter((r) => r.name === 'health');
      expect(healthEntries).toHaveLength(1);
      expect(healthEntries[0]!.options.path).toBe('/health');

      const duckEntries = routes.filter((r) => r.name === 'duckTypedWithInvalid');
      expect(duckEntries).toHaveLength(1);
      expect(duckEntries[0]!.method).toBe('PUT');
      expect(duckEntries[0]!.options.path).toBe('/duck');

      // 4 invalid entries in duckTypedWithInvalid logged warnings without crashing.
      expect(warnings).toHaveLength(4);
      expect(warnings.every((msg) => msg.includes('duckTypedWithInvalid'))).toBe(true);
    } finally {
      setLogSink(null);
      if (previousLevel === undefined) {
        delete process.env.VECTOR_LOG_LEVEL;
      } else {
        process.env.VECTOR_LOG_LEVEL = previousLevel;
      }
    }
  });
});
