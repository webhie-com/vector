// VEC-119: how `vector dev` and `vector start` differ: CORS defaults and the CORS flags,
// development mode, NODE_ENV, function-valued config, and the checkpoint opt-in at startup.
// Written from `vector --help`, docs/cli-and-discovery.md (Command Behavior, Disabling CORS),
// docs/configuration.md (Runtime Note, Security Defaults), docs/checkpoints.md and CHANGELOG.md,
// against the BUILT CLI run as a real process (tests/harness/cli.ts).
import { describe, expect, test } from 'bun:test';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { type CliApp, startCli } from '../harness';

const TEST_TIMEOUT_MS = 90_000;
const COMMANDS = ['start', 'dev'] as const;
type Command = (typeof COMMANDS)[number];

const ORIGIN = 'https://app.example';
const HELLO = { 'routes/hello.ts': 'export default async () => Response.json({ hello: true });\n' };
const CONFIG_CORS = `export default { cors: { origin: ${JSON.stringify(ORIGIN)}, credentials: true } };\n`;

/** The `Access-Control-*` headers on a simple GET and on a preflight, both from `ORIGIN`. */
async function corsHeaders(url: string): Promise<{ get: Record<string, string>; preflight: Record<string, string> }> {
  const pick = (res: Response) =>
    Object.fromEntries([...res.headers].filter(([name]) => name.toLowerCase().startsWith('access-control-')));
  const get = await fetch(`${url}/hello`, { headers: { origin: ORIGIN } });
  expect(get.status).toBe(200);
  await get.body?.cancel();
  const preflight = await fetch(`${url}/hello`, {
    method: 'OPTIONS',
    headers: { origin: ORIGIN, 'access-control-request-method': 'GET' },
  });
  await preflight.body?.cancel();
  return { get: pick(get), preflight: pick(preflight) };
}

async function startWith(command: Command, config: string | null, args: string[] = []): Promise<CliApp> {
  return startCli(command, { files: { ...HELLO, ...(config ? { 'vector.config.ts': config } : {}) }, args });
}

describe('CORS under dev and start', () => {
  // @behaviour CLI-019
  test(
    'dev without a cors entry allows any origin and never allows credentials',
    async () => {
      await using app = await startWith('dev', null);
      const { get, preflight } = await corsHeaders(app.url);

      expect(get['access-control-allow-origin']).toBe('*');
      expect(preflight['access-control-allow-origin']).toBe('*');
      expect(get['access-control-allow-credentials']).not.toBe('true');
      expect(preflight['access-control-allow-credentials']).not.toBe('true');
    },
    TEST_TIMEOUT_MS
  );

  // @behaviour CLI-020
  test(
    'dev with a cors entry uses it instead of the dev defaults',
    async () => {
      await using app = await startWith('dev', CONFIG_CORS);
      const { get, preflight } = await corsHeaders(app.url);

      for (const headers of [get, preflight]) {
        expect(headers['access-control-allow-origin']).toBe(ORIGIN);
        expect(headers['access-control-allow-credentials']).toBe('true');
      }
    },
    TEST_TIMEOUT_MS
  );

  // @behaviour CLI-023
  test(
    'start without a cors entry sends no Access-Control-* headers',
    async () => {
      await using app = await startWith('start', null);

      expect(await corsHeaders(app.url)).toEqual({ get: {}, preflight: {} });
    },
    TEST_TIMEOUT_MS
  );

  // Control for the --no-cors cases: start honours a config cors entry.
  test(
    'start with a cors entry uses it',
    async () => {
      await using app = await startWith('start', CONFIG_CORS);
      const { get } = await corsHeaders(app.url);

      expect(get['access-control-allow-origin']).toBe(ORIGIN);
    },
    TEST_TIMEOUT_MS
  );

  // @behaviour CLI-015
  test.each(COMMANDS)(
    '%s --no-cors disables the config cors entry: no Access-Control-* headers',
    async (command) => {
      await using app = await startWith(command, CONFIG_CORS, ['--no-cors']);

      expect(await corsHeaders(app.url)).toEqual({ get: {}, preflight: {} });
    },
    TEST_TIMEOUT_MS
  );

  // @behaviour CLI-016
  test(
    'start --cors without a cors entry still sends no Access-Control-* headers',
    async () => {
      await using app = await startWith('start', null, ['--cors']);

      expect(await corsHeaders(app.url)).toEqual({ get: {}, preflight: {} });
    },
    TEST_TIMEOUT_MS
  );

  // @behaviour CLI-016
  test(
    'dev --cors applies the dev defaults only when the config omits cors',
    async () => {
      await using withoutEntry = await startWith('dev', null, ['--cors']);
      await using withEntry = await startWith('dev', CONFIG_CORS, ['--cors']);

      expect((await corsHeaders(withoutEntry.url)).get['access-control-allow-origin']).toBe('*');
      const configured = await corsHeaders(withEntry.url);
      expect(configured.get['access-control-allow-origin']).toBe(ORIGIN);
      expect(configured.get['access-control-allow-credentials']).toBe('true');
    },
    TEST_TIMEOUT_MS
  );
});

