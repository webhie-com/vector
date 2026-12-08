// Run with `bun test` by tests/harness/app.test.ts, so the tests/setup.ts preload applies. The first
// test times out while its app is running, so its own cleanup never runs. The second test (which
// relies on running after the first, the point of this fixture) checks that the preload's safety
// net stopped the app and released console capture and VECTOR_LOG_LEVEL anyway.
import { beforeEach, describe, expect, test } from 'bun:test';
import { existsSync } from 'node:fs';
import { route } from '../../../src/index';
import { startApp, type TestApp } from '../../harness';

const levelBefore = process.env.VECTOR_LOG_LEVEL;
let abandoned: TestApp | undefined;

describe('an app started for a test that times out', () => {
  // Started in beforeEach so the app's start-up time does not count against the test's short timeout.
  beforeEach(async () => {
    abandoned = await startApp({
      routes: [route({ method: 'GET', path: '/alive', expose: true }, () => 'alive')],
    });
  });

  test('times out while its app is running', async () => {
    await new Promise(() => {});
  }, 200);
});

test('the safety net stopped that app and released the console and log level', async () => {
  const app = abandoned as TestApp;
  expect(app).toBeDefined();

  await expect(fetch(`${app.url}/alive`)).rejects.toThrow();
  expect(existsSync(app.dir)).toBe(false);
  expect(process.env.VECTOR_LOG_LEVEL).toBe(levelBefore);
  console.warn('harness-console-passes-through');
  expect(app.logs.some((entry) => entry.text.includes('harness-console-passes-through'))).toBe(false);
});
