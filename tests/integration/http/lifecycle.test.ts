// Startup and shutdown of an app started with `startVector()`. Written from docs/configuration.md
// (Runtime Note: the lifecycle order and the `startup`/`shutdown` hooks) and README.md (Programmatic
// Start: `app.stop()`, `app.shutdown()`). How `shutdownTimeoutMs` bounds `app.shutdown()` is in
// tests/integration/server/shutdown-timeout.test.ts, signals in tests/e2e/graceful-shutdown.e2e.test.ts.
import { describe, expect, test } from 'bun:test';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { route, startVector } from '../../../src/index';
import { startVector as startStaticVector } from '../../../src/static';
import { onFreePort, startApp, tempDir } from '../../harness';

const REPO_ROOT = join(import.meta.dir, '..', '..', '..');
const VECTOR_IMPORT = JSON.stringify(join(REPO_ROOT, 'src', 'index.ts'));

/** Source of an `accepts(port)` helper for generated files: true when a TCP connection opens. */
const ACCEPTS_SOURCE = `async function accepts(port) {
  try {
    const socket = await Bun.connect({ hostname: '127.0.0.1', port, socket: { data() {} } });
    socket.end();
    return true;
  } catch {
    return false;
  }
}`;

/** A fresh event list shared with generated config and route files through `globalThis[Symbol.for(key)]`. */
function eventLog(name: string) {
  const key = `vector-tests.lifecycle.${name}.${crypto.randomUUID()}`;
  const events: string[] = [];
  (globalThis as Record<symbol, unknown>)[Symbol.for(key)] = events;
  return { events, source: `globalThis[Symbol.for(${JSON.stringify(key)})]` };
}

describe('startup', () => {
  // @behaviour LIFE-001 LIFE-002
  test.each([
    'async',
    'sync',
  ])('root: the config loads, then the %s startup hook runs to completion, then route files are imported, then the server listens', async (kind) => {
    await onFreePort(async (port) => {
      await using dir = await tempDir('vec-lifecycle-');
      const log = eventLog('order');
      const startup =
        kind === 'async'
          ? `async () => {
    events.push('startup begins');
    events.push(\`port \${(await accepts(${port})) ? 'open' : 'closed'} during startup\`);
    events.push('startup ends');
  }`
          : `() => {
    events.push('startup begins');
    events.push('startup ends');
  }`;
      await writeFile(
        join(dir.path, 'vector.config.ts'),
        `${ACCEPTS_SOURCE}
const events = ${log.source};
events.push('config loaded');
export default {
  port: ${port},
  hostname: '127.0.0.1',
  routesDir: ${JSON.stringify(join(dir.path, 'routes'))},
  startup: ${startup},
};
`
      );
      await Bun.write(
        join(dir.path, 'routes', 'probe.ts'),
        `import { route } from ${VECTOR_IMPORT};
${ACCEPTS_SOURCE}
const events = ${log.source};
events.push('route file imported');
events.push(\`port \${(await accepts(${port})) ? 'open' : 'closed'} during import\`);
export const probe = route({ method: 'GET', path: '/lifecycle-probe' }, () => ({ events }));
`
      );

      const app = await startVector({ configPath: join(dir.path, 'vector.config.ts') });
      try {
        const expected = [
          'config loaded',
          'startup begins',
          ...(kind === 'async' ? ['port closed during startup'] : []),
          'startup ends',
          'route file imported',
          'port closed during import',
        ];
        expect(log.events).toEqual(expected);
        const res = await fetch(`http://127.0.0.1:${port}/lifecycle-probe`);
        expect(await res.json()).toEqual({ events: expected });
      } finally {
        await app.shutdown();
      }
    });
  });

  // @behaviour LIFE-002
  test('a startup hook that throws fails startup, and the server never listens', async () => {
    await onFreePort(async (port) => {
      const config = {
        port,
        hostname: '127.0.0.1',
        startup: async () => {
          throw new Error('startup failed: database unreachable');
        },
      };

      await expect(startStaticVector({ config })).rejects.toThrow('startup failed: database unreachable');
      // Nothing holds the port: it can be bound right away. (If another process took it in the
      // meantime, this fails with EADDRINUSE and onFreePort runs the test again on a new port.)
      Bun.listen({ hostname: '127.0.0.1', port, socket: { data() {} } }).stop(true);
    });
  });

  // @behaviour LIFE-003
  test.each(['static', 'root'] as const)('%s: startup runs exactly once per server start', async (entry) => {
    let runs = 0;
    const config = {
      startup: () => {
        runs += 1;
      },
    };
    const routes = [route({ method: 'GET', path: '/lifecycle-once' }, () => ({ runs }))];

    {
      await using app = await startApp({ entry, routes, config });
      for (let i = 0; i < 3; i += 1) {
        expect(await (await app.fetch('/lifecycle-once')).json()).toEqual({ runs: 1 });
      }
    }
    expect(runs).toBe(1);
    await using again = await startApp({ entry, routes, config });
    expect(await (await again.fetch('/lifecycle-once')).json()).toEqual({ runs: 2 });
  });
});

