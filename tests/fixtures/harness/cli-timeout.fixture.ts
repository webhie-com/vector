// Run with `bun test` by tests/e2e/harness-cli.e2e.test.ts, so the tests/setup.ts preload applies.
// The first test times out while `vector dev` (supervisor and child) is running, so its own cleanup
// never runs. The second test (which relies on running after the first, the point of this fixture)
// checks that the preload's safety net stopped both processes anyway.
import { beforeEach, describe, expect, test } from 'bun:test';
import { existsSync } from 'node:fs';
import { type CliApp, startCli } from '../../harness';

let abandoned: CliApp | undefined;

describe('a CLI started for a test that times out', () => {
  // Started in beforeEach so the CLI's boot time does not count against the test's short timeout.
  beforeEach(async () => {
    abandoned = await startCli('dev', {
      files: { 'routes/alive.ts': "export default async () => new Response('alive');\n" },
    });
  }, 60_000);

  test('times out while vector dev is running', async () => {
    await new Promise(() => {});
  }, 200);
});

test('the safety net stopped vector dev and removed its project', async () => {
  const cli = abandoned as CliApp;
  expect(cli).toBeDefined();

  // The dev child serves the routes, so a refused connection shows the child is gone too.
  await expect(fetch(`${cli.url}/alive`)).rejects.toThrow();
  expect(existsSync(cli.dir)).toBe(false);
});
