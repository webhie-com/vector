import { describe, expect, it } from 'bun:test';
import { mkdir, readFile, symlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { generateStaticRouteManifest, RouteGenerator, scanRouteFiles } from '../../../src/dev/route-generator';
import { toFileUrl } from '../../../src/utils/path';
import { makeTempDir } from '../../helpers/tmp';

describe('RouteGenerator', () => {
  it('scans routes purely via fs without importing user modules and emits deterministic namespace imports', async () => {
    const root = await makeTempDir('vec-route-gen-');
    const routesDir = join(root, 'src', 'controllers');
    await mkdir(join(routesDir, 'nested'), { recursive: true });
    await mkdir(join(routesDir, '__tests__'), { recursive: true });
    await mkdir(join(routesDir, 'helpers'), { recursive: true });

    // Top-level throw proves RouteGenerator NEVER imports user controllers at generation time.
    await writeFile(
      join(routesDir, 'zeta.ts'),
      `if (!process.env.REQUIRED_AT_RUNTIME_ONLY) { throw new Error('DATABASE_URL required'); }\nexport const list = {};\n`
    );
    await writeFile(join(routesDir, 'alpha.ts'), `export const list = {};\n`);
    await writeFile(join(routesDir, 'nested', 'beta.js'), `export default () => ({ ok: true });\n`);

    // Files that must be excluded (built-in + custom patterns)
    await writeFile(join(routesDir, 'alpha.spec.ts'), `export const list = {};\n`);
    await writeFile(join(routesDir, 'alpha.test.ts'), `export const list = {};\n`);
    await writeFile(join(routesDir, 'alpha.skip.ts'), `export const list = {};\n`);
    await writeFile(join(routesDir, '__tests__', 'unit.ts'), `export const list = {};\n`);
    await writeFile(join(routesDir, 'helpers', 'util.ts'), `export const list = {};\n`);
    await writeFile(join(routesDir, 'types.d.ts'), `export type X = string;\n`);
    await writeFile(join(routesDir, 'README.md'), `# ignored\n`);

    const outPath = join(root, '.vector', 'routes.generated.ts');
    const first = await generateStaticRouteManifest({
      cwd: root,
      routesDir: './src/controllers',
      outputPath: '.vector/routes.generated.ts',
      routeExcludePatterns: ['*.skip.ts'],
    });

    expect(first.outputPath).toBe(outPath);
    expect(first.files.map((f) => f.defaultPath)).toEqual(['/alpha', '/nested/beta', '/zeta']);

    const firstContent = await readFile(outPath, 'utf8');
    expect(firstContent).toContain(`import * as route_0 from "../src/controllers/alpha";`);
    expect(firstContent).toContain(`import * as route_1 from "../src/controllers/nested/beta";`);
    expect(firstContent).toContain(`import * as route_2 from "../src/controllers/zeta";`);
    expect(firstContent).toContain(`{ defaultPath: "/alpha", module: route_0 },`);
    expect(firstContent).toContain(`{ defaultPath: "/nested/beta", module: route_1 },`);
    expect(firstContent).toContain(`{ defaultPath: "/zeta", module: route_2 },`);
    expect(firstContent).not.toContain('Generated at:');

    // Running again produces byte-for-byte identical deterministic output.
    await new RouteGenerator({
      cwd: root,
      routesDir: './src/controllers',
      outputPath: '.vector/routes.generated.ts',
      routeExcludePatterns: ['*.skip.ts'],
    }).generate();
    const secondContent = await readFile(outPath, 'utf8');
    expect(secondContent).toBe(firstContent);
  });

  it('handles duplicate export names across files when the generated manifest is imported', async () => {
    const root = await makeTempDir('vec-route-gen-import-');
    const routesDir = join(root, 'routes');
    await mkdir(routesDir, { recursive: true });

    await writeFile(
      join(routesDir, 'users.ts'),
      `export const list = { entry: { method: 'GET', path: '/users' }, options: { method: 'GET', path: '/users' }, handler: () => ['u1'] };\n`
    );
    await writeFile(
      join(routesDir, 'orders.ts'),
      `export const list = { entry: { method: 'GET', path: '/orders' }, options: { method: 'GET', path: '/orders' }, handler: () => ['o1'] };\n`
    );

    const result = await generateStaticRouteManifest({ cwd: root, routesDir: './routes' });
    const imported = await import(toFileUrl(result.outputPath));

    expect(imported.routes).toHaveLength(2);
    expect(imported.routes[0].defaultPath).toBe('/orders');
    expect(imported.routes[0].module.list.options.path).toBe('/orders');
    expect(imported.routes[1].defaultPath).toBe('/users');
    expect(imported.routes[1].module.list.options.path).toBe('/users');
  });

  it('generates optional compiled entrypoint importing vector.config.ts and routes.generated.ts', async () => {
    const root = await makeTempDir('vec-route-gen-entry-');
    await mkdir(join(root, 'routes'), { recursive: true });
    await writeFile(join(root, 'vector.config.ts'), `export default { port: 4000 };\n`);
    await writeFile(join(root, 'routes', 'ping.ts'), `export default () => ({ pong: true });\n`);

    const withConfig = await generateStaticRouteManifest({
      cwd: root,
      routesDir: './routes',
      outputPath: '.vector/routes.generated.ts',
      entryOutputPath: '.vector/entry.generated.ts',
    });

    expect(withConfig.entryOutputPath).toBe(join(root, '.vector', 'entry.generated.ts'));
    const entrySource = await readFile(withConfig.entryOutputPath!, 'utf8');
    expect(entrySource).toContain('from "vector-framework/static"');
    expect(entrySource).toContain('import userConfig from "../vector.config"');
    expect(entrySource).toContain('import { routes } from "./routes.generated"');
    expect(entrySource).toContain('export function startCompiledVector(');

    // Without config file on disk, falls back to an inline empty object without broken import.
    const rootNoCfg = await makeTempDir('vec-route-gen-nocfg-');
    const withoutConfig = await generateStaticRouteManifest({
      cwd: rootNoCfg,
      routesDir: './missing-routes',
      entryOutputPath: '.vector/entry.generated.ts',
    });
    const noCfgRoutes = await readFile(withoutConfig.outputPath, 'utf8');
    const noCfgEntry = await readFile(withoutConfig.entryOutputPath!, 'utf8');
    expect(noCfgRoutes).toContain('export const routes: readonly GeneratedStaticRouteModule[] = [];');
    expect(noCfgEntry).toContain('const userConfig = {};');
    expect(noCfgEntry).not.toContain('import userConfig');
  });

  it('guards against symlink cycles and broken symlinks', async () => {
    const root = await makeTempDir('vec-route-gen-sym-');
    const routesDir = join(root, 'routes');
    await mkdir(routesDir, { recursive: true });
    await writeFile(join(routesDir, 'ok.ts'), `export default () => 'ok';\n`);
    await symlink(routesDir, join(routesDir, 'loop'));
    await symlink(join(routesDir, 'does-not-exist.ts'), join(routesDir, 'dangling.ts'));

    const files = await scanRouteFiles(routesDir);
    expect(files).toEqual([join(routesDir, 'ok.ts')]);
  });
});
