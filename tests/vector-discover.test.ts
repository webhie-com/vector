import { afterEach, describe, expect, it } from 'bun:test';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { CheckpointGateway } from '../src/checkpoint/gateway';
import type { VectorServer } from '../src/core/server';
import { Vector } from '../src/core/vector';
import { makeTempDir } from './helpers/tmp';

/**
 * VEC-41: `Vector.discoverRoutes` (temp routes dir), `loadRoute` (legacy
 * entries + route definitions), `shutdown` idempotence and
 * `enableCheckpointGateway` wiring.
 */
function freshVector(): Vector {
  Vector.resetInstance();
  return Vector.getInstance();
}

async function makeRoutesDir(): Promise<string> {
  const dir = await makeTempDir('vec-discover-');
  await writeFile(join(dir, 'health.ts'), `export default async () => Response.json({ status: 'ok' });\n`);
  await mkdir(join(dir, 'api'), { recursive: true });
  await writeFile(
    join(dir, 'api', 'users.ts'),
    `export const listUsers = { entry: { method: 'GET', path: '/api/users' }, options: { method: 'GET', path: '/api/users' }, handler: async () => Response.json([]) };\n`
  );
  await writeFile(
    join(dir, 'legacy.ts'),
    `export const legacy = ['GET', /^\\/legacy$/, [async () => Response.json({ legacy: true })], '/legacy'];\n`
  );
  return dir;
}

async function discover(vector: Vector, config: Record<string, unknown>): Promise<void> {
  (vector as any).config = config;
  await (vector as any).discoverRoutes();
}

afterEach(() => {
  Vector.resetInstance();
});

describe('Vector.discoverRoutes (temp routes dir)', () => {
  it('registers default, named route-definition and legacy tuple exports', async () => {
    const vector = freshVector();
    const routesDir = await makeRoutesDir();

    await discover(vector, { routesDir, development: false });

    const definitions = vector.getRouter().getRouteDefinitions();
    const byKey = new Map(definitions.map((d) => [`${d.method} ${d.path}`, d]));

    expect(definitions).toHaveLength(3);
    expect(byKey.get('GET /health')?.options.expose).toBe(true);
    expect(byKey.get('GET /api/users')).toBeDefined();
    expect(byKey.get('GET /legacy')).toBeDefined();
  });

  it('missing routes directory yields no routes and does not throw', async () => {
    const vector = freshVector();

    await discover(vector, { routesDir: './does-not-exist-vec41', development: false });

    expect(vector.getRouter().getRouteDefinitions()).toEqual([]);
  });

  it('strict route loading (default outside development) fails startup listing the broken file', async () => {
    const dir = await makeTempDir('vec-discover-broken-');
    await writeFile(join(dir, 'broken.ts'), 'export default () => { ??? };\n');

    const vector = freshVector();
    await expect(discover(vector, { routesDir: dir, development: false })).rejects.toThrow(
      /Failed to load 1 route file\(s\) at startup[\s\S]*broken\.ts/
    );
  });

  it('non-strict mode (development) logs failures and keeps the routes that loaded', async () => {
    const dir = await makeTempDir('vec-discover-nonstrict-');
    await writeFile(join(dir, 'broken.ts'), 'export default () => { ??? };\n');
    await writeFile(join(dir, 'ok.ts'), 'export default async () => new Response("ok");\n');

    const vector = freshVector();
    await discover(vector, { routesDir: dir, development: true, strictRouteLoading: false });

    expect(
      vector
        .getRouter()
        .getRouteDefinitions()
        .map((d) => d.path)
    ).toEqual(['/ok']);
  });
});

describe('Vector.loadRoute', () => {
  it('registers a legacy tuple entry returned by a factory function', async () => {
    const vector = freshVector();

    await vector.loadRoute(() => ['GET', /^\/legacy$/, [async () => new Response('ok')], '/legacy']);

    const definitions = vector.getRouter().getRouteDefinitions();
    expect(definitions).toHaveLength(1);
    expect(definitions[0]).toMatchObject({ method: 'GET', path: '/legacy', options: { expose: true } });
  });

  it('registers every legacy entry exported by a module namespace object', async () => {
    const vector = freshVector();

    await vector.loadRoute({
      getRoute: () => ['GET', /^\/a$/, [async () => new Response('a')], '/a'],
      postRoute: () => ['POST', /^\/b$/, [async () => new Response('b')], '/b'],
      notAFunction: 'ignored',
    });

    const keys = vector
      .getRouter()
      .getRouteDefinitions()
      .map((d) => `${d.method} ${d.path}`)
      .sort();
    expect(keys).toEqual(['GET /a', 'POST /b']);
  });

  it('ignores values that are not legacy entries (route definitions, malformed tuples)', async () => {
    const vector = freshVector();

    await vector.loadRoute({
      definition: () => ({ entry: { method: 'GET', path: '/x' }, options: {}, handler: () => {} }),
      shortTuple: () => ['GET', /^\/y$/],
      badMethod: () => [42, /^\/z$/, [() => {}], '/z'],
    });

    expect(vector.getRouter().getRouteDefinitions()).toEqual([]);
  });
});

describe('Vector.shutdown idempotence', () => {
  it('concurrent shutdown() calls share one in-flight promise; later calls re-run safely', async () => {
    const vector = freshVector();
    let hookRuns = 0;
    (vector as any).config = {
      shutdown: async () => {
        hookRuns += 1;
      },
    };

    const first = vector.shutdown();
    const second = vector.shutdown();

    await Promise.all([first, second]);
    expect(hookRuns).toBe(1);

    // Promise is cleared afterwards: a subsequent shutdown resolves again.
    await expect(vector.shutdown()).resolves.toBeUndefined();
    expect(hookRuns).toBe(2);
  });
});

describe('Vector.enableCheckpointGateway wiring', () => {
  it('rejects when the server has not been started yet', async () => {
    const vector = freshVector();

    await expect(vector.enableCheckpointGateway()).rejects.toThrow(
      'Cannot enable checkpoint gateway before server is started. Call startServer() first.'
    );
  });

  it('sets a CheckpointGateway on the running server (empty storage → no active spawn)', async () => {
    const vector = freshVector();
    const storageDir = await makeTempDir('vec-gateway-');
    let attached: unknown = null;
    (vector as any).server = {
      setCheckpointGateway: (gateway: unknown) => {
        attached = gateway;
      },
    } as unknown as VectorServer;

    await vector.enableCheckpointGateway({ storageDir });

    expect(attached).toBeInstanceOf(CheckpointGateway);
  });

  it('an active pointer to a missing version logs the spawn failure without throwing', async () => {
    const vector = freshVector();
    const storageDir = await makeTempDir('vec-gateway-active-');
    await writeFile(join(storageDir, 'active.json'), JSON.stringify({ version: '9.9.9' }));
    let attached: unknown = null;
    (vector as any).server = {
      setCheckpointGateway: (gateway: unknown) => {
        attached = gateway;
      },
    } as unknown as VectorServer;

    await vector.enableCheckpointGateway({ storageDir });

    expect(attached).toBeInstanceOf(CheckpointGateway);
  });
});
