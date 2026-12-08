// VEC-119: where `vector dev` and `vector start` listen, which routes and which config they load,
// and how CLI flags, the config file and the built-in defaults combine. Written from
// `vector --help`, docs/cli-and-discovery.md (Flags, Option Precedence), docs/configuration.md
// (Runtime Note) and CHANGELOG.md, against the BUILT CLI run as a real process (tests/harness/cli.ts).
//
// A port the test holds open stands for "a port the server must not use": if the server used it, it
// could not bind and would never print its readiness line.
import { describe, expect, test } from 'bun:test';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { startCli, tempDir } from '../harness';

const TEST_TIMEOUT_MS = 90_000;
const COMMANDS = ['start', 'dev'] as const;

/** A route that says which directory it was discovered in. */
const answer = (from: string) => `export default async () => Response.json({ from: ${JSON.stringify(from)} });\n`;

/** An `after` middleware that marks every response with `x-config: <name>`. */
const markingConfig = (name: string, extra = '') => `export default {
  ${extra}
  after: [
    (response: Response) => {
      response.headers.set('x-config', ${JSON.stringify(name)});
      return response;
    },
  ],
};
`;

interface HeldPort extends Disposable {
  port: number;
}

/** Listen on `port` (an ephemeral one by default) until disposed, or `null` if it is taken. */
function holdPort(port = 0): HeldPort | null {
  try {
    const listener = Bun.listen({ hostname: '127.0.0.1', port, socket: { data() {} } });
    return { port: listener.port, [Symbol.dispose]: () => listener.stop(true) };
  } catch {
    return null;
  }
}

function heldPort(): HeldPort {
  const held = holdPort();
  if (!held) {
    throw new Error('could not listen on an ephemeral port');
  }
  return held;
}

async function from(url: string): Promise<unknown> {
  const res = await fetch(`${url}/hello`);
  expect(res.status).toBe(200);
  return ((await res.json()) as { from: unknown }).from;
}

describe('--port', () => {
  // @behaviour CLI-007
  test.each(COMMANDS)(
    '%s without --port or a config port listens on 3000',
    async (command) => {
      using held = holdPort(3000);
      await using app = await startCli(command, {
        files: { 'vector.config.ts': 'export default {};\n', 'routes/hello.ts': answer('routes') },
        ephemeral: false,
        args: ['--host', '127.0.0.1', ...(command === 'dev' ? ['--no-watch'] : [])],
        waitForReady: false,
      });

      if (held) {
        // This test holds 127.0.0.1:3000, so the server cannot bind it and says which port it tried.
        await app.waitFor(/\bport 3000\b/i);
        expect(app.output).not.toContain('Listening on');
      } else {
        // Another process has port 3000: the server either reports it taken or shares it.
        await app.waitFor(/\bport 3000\b|Listening on http:\/\/127\.0\.0\.1:3000\b/i);
        expect(app.output).not.toMatch(/Listening on http:\/\/\S+:(?!3000\b)\d+/);
      }
    },
    TEST_TIMEOUT_MS
  );

  // The config asks for a port this test holds, so only a flag that wins lets the server start.
  // Port 0 (an ephemeral port) keeps the test free of a port that could be taken meanwhile.
  for (const command of COMMANDS) {
    // @behaviour CLI-007 CLI-011 CLI-012 CLI-024
    test.each([
      ['-p0', ['-p0']],
      ['-p 0', ['-p', '0']],
      ['--port=0', ['--port=0']],
      ['--port 0', ['--port', '0']],
    ])(
      `${command} %s sets the port and overrides the config port`,
      async (_form, flag) => {
        using configPort = heldPort();
        await using app = await startCli(command, {
          files: {
            'vector.config.ts': `export default { port: ${configPort.port} };\n`,
            'routes/hello.ts': answer('routes'),
          },
          ephemeral: false,
          args: ['--host', '127.0.0.1', ...flag],
        });

        const url = new URL(app.url);
        expect(url.hostname).toBe('127.0.0.1');
        expect(Number(url.port)).not.toBe(configPort.port);
        expect(await from(app.url)).toBe('routes');
      },
      TEST_TIMEOUT_MS
    );
  }
});

describe('--host', () => {
  // @behaviour CLI-008 CLI-024
  test.each(COMMANDS)(
    '%s binds localhost by default and the -H/--host hostname when given',
    async (command) => {
      const files = { 'routes/hello.ts': answer('routes') };
      await using byDefault = await startCli(command, { files, ephemeral: false, args: ['--port', '0'] });
      await using short = await startCli(command, {
        files,
        ephemeral: false,
        args: ['--port', '0', '-H', '127.0.0.1'],
      });
      await using long = await startCli(command, {
        files,
        ephemeral: false,
        args: ['--port', '0', '--host=127.0.0.1'],
      });

      expect(new URL(byDefault.url).hostname).toBe('localhost');
      expect(await from(byDefault.url)).toBe('routes');
      for (const app of [short, long]) {
        expect(new URL(app.url).hostname).toBe('127.0.0.1');
        expect(await from(app.url)).toBe('routes');
      }
    },
    TEST_TIMEOUT_MS
  );
});