describe('development mode and NODE_ENV', () => {
  const files = {
    'routes/boom.ts': `export default async () => { throw new Error('secret failure detail'); };\n`,
    'routes/env.ts': `export default async () => Response.json({ nodeEnv: process.env.NODE_ENV ?? null });\n`,
  };

  async function mode(url: string): Promise<{ errorDetail: boolean; openapi: number; nodeEnv: unknown }> {
    const boom = await fetch(`${url}/boom`);
    expect(boom.status).toBe(500);
    const openapi = await fetch(`${url}/openapi.json`);
    await openapi.body?.cancel();
    const env = (await (await fetch(`${url}/env`)).json()) as { nodeEnv: unknown };
    return {
      errorDetail: (await boom.text()).includes('secret failure detail'),
      openapi: openapi.status,
      nodeEnv: env.nodeEnv,
    };
  }

  // @behaviour CLI-017
  test.each<Record<string, string>>([{}, { NODE_ENV: 'production' }])(
    'dev runs in development mode (unredacted errors, OpenAPI on by default) with env %j',
    async (env) => {
      await using app = await startCli('dev', { files, env });
      const seen = await mode(app.url);

      expect(seen.errorDetail).toBe(true);
      expect(seen.openapi).toBe(200);
    },
    TEST_TIMEOUT_MS
  );

  // @behaviour CLI-021
  test.each<Record<string, string>>([{}, { NODE_ENV: 'development' }])(
    'start sets NODE_ENV=production: redacted errors, no OpenAPI by default, with env %j',
    async (env) => {
      await using app = await startCli('start', { files, env });
      const seen = await mode(app.url);

      expect(seen.nodeEnv).toBe('production');
      expect(seen.errorDetail).toBe(false);
      expect(seen.openapi).toBe(404);
    },
    TEST_TIMEOUT_MS
  );
});

