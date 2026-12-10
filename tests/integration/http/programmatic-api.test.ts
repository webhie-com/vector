// The programmatic API: `startVector()` options and the app it resolves to. Written from README.md
// (Programmatic Start), docs/cli-and-discovery.md (Programmatic Startup) and the published types
// (`StartVectorOptions`, `StartedVectorApp`, `StaticRouteInput`, `StartVectorConfigInput`).
// Behaviour both entries share runs on the root entry (`vector-framework`) and on
// `vector-framework/static`; config files and route discovery are the root entry's alone. These tests
// read what `startVector()` resolves to, so they start apps themselves and shut them down with
// `await using`.
import { describe, expect, test } from 'bun:test';
import { realpathSync, watch } from 'node:fs';
import { writeFile } from 'node:fs/promises';
import { basename, join } from 'node:path';
import {
  type CacheHandler,
  createResponse,
  type LegacyRouteEntry,
  route,
  routeGroup,
  type StartVectorOptions,
  startVector,
} from '../../../src/index';
import { startVector as startStaticVector } from '../../../src/static';
import { type LogEntry, onFreePort, startApp, type TestApp, tempDir } from '../../harness';
import { track } from '../../harness/live';

const REPO_ROOT = join(import.meta.dir, '..', '..', '..');
const VECTOR_IMPORT = JSON.stringify(join(REPO_ROOT, 'src', 'index.ts'));
const LOCAL = { port: 0, hostname: '127.0.0.1' } as const;
const ENTRIES = ['root', 'static'] as const;
/** How long the no-watching test waits for its own file watcher before failing (FSEvents can lag). */
const WATCH_DEADLINE_MS = 10_000;
type Entry = (typeof ENTRIES)[number];

/** `startVector()` of the given entry; `await using` (or the harness safety net) shuts it down. */
async function start(entry: Entry, options: StartVectorOptions) {
  const app = await (entry === 'root' ? startVector(options) : startStaticVector(options));
  let stopping: Promise<void> | undefined;
  const shutdown = () => {
    stopping ??= app.shutdown();
    return stopping;
  };
  track(shutdown);
  return Object.assign(app, { url: `http://127.0.0.1:${app.server.port}`, [Symbol.asyncDispose]: shutdown });
}

const get = async (url: string, init?: RequestInit) => {
  const res = await fetch(url, init);
  return { status: res.status, body: await res.text() };
};

/** A routes directory with one file serving `GET <path>` as `{ version }`. */
async function routesWith(path: string, version: string) {
  const dir = await tempDir('vec-prog-routes-');
  await writeFile(join(dir.path, 'route.ts'), versionedRoute(path, version));
  return dir;
}

function versionedRoute(path: string, version: string): string {
  return `import { route } from ${VECTOR_IMPORT};\nexport const r = route({ method: 'GET', path: '${path}' }, () => ({ version: '${version}' }));\n`;
}

