import { describe, expect, it, spyOn } from 'bun:test';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { CheckpointGateway } from '../../../src/checkpoint/gateway';
import type { VectorServer } from '../../../src/core/server';
import { Vector } from '../../../src/core/vector';
import { setLogSink } from '../../../src/utils/logger';
import { type TempDir, tempDir } from '../../helpers/tmp';

/**
 * VEC-41: `Vector.discoverRoutes` (temp routes dir), `shutdown` idempotence
 * and `enableCheckpointGateway` wiring. (`loadRoute` was removed by VEC-45.)
 */

async function makeRoutesDir(): Promise<TempDir> {
  const tmp = await tempDir('vec-discover-');
  const dir = tmp.path;
  await writeFile(join(dir, 'health.ts'), `export default async () => Response.json({ status: 'ok' });\n`);
  await mkdir(join(dir, 'api'), { recursive: true });
  await writeFile(
    join(dir, 'api', 'users.ts'),
    `export const listUsers = { entry: { method: 'GET', path: '/api/users' }, options: { method: 'GET', path: '/api/users' }, handler: async () => Response.json([]) };\n`
  );
  return tmp;
}

async function discover(vector: Vector, config: Record<string, unknown>): Promise<void> {
  (vector as any).config = config;
  await (vector as any).discoverRoutes();
}

