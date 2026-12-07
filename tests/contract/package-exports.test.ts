import { afterAll, beforeAll, describe, expect, it } from 'bun:test';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { getConsumer, type PackedConsumer, releaseConsumer } from './setup';

interface ExportConditions {
  [condition: string]: string | ExportConditions;
}

function flattenConditions(conditions: ExportConditions): Array<[string, string]> {
  const flattened: Array<[string, string]> = [];
  for (const [condition, value] of Object.entries(conditions)) {
    if (typeof value === 'string') {
      flattened.push([condition, value]);
    } else {
      flattened.push(...flattenConditions(value));
    }
  }
  return flattened;
}

const NAMED_EXPORTS = [
  'route',
  'depRoute',
  'ROUTE_GROUP_KIND',
  'routeGroup',
  'isRouteGroup',
  'createResponse',
  'APIError',
  'startVector',
  'UncacheableResult',
];

let consumer: PackedConsumer;
let tarballEntries: string[];

beforeAll(async () => {
  consumer = await getConsumer();
  const list = Bun.spawnSync(['tar', '-tzf', consumer.tarball], { timeout: 60_000 });
  expect(list.exitCode).toBe(0);
  tarballEntries = list.stdout
    .toString()
    .split('\n')
    .filter((entry) => entry.length > 0);
}, 60_000);

afterAll(releaseConsumer, 60_000);

