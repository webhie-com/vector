import { afterAll, beforeAll, describe, expect, it } from 'bun:test';
import { join } from 'node:path';
import { getConsumer, PACKAGE_ROOT, type PackedConsumer, releaseConsumer } from './setup';

let consumer: PackedConsumer;

beforeAll(async () => {
  consumer = await getConsumer();
}, 60_000);

afterAll(releaseConsumer, 60_000);

const SERVER_SCRIPT = (mode: 'import' | 'require') => `
${mode === 'import' ? "import { startVector } from 'vector-framework';" : "const { startVector } = require('vector-framework');"}
const app = await startVector({
  autoDiscover: false,
  config: { hostname: '127.0.0.1', port: 0, openapi: { enabled: true, docs: { enabled: true } } },
});
const base = 'http://127.0.0.1:' + app.config.port;
const tailwind = await fetch(base + '/_vector/openapi/tailwindcdn.js');
const tailwindBody = await tailwind.text();
const logo = await fetch(base + '/_vector/openapi/logo_white.svg');
const logoBody = await logo.text();
const favicon = await fetch(base + '/_vector/openapi/favicon/favicon-32x32.png');
console.log(JSON.stringify({
  tailwindStatus: tailwind.status,
  tailwindSize: tailwindBody.length,
  logoStatus: logo.status,
  logoSize: logoBody.length,
  faviconStatus: favicon.status,
}));
await app.stop();
`;

async function runServerScript(mode: 'import' | 'require'): Promise<Record<string, number>> {
  const scriptPath = join(consumer.root, `assets-${mode}.mjs`);
  await Bun.write(scriptPath, SERVER_SCRIPT(mode));
  const result = Bun.spawnSync(['bun', scriptPath], { cwd: consumer.root, timeout: 60_000 });
  const stderr = result.stderr.toString();
  expect(result.exitCode, `server script (${mode}) failed\nstderr: ${stderr}`).toBe(0);
  expect(stderr).not.toContain('Missing docs runtime asset');
  return JSON.parse(result.stdout.toString().trim());
}

describe('packed dist assets', () => {
  it('extracted dist contains no absolute repo build path (A3/CJS regression lock)', () => {
    const grep = Bun.spawnSync(['grep', '-rF', PACKAGE_ROOT, join(consumer.packageDir, 'dist')], {
      timeout: 60_000,
    });
    // grep exits 1 when no line matches.
    expect(grep.stdout.toString()).toBe('');
    expect(grep.exitCode).toBe(1);
  });

  it('ESM entry serves OpenAPI docs runtime assets from dist', async () => {
    const stats = await runServerScript('import');
    expect(stats.tailwindStatus).toBe(200);
    expect(stats.tailwindSize).toBeGreaterThan(400_000);
    expect(stats.logoStatus).toBe(200);
    expect(stats.logoSize).toBeGreaterThan(0);
    expect(stats.faviconStatus).toBe(200);
  }, 60_000);

  it('CJS entry serves OpenAPI docs runtime assets from dist', async () => {
    const stats = await runServerScript('require');
    expect(stats.tailwindStatus).toBe(200);
    expect(stats.tailwindSize).toBeGreaterThan(400_000);
    expect(stats.logoStatus).toBe(200);
    expect(stats.logoSize).toBeGreaterThan(0);
    expect(stats.faviconStatus).toBe(200);
  }, 60_000);

  it('bundles contain no decompress-worker reference (in-thread decision)', () => {
    const grep = Bun.spawnSync(['grep', '-r', 'decompress-worker', join(consumer.packageDir, 'dist')], {
      timeout: 60_000,
    });
    expect(grep.stdout.toString()).toBe('');
    expect(grep.exitCode).toBe(1);
  });
});
