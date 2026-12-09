// VEC-132: with port 0, `vector dev` binds an ephemeral port on its first start and keeps that port on
// every reload, so the `Listening on` URL does not change on each save. If another process takes the
// port between two reloads, the restart fails with `Port <n> is already in use`, and the next file
// change tries the same port again. A non-zero port is used as given, also one a config edit sets.
// Written from docs/cli-and-discovery.md (Command Behavior), against the BUILT CLI run as a real
// process (tests/harness/cli.ts).
//
// Reloads are followed through the readiness line each restarted server prints (`nextReady()`).
import { describe, expect, test } from 'bun:test';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { onFreePort, type StartCliOptions, startCli } from '../harness';
import { versionRoute } from './support/cli';

const TEST_TIMEOUT_MS = 180_000;

async function version(url: string): Promise<unknown> {
  const res = await fetch(`${url}/version`);
  expect(res.status).toBe(200);
  return ((await res.json()) as { version: unknown }).version;
}

const readyUrls = (output: string) => [...output.matchAll(/Listening on (\S+)/g)].map((match) => match[1]);

const configWithPort = (port: number) => `export default { hostname: '127.0.0.1', port: ${port} };\n`;

describe('vector dev keeps the port it got for port 0 across reloads', () => {
  const route = { 'routes/version.ts': versionRoute('v1') };
  const cases: Array<{ name: string; options: StartCliOptions }> = [
    // startCli passes `--host 127.0.0.1 --port 0`.
    { name: '--port 0', options: { files: route } },
    {
      name: '`port: 0` in vector.config.ts',
      options: {
        ephemeral: false,
        files: { ...route, 'vector.config.ts': configWithPort(0) },
      },
    },
  ];

  for (const { name, options } of cases) {
    // @behaviour CLI-034 CLI-018
    test(
      `${name}: two reloads print the first URL again, and the reloaded server answers on it`,
      async () => {
        await using app = await startCli('dev', options);
        const url = app.url;
        expect(new URL(url).port).not.toBe('0');
        expect(await version(url)).toBe('v1');

        for (const next of ['v2', 'v3']) {
          const reloaded = app.nextReady();
          await writeFile(join(app.dir, 'routes', 'version.ts'), versionRoute(next));
          expect(await reloaded).toBe(url);
          expect(await version(url)).toBe(next);
        }
        expect(readyUrls(app.output)).toEqual([url, url, url]);
      },
      TEST_TIMEOUT_MS
    );
  }

  // @behaviour CLI-034
  test(
    'a port another process takes between reloads fails the restart with `Port <n> is already in use`, and the next change tries that port again',
    async () => {
      // The config's `shutdown` hook waits on this gate. A server has stopped listening by the time its
      // hook runs, so the test takes the port in that window, before the next server starts.
      let release: () => void = () => {};
      const released = new Promise<void>((resolve) => {
        release = resolve;
      });
      const gate = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: () => released.then(() => new Response()) });
      try {
        await using app = await startCli('dev', {
          files: {
            'vector.config.ts': `export default {
  shutdown: async () => {
    console.log('[test] shutdown');
    await fetch(process.env.VEC132_GATE_URL);
  },
};
`,
            'routes/version.ts': versionRoute('v1'),
          },
          env: { VEC132_GATE_URL: gate.url.href, VECTOR_LOG_LEVEL: 'info' },
        });
        const url = app.url;
        const port = Number(new URL(url).port);

        const shutdown = app.waitFor('[test] shutdown');
        await writeFile(join(app.dir, 'routes', 'version.ts'), versionRoute('v2'));
        await shutdown;
        const squatter = Bun.listen({ hostname: '127.0.0.1', port, socket: { data() {} } });
        try {
          release();
          await app.waitFor(`Port ${port} is already in use`);
          await app.waitFor(`(if port ${port} is taken, restart vector dev to pick a new port)`);
        } finally {
          squatter.stop(true);
        }
        // The failed restart printed no readiness line: the first server is the only one so far.
        expect(readyUrls(app.output)).toEqual([url]);

        const reloaded = app.nextReady();
        await writeFile(join(app.dir, 'routes', 'version.ts'), versionRoute('v3'));
        expect(await reloaded).toBe(url);
        expect(await version(url)).toBe('v3');
      } finally {
        await gate.stop(true);
      }
    },
    TEST_TIMEOUT_MS
  );

  // @behaviour CLI-034
  test(
    'a reload that changes `port: 0` in the config to a port listens on that port',
    async () => {
      await using app = await startCli('dev', {
        ephemeral: false,
        files: { ...route, 'vector.config.ts': configWithPort(0) },
      });
      expect(await version(app.url)).toBe('v1');

      await onFreePort(async (port) => {
        const reloaded = app.nextReady();
        // If another process took `port` meanwhile, the restart fails; onFreePort then tries a new port.
        const taken = app.waitFor(`Port ${port} is already in use`).then((text) => {
          throw new Error(text);
        });
        await writeFile(join(app.dir, 'vector.config.ts'), configWithPort(port));
        expect(await Promise.race([reloaded, taken])).toBe(`http://127.0.0.1:${port}`);
      });
      expect(await version(app.url)).toBe('v1');
    },
    TEST_TIMEOUT_MS
  );

  // @behaviour CLI-034
  test(
    'a VECTOR_DEV_PORT in the environment `vector dev` starts in does not reach the first server',
    async () => {
      // The supervisor passes the kept port to later servers in VECTOR_DEV_PORT. The test holds the port
      // it sets here, so a first server that used it would fail to start instead of becoming ready.
      const held = Bun.listen({ hostname: '127.0.0.1', port: 0, socket: { data() {} } });
      try {
        await using app = await startCli('dev', { files: route, env: { VECTOR_DEV_PORT: String(held.port) } });
        expect(await version(app.url)).toBe('v1');
        expect(new URL(app.url).port).not.toBe(String(held.port));
      } finally {
        held.stop(true);
      }
    },
    TEST_TIMEOUT_MS
  );
});
