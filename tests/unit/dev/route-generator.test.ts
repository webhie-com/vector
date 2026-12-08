import { describe, expect, it } from 'bun:test';
import { mkdir, readFile, symlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import {
  generateStaticRouteManifest,
  normalizeRelativeImportSpecifier,
  RouteGenerator,
  scanRouteFiles,
} from '../../../src/dev/route-generator';
import { route, routeGroup } from '../../../src/http';
import { startVector } from '../../../src/start-vector';
import { startVector as startStaticVector } from '../../../src/static';
import { toFileUrl } from '../../../src/utils/path';
import { tempDir } from '../../helpers/tmp';

describe('RouteGenerator', () => {
  it('scans routes purely via fs without importing user modules and emits deterministic namespace imports', async () => {
    await using tmp = await tempDir('vec-route-gen-');
    const root = tmp.path;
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
    await using tmp = await tempDir('vec-route-gen-import-');
    const root = tmp.path;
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
    await using tmp = await tempDir('vec-route-gen-entry-');
    const root = tmp.path;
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
    expect(entrySource).toContain('import * as userConfigModule from "../vector.config"');
    expect(entrySource).toContain('import { routes } from "./routes.generated"');
    expect(entrySource).toContain('export function startCompiledVector(');

    // Without config file on disk, falls back to an inline empty object without broken import.
    await using tmpNoCfg = await tempDir('vec-route-gen-nocfg-');
    const rootNoCfg = tmpNoCfg.path;
    const withoutConfig = await generateStaticRouteManifest({
      cwd: rootNoCfg,
      routesDir: './missing-routes',
      entryOutputPath: '.vector/entry.generated.ts',
    });
    const noCfgRoutes = await readFile(withoutConfig.outputPath, 'utf8');
    const noCfgEntry = await readFile(withoutConfig.entryOutputPath!, 'utf8');
    expect(noCfgRoutes).toContain('export const routes: readonly GeneratedStaticRouteModule[] = [];');
    expect(noCfgEntry).toContain('const staticConfig: StartVectorConfigInput<CompiledVectorTypes> = {};');
    expect(noCfgEntry).not.toContain('import userConfig');
  });

  it('guards against symlink cycles and broken symlinks', async () => {
    await using tmp = await tempDir('vec-route-gen-sym-');
    const root = tmp.path;
    const routesDir = join(root, 'routes');
    await mkdir(routesDir, { recursive: true });
    await writeFile(join(routesDir, 'ok.ts'), `export default () => 'ok';\n`);
    await symlink(routesDir, join(routesDir, 'loop'));
    await symlink(join(routesDir, 'does-not-exist.ts'), join(routesDir, 'dangling.ts'));

    const files = await scanRouteFiles(routesDir);
    expect(files).toEqual([join(routesDir, 'ok.ts')]);
  });

  it('normalizes Windows cross-drive paths without prepending ./', () => {
    expect(normalizeRelativeImportSpecifier('D:\\routes\\users.ts', true, '\\')).toBe('D:/routes/users');
    expect(normalizeRelativeImportSpecifier('..\\src\\routes\\users.ts', true, '\\')).toBe('../src/routes/users');
    expect(normalizeRelativeImportSpecifier('users.ts', true, '/')).toBe('./users');
    expect(normalizeRelativeImportSpecifier('/abs/routes/users.ts', true, '/')).toBe('/abs/routes/users');
  });

  it('never self-imports generated files when output paths live inside routesDir and preserves extensions on .ts/.js stem collisions', async () => {
    await using tmp = await tempDir('vec-route-gen-self-');
    const root = tmp.path;
    const routesDir = join(root, 'routes');
    await mkdir(routesDir, { recursive: true });
    await writeFile(join(routesDir, 'dup.ts'), `export const fromTs = 1;\n`);
    await writeFile(join(routesDir, 'dup.js'), `export const fromJs = 2;\n`);
    await writeFile(join(routesDir, 'unique.ts'), `export const ok = 3;\n`);

    const opts = {
      cwd: root,
      routesDir: './routes',
      outputPath: './routes/routes.generated.ts',
      entryOutputPath: './routes/entry.generated.ts',
    };

    // Run twice so generated files already exist inside routesDir on the second pass.
    await generateStaticRouteManifest(opts);
    const second = await generateStaticRouteManifest(opts);

    expect(second.files.map((f) => f.importSpecifier)).toEqual(['./dup.js', './dup.ts', './unique']);
    const content = await readFile(second.outputPath, 'utf8');
    expect(content).not.toContain('routes.generated');
    expect(content).not.toContain('entry.generated');
  });

  it('emits entry.generated.ts that passes tsc --strict --noUnusedLocals for custom VectorTypes, widened configs, named-export configs, and no-config projects', async () => {
    await using tmp = await tempDir('vec-route-gen-tsc-');
    const root = tmp.path;
    const repoRoot = join(import.meta.dir, '../../..');
    const staticEntry = join(repoRoot, 'src', 'static.ts');
    const typesEntry = join(repoRoot, 'src', 'types', 'index.ts');

    const setupCaseDir = async (name: string, configSource?: string) => {
      const dir = join(root, name);
      await mkdir(join(dir, 'routes'), { recursive: true });
      await writeFile(join(dir, 'routes', 'ping.ts'), `export default () => ({ ok: true });\n`);
      if (configSource !== undefined) {
        await writeFile(join(dir, 'vector.config.ts'), configSource);
      }
      return await generateStaticRouteManifest({
        cwd: dir,
        routesDir: './routes',
        entryOutputPath: '.vector/entry.generated.ts',
        vectorImport: staticEntry,
      });
    };

    // Case 1: Custom VectorTypes default-export config
    const customGen = await setupCaseDir(
      'case-custom',
      `
      import type { VectorConfigSchema, VectorTypes } from ${JSON.stringify(typesEntry)};
      export interface AppTypes extends VectorTypes {
        auth: { id: string; tenant: string };
      }
      const config: VectorConfigSchema<AppTypes> = {
        port: 4000,
        auth: async () => ({ id: 'u1', tenant: 't1' }),
      };
      export default config;
      `
    );
    expect(await readFile(customGen.entryOutputPath!, 'utf8')).toContain('InferConfigTypes');

    // Case 2: Unannotated config with widened string literals (openapi.target: 'openapi-3.0')
    await setupCaseDir(
      'case-widened',
      `export default { port: 3000, openapi: { enabled: true, target: 'openapi-3.0' } };\n`
    );

    // Case 3: Named-exports-only config (no default export)
    const namedGen = await setupCaseDir(
      'case-named',
      `export const port = 3000;\nexport const routesDir = './routes';\n`
    );

    // Case 4: No config file on disk (verifies zero TS6133 unused imports)
    await setupCaseDir('case-nocfg');

    // Type-check all 4 generated entrypoints in a single `tsc` invocation for speed.
    await writeFile(
      join(root, 'tsconfig.json'),
      JSON.stringify({
        compilerOptions: {
          target: 'ES2022',
          module: 'ESNext',
          lib: ['ES2022'],
          moduleResolution: 'bundler',
          strict: true,
          noUnusedLocals: true,
          noEmit: true,
          skipLibCheck: true,
          allowImportingTsExtensions: true,
          typeRoots: [join(repoRoot, 'node_modules', '@types')],
          types: ['bun'],
        },
        include: [
          'case-custom/.vector/entry.generated.ts',
          'case-widened/.vector/entry.generated.ts',
          'case-named/.vector/entry.generated.ts',
          'case-nocfg/.vector/entry.generated.ts',
        ],
      })
    );

    const tscBin = join(repoRoot, 'node_modules', 'typescript', 'bin', 'tsc');
    const tscCheck = Bun.spawnSync([process.execPath, tscBin, '--project', join(root, 'tsconfig.json')], {
      stdout: 'pipe',
      stderr: 'pipe',
    });
    expect(tscCheck.exitCode, tscCheck.stdout.toString() + tscCheck.stderr.toString()).toBe(0);

    // Also confirm named-exports-only entrypoint bundles cleanly via Bun.build.
    const namedBundle = await Bun.build({
      entrypoints: [namedGen.entryOutputPath!],
      target: 'bun',
    });
    expect(namedBundle.success).toBe(true);
  }, 30_000);

  it('generates valid TypeScript for a file exporting both a routeGroup and a plain route and serves both via startVector', async () => {
    await using tmp = await tempDir('vec-route-gen-group-');
    const root = tmp.path;
    const routesDir = join(root, 'routes');
    await mkdir(routesDir, { recursive: true });

    const httpImport = JSON.stringify(join(import.meta.dir, '../../../src/http.ts'));
    await writeFile(
      join(routesDir, 'mixed.ts'),
      `
import { route, routeGroup } from ${httpImport};

export const graphql = routeGroup([
  route({ method: 'GET', path: '/graphql' }, () => ({ method: 'GET', kind: 'group' })),
  route({ method: 'POST', path: '/graphql' }, (ctx) => ({ method: 'POST', body: ctx.content })),
]);

export const status = route({ method: 'GET', path: '/status' }, () => ({ status: 'ok' }));
`
    );

    const generated = await new RouteGenerator({
      cwd: root,
      routesDir: './routes',
      outputPath: '.vector/routes.generated.ts',
    }).generate();

    const manifestSource = await readFile(generated.outputPath, 'utf8');
    // Verify the generated manifest is valid TypeScript via Bun.Transpiler.
    const transpiler = new Bun.Transpiler({ loader: 'ts' });
    const transpiled = transpiler.transformSync(manifestSource);
    expect(transpiled).toContain('export const routes');

    const manifest = await import(toFileUrl(generated.outputPath));

    // 1. Generated namespace descriptors `{ defaultPath, module }` via startVector
    const app = await startVector({
      config: { port: 0, hostname: '127.0.0.1', openapi: false },
      routes: manifest.routes,
    });
    try {
      const base = `http://127.0.0.1:${app.config.port}`;
      const getRes = await fetch(`${base}/graphql`);
      expect(getRes.status).toBe(200);
      expect(await getRes.json()).toEqual({ method: 'GET', kind: 'group' });

      const postRes = await fetch(`${base}/graphql`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ query: '{ ping }' }),
      });
      expect(postRes.status).toBe(200);
      expect(await postRes.json()).toEqual({ method: 'POST', body: { query: '{ ping }' } });

      const putRes = await fetch(`${base}/graphql`, { method: 'PUT' });
      expect(putRes.status).toBe(405);

      const statusRes = await fetch(`${base}/status`);
      expect(statusRes.status).toBe(200);
      expect(await statusRes.json()).toEqual({ status: 'ok' });
    } finally {
      await app.shutdown();
    }

    // 2. Direct `routes: [myGroup]` via `vector-framework/static`
    const directGroup = routeGroup([
      route({ method: 'GET', path: '/direct' }, () => ({ direct: 'GET' })),
      route({ method: 'POST', path: '/direct' }, () => ({ direct: 'POST' })),
    ]);
    const staticApp = await startStaticVector({
      config: { port: 0, hostname: '127.0.0.1', openapi: false },
      routes: [directGroup],
    });
    try {
      const base = `http://127.0.0.1:${staticApp.config.port}`;
      expect(await (await fetch(`${base}/direct`)).json()).toEqual({ direct: 'GET' });
      expect(await (await fetch(`${base}/direct`, { method: 'POST' })).json()).toEqual({ direct: 'POST' });
    } finally {
      await staticApp.shutdown();
    }
  });
});
