// Startup and shutdown of an app started with `startVector()`. Written from docs/configuration.md
// (Runtime Note: the lifecycle order and the `startup`/`shutdown` hooks) and README.md (Programmatic
// Start: `app.stop()`, `app.shutdown()`). How `shutdownTimeoutMs` bounds `app.shutdown()` is in
// tests/integration/server/shutdown-timeout.test.ts, signals in tests/e2e/graceful-shutdown.e2e.test.ts.
// Root-entry apps (config files, discovery) share one runtime per process (VEC-128): one at a time.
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