describe('shutdown and stop', () => {
  /** An app whose `/slow` handler waits for `release()` (`running` resolves once it started), with an optional shutdown hook. */
  async function slowApp(shutdown?: () => void | Promise<void>) {
    let release: () => void = () => {};
    const released = new Promise<void>((resolve) => {
      release = resolve;
    });
    let started: () => void = () => {};
    const running = new Promise<void>((resolve) => {
      started = resolve;
    });
    const app = await startStaticVector({
      routes: [
        route({ method: 'GET', path: '/slow' }, async () => {
          started();
          await released;
          return { finished: true };
        }),
        route({ method: 'GET', path: '/fast' }, () => ({ fast: true })),
      ],
      config: { port: 0, hostname: '127.0.0.1', shutdown },
    });
    return { app, url: `http://127.0.0.1:${app.server.port}`, release, running };
  }

  // Whether stop() runs the config shutdown hook is not documented (LIFE-007 question).
  // @behaviour LIFE-007
  test('app.stop() stops accepting connections at once, without waiting for a request in flight', async () => {
    const { app, url, release, running } = await slowApp();
    try {
      expect((await fetch(`${url}/fast`)).status).toBe(200);
      const inFlight = fetch(`${url}/slow`);
      await running;

      expect(app.stop()).toBeUndefined(); // synchronous: nothing to await

      await expect(fetch(`${url}/fast`)).rejects.toThrow();
      release();
      await inFlight.catch(() => undefined);
    } finally {
      release();
      await app.shutdown();
    }
  });

  // @behaviour LIFE-006
  test('app.shutdown() resolves when no shutdown hook is configured, and the server stops', async () => {
    const { app, url } = await slowApp();

    await expect(app.shutdown()).resolves.toBeUndefined();
    await expect(fetch(`${url}/fast`)).rejects.toThrow();
  });

  // @behaviour LIFE-006
  test('app.shutdown() runs the shutdown hook once, after the server stopped accepting connections', async () => {
    const seen: string[] = [];
    let url = '';
    const { app, url: appUrl } = await slowApp(async () => {
      const accepting = await fetch(`${url}/fast`).then(
        () => true,
        () => false
      );
      seen.push(accepting ? 'hook ran while accepting' : 'hook ran after the server stopped');
    });
    url = appUrl;

    await app.shutdown();
    expect(seen).toEqual(['hook ran after the server stopped']);
  });

  // Documented for the CLI (a throwing hook exits 1); programmatically, `app.shutdown()` rejects
  // with the hook's error.
  // @behaviour LIFE-006
  test('app.shutdown() rejects with the error of a shutdown hook that throws, after the server stopped', async () => {
    const { app, url } = await slowApp(async () => {
      throw new Error('shutdown hook failed: flush incomplete');
    });

    await expect(app.shutdown()).rejects.toThrow('shutdown hook failed: flush incomplete');
    await expect(fetch(`${url}/fast`)).rejects.toThrow();
  });
});