describe('the started app', () => {
  // @behaviour PROG-001
  test.each(ENTRIES)('%s: resolves to { server, config, stop, shutdown } for the running server', async (entry) => {
    const hello = route({ method: 'GET', path: '/prog-hello' }, () => ({ hello: 'world' }));
    await using app = await start(entry, { routes: [hello], config: LOCAL });

    expect(app.server.hostname).toBe('127.0.0.1');
    expect(app.server.port).toBeGreaterThan(0);
    // The resolved config carries the port the server got and the defaults that apply.
    expect(app.config).toMatchObject({
      port: app.server.port,
      hostname: '127.0.0.1',
      reusePort: false,
      idleTimeout: 60,
      shutdownTimeoutMs: 10_000,
    });
    expect(await get(`${app.url}/prog-hello`)).toEqual({ status: 200, body: '{"hello":"world"}' });
    expect(app.stop).toBeInstanceOf(Function);

    await app.shutdown();
    await expect(fetch(`${app.url}/prog-hello`)).rejects.toThrow();
  });

  // @behaviour CORS-002 LIFE-006 PROG-012
  test("root: an app started after another one shut down gets none of the first one's CORS, middleware or shutdown hook", async () => {
    const counts = { before: 0, finally: 0, shutdown: 0 };
    const origin = 'https://first.example';
    const routes = [route({ method: 'GET', path: '/prog-isolation' }, () => ({ ok: true }))];
    {
      await using first = await start('root', {
        routes,
        config: {
          ...LOCAL,
          cors: { origin: [origin] },
          before: [
            () => {
              counts.before += 1;
            },
          ],
          finally: [
            (res: Response) => {
              counts.finally += 1;
              return res;
            },
          ],
          shutdown: () => {
            counts.shutdown += 1;
          },
        },
      });
      const res = await fetch(`${first.url}/prog-isolation`, { headers: { origin } });
      expect(res.headers.get('access-control-allow-origin')).toBe(origin);
      expect(counts).toEqual({ before: 1, finally: 1, shutdown: 0 });
    }
    expect(counts.shutdown).toBe(1);

    {
      await using second = await start('root', { routes, config: LOCAL });
      const res = await fetch(`${second.url}/prog-isolation`, { headers: { origin } });
      expect(res.status).toBe(200);
      expect([...res.headers.keys()].filter((name) => name.startsWith('access-control-'))).toEqual([]);
      expect(counts).toEqual({ before: 1, finally: 1, shutdown: 1 });
    }
    expect(counts.shutdown).toBe(1);
  });

  // `idleTimeout: 0` is a valid value (Bun's "no idle timeout"), so the default of 60 must not replace it.
  // @behaviour PROG-001 CFG-SERVER-006
  test.each(
    ENTRIES
  )('%s: idleTimeout: 0 is kept in the resolved config, not replaced by the default', async (entry) => {
    const hello = route({ method: 'GET', path: `/${entry}-idle-zero` }, () => 'ok');
    await using app = await start(entry, { routes: [hello], config: { ...LOCAL, idleTimeout: 0 } });

    expect(app.config.idleTimeout).toBe(0);
    expect((await get(`${app.url}/${entry}-idle-zero`)).status).toBe(200);
  });

  /** Starts two apps of `entry` side by side and checks that each one serves only its own route. */
  async function twoAppsAtOnce(entry: Entry) {
    const one = route({ method: 'GET', path: `/${entry}-side-one` }, () => ({ app: 'one' }));
    const two = route({ method: 'GET', path: `/${entry}-side-two` }, () => ({ app: 'two' }));
    await using first = await start(entry, { routes: [one], config: LOCAL });
    await using second = await start(entry, { routes: [two], config: LOCAL });

    expect(await get(`${first.url}/${entry}-side-one`)).toEqual({ status: 200, body: '{"app":"one"}' });
    expect(await get(`${second.url}/${entry}-side-two`)).toEqual({ status: 200, body: '{"app":"two"}' });
    expect((await get(`${first.url}/${entry}-side-two`)).status).toBe(404);
    expect((await get(`${second.url}/${entry}-side-one`)).status).toBe(404);
  }

  // VEC-128: the root entry used to reuse one runtime per process, so a second app took the first one over.
  // @behaviour PROG-001 PROG-012
  test('root: two apps running at once each keep their own server and routes (VEC-128)', async () => {
    await twoAppsAtOnce('root');
  });

  // @behaviour PROG-001 PROG-012
  test('control: two vector-framework/static apps running at once each keep their own server and routes', async () => {
    await twoAppsAtOnce('static');
  });

  // @behaviour PROG-002
  test('root: does not watch files; an edited or added route file changes nothing', async () => {
    await using dir = await routesWith('/prog-watch', 'v1');
    await using app = await start('root', { config: { ...LOCAL, routesDir: dir.path } });
    expect(await get(`${app.url}/prog-watch`)).toEqual({ status: 200, body: '{"version":"v1"}' });

    // Wait until a file watcher on the directory has seen both changes, so a server that watched
    // its routes would have been told about them too. On macOS the temp dir is under /var, a
    // symlink to /private/var, and FSEvents reports the real path: watch that, and compare base
    // names. The files are written again until the watcher has seen both, in case the first
    // writes land before the watcher is listening.
    const watched = realpathSync(dir.path);
    const seen = new Set<string>();
    let onChange: (() => void) | undefined;
    const watcher = watch(watched, (_event, file) => {
      if (file) seen.add(basename(String(file)));
      onChange?.();
    });
    try {
      const deadline = performance.now() + WATCH_DEADLINE_MS;
      while (!(seen.has('route.ts') && seen.has('added.ts'))) {
        if (performance.now() > deadline) {
          const saw = [...seen].join(', ') || 'nothing';
          throw new Error(
            `a file watcher on ${watched} saw ${saw} in ${WATCH_DEADLINE_MS} ms, not route.ts and added.ts`
          );
        }
        await writeFile(join(watched, 'route.ts'), versionedRoute('/prog-watch', 'v2'));
        await writeFile(join(watched, 'added.ts'), versionedRoute('/prog-added', 'v1'));
        // The next watcher event, or a retry after 250 ms.
        await new Promise<void>((resolve) => {
          onChange = resolve;
          setTimeout(resolve, 250);
        });
      }
    } finally {
      watcher.close();
    }

    expect(await get(`${app.url}/prog-watch`)).toEqual({ status: 200, body: '{"version":"v1"}' });
    expect((await get(`${app.url}/prog-added`)).status).toBe(404);
  }, 15_000);
});