describe('function-valued config', () => {
  // Every function-valued option at once; each leaves a mark a response can show.
  const CONFIG = `const cached = new Map<string, unknown>();
let cacheMisses = 0;
export default {
  auth: async (ctx: any) => {
    if (ctx.request.headers.get('authorization') !== 'Bearer letmein') throw new Error('Unauthorized');
    return { id: 'user-1' };
  },
  cache: async (key: string, factory: () => Promise<unknown>) => {
    if (!cached.has(key)) {
      cacheMisses += 1;
      cached.set(key, await factory());
    }
    return cached.get(key);
  },
  before: [
    (ctx: any) => {
      ctx.state.before = 'ran';
    },
  ],
  after: [
    (response: Response) => {
      response.headers.set('x-cache-misses', String(cacheMisses));
      response.headers.set('x-after', 'ran');
      return response;
    },
  ],
  cors: { origin: (origin: string) => origin.endsWith('.allowed.example'), credentials: true },
};
`;
  const ROUTES = `import { route } from 'vector-framework';
let calls = 0;
export const me = route({ method: 'GET', path: '/me', auth: true, expose: true }, (ctx) => ({
  user: ctx.authUser?.id,
  before: ctx.state.before,
}));
export const counted = route({ method: 'GET', path: '/counted', cache: 60, expose: true }, () => ({ calls: ++calls }));
`;

  // @behaviour CFG-LOAD-004
  test.each(COMMANDS)(
    '%s applies auth, cache, before, after and a function cors.origin from the config',
    async (command) => {
      await using app = await startCli(command, { files: { 'vector.config.ts': CONFIG, 'routes/api.ts': ROUTES } });

      // auth + before + after
      expect((await fetch(`${app.url}/me`)).status).toBe(401);
      const me = await fetch(`${app.url}/me`, { headers: { authorization: 'Bearer letmein' } });
      expect(me.status).toBe(200);
      expect(await me.json()).toEqual({ user: 'user-1', before: 'ran' });
      expect(me.headers.get('x-after')).toBe('ran');

      // cache: the second request is answered by the config's cache handler, not the route.
      const first = await fetch(`${app.url}/counted`);
      const second = await fetch(`${app.url}/counted`);
      expect(await first.json()).toEqual({ calls: 1 });
      expect(await second.json()).toEqual({ calls: 1 });
      expect(second.headers.get('x-cache-misses')).toBe('1');

      // function cors.origin
      const allowed = await fetch(`${app.url}/counted`, { headers: { origin: 'https://a.allowed.example' } });
      const denied = await fetch(`${app.url}/counted`, { headers: { origin: 'https://evil.example' } });
      expect(allowed.headers.get('access-control-allow-origin')).toBe('https://a.allowed.example');
      expect(denied.headers.get('access-control-allow-origin')).toBeNull();
    },
    TEST_TIMEOUT_MS
  );
});

describe('the checkpoint opt-in at startup', () => {
  /** The opt-in error names the config flag. */
  const OPT_IN_ERROR = /experimental: \{ checkpoints: true \}/;
  const checkpointConfig = (block: string) => `export default { checkpoint: ${block} };\n`;

  async function startupFailure(attempt: Promise<CliApp>): Promise<string> {
    let app: CliApp;
    try {
      app = await attempt;
    } catch (error) {
      return (error as Error).message;
    }
    await app.stop();
    throw new Error(`expected startup to fail, but the CLI is listening on ${app.url}:\n${app.output}`);
  }

  for (const [name, command, args] of [
    ['start', 'start', []],
    ['dev --no-watch', 'dev', ['--no-watch']],
  ] as const) {
    // @behaviour CKPT-OPTIN-005
    test.each(['{}', '{ enabled: true }', "{ storageDir: './.vector/checkpoints' }"])(
      `${name} with checkpoint: %s and no opt-in prints the opt-in error and exits 1`,
      async (block) => {
        const report = await startupFailure(
          startCli(command, { files: { ...HELLO, 'vector.config.ts': checkpointConfig(block) }, args: [...args] })
        );

        expect(report).toMatch(/exited \(1\)/);
        expect(report).toMatch(OPT_IN_ERROR);
        expect(report).not.toContain('Listening on');
      },
      TEST_TIMEOUT_MS
    );

    // Control: a disabled checkpoint block needs no opt-in.
    test(
      `${name} with checkpoint: { enabled: false } starts without the opt-in`,
      async () => {
        await using app = await startCli(command, {
          files: { ...HELLO, 'vector.config.ts': checkpointConfig('{ enabled: false }') },
          args: [...args],
        });

        expect((await fetch(`${app.url}/hello`)).status).toBe(200);
      },
      TEST_TIMEOUT_MS
    );
  }

  // @behaviour CKPT-OPTIN-006
  test(
    'dev (watching) prints the opt-in error, serves nothing, and starts once a file change fixes the config',
    async () => {
      await using app = await startCli('dev', {
        files: { ...HELLO, 'vector.config.ts': checkpointConfig('{ enabled: true }') },
        waitForReady: false,
      });
      const ready = app.nextReady();
      ready.catch(() => {}); // awaited below; a failed assertion first would leave it unobserved

      await app.waitFor(OPT_IN_ERROR);
      expect(app.output).not.toContain('Listening on');

      await writeFile(join(app.dir, 'vector.config.ts'), checkpointConfig('{ enabled: false }'));
      const url = await ready;
      expect((await fetch(`${url}/hello`)).status).toBe(200);
    },
    TEST_TIMEOUT_MS
  );
});