describe('Vector.discoverRoutes (temp routes dir)', () => {
  it('registers default and named route-definition exports', async () => {
    const vector = new Vector();
    await using routes = await makeRoutesDir();
    const routesDir = routes.path;

    await discover(vector, { routesDir, development: false });

    const definitions = vector.getRouter().getRouteDefinitions();
    const byKey = new Map(definitions.map((d) => [`${d.method} ${d.path}`, d]));

    expect(definitions).toHaveLength(2);
    expect(byKey.get('GET /health')?.options.expose).toBe(true);
    expect(byKey.get('GET /api/users')).toBeDefined();
  });

  it('missing routes directory yields no routes and does not throw', async () => {
    const vector = new Vector();

    await discover(vector, { routesDir: './does-not-exist-vec41', development: false });

    expect(vector.getRouter().getRouteDefinitions()).toEqual([]);
  });

  it('strict route loading (default outside development) fails startup listing the broken file', async () => {
    await using tmp = await tempDir('vec-discover-broken-');
    const dir = tmp.path;
    await writeFile(join(dir, 'broken.ts'), 'export default () => { ??? };\n');

    const vector = new Vector();
    await expect(discover(vector, { routesDir: dir, development: false })).rejects.toThrow(
      /Failed to load 1 route file\(s\) at startup[\s\S]*broken\.ts/
    );
  });

  it('non-strict mode (development) logs failures and keeps the routes that loaded', async () => {
    await using tmp = await tempDir('vec-discover-nonstrict-');
    const dir = tmp.path;
    await writeFile(join(dir, 'broken.ts'), 'export default () => { ??? };\n');
    await writeFile(join(dir, 'ok.ts'), 'export default async () => new Response("ok");\n');

    const vector = new Vector();
    await discover(vector, { routesDir: dir, development: true, strictRouteLoading: false });

    expect(
      vector
        .getRouter()
        .getRouteDefinitions()
        .map((d) => d.path)
    ).toEqual(['/ok']);
  });

  // @behaviour LIMIT-008
  it('a discovered route that fails to register (invalid bodyLimit) fails its file like an import error', async () => {
    await using tmp = await tempDir('vec-discover-register-');
    const dir = tmp.path;
    const httpImport = JSON.stringify(join(import.meta.dir, '../../../src/http.ts'));
    await writeFile(
      join(dir, 'bad-limit.ts'),
      `import { route } from ${httpImport};\nexport const bad = route({ method: 'POST', path: '/bad-limit', bodyLimit: -1 }, () => ({}));\n`
    );
    await writeFile(join(dir, 'ok.ts'), 'export default async () => new Response("ok");\n');

    await expect(discover(new Vector(), { routesDir: dir, development: false })).rejects.toThrow(
      /Failed to load 1 route file\(s\) at startup[\s\S]*bad-limit\.ts: Invalid bodyLimit for route POST \/bad-limit/
    );

    const lenient = new Vector();
    await discover(lenient, { routesDir: dir, development: false, strictRouteLoading: false });
    expect(
      lenient
        .getRouter()
        .getRouteDefinitions()
        .map((d) => d.path)
    ).toEqual(['/ok']);
  });

  it('registers each routeGroup member exactly once (never N× per GeneratedRoute) and supports default routeGroup exports', async () => {
    await using tmp = await tempDir('vec-discover-group-');
    const dir = tmp.path;
    const httpImport = JSON.stringify(join(import.meta.dir, '../../../src/http.ts'));

    await writeFile(
      join(dir, 'group.ts'),
      `
import { route, routeGroup } from ${httpImport};

export const multi = routeGroup([
  route({ method: 'GET', path: '/items' }, () => ({ method: 'GET' })),
  route({ method: 'POST', path: '/items' }, () => ({ method: 'POST' })),
  route({ method: 'DELETE', path: '/items' }, () => ({ method: 'DELETE' })),
]);

export const withInvalid = {
  kind: 'vector:route-group',
  routes: [null, route({ method: 'PATCH', path: '/items' }, () => ({ method: 'PATCH' }))],
};

export const plain = route({ method: 'GET', path: '/plain' }, () => ({ plain: true }));
`
    );

    await writeFile(
      join(dir, 'default-group.ts'),
      `
import { route, routeGroup } from ${httpImport};

export default routeGroup([
  route({ method: 'GET', path: '/default-g' }, () => ({ def: 'get' })),
  route({ method: 'POST', path: '/default-g' }, () => ({ def: 'post' })),
]);
`
    );

    const vector = new Vector();
    const routeSpy = spyOn(vector.getRouter(), 'route');
    try {
      await discover(vector, { routesDir: dir, development: false });

      // 3 members in multi + 1 valid member in withInvalid + 1 plain + 2 members in default-group = 7 exact calls
      expect(routeSpy).toHaveBeenCalledTimes(7);

      const defs = vector.getRouter().getRouteDefinitions();
      expect(defs).toHaveLength(7);
      expect(defs.map((d) => `${d.method} ${d.path}`).sort()).toEqual([
        'DELETE /items',
        'GET /default-g',
        'GET /items',
        'GET /plain',
        'PATCH /items',
        'POST /default-g',
        'POST /items',
      ]);
    } finally {
      routeSpy.mockRestore();
    }
  });

  // @behaviour DISC-006
  it('registers named and default legacy tuple exports with one deprecation warning (VEC-139)', async () => {
    await using tmp = await tempDir('vec-discover-legacy-');
    await writeFile(
      join(tmp.path, 'named.ts'),
      `export const a = ['GET', /^\\/legacy-a$/, [() => new Response('a')], '/legacy-a'];
export const b = ['POST', /^\\/legacy-b$/, [() => new Response('b')], '/legacy-b'];
`
    );
    await writeFile(
      join(tmp.path, 'default.ts'),
      `export default ['GET', /^\\/legacy-default$/, [() => new Response('default')], '/legacy-default'];\n`
    );

    const warnings: string[] = [];
    const previousLevel = process.env.VECTOR_LOG_LEVEL;
    process.env.VECTOR_LOG_LEVEL = 'warn';
    setLogSink({ debug() {}, info() {}, warn: (message) => void warnings.push(message), error() {} });
    const vector = new Vector();
    try {
      await discover(vector, { routesDir: tmp.path, development: false });
    } finally {
      setLogSink(null);
      if (previousLevel === undefined) {
        delete process.env.VECTOR_LOG_LEVEL;
      } else {
        process.env.VECTOR_LOG_LEVEL = previousLevel;
      }
    }

    const router = vector.getRouter();
    const text = async (path: string, method = 'GET') =>
      (await router.handle(new Request(`http://localhost${path}`, { method }))).text();
    expect(await text('/legacy-a')).toBe('a');
    expect(await text('/legacy-b', 'POST')).toBe('b');
    expect(await text('/legacy-default')).toBe('default');
    expect(warnings.filter((message) => /legacy tuple/i.test(message))).toEqual([
      expect.stringMatching(/\(first: GET \/legacy-(a|default)\)/),
    ]);
  });

  // @behaviour DISC-011
  it('warns naming method and regex when discovered files export path-less legacy tuples (VEC-152)', async () => {
    await using tmp = await tempDir('vec-discover-legacy-nopath-');
    await writeFile(
      join(tmp.path, 'named.ts'),
      `export const skipped = ['POST', /^\\/missing-named$/, [() => new Response('nope')]];
export const emptyPath = ['DELETE', /^\\/empty-named$/, [() => new Response('nope')], ''];
export const valid = ['GET', /^\\/valid-sibling$/, [() => new Response('ok')], '/valid-sibling'];
`
    );
    await writeFile(
      join(tmp.path, 'default.ts'),
      `export default ['GET', /^\\/missing-default$/, [() => new Response('nope')]];\n`
    );

    const warnings: string[] = [];
    const previousLevel = process.env.VECTOR_LOG_LEVEL;
    process.env.VECTOR_LOG_LEVEL = 'warn';
    setLogSink({ debug() {}, info() {}, warn: (message) => void warnings.push(message), error() {} });
    const vector = new Vector();
    try {
      await discover(vector, { routesDir: tmp.path, development: false });
    } finally {
      setLogSink(null);
      if (previousLevel === undefined) {
        delete process.env.VECTOR_LOG_LEVEL;
      } else {
        process.env.VECTOR_LOG_LEVEL = previousLevel;
      }
    }

    const router = vector.getRouter();
    expect(await (await router.handle(new Request('http://localhost/valid-sibling'))).text()).toBe('ok');
    expect((await router.handle(new Request('http://localhost/missing-named', { method: 'POST' }))).status).toBe(404);
    expect((await router.handle(new Request('http://localhost/missing-default'))).status).toBe(404);

    const skippedWarnings = warnings.filter((message) => /Skipping legacy tuple route/i.test(message)).sort();
    expect(skippedWarnings).toEqual([
      expect.stringContaining('(DELETE /^\\/empty-named$/)'),
      expect.stringContaining('(GET /^\\/missing-default$/)'),
      expect.stringContaining('(POST /^\\/missing-named$/)'),
    ]);
    expect(warnings.filter((message) => /Deprecated: legacy tuple routes/i.test(message))).toEqual([
      expect.stringContaining('(first: GET /valid-sibling)'),
    ]);
  });
});