// VEC-128: the root entry's `startVector()` used to reuse one runtime per process, so apps shared
// routes, handlers, cache entries and once-per-route warnings.
describe('root: several apps in one process', () => {
  // @behaviour PROG-012 CACHE-001
  test("an app started after another one shut down gets a fresh cache, none of the first app's entries", async () => {
    const path = '/prog-cache-after';
    const runs = { first: 0, second: 0 };
    const cached = (name: keyof typeof runs) =>
      route({ method: 'GET', path, cache: 60 }, () => ({ app: name, runs: ++runs[name] }));
    {
      await using first = await start('root', { routes: [cached('first')], config: LOCAL });
      expect(await get(`${first.url}${path}`)).toEqual({ status: 200, body: '{"app":"first","runs":1}' });
      expect(await get(`${first.url}${path}`)).toEqual({ status: 200, body: '{"app":"first","runs":1}' });
    }

    await using second = await start('root', { routes: [cached('second')], config: LOCAL });
    expect(await get(`${second.url}${path}`)).toEqual({ status: 200, body: '{"app":"second","runs":1}' });
    expect(await get(`${second.url}${path}`)).toEqual({ status: 200, body: '{"app":"second","runs":1}' });
  });

  /** An app serving `GET /prog-same` (cached) and `GET /prog-same-me` (auth, `Bearer <name>` only) as `name`. */
  function startNamed(name: string, config: StartVectorOptions['config'] = {}) {
    let runs = 0;
    return start('root', {
      routes: [
        route({ method: 'GET', path: '/prog-same', cache: 60 }, () => ({ app: name, runs: ++runs })),
        route({ method: 'GET', path: '/prog-same-me', auth: true }, (ctx) => ({
          app: name,
          user: ctx.authUser === true ? undefined : ctx.authUser?.id,
        })),
      ],
      config: {
        ...LOCAL,
        auth: (ctx) => {
          if (ctx.request.headers.get('authorization') !== `Bearer ${name}`) throw new Error('unknown token');
          return { id: `${name}-user` };
        },
        ...config,
      },
    });
  }

  // @behaviour PROG-012 CACHE-001
  test('two apps running at once with the same route paths each use their own handlers, cache and auth', async () => {
    const keysCachedByOne: string[] = [];
    const store = new Map<string, unknown>();
    await using one = await startNamed('one', {
      cache: async (key, factory) => {
        keysCachedByOne.push(key);
        if (!store.has(key)) store.set(key, await factory());
        return store.get(key);
      },
    });
    await using two = await startNamed('two'); // the built-in memory cache

    for (let i = 0; i < 2; i += 1) {
      expect(await get(`${one.url}/prog-same`)).toEqual({ status: 200, body: '{"app":"one","runs":1}' });
      expect(await get(`${two.url}/prog-same`)).toEqual({ status: 200, body: '{"app":"two","runs":1}' });
    }
    expect(keysCachedByOne).toHaveLength(2); // app one's two requests, none of app two's

    const me = (app: { url: string }, token: string) =>
      get(`${app.url}/prog-same-me`, { headers: { authorization: `Bearer ${token}` } });
    expect(await me(one, 'one')).toEqual({ status: 200, body: '{"app":"one","user":"one-user"}' });
    expect(await me(two, 'two')).toEqual({ status: 200, body: '{"app":"two","user":"two-user"}' });
    expect((await me(one, 'two')).status).toBe(401);
    expect((await me(two, 'one')).status).toBe(401);
  });

  // @behaviour PROG-012 CACHE-001
  test('two apps running at once on the built-in memory cache each keep their own entries', async () => {
    await using a = await startNamed('a');
    await using b = await startNamed('b');

    for (let i = 0; i < 2; i += 1) {
      expect(await get(`${a.url}/prog-same`)).toEqual({ status: 200, body: '{"app":"a","runs":1}' });
      expect(await get(`${b.url}/prog-same`)).toEqual({ status: 200, body: '{"app":"b","runs":1}' });
    }
  });

  // @behaviour PROG-012 LIFE-006
  test("shutting one app down leaves the other serving its routes and cache, and runs only the first app's hook", async () => {
    const shutdowns: string[] = [];
    const startWithHook = (name: string) =>
      startNamed(name, {
        shutdown: () => {
          shutdowns.push(name);
        },
      });
    await using first = await startWithHook('first');
    await using second = await startWithHook('second');
    expect(await get(`${second.url}/prog-same`)).toEqual({ status: 200, body: '{"app":"second","runs":1}' });

    await first.shutdown();

    expect(shutdowns).toEqual(['first']);
    await expect(fetch(`${first.url}/prog-same`)).rejects.toThrow();
    expect(await get(`${second.url}/prog-same`)).toEqual({ status: 200, body: '{"app":"second","runs":1}' });
    const me = await get(`${second.url}/prog-same-me`, { headers: { authorization: 'Bearer second' } });
    expect(me).toEqual({ status: 200, body: '{"app":"second","user":"second-user"}' });
  });

  // Each route logs a `cache bypassed` warning once per route: a `cache.key` function that returns
  // nothing (no `?q=`), and an auth route whose user has no cache identity.
  const warningRoutes = [
    route(
      { method: 'GET', path: '/prog-warn-key', cache: { ttl: 60, key: (ctx) => ctx.query.q as string } },
      () => 'ok'
    ),
    route({ method: 'GET', path: '/prog-warn-identity', auth: true, cache: 60 }, () => 'ok'),
  ];
  const startWarningApp = () =>
    startApp({
      entry: 'root',
      routes: warningRoutes,
      config: { auth: () => ({ id: 'user' }), cacheIdentity: () => null },
    });

  /** Requests both warning routes twice. */
  async function requestWarningRoutes(app: TestApp) {
    for (let i = 0; i < 2; i += 1) {
      for (const path of ['/prog-warn-key', '/prog-warn-identity']) {
        expect({ path, status: (await app.fetch(path)).status }).toEqual({ path, status: 200 });
      }
    }
  }

  /** The routes named by the `cache bypassed` warnings in `logs`, sorted. */
  const bypassWarnings = (logs: LogEntry[]) =>
    logs
      .filter((entry) => entry.level === 'warn')
      .flatMap((entry) => /^\[vector\] cache bypassed for (\S+ \S+):/.exec(entry.text)?.[1] ?? [])
      .sort();

  // @behaviour PROG-012 CACHE-034 CACHE-037
  test('an app started after another one shut down logs its own once-per-route warnings', async () => {
    for (const name of ['first', 'second']) {
      await using app = await startWarningApp();
      await requestWarningRoutes(app);
      expect({ name, warnings: bypassWarnings(app.logs) }).toEqual({
        name,
        warnings: ['GET /prog-warn-identity', 'GET /prog-warn-key'],
      });
    }
  });

  // @behaviour PROG-012 CACHE-034 CACHE-037
  test('two apps running at once each log their own once-per-route warnings', async () => {
    await using first = await startWarningApp();
    await using second = await startWarningApp();
    await requestWarningRoutes(first);
    await requestWarningRoutes(second);

    // Console capture is process-wide: each app's logs hold both apps' lines, so each warning shows up twice.
    expect(bypassWarnings(second.logs)).toEqual([
      'GET /prog-warn-identity',
      'GET /prog-warn-identity',
      'GET /prog-warn-key',
      'GET /prog-warn-key',
    ]);
  });
});

