import { afterEach, beforeEach, describe, expect, it, spyOn } from 'bun:test';
import { existsSync, promises as fs, realpathSync } from 'node:fs';
import { join, relative, sep } from 'node:path';
import { CheckpointBundler } from '../../../src/checkpoint/bundler';
import { CheckpointEntrypointGenerator } from '../../../src/checkpoint/entrypoint-generator';
import { cleanupDir } from '../../helpers/checkpoint';
import { withTempDir } from '../../helpers/tmp';

const TEST_OUTPUT_DIR = await withTempDir('vec-test-entrypoint-');
const TEST_ROUTES_DIR = join(process.cwd(), 'tests/fixtures/routes');

function toImportSpecifier(fromDir: string, toFile: string): string {
  const normalized = relative(realpathSync(fromDir), realpathSync(toFile)).split(sep).join('/');
  if (normalized.startsWith('.') || normalized.startsWith('/')) {
    return normalized;
  }
  return `./${normalized}`;
}

describe('CheckpointEntrypointGenerator', () => {
  beforeEach(async () => {
    await cleanupDir(TEST_OUTPUT_DIR);
    await fs.mkdir(TEST_OUTPUT_DIR, { recursive: true });
  });

  afterEach(() => cleanupDir(TEST_OUTPUT_DIR));

  it('generates an entrypoint file', async () => {
    const generator = new CheckpointEntrypointGenerator();

    const outputPath = await generator.generate({
      version: '1.0.0',
      outputDir: TEST_OUTPUT_DIR,
      routesDir: TEST_ROUTES_DIR,
      socketPath: '/tmp/test-checkpoint.sock',
    });

    expect(existsSync(outputPath)).toBe(true);
    expect(outputPath).toEndWith('entrypoint.ts');
  });

  it('includes Bun.serve with unix socket', async () => {
    const generator = new CheckpointEntrypointGenerator();

    const outputPath = await generator.generate({
      version: '1.0.0',
      outputDir: TEST_OUTPUT_DIR,
      routesDir: TEST_ROUTES_DIR,
      socketPath: '/tmp/test-checkpoint.sock',
    });

    const content = await fs.readFile(outputPath, 'utf-8');
    expect(content).toContain('Bun.serve');
    expect(content).toContain('unix: socketPath');
  });

  it('includes version in generated source', async () => {
    const generator = new CheckpointEntrypointGenerator();

    await generator.generate({
      version: '2.5.0',
      outputDir: TEST_OUTPUT_DIR,
      routesDir: TEST_ROUTES_DIR,
      socketPath: '/tmp/test-checkpoint.sock',
    });

    const content = await fs.readFile(join(TEST_OUTPUT_DIR, 'entrypoint.ts'), 'utf-8');
    expect(content).toContain('2.5.0');
  });

  it('interpolates version and socketPath only as JSON string literals, never raw', async () => {
    const generator = new CheckpointEntrypointGenerator();
    const version = 'v1.2.3-beta_1';
    const socketPath = '/tmp/sock"1.sock';

    await generator.generate({
      version,
      outputDir: TEST_OUTPUT_DIR,
      routesDir: TEST_ROUTES_DIR,
      socketPath,
    });

    const content = await fs.readFile(join(TEST_OUTPUT_DIR, 'entrypoint.ts'), 'utf-8');

    expect(content).toContain(`const checkpointVersion = ${JSON.stringify(version)};`);
    expect(content).toContain(`?? ${JSON.stringify(socketPath)};`);
    expect(content).toContain('version: checkpointVersion');
    expect(content).toContain(`auto-generated for version ${JSON.stringify(version)}`);

    expect(content).not.toContain(`'${version}'`);
    expect(content).not.toContain(`'${socketPath}'`);
    expect(content).not.toContain(`?? '/tmp`);
  });

  it('includes READY signal for parent process', async () => {
    const generator = new CheckpointEntrypointGenerator();

    const outputPath = await generator.generate({
      version: '1.0.0',
      outputDir: TEST_OUTPUT_DIR,
      routesDir: TEST_ROUTES_DIR,
      socketPath: '/tmp/test-checkpoint.sock',
    });

    const content = await fs.readFile(outputPath, 'utf-8');
    expect(content).toContain("process.stdout.write('READY\\n')");
  });

  it('includes health check endpoint', async () => {
    const generator = new CheckpointEntrypointGenerator();

    const outputPath = await generator.generate({
      version: '1.0.0',
      outputDir: TEST_OUTPUT_DIR,
      routesDir: TEST_ROUTES_DIR,
      socketPath: '/tmp/test-checkpoint.sock',
    });

    const content = await fs.readFile(outputPath, 'utf-8');
    expect(content).toContain('/_vector/health');
  });

  it('imports route files from routesDir via relative specifiers', async () => {
    const generator = new CheckpointEntrypointGenerator();

    await generator.generate({
      version: '1.0.0',
      outputDir: TEST_OUTPUT_DIR,
      routesDir: TEST_ROUTES_DIR,
      socketPath: '/tmp/test-checkpoint.sock',
    });

    const content = await fs.readFile(join(TEST_OUTPUT_DIR, 'entrypoint.ts'), 'utf-8');
    const expectedSpecifier = toImportSpecifier(TEST_OUTPUT_DIR, join(TEST_ROUTES_DIR, 'hello.ts'));
    expect(content).toContain(`from "${expectedSpecifier}";`);
    expect(content).toContain('hello');
  });

  it('records discovered routes', async () => {
    const generator = new CheckpointEntrypointGenerator();

    await generator.generate({
      version: '1.0.0',
      outputDir: TEST_OUTPUT_DIR,
      routesDir: TEST_ROUTES_DIR,
      socketPath: '/tmp/test-checkpoint.sock',
    });

    const routes = generator.getDiscoveredRoutes();
    expect(routes.length).toBeGreaterThan(0);
    expect(routes[0]).toHaveProperty('method');
    expect(routes[0]).toHaveProperty('path');
  });

  it('handles empty routes directory gracefully', async () => {
    const emptyDir = join(TEST_OUTPUT_DIR, 'empty-routes');
    await fs.mkdir(emptyDir, { recursive: true });

    const generator = new CheckpointEntrypointGenerator();

    const outputPath = await generator.generate({
      version: '1.0.0',
      outputDir: TEST_OUTPUT_DIR,
      routesDir: emptyDir,
      socketPath: '/tmp/test-checkpoint.sock',
    });

    expect(existsSync(outputPath)).toBe(true);
    const routes = generator.getDiscoveredRoutes();
    expect(routes).toHaveLength(0);
  });

  it('handles nonexistent routes directory gracefully', async () => {
    const generator = new CheckpointEntrypointGenerator();

    const outputPath = await generator.generate({
      version: '1.0.0',
      outputDir: TEST_OUTPUT_DIR,
      routesDir: '/nonexistent/path',
      socketPath: '/tmp/test-checkpoint.sock',
    });

    expect(existsSync(outputPath)).toBe(true);
  });

  it('reads socket path from env var', async () => {
    const generator = new CheckpointEntrypointGenerator();

    const outputPath = await generator.generate({
      version: '1.0.0',
      outputDir: TEST_OUTPUT_DIR,
      routesDir: TEST_ROUTES_DIR,
      socketPath: '/tmp/test-checkpoint.sock',
    });

    const content = await fs.readFile(outputPath, 'utf-8');
    expect(content).toContain('VECTOR_CHECKPOINT_SOCKET');
  });

  it('imports the shared child runtime module and disables Bun development mode', async () => {
    const generator = new CheckpointEntrypointGenerator();

    const outputPath = await generator.generate({
      version: '1.0.0',
      outputDir: TEST_OUTPUT_DIR,
      routesDir: TEST_ROUTES_DIR,
      socketPath: '/tmp/test-checkpoint.sock',
    });

    const content = await fs.readFile(outputPath, 'utf-8');
    expect(content).toContain('registerCheckpointModule');
    expect(content).toContain('child-runtime');
    expect(content).toContain('development: false');
  });

  it('records declared { method, path } per route export, not filename-derived stars', async () => {
    const generator = new CheckpointEntrypointGenerator();

    await generator.generate({
      version: '1.0.0',
      outputDir: TEST_OUTPUT_DIR,
      routesDir: TEST_ROUTES_DIR,
      socketPath: '/tmp/test-checkpoint.sock',
    });

    const routes = generator.getDiscoveredRoutes();
    expect([...routes].sort((a, b) => a.path.localeCompare(b.path))).toEqual([
      { method: 'GET', path: '/hello' },
      { method: 'GET', path: '/hello/cached' },
      { method: 'GET', path: '/hello/protected' },
    ]);
  });

  it('no longer embeds the legacy Object.create(null) + setContextField context builder', async () => {
    const generator = new CheckpointEntrypointGenerator();

    const outputPath = await generator.generate({
      version: '1.0.0',
      outputDir: TEST_OUTPUT_DIR,
      routesDir: TEST_ROUTES_DIR,
      socketPath: '/tmp/test-checkpoint.sock',
    });

    const content = await fs.readFile(outputPath, 'utf-8');
    expect(content).not.toContain('Object.create(null)');
    expect(content).not.toContain('setContextField');
    expect(content).not.toContain('parseCheckpointContext');
    expect(content).not.toContain('allowedCheckpointKeys');
  });

  it('terminates on symlink cycles in routesDir without infinite recursion or ELOOP (VEC-79)', async () => {
    const routesDir = join(TEST_OUTPUT_DIR, 'cycle-routes');
    const subDir = join(routesDir, 'nested');
    await fs.mkdir(subDir, { recursive: true });
    await fs.writeFile(
      join(routesDir, 'ping.ts'),
      `export const ping = { entry: true, options: { method: 'GET', path: '/ping' }, handler: () => ({ ok: true }) };\n`,
      'utf-8'
    );
    await fs.symlink(routesDir, join(routesDir, 'loop-root'));
    await fs.symlink(routesDir, join(subDir, 'loop-parent'));

    const generator = new CheckpointEntrypointGenerator();
    const outputPath = await generator.generate({
      version: '1.0.0',
      outputDir: TEST_OUTPUT_DIR,
      routesDir,
      socketPath: '/tmp/test-checkpoint.sock',
    });

    expect(existsSync(outputPath)).toBe(true);
    expect(generator.getDiscoveredRoutes()).toEqual([{ method: 'GET', path: '/ping' }]);
  });

  it('excludes DEFAULT_EXCLUDE_PATTERNS and custom routeExcludePatterns from entrypoint and manifest routes (VEC-79)', async () => {
    const routesDir = join(TEST_OUTPUT_DIR, 'excluded-routes');
    await fs.mkdir(join(routesDir, '__tests__'), { recursive: true });
    await fs.mkdir(join(routesDir, '__mocks__'), { recursive: true });
    await fs.mkdir(join(routesDir, 'helpers'), { recursive: true });
    await fs.mkdir(join(routesDir, 'excluded'), { recursive: true });
    await fs.mkdir(join(routesDir, 'drafts'), { recursive: true });

    const routeSource = (path: string) =>
      `export const r = { entry: true, options: { method: 'GET', path: '${path}' }, handler: () => ({ ok: true }) };\n`;

    await fs.writeFile(join(routesDir, 'keep.ts'), routeSource('/keep'), 'utf-8');
    await fs.writeFile(join(routesDir, '__tests__', 'a.ts'), routeSource('/from-tests'), 'utf-8');
    await fs.writeFile(join(routesDir, '__mocks__', 'b.ts'), routeSource('/from-mocks'), 'utf-8');
    await fs.writeFile(join(routesDir, 'helpers', 'c.ts'), routeSource('/from-helpers'), 'utf-8');
    await fs.writeFile(join(routesDir, 'excluded', 'd.ts'), routeSource('/from-excluded'), 'utf-8');
    await fs.writeFile(join(routesDir, 'foo.tests.ts'), routeSource('/from-tests-suffix'), 'utf-8');
    await fs.writeFile(join(routesDir, 'foo.interface.ts'), routeSource('/from-interface'), 'utf-8');
    await fs.writeFile(join(routesDir, 'foo.type.ts'), routeSource('/from-type'), 'utf-8');
    await fs.writeFile(join(routesDir, 'drafts', 'wip.ts'), routeSource('/from-drafts'), 'utf-8');

    const generator = new CheckpointEntrypointGenerator();
    const outputPath = await generator.generate({
      version: '1.0.0',
      outputDir: TEST_OUTPUT_DIR,
      routesDir,
      socketPath: '/tmp/test-checkpoint.sock',
      routeExcludePatterns: ['**/drafts/**'],
    });

    const content = await fs.readFile(outputPath, 'utf-8');
    expect(content).toContain('keep.ts');
    expect(content).not.toContain('__tests__');
    expect(content).not.toContain('__mocks__');
    expect(content).not.toContain('helpers');
    expect(content).not.toContain('excluded/');
    expect(content).not.toContain('foo.tests.ts');
    expect(content).not.toContain('foo.interface.ts');
    expect(content).not.toContain('foo.type.ts');
    expect(content).not.toContain('drafts');
    expect(generator.getDiscoveredRoutes()).toEqual([{ method: 'GET', path: '/keep' }]);
  });

  it('sorts directory entries deterministically regardless of filesystem readdir order (VEC-79)', async () => {
    const routesDir = join(TEST_OUTPUT_DIR, 'ordered-routes');
    await fs.mkdir(routesDir, { recursive: true });
    for (const name of ['a.ts', 'm.ts', 'z.ts']) {
      await fs.writeFile(
        join(routesDir, name),
        `export const r = { entry: true, options: { method: 'GET', path: '/${name}' }, handler: () => ({ ok: true }) };\n`,
        'utf-8'
      );
    }

    const realReaddir = fs.readdir;
    const reversedSpy = spyOn(fs, 'readdir').mockImplementation((async (dir: any, opts?: any) => {
      const entries = (await realReaddir(dir, opts)) as any[];
      return [...entries].reverse();
    }) as any);

    const outA = join(TEST_OUTPUT_DIR, 'out-a');
    const outB = join(TEST_OUTPUT_DIR, 'out-b');
    await fs.mkdir(outA, { recursive: true });
    await fs.mkdir(outB, { recursive: true });

    let sourceReversed: string;
    try {
      const genA = new CheckpointEntrypointGenerator();
      const pathA = await genA.generate({
        version: '1.0.0',
        outputDir: outA,
        routesDir,
        socketPath: '/tmp/test-checkpoint.sock',
      });
      sourceReversed = await fs.readFile(pathA, 'utf-8');
    } finally {
      reversedSpy.mockRestore();
    }

    const genB = new CheckpointEntrypointGenerator();
    const pathB = await genB.generate({
      version: '1.0.0',
      outputDir: outB,
      routesDir,
      socketPath: '/tmp/test-checkpoint.sock',
    });
    const sourceNormal = await fs.readFile(pathB, 'utf-8');

    expect(sourceReversed).toBe(sourceNormal);
    const idxA = sourceNormal.indexOf('a.ts');
    const idxM = sourceNormal.indexOf('m.ts');
    const idxZ = sourceNormal.indexOf('z.ts');
    expect(idxA).toBeGreaterThan(-1);
    expect(idxA).toBeLessThan(idxM);
    expect(idxM).toBeLessThan(idxZ);
  });

  it('does not record unregistered default-export functions as { method: "*", path } in manifest routes (VEC-79)', async () => {
    const routesDir = join(TEST_OUTPUT_DIR, 'default-export-routes');
    await fs.mkdir(routesDir, { recursive: true });
    await fs.writeFile(
      join(routesDir, 'legacy-default.ts'),
      'export default function legacy() { return "hi"; }\n',
      'utf-8'
    );
    await fs.writeFile(
      join(routesDir, 'declared.ts'),
      `export const declared = { entry: true, options: { method: 'post', path: '/declared' }, handler: () => ({ ok: true }) };\n`,
      'utf-8'
    );

    const generator = new CheckpointEntrypointGenerator();
    await generator.generate({
      version: '1.0.0',
      outputDir: TEST_OUTPUT_DIR,
      routesDir,
      socketPath: '/tmp/test-checkpoint.sock',
    });

    expect(generator.getDiscoveredRoutes()).toEqual([{ method: 'POST', path: '/declared' }]);
  });

  it('canonicalizes symlinked outputDir prefixes so Bun.build resolves relative route imports (VEC-86)', async () => {
    // Mirrors macOS `/var` -> `/private/var`: the symlinked outputDir is 1 segment shallower
    // than its realpath, which broke `relative(outputDir, file)` when Bun.build resolved the realpath.
    const realOut = join(TEST_OUTPUT_DIR, 'private', 'var', 'staging');
    const symParent = join(TEST_OUTPUT_DIR, 'var');
    const routesDir = join(TEST_OUTPUT_DIR, 'routes');
    await fs.mkdir(realOut, { recursive: true });
    await fs.mkdir(routesDir, { recursive: true });
    await fs.symlink(join(TEST_OUTPUT_DIR, 'private', 'var'), symParent);
    await fs.writeFile(
      join(routesDir, 'ping.ts'),
      `export const ping = { entry: true, options: { method: 'GET', path: '/ping' }, handler: () => ({ ok: true }) };\n`,
      'utf-8'
    );

    const symOut = join(symParent, 'staging');
    const generator = new CheckpointEntrypointGenerator();
    const entrypointPath = await generator.generate({
      version: '1.0.0',
      outputDir: symOut,
      routesDir,
      socketPath: '/tmp/test-checkpoint.sock',
    });

    const bundler = new CheckpointBundler();
    const result = await bundler.bundle({ entrypointPath, outputDir: symOut });
    expect(existsSync(result.outputPath)).toBe(true);
    expect(generator.getDiscoveredRoutes()).toEqual([{ method: 'GET', path: '/ping' }]);
  });
});
