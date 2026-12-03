import { describe, expect, it } from 'bun:test';
import { existsSync } from 'node:fs';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { RouteGenerator } from '../src/dev/route-generator';
import { RouteScanner } from '../src/dev/route-scanner';
import { withTempDir } from './helpers/tmp';

/**
 * VEC-41: `RouteScanner`/`RouteGenerator` over a temp fixture tree (nested
 * dirs, non-route files, `__tests__` exclusion, multiple exports).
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

  await writeFile(
    join(root, 'legacy.ts'),
    `export const legacy = ['GET', /^\\/legacy$/, [async () => Response.json({ legacy: true })], '/legacy'];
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
  it('discovers default, named route-definition and legacy tuple exports across nested dirs', async () => {
    const root = await makeFixtureTree();

    const routes = await new RouteScanner(root).scan();
    const byKey = new Map(routes.map((r) => [`${r.method} ${r.options.path}`, r]));

    expect(routes).toHaveLength(6);
    expect(routes.map((r) => r.name).sort()).toEqual([
      'createPost',
      'default',
      'default',
      'getUser',
      'legacy',
      'listPosts',
    ]);

    // default exports map to `/<relative path>` (nested path included).
    expect(byKey.get('GET /index')?.path).toBe(join(root, 'index.ts'));
    expect(byKey.get('GET /users/index')?.path).toBe(join(root, 'users', 'index.ts'));

    // New RouteDefinition format: method/path come from `options`, once per export.
    expect(byKey.get('GET /users/:id')?.name).toBe('getUser');
    expect(byKey.get('GET /users/posts')?.name).toBe('listPosts');
    expect(byKey.get('POST /users/posts')?.name).toBe('createPost');

    // Legacy tuple [method, regex, handlers, path]: path is the 4th element.
    expect(byKey.get('GET /legacy')?.name).toBe('legacy');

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
});

describe('RouteGenerator', () => {
  it('generates grouped imports (default + named) and the routes array', async () => {
    const root = await makeFixtureTree();
    const routes = await new RouteScanner(root).scan();
    const outPath = join(root, '.vector', 'routes.generated.ts');

    await new RouteGenerator(outPath).generate(routes);

    expect(existsSync(outPath)).toBe(true);
    const source = await Bun.file(outPath).text();

    expect(source).toContain('// This file is auto-generated. Do not edit manually.');
    // Mixed default + named exports of one file group into a single import.
    expect(source).toMatch(/import route_\d+, \{ getUser \} from '\.\.\/users\/index';/);
    // Named-only file: no default binding (module namespaces list exports alphabetically).
    expect(source).toMatch(/import \{ createPost, listPosts \} from '\.\.\/users\/posts';/);
    // Default-only and legacy files.
    expect(source).toMatch(/import route_\d+ from '\.\.\/index';/);
    expect(source).toMatch(/import \{ legacy \} from '\.\.\/legacy';/);
    expect(source).toContain('export const routes = [');
    expect(source).toContain('export default routes;');
    expect(source).toMatch(/export const routes = \[[\s\S]*?\];/);
  });

  it('generateDynamic returns lazy import loader source with per-export handlers', async () => {
    const root = await makeFixtureTree();
    const routes = await new RouteScanner(root).scan();

    const source = await new RouteGenerator().generateDynamic(routes);

    expect(source).toContain('export const loadRoutes = async () => {');
    expect(source).toContain('return Promise.all([');
    expect(source).toContain('handler: m.default');
    expect(source).toContain('handler: m.getUser');
    expect(source).toContain(`await import('${join(root, 'index.ts')}')`);
    expect(source).toContain('"path":"/users/:id"');
  });
});
