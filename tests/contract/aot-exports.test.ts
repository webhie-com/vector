import { afterAll, beforeAll, describe, expect, it } from 'bun:test';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { hasAbsoluteBuildPathLeak } from '../../scripts/check-dist';
import { getConsumer, PACKAGE_ROOT, type PackedConsumer, releaseConsumer, SPAWN_TIMEOUT_MS } from './setup';

const EXPECTED_AOT_EXPORTS: Readonly<Record<string, string>> = {
  '.': './dist/index.aot.ts',
  './static': './dist/static.aot.ts',
  './checkpoint': './dist/checkpoint/index.aot.ts',
  './types': './dist/types/index.aot.ts',
  './errors': './dist/errors/index.aot.ts',
  './cache/redis': './dist/cache/redis.aot.ts',
  './graphql': './dist/graphql/index.aot.ts',
};

let consumer: PackedConsumer;
let tarballEntries: string[];
let tempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

async function waitForPortLine(
  proc: ReturnType<typeof Bun.spawn>,
  timeoutMs = 15_000
): Promise<{ port: number; stdout: string }> {
  const reader = (proc.stdout as ReadableStream<Uint8Array>).getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  const deadline = Date.now() + timeoutMs;

  while (Date.now() < deadline) {
    const remaining = Math.max(100, deadline - Date.now());
    const result = await Promise.race([
      reader.read(),
      new Promise<{ done: true; value: undefined }>((resolve) =>
        setTimeout(() => resolve({ done: true, value: undefined }), remaining)
      ),
    ]);
    if (result.value) {
      buffer += decoder.decode(result.value, { stream: true });
      const match = /LISTENING:(\d+)/.exec(buffer);
      if (match?.[1]) {
        reader.releaseLock();
        return { port: Number(match[1]), stdout: buffer };
      }
    }
    if (result.done) {
      break;
    }
  }

  reader.releaseLock();
  throw new Error(`Timed out waiting for standalone binary to start. Output so far:\n${buffer}`);
}

async function verifyStandaloneServerDocs(binaryPath: string, options: { checkGraphql?: boolean } = {}): Promise<void> {
  const isolatedRunDir = await makeTempDir('vec-aot-isolated-');
  const copiedBinary = join(isolatedRunDir, process.platform === 'win32' ? 'app.exe' : 'app');
  await Bun.write(copiedBinary, Bun.file(binaryPath));
  Bun.spawnSync(['chmod', '+x', copiedBinary], { timeout: SPAWN_TIMEOUT_MS });

  const proc = Bun.spawn([copiedBinary], {
    cwd: isolatedRunDir,
    env: { ...process.env, NODE_ENV: 'production' },
    stdout: 'pipe',
    stderr: 'pipe',
  });

  try {
    const { port } = await waitForPortLine(proc);
    const baseUrl = `http://127.0.0.1:${port}`;

    // 1. API route responds cleanly.
    const helloRes = await fetch(`${baseUrl}/hello`);
    expect(helloRes.status).toBe(200);
    expect(await helloRes.json()).toEqual({ message: 'hello-aot' });

    // 2. OpenAPI JSON spec responds cleanly.
    const specRes = await fetch(`${baseUrl}/openapi.json`);
    expect(specRes.status).toBe(200);
    const spec = (await specRes.json()) as { openapi?: string; paths?: Record<string, unknown> };
    expect(spec.openapi).toBeTruthy();
    expect(spec.paths?.['/hello']).toBeDefined();

    // 3. /docs HTML renders from embedded template with hashed asset URLs.
    const docsRes = await fetch(`${baseUrl}/docs`);
    expect(docsRes.status).toBe(200);
    const docsHtml = await docsRes.text();
    expect(docsHtml).not.toContain('template is missing');
    const jsMatch = /"(\/_vector\/openapi\/[0-9a-f]+\/docs\.js)"/.exec(docsHtml);
    const cssMatch = /"(\/_vector\/openapi\/[0-9a-f]+\/docs\.css)"/.exec(docsHtml);
    expect(jsMatch?.[1]).toBeTruthy();
    expect(cssMatch?.[1]).toBeTruthy();

    const jsUrl = jsMatch![1]!;
    const cssUrl = cssMatch![1]!;
    const assetBase = jsUrl.replace(/\/docs\.js$/, '');

    // 4. All OpenAPI assets serve HTTP 200 from embedded payloads with zero node_modules/ on disk.
    const [jsRes, cssRes, logoDarkRes, logoWhiteRes, faviconPngRes, faviconIcoRes, manifestRes] = await Promise.all([
      fetch(`${baseUrl}${jsUrl}`),
      fetch(`${baseUrl}${cssUrl}`),
      fetch(`${baseUrl}${assetBase}/logo_dark.svg`),
      fetch(`${baseUrl}${assetBase}/logo_white.svg`),
      fetch(`${baseUrl}${assetBase}/favicon/favicon-32x32.png`),
      fetch(`${baseUrl}${assetBase}/favicon/favicon.ico`),
      fetch(`${baseUrl}${assetBase}/favicon/site.webmanifest`),
    ]);

    expect(jsRes.status).toBe(200);
    expect(jsRes.headers.get('cache-control')).toBe('public, max-age=31536000, immutable');
    expect((await jsRes.text()).length).toBeGreaterThan(10_000);

    expect(cssRes.status).toBe(200);
    expect((await cssRes.text()).length).toBeGreaterThan(1_000);

    expect(logoDarkRes.status).toBe(200);
    expect(await logoDarkRes.text()).toContain('<svg');

    expect(logoWhiteRes.status).toBe(200);
    expect(await logoWhiteRes.text()).toContain('<svg');

    expect(faviconPngRes.status).toBe(200);
    const pngBytes = new Uint8Array(await faviconPngRes.arrayBuffer());
    // PNG magic header: 0x89 0x50 0x4E 0x47
    expect(Array.from(pngBytes.slice(0, 4))).toEqual([0x89, 0x50, 0x4e, 0x47]);

    expect(faviconIcoRes.status).toBe(200);
    expect((await faviconIcoRes.arrayBuffer()).byteLength).toBeGreaterThan(0);

    expect(manifestRes.status).toBe(200);
    const manifestText = await manifestRes.text();
    expect(manifestText).toContain(assetBase);
    expect(manifestText).not.toContain('__ASSET_HASH__');

    if (options.checkGraphql) {
      const gqlRes = await fetch(`${baseUrl}/graphql`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ query: '{ ping }' }),
      });
      expect(gqlRes.status).toBe(200);
      expect(await gqlRes.json()).toEqual({ data: { ping: 'pong' } });
    }
  } finally {
    proc.kill('SIGTERM');
    await proc.exited;
  }
}