describe('memory-cache sweep interval cleanup (VEC-151)', () => {
  interface TrackedIntervals {
    created: ReturnType<typeof setInterval>[];
    cleared: ReturnType<typeof setInterval>[];
    active: Set<ReturnType<typeof setInterval>>;
  }

  /** Intercepts `setInterval`/`clearInterval` for the duration of `run` and always restores them. */
  async function withTrackedIntervals(run: (tracker: TrackedIntervals) => Promise<void>): Promise<void> {
    const originalSetInterval = globalThis.setInterval;
    const originalClearInterval = globalThis.clearInterval;
    const created: ReturnType<typeof setInterval>[] = [];
    const cleared: ReturnType<typeof setInterval>[] = [];
    const active = new Set<ReturnType<typeof setInterval>>();

    globalThis.setInterval = ((...args: Parameters<typeof setInterval>) => {
      const handle = originalSetInterval(...args);
      created.push(handle);
      active.add(handle);
      return handle;
    }) as typeof setInterval;

    globalThis.clearInterval = ((handle?: Parameters<typeof clearInterval>[0]) => {
      if (handle !== undefined && active.delete(handle as ReturnType<typeof setInterval>)) {
        cleared.push(handle as ReturnType<typeof setInterval>);
      }
      return originalClearInterval(handle);
    }) as typeof clearInterval;

    try {
      await run({ created, cleared, active });
    } finally {
      globalThis.setInterval = originalSetInterval;
      globalThis.clearInterval = originalClearInterval;
      for (const handle of active) {
        originalClearInterval(handle);
      }
    }
  }

  // @behaviour LIFE-007
  test.each([
    ['root', startVector],
    ['static', startStaticVector],
  ] as const)('%s: app.stop() clears the memory-cache sweep interval immediately and is idempotent', async (_name, start) => {
    await withTrackedIntervals(async (tracker) => {
      const app = await start({
        routes: [route({ method: 'GET', path: '/cached', cache: 60 }, () => ({ ok: true }))],
        config: { port: 0, hostname: '127.0.0.1', openapi: false },
      });
      try {
        expect(tracker.active.size).toBe(0);

        const res = await fetch(`http://127.0.0.1:${app.server.port}/cached`);
        expect(res.status).toBe(200);
        expect(tracker.created).toHaveLength(1);
        expect(tracker.active.size).toBe(1);

        app.stop();

        expect(tracker.active.size).toBe(0);
        expect(tracker.cleared).toEqual(tracker.created);

        // Calling stop() again is a safe no-op.
        app.stop();
        expect(tracker.active.size).toBe(0);
      } finally {
        await app.shutdown();
      }
    });
  });

  // @behaviour LIFE-006
  test('app.shutdown() clears the memory-cache sweep interval, even when the shutdown hook throws', async () => {
    await withTrackedIntervals(async (tracker) => {
      const app = await startStaticVector({
        routes: [route({ method: 'GET', path: '/cached', cache: 60 }, () => ({ ok: true }))],
        config: {
          port: 0,
          hostname: '127.0.0.1',
          openapi: false,
          shutdown: () => {
            throw new Error('shutdown hook exploded');
          },
        },
      });
      const res = await fetch(`http://127.0.0.1:${app.server.port}/cached`);
      expect(res.status).toBe(200);
      expect(tracker.active.size).toBe(1);

      await expect(app.shutdown()).rejects.toThrow('shutdown hook exploded');
      expect(tracker.active.size).toBe(0);
      expect(tracker.cleared).toEqual(tracker.created);
    });
  });

  // @behaviour LIFE-007
  test('repeated start/stop cycles with cached routes leave zero active sweep intervals', async () => {
    await withTrackedIntervals(async (tracker) => {
      for (let i = 0; i < 5; i += 1) {
        const app = await startVector({
          routes: [route({ method: 'GET', path: '/item', cache: 60 }, () => ({ i }))],
          config: { port: 0, hostname: '127.0.0.1', openapi: false },
        });
        try {
          const res = await fetch(`http://127.0.0.1:${app.server.port}/item`);
          expect(res.status).toBe(200);
          expect(tracker.active.size).toBe(1);
          app.stop();
          expect(tracker.active.size).toBe(0);
        } finally {
          await app.shutdown();
        }
      }
      expect(tracker.created).toHaveLength(5);
      expect(tracker.cleared).toEqual(tracker.created);
      expect(tracker.active.size).toBe(0);
    });
  });

  // @behaviour LIFE-007
  test('in-flight cached routes and late ctx.cache() calls finishing after app.stop() do not leak a sweep interval', async () => {
    await withTrackedIntervals(async (tracker) => {
      let releaseRoute!: () => void;
      const routeGate = new Promise<void>((resolve) => {
        releaseRoute = resolve;
      });
      let routeEntered!: () => void;
      const routeStarted = new Promise<void>((resolve) => {
        routeEntered = resolve;
      });

      let releaseCtx!: () => void;
      const ctxGate = new Promise<void>((resolve) => {
        releaseCtx = resolve;
      });
      let ctxEntered!: () => void;
      const ctxStarted = new Promise<void>((resolve) => {
        ctxEntered = resolve;
      });

      const app = await startStaticVector({
        routes: [
          route({ method: 'GET', path: '/inflight-cached', cache: 60 }, async () => {
            routeEntered();
            await routeGate;
            return { from: 'inflight-route' };
          }),
          route({ method: 'GET', path: '/late-ctx-cache' }, async (ctx) => {
            ctxEntered();
            await ctxGate;
            const value = await ctx.cache!('late-key', async () => ({ from: 'late-ctx' }), 60);
            return value;
          }),
        ],
        config: { port: 0, hostname: '127.0.0.1', openapi: false },
      });

      try {
        const url = `http://127.0.0.1:${app.server.port}`;
        const pendingRoute = fetch(`${url}/inflight-cached`);
        const pendingCtx = fetch(`${url}/late-ctx-cache`);
        await Promise.all([routeStarted, ctxStarted]);

        app.stop();
        expect(tracker.active.size).toBe(0);

        releaseRoute();
        releaseCtx();
        const [routeRes, ctxRes] = await Promise.all([pendingRoute.catch(() => null), pendingCtx.catch(() => null)]);
        if (routeRes) expect(await routeRes.json()).toEqual({ from: 'inflight-route' });
        if (ctxRes) expect(await ctxRes.json()).toEqual({ from: 'late-ctx' });

        // Neither the invalidated in-flight route nor the late ctx.cache() write may start a sweep timer.
        expect(tracker.active.size).toBe(0);
        expect(tracker.created).toHaveLength(0);
      } finally {
        releaseRoute();
        releaseCtx();
        await app.shutdown();
      }
    });
  });

  // @behaviour LIFE-007
  test('a custom cache handler creates no memory-cache sweep interval and app.stop() is clean', async () => {
    await withTrackedIntervals(async (tracker) => {
      const store = new Map<string, unknown>();
      const app = await startStaticVector({
        routes: [route({ method: 'GET', path: '/custom', cache: 60 }, () => ({ custom: true }))],
        config: {
          port: 0,
          hostname: '127.0.0.1',
          openapi: false,
          cache: async (key, factory) => {
            if (!store.has(key)) store.set(key, await factory());
            return store.get(key);
          },
        },
      });
      try {
        expect((await fetch(`http://127.0.0.1:${app.server.port}/custom`)).status).toBe(200);
        expect(tracker.created).toHaveLength(0);
        app.stop();
        expect(tracker.active.size).toBe(0);
      } finally {
        await app.shutdown();
      }
    });
  });
});
