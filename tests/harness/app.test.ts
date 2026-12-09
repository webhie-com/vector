import { describe, expect, spyOn, test } from 'bun:test';
import { existsSync, readdirSync } from 'node:fs';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { route } from '../../src/index';
import { tempDir } from '../helpers/tmp';
import { startApp, startupError } from './app';
import { withNodeEnv } from './env';
import { authenticate, user, users } from './users';

const REPO_ROOT = join(import.meta.dir, '..', '..');

/** Open file descriptors of this process (sockets included); `/dev/fd` exists on Linux and macOS. */
const openFds = () => readdirSync('/dev/fd').length;

const hello = route({ method: 'GET', path: '/hello', expose: true }, () => ({ hello: 'world' }));

describe('startApp', () => {
  test('serves the given routes from a real server on 127.0.0.1 and an ephemeral port', async () => {
    await using app = await startApp({ routes: [hello] });

    expect(app.url).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);
    expect(new URL(app.url).port).not.toBe('0');
    const res = await app.fetch('/hello');
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ hello: 'world' });
  });

  test('stop() closes the port, removes the temp dir, and can be called again', async () => {
    const app = await startApp({ routes: [hello] });
    expect(existsSync(app.dir)).toBe(true);

    await app.stop();

    await expect(fetch(`${app.url}/hello`)).rejects.toThrow();
    expect(existsSync(app.dir)).toBe(false);
    await expect(app.stop()).resolves.toBeUndefined();
  });

  test('stop() does not hang on a response the test never finished reading', async () => {
    const endless = route({ method: 'GET', path: '/stream', expose: true, rawResponse: true }, () => {
      const body = new ReadableStream({
        start(controller) {
          controller.enqueue(new TextEncoder().encode('first chunk'));
        },
      });
      return new Response(body, { headers: { 'content-type': 'text/plain' } });
    });
    const app = await startApp({ routes: [endless] });
    const res = await app.fetch('/stream');
    expect(res.status).toBe(200);

    await app.stop();

    await expect(fetch(`${app.url}/stream`)).rejects.toThrow();
  });

  test('every app gets a fresh runtime: a cached response never answers for the next app', async () => {
    const markerRoute = (marker: string) =>
      route({ method: 'GET', path: '/cached', expose: true, cache: 60 }, () => ({ marker }));

    for (const marker of ['first', 'second']) {
      await using app = await startApp({ routes: [markerRoute(marker)] });
      expect(await (await app.fetch('/cached')).json()).toEqual({ marker });
    }
  });

  test('restores the console and rethrows when startVector() rejects', async () => {
    const consoleError = console.error;
    const guarded = route({ method: 'GET', path: '/guarded', expose: true, auth: true }, () => 'never');

    await expect(startApp({ routes: [guarded] })).rejects.toThrow(/no auth handler is configured/);

    expect(console.error).toBe(consoleError);
  });

  test('startupError() returns the rejection message, and throws for an app that starts', async () => {
    const guarded = route({ method: 'GET', path: '/guarded', expose: true, auth: true }, () => 'never');
    expect(await startupError({ routes: [guarded] })).toMatch(/no auth handler is configured/);
    await expect(startupError({ routes: [hello] })).rejects.toThrow('expected startup to fail');
  });

  test('ignores the repo vector.config.ts and serves only the routes it was given', async () => {
    // The repo config points routesDir at ./examples/routes, which serves GET /health.
    expect(existsSync(join(REPO_ROOT, 'vector.config.ts'))).toBe(true);
    await using app = await startApp();

    expect((await app.fetch('/health')).status).toBe(404);
  });

  test("entry: 'root' starts the root entry's startVector(), which discovers config.routesDir; the default static entry cannot", async () => {
    await using routes = await tempDir('vec-harness-root-');
    const vectorImport = JSON.stringify(join(REPO_ROOT, 'src', 'index.ts'));
    await writeFile(
      join(routes.path, 'hello.ts'),
      `import { route } from ${vectorImport};\nexport const hello = route({ method: 'GET', path: '/hello' }, () => 'hi');\n`
    );
    const config = { routesDir: routes.path, autoDiscover: true };

    await using root = await startApp({ entry: 'root', config });
    expect(root.url).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);
    expect((await root.fetch('/hello')).status).toBe(200);
    await root.stop();

    await expect(startApp({ config })).rejects.toThrow(/not available in 'vector-framework\/static'/);
  });

  test('captures console output while running into logs, and restores the console on stop', async () => {
    // The first capture in a process installs pass-through wrappers that stay; start one app first so
    // the comparison below does not depend on whether another test ran before this one.
    await (await startApp()).stop();
    const consoleWarn = console.warn;
    const noisy = route({ method: 'GET', path: '/noisy', expose: true }, () => {
      console.warn('handler warning', { id: 1 });
      throw new Error('handler exploded');
    });
    const app = await startApp({ routes: [noisy] });

    expect((await app.fetch('/noisy')).status).toBe(500);
    await app.stop();

    expect(app.logs).toContainEqual({ level: 'warn', text: 'handler warning { id: 1 }' });
    // Docs: outside development the original error of a 500 is always logged server-side.
    expect(app.logs.some((entry) => entry.level === 'error' && entry.text.includes('handler exploded'))).toBe(true);
    expect(console.warn).toBe(consoleWarn);
  });

  test('captures console arguments that node:util format() throws for, such as an Error whose name getter throws', async () => {
    await using app = await startApp({ routes: [hello] });
    const odd = Object.defineProperty(new Error('odd error'), 'name', {
      get() {
        throw new Error('name getter failed');
      },
    });

    console.error('logged:', odd);

    const entry = app.logs.at(-1);
    expect(entry?.level).toBe('error');
    expect(entry?.text).toStartWith('logged: ');
    expect(entry?.text).toContain('odd error');
  });

  test('captures console output even when a test has replaced a console method', async () => {
    const spy = spyOn(console, 'warn').mockImplementation(() => {});
    try {
      await using app = await startApp({ routes: [hello] });
      console.warn('captured despite the spy');

      expect(app.logs).toContainEqual({ level: 'warn', text: 'captured despite the spy' });
      expect(spy).not.toHaveBeenCalled();
    } finally {
      spy.mockRestore();
    }
  });

  test('100 sequential start/stop cycles leave no leaked handles', async () => {
    const cycle = async () => {
      const app = await startApp({ routes: [hello] });
      // A real keep-alive request each time, so client-side sockets are exercised too.
      expect((await app.fetch('/hello')).status).toBe(200);
      await app.stop();
      return app;
    };
    await cycle(); // warm-up: lazily created runtime resources are not leaks
    const before = openFds();

    const apps = [];
    for (let i = 0; i < 100; i++) {
      apps.push(await cycle());
    }

    // A leaked server or socket per cycle would add 100+ descriptors; allow a little runtime noise.
    expect(openFds()).toBeLessThanOrEqual(before + 5);
    expect(apps.every((app) => !existsSync(app.dir))).toBe(true);
  }, 30_000);
});