describe('config files', () => {
  // The repo's own vector.config.ts sets reusePort: true and routesDir: './examples/routes'.
  // @behaviour PROG-003
  test('root: config without configPath reads no vector.config.ts from the working directory', async () => {
    await using app = await start('root', { config: LOCAL });

    expect(app.config.reusePort).toBe(false);
    expect(app.config.routesDir).toBeUndefined();
    expect((await get(`${app.url}/health`)).status).toBe(404);
  });

  // @behaviour PROG-003
  test('root: loadConfigFile: true reads vector.config.ts even when config is passed', async () => {
    const { default: repoConfig } = await import(join(REPO_ROOT, 'vector.config.ts'));
    await using app = await start('root', { loadConfigFile: true, config: LOCAL });

    expect(app.config.routesDir).toBe(repoConfig.routesDir);
    expect((await get(`${app.url}/health`)).status).toBe(200);
  });

  // @behaviour PROG-003 PROG-009
  test('root: in a working directory without vector.config.ts, the defaults apply and configSource is "default"', async () => {
    await using empty = await tempDir('vec-prog-cwd-');
    const sources: string[] = [];
    const cwd = process.cwd();
    process.chdir(empty.path);
    try {
      await using app = await start('root', {
        mutateConfig: (config, { configSource }) => {
          sources.push(configSource);
          return { ...config, ...LOCAL };
        },
      });
      expect(sources).toEqual(['default']);
      expect(app.config.routesDir).toBe('./routes'); // the documented default
      expect((await get(`${app.url}/health`)).status).toBe(404);
    } finally {
      process.chdir(cwd);
    }
  });

  // @behaviour PROG-003 PROG-009
  test('root: without config or configPath, vector.config.ts in the working directory is loaded', async () => {
    const { default: repoConfig } = await import(join(REPO_ROOT, 'vector.config.ts'));
    const sources: string[] = [];
    await using app = await start('root', {
      mutateConfig: (config, { configSource }) => {
        sources.push(configSource);
        return { ...config, ...LOCAL };
      },
    });

    expect(sources).toEqual(['user']);
    expect(app.config.routesDir).toBe(repoConfig.routesDir);
    expect(app.config.reusePort).toBe(repoConfig.reusePort);
    // Its routesDir (the bundled examples) was discovered.
    expect((await get(`${app.url}/health`)).status).toBe(200);
  });

  // @behaviour PROG-003 PROG-009
  test('root: with configPath the file is loaded, and config given alongside it is applied on top', async () => {
    await using dir = await tempDir('vec-prog-config-');
    const configPath = join(dir.path, 'app.config.ts');
    // Never bound unless the file's port wrongly wins over the port 0 given in config.
    const filePort = 1;
    await writeFile(
      configPath,
      `export default {
  port: ${filePort},
  cors: { origin: 'https://file.example' },
  after: [(res) => { res.headers.set('x-config', 'file'); return res; }],
};
`
    );
    const sources: string[] = [];
    const routes = [route({ method: 'GET', path: '/prog-file' }, () => ({ ok: true }))];
    await using app = await start('root', {
      configPath,
      routes,
      config: LOCAL,
      mutateConfig: (config, { configSource }) => {
        sources.push(configSource);
        return config;
      },
    });

    expect(sources).toEqual(['user']);
    // The port 0 given in config won over the file's.
    expect(app.server.port).not.toBe(filePort);
    expect(app.config.port).toBe(app.server.port);
    const res = await fetch(`${app.url}/prog-file`, { headers: { origin: 'https://file.example' } });
    expect(res.headers.get('x-config')).toBe('file');
    expect(res.headers.get('access-control-allow-origin')).toBe('https://file.example');
  });

  // With a config file, `config` is applied after mutateConfig, so it wins over both. (Without a
  // file, mutateConfig's result is final: see "handlers and config mutation".)
  // @behaviour PROG-003 PROG-009
  test('root: with a config file loaded, config given alongside it wins over mutateConfig', async () => {
    await using dir = await tempDir('vec-prog-precedence-');
    const configPath = join(dir.path, 'app.config.ts');
    await writeFile(configPath, `export default { cors: { origin: ['https://file.example'] } };\n`);
    await using app = await start('root', {
      configPath,
      routes: [route({ method: 'GET', path: '/prog-precedence' }, () => ({ ok: true }))],
      config: { ...LOCAL, cors: { origin: ['https://config.example'] } },
      mutateConfig: (config) => ({ ...config, cors: { origin: ['https://mutated.example'] } }),
    });

    const allowed = async (origin: string) =>
      (await fetch(`${app.url}/prog-precedence`, { headers: { origin } })).headers.get('access-control-allow-origin');
    expect(await allowed('https://config.example')).toBe('https://config.example');
    expect(await allowed('https://mutated.example')).toBeNull();
    expect(await allowed('https://file.example')).toBeNull();
  });
});

