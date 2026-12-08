// Regression tests for VEC-104 that need the built `vector` CLI (run after `bun run build`).
// - GAP-4: middleware in vector.config.ts under `vector start` could not get the client IP; it now
//   reads `ctx.clientIp` (docs/routing.md, "Request Fields").
// - CLI-7: `vector dev` computed its watch roots once, from the config's literal `routesDir` only, so a
//   computed `routesDir` outside the project was never watched, and one that changed on a restart was
//   not picked up. It now watches the routes directory the server actually runs with, recomputed after
//   every restart (docs/cli-and-discovery.md).
import { describe, expect, test } from 'bun:test';
import { realpathSync } from 'node:fs';
import { mkdir, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { type CliApp, startCli } from '../harness';
import { makeTempDir } from '../helpers/tmp';

const DEADLINE_MS = 45_000;

/** Waits until the CLI has printed `text` (no fixed sleep: polls its output). */
async function waitForOutput(app: CliApp, text: string): Promise<void> {
  const started = Date.now();
  while (!app.output.includes(text)) {
    if (Date.now() - started > DEADLINE_MS) {
      throw new Error(`the CLI never printed ${JSON.stringify(text)}; output:\n${app.output}`);
    }
    await Bun.sleep(25);
  }
}

const versionRoute = (version: string) =>
  `export default async () => Response.json({ version: ${JSON.stringify(version)} });\n`;

async function getVersion(url: string): Promise<unknown> {
  return ((await (await fetch(`${url}/version`)).json()) as { version: unknown }).version;
}

describe('VEC-104: vector start exposes the client IP to config middleware', () => {
  // @behaviour CTX-019
  test('a before middleware in vector.config.ts reads ctx.clientIp', async () => {
    await using app = await startCli('start', {
      files: {
        'vector.config.ts': `export default {
  before: [(ctx) => { ctx.state.ip = ctx.clientIp; }],
  after: [(response, ctx) => { response.headers.set('x-client-ip', String(ctx.state.ip)); return response; }],
};
`,
        'routes/hello.ts': 'export default async () => Response.json({ ok: true });\n',
      },
    });

    const res = await fetch(`${app.url}/hello`);
    expect(res.status).toBe(200);
    expect(res.headers.get('x-client-ip')).toBe('127.0.0.1');
  }, 60_000);
});

describe('VEC-104: vector dev watches the routes directory the server runs with', () => {
  // @behaviour CLI-031 CLI-018
  test('a computed routesDir outside the project is watched, and recomputed after a restart', async () => {
    // Two routes directories outside the project; the config reads which one to use from a JSON file.
    const outside = realpathSync(await makeTempDir('vec-104-routes-'));
    const dirA = join(outside, 'a');
    const dirB = join(outside, 'b');
    await mkdir(dirA);
    await mkdir(dirB);
    await writeFile(join(dirA, 'version.ts'), versionRoute('a1'));
    await writeFile(join(dirB, 'version.ts'), versionRoute('b1'));

    try {
      await using app = await startCli('dev', {
        files: {
          'routes-dir.json': JSON.stringify({ dir: dirA }),
          'vector.config.ts': `import { readFileSync } from 'node:fs';
const { dir } = JSON.parse(readFileSync('routes-dir.json', 'utf8'));
export default { routesDir: dir };
`,
        },
        env: { VECTOR_LOG_LEVEL: 'debug' },
      });
      expect(await getVersion(app.url)).toBe('a1');

      // Original repro: the computed routesDir is outside the project, so it used to go unwatched.
      await waitForOutput(app, `Watching ${dirA}`);
      let reloaded = app.nextReady();
      await writeFile(join(dirA, 'version.ts'), versionRoute('a2'));
      expect(await getVersion(await reloaded)).toBe('a2');

      // The config now points at B; the restart it triggers must move the watcher there.
      reloaded = app.nextReady();
      await writeFile(join(app.dir, 'routes-dir.json'), JSON.stringify({ dir: dirB }));
      expect(await getVersion(await reloaded)).toBe('b1');

      await waitForOutput(app, `Watching ${dirB}`);
      reloaded = app.nextReady();
      await writeFile(join(dirB, 'version.ts'), versionRoute('b2'));
      expect(await getVersion(await reloaded)).toBe('b2');
    } finally {
      await rm(outside, { recursive: true, force: true });
    }
  }, 180_000);
});
