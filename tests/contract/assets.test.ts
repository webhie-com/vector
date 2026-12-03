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
const serverBase = 'http://127.0.0.1:' + app.config.port;
const docsHtml = await (await fetch(serverBase + '/docs')).text();
const jsUrl = /"(\\/\\_vector\\/openapi\\/[0-9a-f]+\\/docs\\.js)"/.exec(docsHtml)[1];
const cssUrl = /"(\\/\\_vector\\/openapi\\/[0-9a-f]+\\/docs\\.css)"/.exec(docsHtml)[1];
const base = jsUrl.replace(/\\/docs\\.js$/, '');
const docsJs = await fetch(serverBase + jsUrl);
const docsJsBody = await docsJs.text();
const docsCss = await fetch(serverBase + cssUrl);
const docsCssBody = await docsCss.text();
const logo = await fetch(serverBase + base + '/logo_white.svg');
const logoBody = await logo.text();
const favicon = await fetch(serverBase + base + '/favicon/favicon-32x32.png');
console.log(JSON.stringify({
  hasHashedUrls: jsUrl !== cssUrl && /\\/\\_vector\\/openapi\\/[0-9a-f]+\\//.test(jsUrl),
  docsJsStatus: docsJs.status,
  docsJsSize: docsJsBody.length,
  docsCssStatus: docsCss.status,
  docsCssSize: docsCssBody.length,
  jsCacheControl: docsJs.headers.get('cache-control'),
  csp: docsJs.headers.get('content-security-policy'),
  logoStatus: logo.status,
  logoSize: logoBody.length,
  faviconStatus: favicon.status,
}));
await app.stop();
`;

async function runServerScript(mode: 'import' | 'require'): Promise<Record<string, unknown>> {
  const scriptPath = join(consumer.root, `assets-${mode}.mjs`);
  await Bun.write(scriptPath, SERVER_SCRIPT(mode));
  const result = Bun.spawnSync(['bun', scriptPath], { cwd: consumer.root, timeout: 60_000 });
  const stderr = result.stderr.toString();
  expect(result.exitCode, `server script (${mode}) failed\nstderr: ${stderr}`).toBe(0);
  expect(stderr).not.toContain('Missing docs runtime asset');
  return JSON.parse(result.stdout.toString().trim());
}

function expectAssetStats(stats: Record<string, unknown>): void {
  expect(stats.hasHashedUrls).toBe(true);
  expect(stats.docsJsStatus).toBe(200);
  expect(stats.docsJsSize).toBeGreaterThan(10_000);
  expect(stats.docsJsSize).toBeLessThan(400_000);
  expect(stats.docsCssStatus).toBe(200);
  expect(stats.docsCssSize).toBeGreaterThan(1_000);
  expect(stats.jsCacheControl).toBe('public, max-age=31536000, immutable');
  expect(String(stats.csp)).toContain("script-src 'self'");
  expect(stats.logoStatus).toBe(200);
  expect(stats.logoSize).toBeGreaterThan(0);
  expect(stats.faviconStatus).toBe(200);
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

  it('ESM entry serves content-hashed docs assets from dist', async () => {
    expectAssetStats(await runServerScript('import'));
  }, 60_000);

  it('CJS entry serves content-hashed docs assets from dist', async () => {
    expectAssetStats(await runServerScript('require'));
  }, 60_000);

  it('bundles contain no decompress-worker reference (in-thread decision)', () => {
    const grep = Bun.spawnSync(['grep', '-r', 'decompress-worker', join(consumer.packageDir, 'dist')], {
      timeout: 60_000,
    });
    expect(grep.stdout.toString()).toBe('');
    expect(grep.exitCode).toBe(1);
  });
});