describe('config shapes', () => {
  // @behaviour PROG-004
  test.each(
    ENTRIES
  )('%s: accepts the VectorConfigSchema shape (after, cors: true, auth, cache, string port)', async (entry) => {
    await onFreePort(async (port) => {
      const cacheKeys: string[] = [];
      const store = new Map<string, unknown>();
      let runs = 0;
      await using app = await start(entry, {
        routes: [
          route({ method: 'GET', path: '/shape-me', auth: true }, (ctx) => ctx.authUser),
          route({ method: 'GET', path: '/shape-cached', cache: 60 }, () => ({ runs: ++runs })),
        ],
        config: {
          port: String(port),
          hostname: '127.0.0.1',
          cors: true,
          after: [
            (res) => {
              res.headers.set('x-after', 'schema');
              return res;
            },
          ],
          auth: (ctx) => {
            if (ctx.request.headers.get('authorization') !== 'Bearer shape') throw new Error('no');
            return { id: 'shape-user' };
          },
          cache: async (key, factory) => {
            cacheKeys.push(key);
            if (!store.has(key)) store.set(key, await factory());
            return store.get(key);
          },
        },
      });

      expect(app.server.port).toBe(port);
      const denied = await fetch(`${app.url}/shape-me`, { headers: { origin: 'https://any.example' } });
      expect(denied.status).toBe(401);
      expect(denied.headers.get('x-after')).toBe('schema');
      expect(denied.headers.get('access-control-allow-origin')).toBe('*');
      expect(await get(`${app.url}/shape-me`, { headers: { authorization: 'Bearer shape' } })).toEqual({
        status: 200,
        body: '{"id":"shape-user"}',
      });
      expect(await get(`${app.url}/shape-cached`)).toEqual({ status: 200, body: '{"runs":1}' });
      expect(await get(`${app.url}/shape-cached`)).toEqual({ status: 200, body: '{"runs":1}' });
      expect(cacheKeys).toHaveLength(2);
    });
  });

  // @behaviour PROG-004
  test.each(ENTRIES)('%s: accepts the normalized VectorConfig shape (finally, cors object or false)', async (entry) => {
    const routes = [route({ method: 'GET', path: '/shape-normalized' }, () => ({ ok: true }))];
    const finallyMark = (res: Response) => {
      res.headers.set('x-finally', 'normalized');
      return res;
    };
    const headers = { origin: 'https://allowed.example' };

    {
      const config = { ...LOCAL, finally: [finallyMark], cors: { origin: ['https://allowed.example'] } };
      await using app = await start(entry, { routes, config });
      const res = await fetch(`${app.url}/shape-normalized`, { headers });
      expect(res.headers.get('x-finally')).toBe('normalized');
      expect(res.headers.get('access-control-allow-origin')).toBe('https://allowed.example');
    }
    {
      await using app = await start(entry, { routes, config: { ...LOCAL, cors: false } });
      const res = await fetch(`${app.url}/shape-normalized`, { headers });
      expect(res.status).toBe(200);
      expect(res.headers.get('access-control-allow-origin')).toBeNull();
    }
  });
});

