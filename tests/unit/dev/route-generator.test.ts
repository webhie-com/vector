import { describe, expect, it } from 'bun:test';
import { mkdir, readFile, symlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import {
  generateStaticRouteManifest,
  normalizeRelativeImportSpecifier,
  RouteGenerator,
  scanRouteFiles,
} from '../../../src/dev/route-generator';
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
    expect(entrySource).toContain('import * as userConfigModule from "../vector.config"');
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
    expect(noCfgEntry).toContain('const staticConfig: StartVectorConfigInput<CompiledVectorTypes> = {};');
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

  it('normalizes Windows cross-drive paths without prepending ./', () => {
    expect(normalizeRelativeImportSpecifier('D:\\routes\\users.ts', true, '\\')).toBe('D:/routes/users');
    expect(normalizeRelativeImportSpecifier('..\\src\\routes\\users.ts', true, '\\')).toBe('../src/routes/users');
    expect(normalizeRelativeImportSpecifier('users.ts', true, '/')).toBe('./users');
    expect(normalizeRelativeImportSpecifier('/abs/routes/users.ts', true, '/')).toBe('/abs/routes/users');
  });

  it('never self-imports generated files when output paths live inside routesDir and preserves extensions on .ts/.js stem collisions', async () => {
    const root = await makeTempDir('vec-route-gen-self-');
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
    const root = await makeTempDir('vec-route-gen-tsc-');
    const repoRoot = join(import.meta.dir, '../../..');
    const staticEntry = join(repoRoot, 'src', 'static.ts');
    const typesEntry = join(repoRoot, 'src', 'types', 'index.ts');
    await mkdir(join(root, 'routes'), { recursive: true });
    await writeFile(join(root, 'routes', 'ping.ts'), `export default () => ({ ok: true });\n`);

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
        include: ['.vector/entry.generated.ts'],
      })
    );

    const tscBin = join(repoRoot, 'node_modules', 'typescript', 'bin', 'tsc');
    const runTsc = () =>
      Bun.spawnSync(['node', tscBin, '--project', join(root, 'tsconfig.json')], {
        stdout: 'pipe',
        stderr: 'pipe',
      });

    // Case 1: Custom VectorTypes default-export config
    await writeFile(
      join(root, 'vector.config.ts'),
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

    const customGen = await generateStaticRouteManifest({
      cwd: root,
      routesDir: './routes',
      entryOutputPath: '.vector/entry.generated.ts',
      vectorImport: staticEntry,
    });
    const customCheck = runTsc();
    expect(customCheck.exitCode, customCheck.stdout.toString() + customCheck.stderr.toString()).toBe(0);
    expect(await readFile(customGen.entryOutputPath!, 'utf8')).toContain('InferConfigTypes');

    // Case 2: Unannotated config with widened string literals (openapi.target: 'openapi-3.0')
    await writeFile(
      join(root, 'vector.config.ts'),
      `export default { port: 3000, openapi: { enabled: true, target: 'openapi-3.0' } };\n`
    );
    await generateStaticRouteManifest({
      cwd: root,
      routesDir: './routes',
      entryOutputPath: '.vector/entry.generated.ts',
      vectorImport: staticEntry,
    });
    const widenedCheck = runTsc();
    expect(widenedCheck.exitCode, widenedCheck.stdout.toString() + widenedCheck.stderr.toString()).toBe(0);

    // Case 3: Named-exports-only config (no default export) passes both tsc and bun build
    await writeFile(
      join(root, 'vector.config.ts'),
      `export const port = 3000;\nexport const routesDir = './routes';\n`
    );
    const namedGen = await generateStaticRouteManifest({
      cwd: root,
      routesDir: './routes',
      entryOutputPath: '.vector/entry.generated.ts',
      vectorImport: staticEntry,
    });
    const namedTsc = runTsc();
    expect(namedTsc.exitCode, namedTsc.stdout.toString() + namedTsc.stderr.toString()).toBe(0);
    const namedBundle = await Bun.build({
      entrypoints: [namedGen.entryOutputPath!],
      target: 'bun',
    });
    expect(namedBundle.success).toBe(true);

    // Case 4: No config file on disk passes tsc --strict --noUnusedLocals (zero TS6133)
    const noCfgRoot = await makeTempDir('vec-route-gen-nocfg-tsc-');
    await mkdir(join(noCfgRoot, 'routes'), { recursive: true });
    await writeFile(join(noCfgRoot, 'routes', 'ping.ts'), `export default () => ({ ok: true });\n`);
    await generateStaticRouteManifest({
      cwd: noCfgRoot,
      routesDir: './routes',
      entryOutputPath: '.vector/entry.generated.ts',
      vectorImport: staticEntry,
    });
    await writeFile(
      join(noCfgRoot, 'tsconfig.json'),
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
        include: ['.vector/entry.generated.ts'],
      })
    );
    const noCfgCheck = Bun.spawnSync(['node', tscBin, '--project', join(noCfgRoot, 'tsconfig.json')], {
      stdout: 'pipe',
      stderr: 'pipe',
    });
    expect(noCfgCheck.exitCode, noCfgCheck.stdout.toString() + noCfgCheck.stderr.toString()).toBe(0);
  });
});
