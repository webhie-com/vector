// VEC-119: file watching. `vector dev` watches by default and reloads on code changes, running the
// `startup` hook again on each restart; `vector dev --no-watch` and `vector start` (even with `-w`)
// never reload. Written from docs/cli-and-discovery.md (Command Behavior, Flags),
// docs/configuration.md (Runtime Note) and CHANGELOG.md, against the BUILT CLI run as a real process
// (tests/harness/cli.ts).
//
// Reloads are followed through the readiness line each restarted server prints (`nextReady()`).
// "Does not reload" is shown against a control: a watching `vector dev` serving the same routes
// directory reloads, twice, while the process under test keeps its first answer.
import { describe, expect, test } from 'bun:test';
import { readFileSync, realpathSync } from 'node:fs';
import { rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { startCli } from '../harness';
import { makeTempDir } from '../helpers/tmp';

const TEST_TIMEOUT_MS = 180_000;
const RELOADS = 20;
const RSS_GROWTH_BUDGET_KB = 30 * 1024;

const versionRoute = (version: string) =>
  `export default async () => Response.json({ version: ${JSON.stringify(version)} });\n`;

async function version(url: string): Promise<unknown> {
  const res = await fetch(`${url}/version`);
  expect(res.status).toBe(200);
  return ((await res.json()) as { version: unknown }).version;
}

const count = (output: string, line: string) => output.split('\n').filter((text) => text.trim() === line).length;

function readRssKb(pid: number): number {
  const match = /^VmRSS:\s+(\d+)\s+kB$/m.exec(readFileSync(`/proc/${pid}/status`, 'utf8'));
  if (!match?.[1]) {
    throw new Error(`VmRSS not found for pid ${pid}`);
  }
  return Number.parseInt(match[1], 10);
}

describe('vector dev watches by default', () => {
  // The route imports lib/dep.ts, so editing dep.ts is a change the route file itself never sees.
  const FILES = {
    'vector.config.ts': `export default {
  startup: () => console.log('[test] startup'),
  shutdown: () => console.log('[test] shutdown'),
};
`,
    'lib/dep.ts': `export const VERSION = 'v1';\n`,
    'routes/version.ts': `import { VERSION } from '../lib/dep.ts';
console.log('[test] route module evaluated');
export default async () => Response.json({ version: VERSION });
`,
  };

  // @behaviour CLI-013 CLI-018 LIFE-004
  test(
    'reloads on edits to an imported module, running startup once per restart and shutdown once per replaced server',
    async () => {
      await using app = await startCli('dev', { files: FILES });
      expect(await version(app.url)).toBe('v1');
      expect(count(app.output, '[test] startup')).toBe(1);
      expect(count(app.output, '[test] route module evaluated')).toBe(1);
      const rssBefore = process.platform === 'linux' ? readRssKb(app.pid) : 0;

      for (let reload = 1; reload <= RELOADS; reload += 1) {
        const next = `v${reload + 1}`;
        const reloaded = app.nextReady();
        await writeFile(join(app.dir, 'lib', 'dep.ts'), `export const VERSION = '${next}';\n`);
        expect(await version(await reloaded)).toBe(next);
        // Each restarted server ran `startup` before it listened, and evaluated the routes afresh.
        expect(count(app.output, '[test] startup')).toBe(reload + 1);
        expect(count(app.output, '[test] route module evaluated')).toBe(reload + 1);
      }

      // The watcher process stays flat across reloads: each server runs in a fresh process.
      if (process.platform === 'linux') {
        expect(readRssKb(app.pid) - rssBefore).toBeLessThan(RSS_GROWTH_BUDGET_KB);
      }

      process.kill(-app.pid, 'SIGINT');
      expect(await app.exited).toBe(130);
      // Every server that started was shut down: the replaced ones and the last one.
      expect(count(app.output, '[test] shutdown')).toBe(RELOADS + 1);
    },
    TEST_TIMEOUT_MS
  );
});

describe('dev --no-watch and start never reload', () => {
  // @behaviour CLI-014 CLI-022
  test(
    'while a watching dev on the same routes reloads twice, dev --no-watch, start -w and start --watch keep serving the first version',
    async () => {
      const routesDir = realpathSync(await makeTempDir('vec-watch-routes-'));
      try {
        await writeFile(join(routesDir, 'version.ts'), versionRoute('v1'));
        const args = ['--routes', routesDir];
        await using control = await startCli('dev', { args });
        await using noWatch = await startCli('dev', { args: [...args, '--no-watch'] });
        await using startShort = await startCli('start', { args: [...args, '-w'] });
        await using startLong = await startCli('start', { args: [...args, '--watch'] });
        const subjects = [noWatch, startShort, startLong];
        for (const app of [control, ...subjects]) {
          expect(await version(app.url)).toBe('v1');
        }

        for (const next of ['v2', 'v3']) {
          const reloaded = control.nextReady();
          await writeFile(join(routesDir, 'version.ts'), versionRoute(next));
          expect(await version(await reloaded)).toBe(next);
          for (const app of subjects) {
            expect(await version(app.url)).toBe('v1');
          }
        }
        // None of them restarted: each printed exactly one readiness line.
        for (const app of subjects) {
          expect(app.output.match(/Listening on /g)).toHaveLength(1);
        }
      } finally {
        await rm(routesDir, { recursive: true, force: true });
      }
    },
    TEST_TIMEOUT_MS
  );
});