describe('Vector.shutdown idempotence', () => {
  it('concurrent shutdown() calls share one in-flight promise; later calls re-run safely', async () => {
    const vector = new Vector();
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
    const vector = new Vector();

    await expect(vector.enableCheckpointGateway()).rejects.toThrow(
      'Cannot enable checkpoint gateway before server is started. Call startServer() first.'
    );
  });

  it('sets a CheckpointGateway on the running server (empty storage → no active spawn)', async () => {
    const vector = new Vector();
    await using tmp = await tempDir('vec-gateway-');
    const storageDir = tmp.path;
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
    const vector = new Vector();
    await using tmp = await tempDir('vec-gateway-active-');
    const storageDir = tmp.path;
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

describe('VectorRuntime cache sweep lifecycle (VEC-151)', () => {
  it('clears the memory-cache sweep interval on stop(), re-enables on restart, and clears on failed restart', async () => {
    const originalSetInterval = globalThis.setInterval;
    const originalClearInterval = globalThis.clearInterval;
    const active = new Set<ReturnType<typeof setInterval>>();

    globalThis.setInterval = ((...args: Parameters<typeof setInterval>) => {
      const handle = originalSetInterval(...args);
      active.add(handle);
      return handle;
    }) as typeof setInterval;
    globalThis.clearInterval = ((handle?: Parameters<typeof clearInterval>[0]) => {
      if (handle !== undefined) {
        active.delete(handle as ReturnType<typeof setInterval>);
      }
      return originalClearInterval(handle);
    }) as typeof clearInterval;

    const vector = new Vector();
    try {
      const server1 = await vector.startServer({
        port: 0,
        hostname: '127.0.0.1',
        autoDiscover: false,
        openapi: false,
      });
      vector.addRoute({ method: 'GET', path: '/cached', cache: 60 }, () => ({ ok: 1 }));

      expect((await fetch(`http://127.0.0.1:${server1.port}/cached`)).status).toBe(200);
      expect(active.size).toBe(1);

      vector.stop();
      expect(active.size).toBe(0);
      expect(vector.getCacheManager().size).toBe(0);

      // Restarting the same runtime re-enables caching cleanly.
      const server2 = await vector.startServer({
        port: 0,
        hostname: '127.0.0.1',
        autoDiscover: false,
        openapi: false,
      });
      expect((await fetch(`http://127.0.0.1:${server2.port}/cached`)).status).toBe(200);
      expect(active.size).toBe(1);
      expect(vector.getCacheManager().size).toBe(1);

      // A failing restart while running still stops the previous server and clears its sweep interval.
      await expect(
        vector.startServer({
          port: 0,
          hostname: '127.0.0.1',
          autoDiscover: false,
          openapi: false,
          startup: () => {
            throw new Error('restart startup failed');
          },
        })
      ).rejects.toThrow('restart startup failed');
      expect(active.size).toBe(0);

      // A failure inside nextServer.start() (e.g. port already in use) rolls cacheManager back to stopped.
      const blocker = Bun.serve({ port: 0, hostname: '127.0.0.1', fetch: () => new Response('busy') });
      try {
        await expect(
          vector.startServer({
            port: blocker.port,
            hostname: '127.0.0.1',
            autoDiscover: false,
            openapi: false,
          })
        ).rejects.toThrow(`Port ${blocker.port} is already in use`);
      } finally {
        await blocker.stop(true);
      }
      await vector.getCacheManager().set('after-failed-bind', { ok: false }, 60);
      expect(vector.getCacheManager().size).toBe(0);
      expect(active.size).toBe(0);
    } finally {
      await vector.shutdown().catch(() => {});
      globalThis.setInterval = originalSetInterval;
      globalThis.clearInterval = originalClearInterval;
      for (const handle of active) {
        originalClearInterval(handle);
      }
    }
  });
});