describe('packed package exports', () => {
  it('every exports target exists in the tarball', async () => {
    const pkg = await Bun.file(join(consumer.packageDir, 'package.json')).json();
    const missing: string[] = [];

    for (const [entrypoint, conditions] of Object.entries(pkg.exports as ExportConditions)) {
      if (typeof conditions === 'string') {
        if (!existsSync(join(consumer.packageDir, conditions))) {
          missing.push(`${entrypoint} → ${conditions}`);
        }
        continue;
      }
      for (const [condition, filePath] of flattenConditions(conditions)) {
        if (!existsSync(join(consumer.packageDir, filePath))) {
          missing.push(`${entrypoint} [${condition}] → ${filePath}`);
        }
      }
    }

    expect(missing).toEqual([]);
  });

  it('ESM import exposes the named public API', () => {
    const names = NAMED_EXPORTS.join(',');
    const script = `import * as m from 'vector-framework';
const missing = ${JSON.stringify(names)}.split(',').filter((name) => !(name in m));
if (missing.length) { console.error('missing: ' + missing.join(',')); process.exit(1); }
console.log('OK');`;

    const result = Bun.spawnSync(['bun', '-e', script], { cwd: consumer.root, timeout: 60_000 });
    expect(result.stderr.toString()).toBe('');
    expect(result.stdout.toString().trim()).toBe('OK');
    expect(result.exitCode).toBe(0);
  });

  it('ESM import exposes vector-framework/errors', () => {
    const script = `import * as e from 'vector-framework/errors';
for (const name of ['VectorError', 'isVectorError']) {
  if (!(name in e)) { console.error('missing: ' + name); process.exit(1); }
}
console.log('OK');`;

    const result = Bun.spawnSync(['bun', '-e', script], { cwd: consumer.root, timeout: 60_000 });
    expect(result.stderr.toString()).toBe('');
    expect(result.stdout.toString().trim()).toBe('OK');
    expect(result.exitCode).toBe(0);
  });

  it('CJS require exposes the same named public API', () => {
    const script = `const m = require('vector-framework');
const missing = ${JSON.stringify(NAMED_EXPORTS.join(','))}.split(',').filter((name) => !(name in m));
if (missing.length) { console.error('missing: ' + missing.join(',')); process.exit(1); }
console.log('OK');`;

    const result = Bun.spawnSync(['bun', '-e', script], { cwd: consumer.root, timeout: 60_000 });
    expect(result.stderr.toString()).toBe('');
    expect(result.stdout.toString().trim()).toBe('OK');
    expect(result.exitCode).toBe(0);
  });

  it('CJS require exposes vector-framework/errors', () => {
    const script = `const e = require('vector-framework/errors');
for (const name of ['VectorError', 'isVectorError']) {
  if (!(name in e)) { console.error('missing: ' + name); process.exit(1); }
}
console.log('OK');`;

    const result = Bun.spawnSync(['bun', '-e', script], { cwd: consumer.root, timeout: 60_000 });
    expect(result.stderr.toString()).toBe('');
    expect(result.stdout.toString().trim()).toBe('OK');
    expect(result.exitCode).toBe(0);
  });

  it('ESM import exposes vector-framework/static with all public runtime exports', () => {
    const names = NAMED_EXPORTS.join(',');
    const script = `import * as m from 'vector-framework/static';
const missing = ${JSON.stringify(names)}.split(',').filter((name) => !(name in m));
if (missing.length) { console.error('missing: ' + missing.join(',')); process.exit(1); }
console.log('OK');`;

    const result = Bun.spawnSync(['bun', '-e', script], { cwd: consumer.root, timeout: 60_000 });
    expect(result.stderr.toString()).toBe('');
    expect(result.stdout.toString().trim()).toBe('OK');
    expect(result.exitCode).toBe(0);
  });

  it('CJS require exposes vector-framework/static with all public runtime exports', () => {
    const script = `const m = require('vector-framework/static');
const missing = ${JSON.stringify(NAMED_EXPORTS.join(','))}.split(',').filter((name) => !(name in m));
if (missing.length) { console.error('missing: ' + missing.join(',')); process.exit(1); }
console.log('OK');`;

    const result = Bun.spawnSync(['bun', '-e', script], { cwd: consumer.root, timeout: 60_000 });
    expect(result.stderr.toString()).toBe('');
    expect(result.stdout.toString().trim()).toBe('OK');
    expect(result.exitCode).toBe(0);
  });

  it('ESM import and CJS require expose createCheckpointGateway from vector-framework/checkpoint', () => {
    const esmScript = `import { createCheckpointGateway } from 'vector-framework/checkpoint';
if (typeof createCheckpointGateway !== 'function') { process.exit(1); }
const gw = createCheckpointGateway({ storageDir: './.vector/checkpoints' });
if (typeof gw.handle !== 'function' || typeof gw.start !== 'function' || typeof gw.stop !== 'function') { process.exit(1); }
await gw.stop();
console.log('OK');`;
    const esmResult = Bun.spawnSync(['bun', '-e', esmScript], { cwd: consumer.root, timeout: 60_000 });
    expect(esmResult.stderr.toString()).toBe('');
    expect(esmResult.stdout.toString().trim()).toBe('OK');
    expect(esmResult.exitCode).toBe(0);

    const cjsScript = `const { createCheckpointGateway } = require('vector-framework/checkpoint');
if (typeof createCheckpointGateway !== 'function') { process.exit(1); }
const gw = createCheckpointGateway({ storageDir: './.vector/checkpoints' });
if (typeof gw.handle !== 'function' || typeof gw.start !== 'function' || typeof gw.stop !== 'function') { process.exit(1); }
Promise.resolve(gw.stop()).then(() => console.log('OK'));`;
    const cjsResult = Bun.spawnSync(['bun', '-e', cjsScript], { cwd: consumer.root, timeout: 60_000 });
    expect(cjsResult.stderr.toString()).toBe('');
    expect(cjsResult.stdout.toString().trim()).toBe('OK');
    expect(cjsResult.exitCode).toBe(0);
  });

  it('ESM and CJS expose ROUTE_GROUP_KIND, routeGroup, and isRouteGroup from vector-framework/types', () => {
    const esmScript = `import { ROUTE_GROUP_KIND, routeGroup, isRouteGroup } from 'vector-framework/types';
if (ROUTE_GROUP_KIND !== 'vector:route-group' || !isRouteGroup(routeGroup([]))) { process.exit(1); }
console.log('OK');`;
    const esmResult = Bun.spawnSync(['bun', '-e', esmScript], { cwd: consumer.root, timeout: 60_000 });
    expect(esmResult.stderr.toString()).toBe('');
    expect(esmResult.stdout.toString().trim()).toBe('OK');
    expect(esmResult.exitCode).toBe(0);

    const cjsScript = `const { ROUTE_GROUP_KIND, routeGroup, isRouteGroup } = require('vector-framework/types');
if (ROUTE_GROUP_KIND !== 'vector:route-group' || !isRouteGroup(routeGroup([]))) { process.exit(1); }
console.log('OK');`;
    const cjsResult = Bun.spawnSync(['bun', '-e', cjsScript], { cwd: consumer.root, timeout: 60_000 });
    expect(cjsResult.stderr.toString()).toBe('');
    expect(cjsResult.stdout.toString().trim()).toBe('OK');
    expect(cjsResult.exitCode).toBe(0);
  });

  it('dist/static.js contains zero dynamic import(), RouteScanner, ConfigLoader, CheckpointManager, or Worker references and compiles cleanly with --reject-unresolved', async () => {
    const staticBundle = await Bun.file(join(consumer.packageDir, 'dist', 'static.js')).text();
    expect(/\bimport\s*\(/.test(staticBundle)).toBe(false);
    expect(/\bnew\s+Worker\b/.test(staticBundle)).toBe(false);
    expect(/\beval\s*\(/.test(staticBundle)).toBe(false);
    expect(/new\s+Function\b/.test(staticBundle)).toBe(false);
    expect(staticBundle).not.toContain('RouteScanner');
    expect(staticBundle).not.toContain('ConfigLoader');
    expect(staticBundle).not.toContain('CheckpointManager');
    expect(staticBundle).not.toContain('CheckpointBundler');
    expect(staticBundle).not.toContain('CheckpointPackager');
    expect(staticBundle).not.toContain('CheckpointProcessManager');
    expect(staticBundle).not.toContain('CheckpointWorkerDecompressor');
    expect(staticBundle).not.toContain('src/checkpoint/');
    expect(/\bCheckpointGateway\b/.test(staticBundle)).toBe(false);

    const probeEntry = join(consumer.root, 'static-aot-probe.ts');
    const probeOut = join(consumer.root, process.platform === 'win32' ? 'static-aot-probe.exe' : 'static-aot-probe');
    await Bun.write(
      probeEntry,
      `import { route, startVector } from 'vector-framework/static';
export const ping = route({ method: 'GET', path: '/ping' }, () => ({ ok: true }));
if (process.env.NEVER_RUN === '1') {
  await startVector({ config: { port: 0 }, routes: [ping] });
}
`
    );
    const compiled = Bun.spawnSync(
      [process.execPath, 'build', '--compile', '--reject-unresolved', '--outfile', probeOut, probeEntry],
      { cwd: consumer.root, stdout: 'pipe', stderr: 'pipe', timeout: 60_000 }
    );
    expect(compiled.exitCode, compiled.stderr.toString()).toBe(0);
  }, 60_000);

  it('node_modules/.bin/vector exists, is executable, and prints usage on unknown command', () => {
    expect(existsSync(consumer.binPath)).toBe(true);

    const result = Bun.spawnSync([consumer.binPath, 'definitely-not-a-command'], {
      cwd: consumer.root,
      timeout: 60_000,
    });
    const output = `${result.stdout.toString()}${result.stderr.toString()}`;
    expect(output).toContain('Usage: vector');
  });

  it('tarball contains only packaged files (no src/, tests/, .map, or orphaned internal .d.ts)', () => {
    const allowedDts = new Set([
      'dist/index.d.ts',
      'dist/index.d.cts',
      'dist/static.d.ts',
      'dist/static.d.cts',
      'dist/checkpoint/index.d.ts',
      'dist/checkpoint/index.d.cts',
      'dist/errors/index.d.ts',
      'dist/errors/index.d.cts',
      'dist/types/index.d.ts',
      'dist/types/index.d.cts',
      'dist/cache/redis.d.ts',
      'dist/cache/redis.d.cts',
      'dist/graphql/index.d.ts',
      'dist/graphql/index.d.cts',
    ]);
    const violations: string[] = [];
    for (const entry of tarballEntries) {
      const relative = entry.replace(/^package\//, '');
      if (relative === 'src' || relative.startsWith('src/')) {
        violations.push(entry);
      }
      if (relative === 'tests' || relative.startsWith('tests/')) {
        violations.push(entry);
      }
      if (relative.endsWith('.map')) {
        violations.push(entry);
      }
      if ((relative.endsWith('.d.ts') || relative.endsWith('.d.cts')) && !allowedDts.has(relative)) {
        violations.push(entry);
      }
    }

    expect(violations).toEqual([]);
    expect(tarballEntries).toContain('package/dist/index.mjs');
    expect(tarballEntries).toContain('package/dist/static.js');
    expect(tarballEntries).toContain('package/dist/checkpoint/index.js');
    expect(tarballEntries).toContain('package/dist/cli.js');
    expect(tarballEntries).toContain('package/dist/openapi/assets/logo_dark.svg');
    expect(tarballEntries).toContain('package/dist/openapi/assets/logo_white.svg');
    expect(tarballEntries).toContain('package/dist/openapi/assets/favicon/favicon.ico');
    expect(tarballEntries).toContain('package/dist/openapi/assets/favicon/site.webmanifest');
    expect(tarballEntries).toContain('package/package.json');
  });

  it('peerDependencies["@types/bun"] matches engines.bun floor (>=1.4.0)', async () => {
    const pkg = await Bun.file(join(consumer.packageDir, 'package.json')).json();
    expect(pkg.engines?.bun).toBe('>=1.4.0');
    expect(pkg.peerDependencies?.['@types/bun']).toBe('>=1.4.0');
  });

  it('arethetypeswrong reports no errors for the packed tarball (node16 profile)', () => {
    const attwBin = join(consumer.root, 'node_modules', '@arethetypeswrong', 'cli', 'dist', 'index.js');
    const result = Bun.spawnSync(['node', attwBin, '--pack', consumer.tarball, '--profile', 'node16'], {
      cwd: consumer.root,
      timeout: 60_000,
    });
    const output = `${result.stdout.toString()}\n${result.stderr.toString()}`;
    expect(result.exitCode, `attw failed:\n${output}`).toBe(0);
  });

  it('publint reports no errors for the extracted package', () => {
    const publintBin = join(consumer.root, 'node_modules', 'publint', 'src', 'cli.js');
    const result = Bun.spawnSync(['node', publintBin, consumer.packageDir], {
      cwd: consumer.root,
      timeout: 60_000,
    });
    const output = `${result.stdout.toString()}\n${result.stderr.toString()}`;
    expect(result.exitCode, `publint failed:\n${output}`).toBe(0);
  });
});
