// Tests for the shared CLI runner (tests/harness/cli.ts). It drives the BUILT CLI, so this lives
// in the e2e suite, which runs after `bun run build`.
import { describe, expect, test } from 'bun:test';
import { existsSync } from 'node:fs';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { startCli } from '../harness';

const REPO_ROOT = join(import.meta.dir, '..', '..');

const helloRoute = `import { route } from 'vector-framework';
export const hello = route({ method: 'GET', path: '/hello', expose: true }, () => ({ hello: 'cli' }));
`;

describe('startCli', () => {
  test('start: resolves once the CLI announces readiness, on an ephemeral port in a temp project', async () => {
    await using app = await startCli('start', { files: { 'routes/hello.ts': helloRoute } });

    expect(app.url).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);
    expect(new URL(app.url).port).not.toBe('0');
    const res = await fetch(`${app.url}/hello`);
    expect(await res.json()).toEqual({ hello: 'cli' });

    // SIGTERM → graceful shutdown → 128 + 15.
    expect(await app.stop()).toBe(143);
    expect(existsSync(app.dir)).toBe(false);
    await expect(fetch(`${app.url}/hello`)).rejects.toThrow();
    expect(await app.stop()).toBe(143);
  }, 60_000);

  test('rejects as soon as the CLI exits without becoming ready, with its output', async () => {
    const started = Date.now();
    const attempt = startCli('start', { files: { 'routes/broken.ts': "throw new Error('route exploded');\n" } });

    await expect(attempt).rejects.toThrow(/exited \(1\)[\s\S]*route exploded/);
    // Fails on the exit, not by running out the 45 s readiness budget.
    expect(Date.now() - started).toBeLessThan(30_000);
  }, 60_000);

  test('passes args and env to the CLI; waitForReady: false resolves before readiness; output has what it printed', async () => {
    await using app = await startCli('start', {
      files: { 'api/hello.ts': `${helloRoute}console.log(\`marker=\${process.env.HARNESS_MARKER}\`);\n` },
      args: ['--routes', './api'],
      env: { HARNESS_MARKER: 'from-env' },
      waitForReady: false,
    });
    expect(app.url).toBe('');

    const url = await app.nextReady();

    expect(app.url).toBe(url);
    expect(app.output).toContain('marker=from-env');
    expect(app.output).toContain(`Listening on ${url}`);
    expect(await (await fetch(`${url}/hello`)).json()).toEqual({ hello: 'cli' });
  }, 60_000);

  test('pid, waitFor() and exited follow a CLI that is signalled directly', async () => {
    await using app = await startCli('start', {
      files: { 'routes/hello.ts': `${helloRoute}console.log('marker-line');\n` },
    });

    // waitFor() matches anything printed so far, by substring or by pattern.
    expect(await app.waitFor('marker-line')).toBe('marker-line');
    expect(await app.waitFor(/marker-\w+/)).toBe('marker-line');
    const neverPrinted = app.waitFor('never printed');

    process.kill(app.pid, 'SIGTERM');

    expect(await app.exited).toBe(143);
    await expect(neverPrinted).rejects.toThrow(/exited \(143\) before output matching never printed/);
  }, 60_000);

  test('dev: nextReady() resolves with the URL the reloaded server listens on', async () => {
    await using app = await startCli('dev', {
      files: { 'routes/version.ts': 'export default async () => Response.json({ version: 1 });\n' },
    });
    expect(await (await fetch(`${app.url}/version`)).json()).toEqual({ version: 1 });

    const reloaded = app.nextReady();
    await writeFile(
      join(app.dir, 'routes', 'version.ts'),
      'export default async () => Response.json({ version: 2 });\n'
    );
    const url = await reloaded;

    expect(app.url).toBe(url);
    expect(await (await fetch(`${url}/version`)).json()).toEqual({ version: 2 });
  }, 60_000);

  test('a test that times out still has its vector dev processes stopped by the safety net', async () => {
    const proc = Bun.spawn([process.execPath, 'test', './tests/fixtures/harness/cli-timeout.fixture.ts'], {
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

    expect(output).toContain('(fail) a CLI started for a test that times out > times out while vector dev is running');
    expect(output).toContain('timed out after 200ms');
    expect(output).toContain(' 1 pass');
    expect(output).toContain(' 1 fail');
    expect(code).toBe(1);
  }, 120_000);
});
