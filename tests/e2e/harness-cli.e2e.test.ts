// Tests for the shared CLI runner (tests/harness/cli.ts). It drives the BUILT CLI, so this lives
// in the e2e suite, which runs after `bun run build`.
import { describe, expect, test } from 'bun:test';
import { existsSync } from 'node:fs';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { startCli } from '../harness/cli';

const helloRoute = `import { route } from 'vector-framework';
export const hello = route({ method: 'GET', path: '/hello', expose: true }, () => ({ hello: 'cli' }));
`;

describe('startCli', () => {
  test('start: resolves once the CLI announces readiness, on an ephemeral port in a temp project', async () => {
    const app = await startCli('start', { files: { 'routes/hello.ts': helloRoute } });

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

  test('dev: waitForOutput sees the next readiness line after a reload, and url follows it', async () => {
    await using app = await startCli('dev', {
      files: { 'routes/version.ts': 'export default async () => Response.json({ version: 1 });\n' },
    });
    expect(await (await fetch(`${app.url}/version`)).json()).toEqual({ version: 1 });

    await writeFile(
      join(app.dir, 'routes', 'version.ts'),
      'export default async () => Response.json({ version: 2 });\n'
    );
    await app.waitForOutput(/(Listening on[\s\S]*){2}/);

    expect(await (await fetch(`${app.url}/version`)).json()).toEqual({ version: 2 });
  }, 60_000);
});