describe('--routes', () => {
  const files = { 'routes/hello.ts': answer('routes'), 'api/hello.ts': answer('api') };

  // @behaviour CLI-009 CLI-024
  test.each(COMMANDS)(
    '%s discovers ./routes by default and the -r/--routes directory when given',
    async (command) => {
      await using byDefault = await startCli(command, { files });
      await using short = await startCli(command, { files, args: ['-r', './api'] });
      await using long = await startCli(command, { files, args: ['--routes=api'] });

      expect(await from(byDefault.url)).toBe('routes');
      expect(await from(short.url)).toBe('api');
      expect(await from(long.url)).toBe('api');
    },
    TEST_TIMEOUT_MS
  );
});

describe('--config', () => {
  const files = {
    'vector.config.ts': markingConfig('default'),
    'config/alt.config.ts': markingConfig('alt'),
    'routes/hello.ts': answer('routes'),
  };

  async function configUsed(url: string): Promise<string | null> {
    const res = await fetch(`${url}/hello`);
    expect(res.status).toBe(200);
    return res.headers.get('x-config');
  }

  // @behaviour CFG-LOAD-001
  test.each(COMMANDS)(
    '%s without --config loads vector.config.ts from the working directory',
    async (command) => {
      await using app = await startCli(command, { files });

      expect(await configUsed(app.url)).toBe('default');
    },
    TEST_TIMEOUT_MS
  );

  // @behaviour CLI-010 CFG-LOAD-002 CLI-024
  test.each(COMMANDS)(
    '%s -c/--config <path> loads that file instead of vector.config.ts',
    async (command) => {
      await using short = await startCli(command, { files, args: ['-c', 'config/alt.config.ts'] });
      await using long = await startCli(command, { files, args: ['--config', './config/alt.config.ts'] });
      await using equals = await startCli(command, { files, args: ['--config=config/alt.config.ts'] });

      for (const app of [short, long, equals]) {
        expect(await configUsed(app.url)).toBe('alt');
      }
    },
    TEST_TIMEOUT_MS
  );

  // @behaviour CLI-009 CLI-010
  test(
    'start takes absolute --config and --routes paths, outside the project',
    async () => {
      await using outside = await tempDir('vec-cli-absolute-');
      await mkdir(join(outside.path, 'api'));
      await writeFile(join(outside.path, 'outside.config.ts'), markingConfig('outside'));
      await writeFile(join(outside.path, 'api', 'hello.ts'), answer('outside'));
      await using app = await startCli('start', {
        files,
        args: ['--config', join(outside.path, 'outside.config.ts'), '--routes', join(outside.path, 'api')],
      });

      expect(await configUsed(app.url)).toBe('outside');
      expect(await from(app.url)).toBe('outside');
    },
    TEST_TIMEOUT_MS
  );
});

describe('option precedence: CLI flag, then config file, then built-in default', () => {
  // ./routes exists too, so the default routes directory would answer differently.
  const filesWith = (config: string) => ({
    'vector.config.ts': config,
    'routes/hello.ts': answer('routes'),
    'cfg-routes/hello.ts': answer('cfg-routes'),
    'flag-routes/hello.ts': answer('flag-routes'),
  });

  // @behaviour CLI-011
  test.each(COMMANDS)(
    '%s: config hostname, port and routesDir beat the defaults (localhost, 3000, ./routes)',
    async (command) => {
      await using app = await startCli(command, {
        files: filesWith(`export default { hostname: '127.0.0.1', port: 0, routesDir: './cfg-routes' };\n`),
        ephemeral: false,
      });

      const url = new URL(app.url);
      expect(url.hostname).toBe('127.0.0.1');
      expect(url.port).not.toBe('3000');
      expect(await from(app.url)).toBe('cfg-routes');
    },
    TEST_TIMEOUT_MS
  );

  // @behaviour CLI-011
  test.each(COMMANDS)(
    '%s: -H, -p and -r beat the config hostname, port and routesDir',
    async (command) => {
      using configPort = heldPort();
      await using app = await startCli(command, {
        files: filesWith(
          `export default { hostname: 'localhost', port: ${configPort.port}, routesDir: './cfg-routes' };\n`
        ),
        ephemeral: false,
        args: ['-H', '127.0.0.1', '-p', '0', '-r', './flag-routes'],
      });

      const url = new URL(app.url);
      expect(url.hostname).toBe('127.0.0.1');
      expect(url.port).not.toBe(String(configPort.port));
      expect(await from(app.url)).toBe('flag-routes');
    },
    TEST_TIMEOUT_MS
  );
});

describe('vector with no command', () => {
  // @behaviour CLI-003
  test(
    'runs the dev server: development mode, dev CORS defaults and reloads on a route change',
    async () => {
      await using app = await startCli(null, {
        files: {
          'routes/hello.ts': answer('v1'),
          'routes/boom.ts': `export default async () => { throw new Error('detail only dev shows'); };\n`,
        },
      });

      // Development mode: unredacted errors and OpenAPI on by default.
      const boom = await fetch(`${app.url}/boom`);
      expect(boom.status).toBe(500);
      expect(await boom.text()).toContain('detail only dev shows');
      expect((await fetch(`${app.url}/openapi.json`)).status).toBe(200);
      // Dev CORS defaults without a config `cors` entry.
      const hello = await fetch(`${app.url}/hello`, { headers: { origin: 'https://app.example' } });
      expect(hello.headers.get('access-control-allow-origin')).toBe('*');
      expect(await hello.json()).toEqual({ from: 'v1' });

      // Watching: a route change reloads the server.
      const reloaded = app.nextReady();
      await writeFile(join(app.dir, 'routes', 'hello.ts'), answer('v2'));
      expect(await from(await reloaded)).toBe('v2');
    },
    TEST_TIMEOUT_MS
  );
});