describe('routes', () => {
  // @behaviour PROG-005
  test('root: routes disable discovery from routesDir unless autoDiscover: true is set', async () => {
    await using dir = await routesWith('/prog-discovered', 'disk');
    const routes = [route({ method: 'GET', path: '/prog-static' }, () => ({ version: 'static' }))];
    const config = { ...LOCAL, routesDir: dir.path };

    {
      await using app = await start('root', { routes, config });
      expect((await get(`${app.url}/prog-static`)).status).toBe(200);
      expect((await get(`${app.url}/prog-discovered`)).status).toBe(404);
    }
    {
      await using app = await start('root', { routes, config, autoDiscover: true });
      expect((await get(`${app.url}/prog-static`)).status).toBe(200);
      expect(await get(`${app.url}/prog-discovered`)).toEqual({ status: 200, body: '{"version":"disk"}' });
    }
  });

  // @behaviour PROG-005 PROG-009
  test('root: autoDiscover: true set in the config file, or by mutateConfig, also keeps discovery next to routes', async () => {
    await using dir = await routesWith('/prog-kept-discovered', 'disk');
    await using configDir = await tempDir('vec-prog-autodiscover-');
    const fileWithAutoDiscover = join(configDir.path, 'vector.config.ts');
    const fileWithout = join(configDir.path, 'plain.config.ts');
    await writeFile(
      fileWithAutoDiscover,
      `export default { routesDir: ${JSON.stringify(dir.path)}, autoDiscover: true };\n`
    );
    await writeFile(fileWithout, `export default { routesDir: ${JSON.stringify(dir.path)} };\n`);
    const routes = [route({ method: 'GET', path: '/prog-kept-static' }, () => ({ version: 'static' }))];
    const discovers = async (options: StartVectorOptions) => {
      await using app = await start('root', { routes, ...options });
      expect((await get(`${app.url}/prog-kept-static`)).status).toBe(200);
      return (await get(`${app.url}/prog-kept-discovered`)).status === 200;
    };
    const enable = (config: Parameters<NonNullable<StartVectorOptions['mutateConfig']>>[0]) => ({
      ...config,
      autoDiscover: true,
    });

    expect(await discovers({ configPath: fileWithAutoDiscover, config: LOCAL })).toBe(true);
    expect(await discovers({ configPath: fileWithout, config: LOCAL })).toBe(false);
    expect(await discovers({ configPath: fileWithout, config: LOCAL, mutateConfig: enable })).toBe(true);
    expect(await discovers({ config: { ...LOCAL, routesDir: dir.path }, mutateConfig: enable })).toBe(true);
  });

  // @behaviour PROG-006
  test.each(
    ENTRIES
  )('%s: registers route() definitions, routeGroup()s, { defaultPath, module } descriptors and module namespaces', async (entry) => {
    await using dir = await tempDir('vec-prog-module-');
    const modulePath = join(dir.path, 'module.ts');
    await writeFile(
      modulePath,
      `import { route } from ${VECTOR_IMPORT};
export const first = route({ method: 'GET', path: '/static-ns/first' }, () => ({ from: 'namespace first' }));
export const second = route({ method: 'POST', path: '/static-ns/second' }, () => ({ from: 'namespace second' }));
`
    );
    const namespace = await import(modulePath);
    const routes = [
      route({ method: 'GET', path: '/static-def' }, () => ({ from: 'definition' })),
      routeGroup([
        route({ method: 'GET', path: '/static-group' }, () => ({ from: 'group get' })),
        route({ method: 'PUT', path: '/static-group' }, () => ({ from: 'group put' })),
      ]),
      {
        defaultPath: '/static-default',
        module: {
          default: () => ({ from: 'descriptor default' }),
          named: route({ method: 'GET', path: '/static-descriptor-named' }, () => ({ from: 'descriptor named' })),
        },
      },
      namespace,
    ];
    await using app = await start(entry, { routes, config: LOCAL });

    for (const [method, path, from] of [
      ['GET', '/static-def', 'definition'],
      ['GET', '/static-group', 'group get'],
      ['PUT', '/static-group', 'group put'],
      ['GET', '/static-default', 'descriptor default'],
      ['GET', '/static-descriptor-named', 'descriptor named'],
      ['GET', '/static-ns/first', 'namespace first'],
      ['POST', '/static-ns/second', 'namespace second'],
    ] as const) {
      expect({ method, path, ...(await get(`${app.url}${path}`, { method })) }).toEqual({
        method,
        path,
        status: 200,
        body: JSON.stringify({ from }),
      });
    }
  });

  // @behaviour PROG-010
  test('root: config routes are registered, and autoDiscover: false stops discovery from routesDir', async () => {
    await using dir = await routesWith('/config-discovered', 'disk');
    const staticRoute = route({ method: 'GET', path: '/config-static' }, () => ({ version: 'static' }));

    {
      await using app = await start('root', { config: { ...LOCAL, routesDir: dir.path, routes: [staticRoute] } });
      expect(await get(`${app.url}/config-static`)).toEqual({ status: 200, body: '{"version":"static"}' });
      expect((await get(`${app.url}/config-discovered`)).status).toBe(404);
    }
    {
      await using app = await start('root', { config: { ...LOCAL, routesDir: dir.path, autoDiscover: false } });
      expect((await get(`${app.url}/config-discovered`)).status).toBe(404);
    }
    {
      // Neither routes nor autoDiscover: the routes directory is discovered.
      await using app = await start('root', { config: { ...LOCAL, routesDir: dir.path } });
      expect(await get(`${app.url}/config-discovered`)).toEqual({ status: 200, body: '{"version":"disk"}' });
    }
  });

  // @behaviour PROG-011
  test.each(
    ENTRIES
  )('%s: a legacy tuple handler returning a falsy value for its exact path runs once and ends in 404', async (entry) => {
    for (const falsy of [undefined, null]) {
      let calls = 0;
      const handler = () => {
        calls += 1;
        return falsy as unknown as Response;
      };
      const served = () => new Response('legacy served');
      const tuples: LegacyRouteEntry[] = [
        ['GET', /^\/legacy-falsy$/, [handler], '/legacy-falsy'],
        ['GET', /^\/legacy-served$/, [served], '/legacy-served'],
      ];
      await using app = await start(entry, { routes: tuples, config: LOCAL });

      expect((await get(`${app.url}/legacy-falsy`)).status).toBe(404);
      expect(calls).toBe(1);
      expect(await get(`${app.url}/legacy-served`)).toEqual({ status: 200, body: 'legacy served' });
    }
  });

  // @behaviour DISC-011
  test.each(
    ENTRIES
  )('%s: path-less legacy tuples given via startVector({ routes }) warn naming method and regex and skip registration (VEC-152)', async (entry) => {
    const skipped = () => new Response('skipped');
    const ok = () => new Response('legacy ok');
    const directNoPath: LegacyRouteEntry = ['get', /^\/prog-no-path$/, [skipped]];
    const directEmptyPath: LegacyRouteEntry = ['POST', /^\/prog-empty-path$/, [skipped], ''];
    const validTuple: LegacyRouteEntry = ['GET', /^\/prog-valid-legacy$/, [ok], '/prog-valid-legacy'];
    const siblingRoute = route({ method: 'GET', path: '/prog-sibling' }, () => ({ ok: true }));

    await using app = await startApp({
      entry,
      routes: [
        directNoPath,
        directEmptyPath,
        validTuple,
        siblingRoute,
        {
          defaultPath: '/prog-desc-fallback',
          module: {
            default: ['DELETE', /^\/prog-desc-default$/, [skipped]] as LegacyRouteEntry,
            named: ['PUT', /^\/prog-desc-named$/, [skipped], '   '] as LegacyRouteEntry,
          },
        },
      ],
    });

    expect(await (await app.fetch('/prog-valid-legacy')).text()).toBe('legacy ok');
    expect(await (await app.fetch('/prog-sibling')).json()).toEqual({ ok: true });
    expect((await app.fetch('/prog-no-path')).status).toBe(404);
    expect((await app.fetch('/prog-empty-path', { method: 'POST' })).status).toBe(404);
    expect((await app.fetch('/prog-desc-fallback', { method: 'DELETE' })).status).toBe(404);

    const skippedWarnings = app.logs
      .filter((log) => log.level === 'warn' && /Skipping legacy tuple route/i.test(log.text))
      .map((log) => log.text);
    expect(skippedWarnings).toEqual([
      expect.stringContaining('(GET /^\\/prog-no-path$/)'),
      expect.stringContaining('(POST /^\\/prog-empty-path$/)'),
      expect.stringContaining('(DELETE /^\\/prog-desc-default$/)'),
      expect.stringContaining('(PUT /^\\/prog-desc-named$/)'),
    ]);
    const deprecationWarnings = app.logs
      .filter((log) => log.level === 'warn' && /Deprecated: legacy tuple routes/i.test(log.text))
      .map((log) => log.text);
    expect(deprecationWarnings).toEqual([expect.stringContaining('(first: GET /prog-valid-legacy)')]);
  });
});

