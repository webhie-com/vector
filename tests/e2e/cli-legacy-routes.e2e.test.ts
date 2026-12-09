// VEC-139: `vector dev` and `vector start` serve the deprecated legacy tuples a route file exports, in
// the same priority order as any other route, with one deprecation warning per app start. Written from
// CHANGELOG.md (legacy tuples) and docs/performance.md (priority order), against the BUILT CLI run as a
// real process (tests/harness/cli.ts).
import { describe, expect, test } from 'bun:test';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { startCli } from '../harness';

const TEST_TIMEOUT_MS = 90_000;
// The `bun test` preload silences Vector's log lines, and these tests read them.
const ENV = { VECTOR_LOG_LEVEL: 'info' };

// Each tuple overlaps a route() in modern.ts: the static path wins either way.
const FILES = {
  'routes/tuples.ts': `export const special = ['GET', /^\\/items\\/special$/, [() => new Response('legacy special')], '/items/special'];
export const thing = ['GET', /^\\/things\\/([^/]+)$/, [() => new Response('legacy thing')], '/things/:id'];
`,
  'routes/modern.ts': `import { route } from 'vector-framework';
export const item = route({ method: 'GET', path: '/items/:id' }, (ctx) => ({ item: ctx.params.id }));
export const fixed = route({ method: 'GET', path: '/things/fixed' }, () => ({ thing: 'fixed' }));
`,
};

async function servesInPriorityOrder(url: string): Promise<void> {
  const body = async (path: string) => {
    const res = await fetch(`${url}${path}`);
    return { path, status: res.status, body: await res.text() };
  };
  const expected = (path: string, text: string) => ({ path, status: 200, body: text });
  expect(await body('/items/special')).toEqual(expected('/items/special', 'legacy special'));
  expect(await body('/items/7')).toEqual(expected('/items/7', JSON.stringify({ item: '7' })));
  expect(await body('/things/fixed')).toEqual(expected('/things/fixed', JSON.stringify({ thing: 'fixed' })));
  expect(await body('/things/other')).toEqual(expected('/things/other', 'legacy thing'));
}

/** Output lines about legacy tuples. Counted after the CLI stopped, once everything it printed was read. */
const legacyWarnings = (output: string) => output.split('\n').filter((line) => /legacy/i.test(line));
/** The warning names the first tuple registered. */
const WARNING = expect.stringMatching(/\(first: GET \/(items\/special|things\/:id)\)/);

describe('legacy tuple exports under dev and start', () => {
  // @behaviour DISC-006
  test.each(['start', 'dev'] as const)(
    'vector %s serves them in priority order and warns once (VEC-139)',
    async (command) => {
      await using app = await startCli(command, { files: FILES, env: ENV });
      await servesInPriorityOrder(app.url);

      await app.stop();
      expect(legacyWarnings(app.output)).toEqual([WARNING]);
    },
    TEST_TIMEOUT_MS
  );

  // A reload starts a new app in a fresh process, which warns again: once per app start.
  // @behaviour DISC-006
  test(
    'vector dev warns once more for each reload (VEC-139)',
    async () => {
      await using app = await startCli('dev', { files: FILES, env: ENV });
      const reloaded = app.nextReady();
      await writeFile(
        join(app.dir, 'routes', 'extra.ts'),
        `import { route } from 'vector-framework';
export const extra = route({ method: 'GET', path: '/extra' }, () => ({ extra: true }));
`
      );
      const url = await reloaded;
      expect(await (await fetch(`${url}/extra`)).json()).toEqual({ extra: true });
      await servesInPriorityOrder(url);

      await app.stop();
      expect(legacyWarnings(app.output)).toEqual([WARNING, WARNING]);
    },
    TEST_TIMEOUT_MS
  );
});