describe('parallel apps', () => {
  test('apps started concurrently in one process each get their own port and directory', async () => {
    const apps = await Promise.all(
      ['a', 'b', 'c', 'd'].map((marker) =>
        startApp({ routes: [route({ method: 'GET', path: '/marker', expose: true }, () => ({ marker }))] })
      )
    );
    try {
      expect(new Set(apps.map((app) => app.url)).size).toBe(4);
      expect(new Set(apps.map((app) => app.dir)).size).toBe(4);
      const markers = await Promise.all(
        apps.map(async (app) => ((await (await app.fetch('/marker')).json()) as { marker: string }).marker)
      );
      expect(markers).toEqual(['a', 'b', 'c', 'd']);
    } finally {
      await Promise.all(apps.map((app) => app.stop()));
    }
  });

  test('apps in concurrent processes (parallel test files) never collide', async () => {
    const script = join(REPO_ROOT, 'tests', 'fixtures', 'harness', 'start-stop-cycles.fixture.ts');
    const procs = Array.from({ length: 4 }, () =>
      Bun.spawn([process.execPath, script], { cwd: REPO_ROOT, stdout: 'pipe', stderr: 'pipe' })
    );

    const results = await Promise.all(
      procs.map(async (proc) => {
        const [stdout, stderr, code] = await Promise.all([
          new Response(proc.stdout).text(),
          new Response(proc.stderr).text(),
          proc.exited,
        ]);
        expect({ code, stderr }).toEqual({ code: 0, stderr: '' });
        return JSON.parse(stdout) as { pid: number; dirs: string[]; urls: string[] };
      })
    );

    const dirs = results.flatMap((result) => result.dirs);
    expect(new Set(dirs).size).toBe(dirs.length);
    expect(dirs.every((dir) => !existsSync(dir))).toBe(true);
    // Each child asserted that every app answered with its own marker; check they all reported back.
    expect(results.map((result) => result.urls.length)).toEqual([10, 10, 10, 10]);
  }, 60_000);
});

describe('safety net', () => {
  test('a test that times out still has its app stopped and the console and log level released', async () => {
    const proc = Bun.spawn([process.execPath, 'test', './tests/fixtures/harness/app-timeout.fixture.ts'], {
      cwd: REPO_ROOT,
      stdout: 'pipe',
      stderr: 'pipe',
    });
    const [stdout, stderr, code] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ]);
    const output = stdout + stderr;

    expect(output).toContain('(fail) an app started for a test that times out > times out while its app is running');
    expect(output).toContain('timed out after 200ms');
    // The second test's console.warn reached the terminal: capture was released.
    expect(output).toContain('harness-console-passes-through');
    expect(output).toContain(' 1 pass');
    expect(output).toContain(' 1 fail');
    expect(code).toBe(1);
  }, 30_000);
});

describe('withNodeEnv', () => {
  test('sets or unsets NODE_ENV for the callback and restores it, even when the callback throws', async () => {
    const original = process.env.NODE_ENV;
    expect(await withNodeEnv('production', async () => process.env.NODE_ENV)).toBe('production');
    expect(await withNodeEnv(undefined, async () => 'NODE_ENV' in process.env)).toBe(false);
    await expect(
      withNodeEnv('development', async () => {
        throw new Error('boom');
      })
    ).rejects.toThrow('boom');
    expect(process.env.NODE_ENV).toBe(original);
  });
});

describe('users', () => {
  const whoami = route({ method: 'GET', path: '/whoami', expose: true, auth: true }, (ctx) => ({
    id: (ctx.authUser as { id: string }).id,
  }));

  test('authenticate resolves each user to a distinct identity and rejects everyone else', async () => {
    await using app = await startApp({ routes: [whoami], config: { auth: authenticate } });

    for (const { id, headers } of [users.alice, users.bob, user('carol')]) {
      const res = await app.fetch('/whoami', { headers });
      expect(await res.json()).toEqual({ id });
    }
    expect((await app.fetch('/whoami')).status).toBe(401);
    expect((await app.fetch('/whoami', { headers: { authorization: 'Bearer someone-else' } })).status).toBe(401);
  });
});
