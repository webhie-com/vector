import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Vector } from '../../../src/core/vector';
import { RouteScanner } from '../../../src/dev/route-scanner';
import { startVector } from '../../../src/start-vector';

describe('RouteScanner module capture', () => {
  let projectDir: string;
  let routesDir: string;
  let evalFile: string;

  beforeEach(() => {
    Vector.resetInstance();
    projectDir = mkdtempSync(join(tmpdir(), 'vector-scanner-'));
    routesDir = join(projectDir, 'routes');
    evalFile = join(projectDir, 'evals.txt');
    writeFileSync(evalFile, '');

    mkdirSync(routesDir, { recursive: true });

    writeFileSync(
      join(routesDir, 'index.ts'),
      `
      import { appendFileSync } from 'node:fs';
      appendFileSync(${JSON.stringify(evalFile)}, 'index\\n');
      export default async () => new Response('ok');
    `
    );

    writeFileSync(
      join(routesDir, 'multi.ts'),
      `
      import { appendFileSync } from 'node:fs';
      appendFileSync(${JSON.stringify(evalFile)}, 'multi\\n');
      export const get = {
        entry: { method: 'GET', path: '/multi' },
        options: { method: 'GET', path: '/multi' },
        handler: async () => new Response('multi'),
      };
      export const post = {
        entry: { method: 'POST', path: '/multi' },
        options: { method: 'POST', path: '/multi' },
        handler: async () => new Response('multi-post'),
      };
    `
    );
  });

  afterEach(() => {
    Vector.resetInstance();
    rmSync(projectDir, { recursive: true, force: true });
  });

  it('scan() keeps the imported namespace on every GeneratedRoute', async () => {
    const scanner = new RouteScanner(routesDir);
    const routes = await scanner.scan();

    const names = routes.map((route) => route.name).sort();
    expect(names).toEqual(['default', 'get', 'post']);

    for (const route of routes) {
      expect(route.module).toBeDefined();
      expect(typeof route.module).toBe('object');
    }

    expect(typeof routes.find((route) => route.name === 'default')?.module?.default).toBe('function');
    expect(routes.find((route) => route.name === 'get')?.module?.get).toBeDefined();
  });

  it('scan() imports each file exactly once even when it exports multiple routes', async () => {
    const scanner = new RouteScanner(routesDir);
    await scanner.scan();

    const lines = readFileSync(evalFile, 'utf8')
      .split('\n')
      .filter((line) => line.length > 0)
      .sort();

    expect(lines).toEqual(['index', 'multi']);
  });

  it('discoverRoutes reuses the scanned module instead of re-importing the file', async () => {
    const configPath = join(projectDir, 'vector.config.mjs');
    writeFileSync(configPath, `export default { port: 0, routesDir: ${JSON.stringify(routesDir)} };`);

    const app = await startVector({ configPath });
    try {
      const response = await fetch(`http://${app.config.hostname}:${app.server.port}/index`);
      expect(response.status).toBe(200);

      const lines = readFileSync(evalFile, 'utf8')
        .split('\n')
        .filter((line) => line.length > 0)
        .sort();

      // One evaluation per file for the whole start (scan + discoverRoutes),
      // not one per route export and not a second import in Vector.
      expect(lines).toEqual(['index', 'multi']);
    } finally {
      await app.shutdown();
    }
  });
});
