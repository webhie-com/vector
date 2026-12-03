import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { existsSync, promises as fs } from 'node:fs';
import { join, relative, sep } from 'node:path';
import { CheckpointEntrypointGenerator } from '../../../src/checkpoint/entrypoint-generator';
import { withTempDir } from '../.././helpers/tmp';

const TEST_OUTPUT_DIR = await withTempDir('vec-test-entrypoint-');
const TEST_ROUTES_DIR = join(process.cwd(), 'tests/fixtures/routes');

async function cleanup() {
  if (existsSync(TEST_OUTPUT_DIR)) {
    await fs.rm(TEST_OUTPUT_DIR, { recursive: true, force: true });
  }
}

function toImportSpecifier(fromDir: string, toFile: string): string {
  const normalized = relative(fromDir, toFile).split(sep).join('/');
  if (normalized.startsWith('.') || normalized.startsWith('/')) {
    return normalized;
  }
  return `./${normalized}`;
}

describe('CheckpointEntrypointGenerator', () => {
  beforeEach(async () => {
    await cleanup();
    await fs.mkdir(TEST_OUTPUT_DIR, { recursive: true });
  });

  afterEach(cleanup);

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
});