beforeAll(async () => {
  consumer = await getConsumer();
  const list = Bun.spawnSync(['tar', '-tzf', consumer.tarball], { timeout: SPAWN_TIMEOUT_MS });
  expect(list.exitCode).toBe(0);
  tarballEntries = list.stdout
    .toString()
    .split('\n')
    .filter((entry) => entry.length > 0);
}, SPAWN_TIMEOUT_MS);

afterAll(async () => {
  await Promise.all(tempDirs.map((dir) => rm(dir, { recursive: true, force: true })));
  tempDirs = [];
  await releaseConsumer();
}, SPAWN_TIMEOUT_MS);

describe('typed "aot" package exports and standalone binary assets (VEC-67)', () => {
  it('exposes "aot" export entries for all 7 public subpaths and declares compilerOptions', async () => {
    const pkg = (await Bun.file(join(consumer.packageDir, 'package.json')).json()) as {
      exports: Record<string, Record<string, unknown> | string>;
      compilerOptions?: { strict?: boolean; noUncheckedIndexedAccess?: boolean; lib?: string[] };
    };

    for (const [subpath, expectedTarget] of Object.entries(EXPECTED_AOT_EXPORTS)) {
      const entry = pkg.exports[subpath];
      expect(typeof entry).toBe('object');
      expect((entry as Record<string, unknown>).aot).toBe(expectedTarget);

      const tarballEntry = `package/${expectedTarget.replace(/^\.\//, '')}`;
      expect(tarballEntries).toContain(tarballEntry);
      expect(existsSync(join(consumer.packageDir, expectedTarget))).toBe(true);
    }

    expect(pkg.compilerOptions?.strict).toBe(true);
    expect(pkg.compilerOptions?.noUncheckedIndexedAccess).toBe(true);
    expect(pkg.compilerOptions?.lib).toContain('es2022');
  });

  it('ships zero build-host absolute paths inside any .aot.ts bundle and keeps dist/static.aot.ts free of dynamic loaders', async () => {
    for (const target of Object.values(EXPECTED_AOT_EXPORTS)) {
      const fullPath = join(consumer.packageDir, target);
      const text = await Bun.file(fullPath).text();
      expect(text.length).toBeGreaterThan(0);
      expect(hasAbsoluteBuildPathLeak(text, PACKAGE_ROOT)).toBe(false);
    }

    const staticAot = await Bun.file(join(consumer.packageDir, 'dist', 'static.aot.ts')).text();
    expect(staticAot).toContain('OPENAPI_EMBEDDED_TEXT');
    expect(/\bnew\s+Worker\b/.test(staticAot)).toBe(false);
    expect(/\bclass\s+RouteScanner\b/.test(staticAot)).toBe(false);
    expect(/\bclass\s+ConfigLoader\b/.test(staticAot)).toBe(false);
    expect(/\bclass\s+CheckpointManager\b/.test(staticAot)).toBe(false);
  });

  it(
    'compiles a non-AOT standalone binary (`bun build --compile`) that serves /docs and all OpenAPI assets when moved away from node_modules/',
    async () => {
      const appFile = join(consumer.root, 'standalone-non-aot.ts');
      const outBinary = join(
        consumer.root,
        process.platform === 'win32' ? 'standalone-non-aot.exe' : 'standalone-non-aot'
      );

      await writeFile(
        appFile,
        `import { route, startVector } from 'vector-framework/static';

const hello = route({ method: 'GET', path: '/hello' }, () => ({ message: 'hello-aot' }));

const app = await startVector({
  config: {
    hostname: '127.0.0.1',
    port: 0,
    openapi: { enabled: true, docs: { enabled: true } },
  },
  routes: [hello],
});

console.log('LISTENING:' + app.config.port);
process.on('SIGTERM', async () => {
  await app.stop();
  process.exit(0);
});
`
      );

      const build = Bun.spawnSync([process.execPath, 'build', '--compile', '--outfile', outBinary, appFile], {
        cwd: consumer.root,
        stdout: 'pipe',
        stderr: 'pipe',
        timeout: SPAWN_TIMEOUT_MS,
      });
      expect(build.exitCode, `bun build --compile failed:\n${build.stderr.toString()}`).toBe(0);

      await verifyStandaloneServerDocs(outBinary);
    },
    SPAWN_TIMEOUT_MS
  );

  it(
    'passes `bun check --aot` and compiles via `bun compile` resolving Vector through the "aot" export condition with working embedded /docs assets and GraphQL',
    async () => {
      const aotConsumerRoot = await makeTempDir('vec-aot-consumer-');
      const nodeModules = join(aotConsumerRoot, 'node_modules');
      const extractedVectorDir = join(nodeModules, 'vector-framework');
      await mkdir(extractedVectorDir, { recursive: true });
      const extract = Bun.spawnSync(
        ['tar', '-xzf', consumer.tarball, '--strip-components=1', '-C', extractedVectorDir],
        {
          timeout: SPAWN_TIMEOUT_MS,
        }
      );
      expect(extract.exitCode, `tar extraction failed: ${extract.stderr.toString()}`).toBe(0);

      for (const dep of ['@types/bun', 'bun-types', 'graphql', 'zod']) {
        const source = join(PACKAGE_ROOT, 'node_modules', dep);
        if (existsSync(source)) {
          const dest = join(nodeModules, dep);
          await mkdir(dirname(dest), { recursive: true });
          await symlink(source, dest);
        }
      }

      await writeFile(
        join(aotConsumerRoot, 'package.json'),
        JSON.stringify({ name: 'vector-aot-consumer', type: 'module', private: true })
      );
      await writeFile(
        join(aotConsumerRoot, 'tsconfig.json'),
        JSON.stringify({
          compilerOptions: {
            target: 'ES2022',
            module: 'ESNext',
            lib: ['ES2022'],
            moduleResolution: 'bundler',
            strict: true,
            noUncheckedIndexedAccess: true,
            types: ['bun'],
          },
        })
      );

      const appFile = join(aotConsumerRoot, 'app.ts');
      await writeFile(
        appFile,
        `import { z } from 'zod';
import { route, startVector } from 'vector-framework/static';
import { isVectorError, VectorError } from 'vector-framework/errors';
import type { VectorConfig } from 'vector-framework/types';
import { createRedisCache } from 'vector-framework/cache/redis';
import { createSchema, graphql, query } from 'vector-framework/graphql';

void isVectorError;
void VectorError;
void createRedisCache;

const schema = createSchema({
  query: {
    ping: query({
      output: z.string(),
      handler: () => 'pong',
    }),
  },
});

const hello = route({ method: 'GET', path: '/hello' }, () => ({ message: 'hello-aot' }));
const gqlRoute = graphql({ schema, path: '/graphql' });

const config: VectorConfig = {
  hostname: '127.0.0.1',
  port: 0,
  openapi: { enabled: true, docs: { enabled: true } },
};

const app = await startVector({
  config,
  routes: [hello, gqlRoute],
});

console.log('LISTENING:' + app.config.port);
process.on('SIGTERM', async () => {
  await app.stop();
  process.exit(0);
});
`
      );

      // 1. `bun check --aot` must pass with 0 type errors and 0 OpenAPI asset warnings.
      const check = Bun.spawnSync([process.execPath, 'check', '--aot', appFile], {
        cwd: aotConsumerRoot,
        stdout: 'pipe',
        stderr: 'pipe',
        timeout: SPAWN_TIMEOUT_MS,
      });
      const checkOutput = `${check.stdout.toString()}\n${check.stderr.toString()}`;
      expect(check.exitCode, `bun check --aot failed:\n${checkOutput}`).toBe(0);
      expect(checkOutput).not.toContain('openapi/assets');
      expect(checkOutput).not.toContain('openapi/ui/docs.html');

      // 2. `bun compile` resolves Vector subpaths through the `"aot"` export condition.
      const outBinary = join(aotConsumerRoot, process.platform === 'win32' ? 'aot-app.exe' : 'aot-app');
      const metafile = join(aotConsumerRoot, 'meta.json');
      const compiled = Bun.spawnSync(
        [process.execPath, 'compile', `--metafile=${metafile}`, '--outfile', outBinary, appFile],
        {
          cwd: aotConsumerRoot,
          stdout: 'pipe',
          stderr: 'pipe',
          timeout: SPAWN_TIMEOUT_MS,
        }
      );
      const compileOutput = `${compiled.stdout.toString()}\n${compiled.stderr.toString()}`;
      expect(compiled.exitCode, `bun compile failed:\n${compileOutput}`).toBe(0);

      const meta = (await Bun.file(metafile).json()) as { inputs?: Record<string, unknown> };
      const inputPaths = Object.keys(meta.inputs ?? {});
      expect(inputPaths.some((p) => p.endsWith('vector-framework/dist/static.aot.ts'))).toBe(true);
      expect(inputPaths.some((p) => p.endsWith('vector-framework/dist/errors/index.aot.ts'))).toBe(true);
      expect(inputPaths.some((p) => p.endsWith('vector-framework/dist/cache/redis.aot.ts'))).toBe(true);
      expect(inputPaths.some((p) => p.endsWith('vector-framework/dist/graphql/index.aot.ts'))).toBe(true);
      expect(inputPaths.some((p) => p.endsWith('vector-framework/dist/static.js'))).toBe(false);

      // 3. Copy the AOT binary to an isolated empty temp dir (no node_modules/) and verify /docs + OpenAPI assets + GraphQL!
      await verifyStandaloneServerDocs(outBinary, { checkGraphql: true });

      // 4. Verify the root `vector-framework` entrypoint also resolves through `dist/index.aot.ts` and serves embedded /docs.
      const rootAppFile = join(aotConsumerRoot, 'root-app.ts');
      const rootOutBinary = join(aotConsumerRoot, process.platform === 'win32' ? 'root-aot.exe' : 'root-aot');
      const rootMetafile = join(aotConsumerRoot, 'root-meta.json');
      await writeFile(
        rootAppFile,
        `import { route, startVector } from 'vector-framework';

const hello = route({ method: 'GET', path: '/hello' }, () => ({ message: 'hello-aot' }));
const app = await startVector({
  autoDiscover: false,
  config: { hostname: '127.0.0.1', port: 0, openapi: { enabled: true, docs: { enabled: true } } },
  routes: [hello],
});
console.log('LISTENING:' + app.config.port);
process.on('SIGTERM', async () => {
  await app.stop();
  process.exit(0);
});
`
      );

      const rootCompiled = Bun.spawnSync(
        [process.execPath, 'compile', `--metafile=${rootMetafile}`, '--outfile', rootOutBinary, rootAppFile],
        { cwd: aotConsumerRoot, stdout: 'pipe', stderr: 'pipe', timeout: SPAWN_TIMEOUT_MS }
      );
      expect(rootCompiled.exitCode, `root bun compile failed:\n${rootCompiled.stderr.toString()}`).toBe(0);
      const rootMeta = (await Bun.file(rootMetafile).json()) as { inputs?: Record<string, unknown> };
      const rootInputs = Object.keys(rootMeta.inputs ?? {});
      expect(rootInputs.some((p) => p.endsWith('vector-framework/dist/index.aot.ts'))).toBe(true);
      expect(rootInputs.some((p) => p.endsWith('vector-framework/dist/index.mjs'))).toBe(false);

      await verifyStandaloneServerDocs(rootOutBinary);
    },
    SPAWN_TIMEOUT_MS
  );
});