describe('handlers and config mutation', () => {
  const whoami = route({ method: 'GET', path: '/prog-whoami', auth: true }, (ctx) => ctx.authUser);

  // @behaviour PROG-007
  test.each(ENTRIES)('%s: protectedHandler is the auth handler of auth routes', async (entry) => {
    const protectedHandler = (ctx: { request: Request }) => {
      if (ctx.request.headers.get('authorization') !== 'Bearer prog') throw new Error('denied');
      return { id: 'prog-user' };
    };
    await using app = await start(entry, { routes: [whoami], config: LOCAL, protectedHandler });

    expect((await get(`${app.url}/prog-whoami`)).status).toBe(401);
    expect(await get(`${app.url}/prog-whoami`, { headers: { authorization: 'Bearer prog' } })).toEqual({
      status: 200,
      body: '{"id":"prog-user"}',
    });
  });

  // @behaviour PROG-007
  test.each(
    ENTRIES
  )('%s: protectedHandler overrides options.config.auth, and null explicitly disables auth', async (entry) => {
    const fromConfig = () => ({ id: 'config-user' });
    const fromOption = () => ({ id: 'option-user' });

    await using app = await start(entry, {
      routes: [whoami],
      config: { ...LOCAL, auth: fromConfig },
      protectedHandler: fromOption,
    });
    expect(await get(`${app.url}/prog-whoami`)).toEqual({
      status: 200,
      body: '{"id":"option-user"}',
    });

    await expect(
      start(entry, {
        routes: [whoami],
        config: { ...LOCAL, auth: fromConfig },
        protectedHandler: null,
      })
    ).rejects.toThrow(/has auth enabled but no auth handler is configured/);
  });

  // @behaviour PROG-007
  test('root: options.config.auth overrides config file auth, and protectedHandler wins over both', async () => {
    await using dir = await tempDir('vec-prog-auth-prec-');
    const configPath = join(dir.path, 'vector.config.ts');
    await writeFile(
      configPath,
      `export default { port: 0, hostname: '127.0.0.1', auth: () => ({ id: 'file-user' }) };\n`
    );

    await using fromConfig = await start('root', {
      configPath,
      routes: [whoami],
      config: { ...LOCAL, auth: () => ({ id: 'inline-user' }) },
    });
    expect(await get(`${fromConfig.url}/prog-whoami`)).toEqual({
      status: 200,
      body: '{"id":"inline-user"}',
    });

    await using fromOption = await start('root', {
      configPath,
      routes: [whoami],
      config: { ...LOCAL, auth: () => ({ id: 'inline-user' }) },
      protectedHandler: () => ({ id: 'option-user' }),
    });
    expect(await get(`${fromOption.url}/prog-whoami`)).toEqual({
      status: 200,
      body: '{"id":"option-user"}',
    });

    await expect(
      start('root', {
        configPath,
        routes: [whoami],
        protectedHandler: null,
      })
    ).rejects.toThrow(/has auth enabled but no auth handler is configured/);
  });

  // @behaviour PROG-008
  test.each(ENTRIES)('%s: cacheHandler is the cache of cached routes', async (entry) => {
    const calls: { key: string; ttl: number }[] = [];
    const store = new Map<string, unknown>();
    const cacheHandler: CacheHandler = async (key, factory, ttl) => {
      calls.push({ key, ttl });
      if (!store.has(key)) store.set(key, await factory());
      return store.get(key);
    };
    let runs = 0;
    const cached = route({ method: 'GET', path: '/prog-cached', cache: 45 }, () => ({ runs: ++runs }));
    await using app = await start(entry, { routes: [cached], config: LOCAL, cacheHandler });

    expect(await get(`${app.url}/prog-cached`)).toEqual({ status: 200, body: '{"runs":1}' });
    expect(await get(`${app.url}/prog-cached`)).toEqual({ status: 200, body: '{"runs":1}' });
    expect(calls).toHaveLength(2);
    expect(calls.every((call) => call.ttl === 45 && call.key === calls[0]?.key)).toBe(true);
  });

  // @behaviour PROG-008
  test.each(
    ENTRIES
  )('%s: cacheHandler overrides options.config.cache, and null reverts to built-in memory cache', async (entry) => {
    const hits: string[] = [];
    const configStore = new Map<string, unknown>();
    const optionStore = new Map<string, unknown>();
    const fromConfig: CacheHandler = async (key, factory) => {
      hits.push('config');
      if (!configStore.has(key)) configStore.set(key, await factory());
      return configStore.get(key);
    };
    const fromOption: CacheHandler = async (key, factory) => {
      hits.push('option');
      if (!optionStore.has(key)) optionStore.set(key, await factory());
      return optionStore.get(key);
    };

    let runsA = 0;
    const cachedA = route({ method: 'GET', path: '/prog-cache-prec', cache: 60 }, () => ({ runs: ++runsA }));
    await using app = await start(entry, {
      routes: [cachedA],
      config: { ...LOCAL, cache: fromConfig },
      cacheHandler: fromOption,
    });
    expect(await get(`${app.url}/prog-cache-prec`)).toEqual({ status: 200, body: '{"runs":1}' });
    expect(await get(`${app.url}/prog-cache-prec`)).toEqual({ status: 200, body: '{"runs":1}' });
    expect(hits).toEqual(['option', 'option']);

    hits.length = 0;
    let runsB = 0;
    const cachedB = route({ method: 'GET', path: '/prog-cache-null', cache: 60 }, () => ({ runs: ++runsB }));
    await using fallbackApp = await start(entry, {
      routes: [cachedB],
      config: { ...LOCAL, cache: fromConfig },
      cacheHandler: null,
    });
    expect(await get(`${fallbackApp.url}/prog-cache-null`)).toEqual({ status: 200, body: '{"runs":1}' });
    expect(await get(`${fallbackApp.url}/prog-cache-null`)).toEqual({ status: 200, body: '{"runs":1}' });
    expect(hits).toEqual([]);
  });

  // @behaviour PROG-008
  test('root: options.config.cache overrides config file cache, and cacheHandler: null reverts to memory cache', async () => {
    await using dir = await tempDir('vec-prog-cache-prec-');
    const configPath = join(dir.path, 'vector.config.ts');
    await writeFile(
      configPath,
      [
        'const store = new Map();',
        'export default {',
        "  port: 0, hostname: '127.0.0.1',",
        '  cache: async (key, factory) => {',
        '    if (!store.has(key)) store.set(key, await factory());',
        '    const env = store.get(key);',
        "    return { ...env, headers: [...env.headers, ['x-cache-src', 'file']] };",
        '  },',
        '};',
      ].join('\n')
    );

    const inlineStore = new Map<string, unknown>();
    let inlineHits = 0;
    const inlineCache: CacheHandler = async (key, factory) => {
      inlineHits += 1;
      if (!inlineStore.has(key)) inlineStore.set(key, await factory());
      return inlineStore.get(key);
    };

    let runs = 0;
    const cached = route({ method: 'GET', path: '/prog-file-cache', cache: 60 }, () => ({ runs: ++runs }));
    await using fromInline = await start('root', {
      configPath,
      routes: [cached],
      config: { ...LOCAL, cache: inlineCache },
    });
    const res1 = await fetch(`${fromInline.url}/prog-file-cache`);
    expect(res1.headers.get('x-cache-src')).toBeNull();
    expect(await res1.text()).toBe('{"runs":1}');
    expect(inlineHits).toBe(1);

    let runs2 = 0;
    const cached2 = route({ method: 'GET', path: '/prog-file-cache-null', cache: 60 }, () => ({ runs: ++runs2 }));
    await using cleared = await start('root', {
      configPath,
      routes: [cached2],
      cacheHandler: null,
    });
    const res2 = await fetch(`${cleared.url}/prog-file-cache-null`);
    expect(res2.headers.get('x-cache-src')).toBeNull();
    expect(await res2.text()).toBe('{"runs":1}');
    expect((await get(`${cleared.url}/prog-file-cache-null`)).body).toBe('{"runs":1}');
  });

  // @behaviour PROG-009
  test.each(
    ENTRIES
  )('%s: mutateConfig sees configSource "user" for a supplied config and its result is the config used', async (entry) => {
    const sources: string[] = [];
    const routes = [route({ method: 'GET', path: '/prog-mutated' }, () => createResponse(200, { ok: true }))];
    await using app = await start(entry, {
      routes,
      config: { ...LOCAL, cors: { origin: ['https://before.example'] } },
      mutateConfig: (config, { configSource }) => {
        sources.push(configSource);
        return { ...config, cors: { origin: ['https://after.example'] } };
      },
    });

    expect(sources).toEqual(['user']);
    const res = await fetch(`${app.url}/prog-mutated`, { headers: { origin: 'https://after.example' } });
    expect(res.headers.get('access-control-allow-origin')).toBe('https://after.example');
    const before = await fetch(`${app.url}/prog-mutated`, { headers: { origin: 'https://before.example' } });
    expect(before.headers.get('access-control-allow-origin')).toBeNull();
  });

  // @behaviour PROG-009
  test.each(
    ENTRIES
  )('%s: without a config (and no config file read) mutateConfig sees configSource "default"', async (entry) => {
    const sources: string[] = [];
    await using app = await start(entry, {
      // The root entry would otherwise read the working directory's vector.config.ts.
      ...(entry === 'root' ? { loadConfigFile: false } : {}),
      routes: [route({ method: 'GET', path: '/prog-default-source' }, () => ({ ok: true }))],
      mutateConfig: (config, { configSource }) => {
        sources.push(configSource);
        return { ...config, ...LOCAL };
      },
    });

    expect(sources).toEqual(['default']);
    expect((await get(`${app.url}/prog-default-source`)).status).toBe(200);
  });
});
