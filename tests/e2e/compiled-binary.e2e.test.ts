import { describe, expect, it } from 'bun:test';
import { existsSync } from 'node:fs';
import { mkdir, rename, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { runBuildCli } from '../../src/cli/generate-build';
import { generateStaticRouteManifest } from '../../src/dev/route-generator';
import { makeTempDir } from '../helpers/tmp';

const REPO_ROOT = join(import.meta.dir, '../..');
const DIST_STATIC_ENTRY = join(REPO_ROOT, 'dist', 'static.js');

const buildHelpOutput = Bun.spawnSync([process.execPath, 'build', '--help'], {
  stdout: 'pipe',
  stderr: 'pipe',
}).stdout.toString();
const SUPPORTS_BUN_AOT =
  buildHelpOutput.includes('--aot') && buildHelpOutput.includes('--disallow-code-generation-from-strings');

async function waitForBinaryReady(
  proc: ReturnType<typeof Bun.spawn>,
  baseUrl: string,
  timeoutMs = 15_000
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (proc.exitCode !== null) {
      throw new Error(`Compiled binary exited prematurely with code ${proc.exitCode}`);
    }
    try {
      const res = await fetch(`${baseUrl}/openapi.json`);
      if (res.status === 200) {
        return;
      }
    } catch {
      // Server not bound yet
    }
    await Bun.sleep(50);
  }
  throw new Error(`Compiled binary did not become ready on ${baseUrl} within ${timeoutMs}ms`);
}

function reserveFreePort(): number {
  const probe = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    fetch: () => new Response('ok'),
  });
  const port = probe.port;
  void probe.stop(true);
  if (!port) {
    throw new Error('Could not allocate an ephemeral port');
  }
  return port;
}

async function createSampleAppProject(projectDir: string, port: number): Promise<void> {
  const routesDir = join(projectDir, 'src', 'controllers');
  await mkdir(routesDir, { recursive: true });

  await writeFile(
    join(projectDir, 'vector.config.ts'),
    `
    const cacheStore = new Map<string, unknown>();
    export default {
      port: process.env.PORT ? Number(process.env.PORT) : ${port},
      hostname: '127.0.0.1',
      routesDir: './src/controllers',
      routeExcludePatterns: ['*.skip.ts'],
      defaults: {
        route: {
          auth: true,
          expose: true,
        },
      },
      cors: {
        origin: 'https://compiled.example',
        credentials: true,
      },
      auth: async (ctx: any) => {
        if (ctx.request.headers.get('authorization') !== 'Bearer compiled-secret') {
          throw new Error('Unauthorized');
        }
        return { id: 'compiled-user', role: 'admin' };
      },
      cache: async (key: string, factory: () => Promise<unknown>) => {
        if (cacheStore.has(key)) {
          return cacheStore.get(key);
        }
        const value = await factory();
        cacheStore.set(key, value);
        return value;
      },
      before: [
        (ctx: any) => {
          ctx.state.beforeMarker = 'before-ok';
        },
      ],
      after: [
        (res: Response) => {
          const next = new Response(res.body, res);
          next.headers.set('x-compiled-after', 'after-ok');
          return next;
        },
      ],
      openapi: {
        enabled: true,
        info: { title: 'Compiled Binary API', version: '1.0.0' },
      },
    };
    `
  );

  // Controller A: exports `list` (omits `auth` -> inherits defaults.route.auth = true)
  await writeFile(
    join(routesDir, 'alpha.ts'),
    `
    import { route } from ${JSON.stringify(DIST_STATIC_ENTRY)};
    export const list = route(
      { method: 'GET', path: '/alpha' },
      (ctx) => ({ route: 'alpha', user: ctx.authUser?.id, before: ctx.state.beforeMarker })
    );
    `
  );

  // Controller B: ALSO exports `list` (duplicate export name) + public cached counter
  await writeFile(
    join(routesDir, 'beta.ts'),
    `
    import { route } from ${JSON.stringify(DIST_STATIC_ENTRY)};
    let count = 0;
    export const list = route(
      { method: 'GET', path: '/beta', auth: false, cache: 60 },
      () => {
        count += 1;
        return { route: 'beta', count };
      }
    );
    `
  );

  // Default function export (inferred GET /ping, inherits defaults.route.auth = true)
  await writeFile(
    join(routesDir, 'ping.ts'),
    `export default (ctx: any) => ({ pong: true, user: ctx.authUser?.id });\n`
  );

  // Legacy RouteEntry tuple
  await writeFile(
    join(routesDir, 'legacy.ts'),
    `export const legacy = ['GET', /^\\/legacy$/, [() => new Response('legacy-binary')], '/legacy'];\n`
  );

  // Excluded files
  await writeFile(
    join(routesDir, 'excluded.skip.ts'),
    `import { route } from ${JSON.stringify(DIST_STATIC_ENTRY)}; export const x = route({ method: 'GET', path: '/should-not-exist', auth: false }, () => 'no');\n`
  );
  await writeFile(
    join(routesDir, 'ignored.spec.ts'),
    `import { route } from ${JSON.stringify(DIST_STATIC_ENTRY)}; export const x = route({ method: 'GET', path: '/spec-should-not-exist', auth: false }, () => 'no');\n`
  );
}

async function verifyCompiledBinaryInEmptyDir(binaryPath: string, port: number): Promise<void> {
  const emptyCwd = await makeTempDir('vec-compiled-run-');
  const movedBinary = join(emptyCwd, process.platform === 'win32' ? 'app.exe' : 'app');
  await rename(binaryPath, movedBinary);

  const proc = Bun.spawn([movedBinary], {
    cwd: emptyCwd,
    env: { ...process.env, PORT: String(port) },
    stdout: 'pipe',
    stderr: 'pipe',
  });

  const baseUrl = `http://127.0.0.1:${port}`;
  try {
    await waitForBinaryReady(proc, baseUrl);

    // 1. Protected route (omitted auth, inherited via defaults.route.auth = true): 401 without token, 200 with token
    const unauth = await fetch(`${baseUrl}/alpha`, { headers: { origin: 'https://compiled.example' } });
    expect(unauth.status).toBe(401);
    expect(unauth.headers.get('access-control-allow-origin')).toBe('https://compiled.example');
    expect(unauth.headers.get('access-control-allow-credentials')).toBe('true');

    const auth = await fetch(`${baseUrl}/alpha`, {
      headers: {
        authorization: 'Bearer compiled-secret',
        origin: 'https://compiled.example',
      },
    });
    expect(auth.status).toBe(200);
    expect(auth.headers.get('x-compiled-after')).toBe('after-ok');
    expect(auth.headers.get('access-control-allow-origin')).toBe('https://compiled.example');
    expect(await auth.json()).toEqual({ route: 'alpha', user: 'compiled-user', before: 'before-ok' });

    // 2. Default function export inherits defaults.route.auth = true
    const unauthPing = await fetch(`${baseUrl}/ping`);
    expect(unauthPing.status).toBe(401);
    const authPing = await fetch(`${baseUrl}/ping`, {
      headers: { authorization: 'Bearer compiled-secret' },
    });
    expect(authPing.status).toBe(200);
    expect(await authPing.json()).toEqual({ pong: true, user: 'compiled-user' });

    // 3. Duplicate export name `list` on /beta + cache hit on second request
    const beta1 = await fetch(`${baseUrl}/beta`);
    const beta2 = await fetch(`${baseUrl}/beta`);
    expect(beta1.status).toBe(200);
    expect(beta2.status).toBe(200);
    expect(await beta1.json()).toEqual({ route: 'beta', count: 1 });
    expect(await beta2.json()).toEqual({ route: 'beta', count: 1 });

    // 4. Legacy tuple route
    const legacy = await fetch(`${baseUrl}/legacy`);
    expect(legacy.status).toBe(200);
    expect(await legacy.text()).toBe('legacy-binary');

    // 5. CORS preflight
    const preflight = await fetch(`${baseUrl}/alpha`, {
      method: 'OPTIONS',
      headers: { origin: 'https://compiled.example', 'access-control-request-method': 'GET' },
    });
    expect(preflight.status).toBe(204);
    expect(preflight.headers.get('access-control-allow-origin')).toBe('https://compiled.example');

    // 6. Excluded files were never registered
    expect((await fetch(`${baseUrl}/should-not-exist`)).status).toBe(404);
    expect((await fetch(`${baseUrl}/spec-should-not-exist`)).status).toBe(404);

    // 7. /openapi.json serves full spec from inside the compiled binary
    const specRes = await fetch(`${baseUrl}/openapi.json`);
    expect(specRes.status).toBe(200);
    const spec = (await specRes.json()) as {
      info: { title: string };
      paths: Record<string, unknown>;
    };
    expect(spec.info.title).toBe('Compiled Binary API');
    expect(Object.keys(spec.paths).sort()).toEqual(['/alpha', '/beta', '/legacy', '/ping']);
  } finally {
    proc.kill('SIGTERM');
    await proc.exited;
  }
}

describe('compiled standalone binary E2E (bun build --compile)', () => {
  it('compiles with generated manifest + entrypoint and runs from an empty /tmp dir with no config or routes on disk', async () => {
    expect(existsSync(DIST_STATIC_ENTRY)).toBe(true);

    const projectDir = await makeTempDir('vec-compile-src-');
    const port = reserveFreePort();
    await createSampleAppProject(projectDir, port);

    const binaryOut = join(projectDir, 'dist', process.platform === 'win32' ? 'server.exe' : 'server');
    const buildExit = await runBuildCli(['--outfile', binaryOut, '--vector-import', DIST_STATIC_ENTRY], {
      cwd: projectDir,
      log: () => {},
    });
    expect(buildExit).toBe(0);
    expect(existsSync(binaryOut)).toBe(true);

    // Move the binary to a completely empty working directory and delete the original source dir
    // before booting, proving zero runtime dependency on vector.config.ts or routes/ on disk.
    const stagingDir = await makeTempDir('vec-compile-stage-');
    const stagedBinary = join(stagingDir, process.platform === 'win32' ? 'app.exe' : 'app');
    await rename(binaryOut, stagedBinary);
    await rm(projectDir, { recursive: true, force: true });

    await verifyCompiledBinaryInEmptyDir(stagedBinary, port);
  }, 60_000);

  it('supports compiling a custom user entrypoint (src/api.ts) importing generated routes', async () => {
    expect(existsSync(DIST_STATIC_ENTRY)).toBe(true);

    const projectDir = await makeTempDir('vec-compile-custom-');
    const port = reserveFreePort();
    await createSampleAppProject(projectDir, port);

    // Custom entrypoint wrapping startVector({ config, routes }) — e.g. apps with custom WS/startup
    await writeFile(
      join(projectDir, 'src', 'api.ts'),
      `
      import { startVector } from ${JSON.stringify(DIST_STATIC_ENTRY)};
      import config from '../vector.config';
      import routes from '../.vector/routes.generated';

      const app = await startVector({ config, routes });
      const shutdown = async () => {
        try {
          await app.shutdown();
        } finally {
          process.exit(0);
        }
      };
      process.on('SIGINT', () => void shutdown());
      process.on('SIGTERM', () => void shutdown());
      `
    );

    const binaryOut = join(projectDir, 'dist', process.platform === 'win32' ? 'custom.exe' : 'custom');
    const buildExit = await runBuildCli(['./src/api.ts', '--outfile', binaryOut], {
      cwd: projectDir,
      log: () => {},
    });
    expect(buildExit).toBe(0);

    const stagingDir = await makeTempDir('vec-compile-custom-stage-');
    const stagedBinary = join(stagingDir, process.platform === 'win32' ? 'app.exe' : 'app');
    await rename(binaryOut, stagedBinary);
    await rm(projectDir, { recursive: true, force: true });

    await verifyCompiledBinaryInEmptyDir(stagedBinary, port);
  }, 60_000);

  it.skipIf(!SUPPORTS_BUN_AOT)(
    'compiles with --aot --disallow-code-generation-from-strings on Bun canary and runs from an empty /tmp dir',
    async () => {
      const projectDir = await makeTempDir('vec-compile-aot-');
      const port = reserveFreePort();
      await createSampleAppProject(projectDir, port);

      const generated = await generateStaticRouteManifest({
        cwd: projectDir,
        routesDir: './src/controllers',
        routeExcludePatterns: ['*.skip.ts'],
        entryOutputPath: '.vector/entry.generated.ts',
        vectorImport: DIST_STATIC_ENTRY,
      });

      const binaryOut = join(projectDir, 'dist', process.platform === 'win32' ? 'aot.exe' : 'aot');
      const result = Bun.spawnSync(
        [
          process.execPath,
          'build',
          '--compile',
          '--aot',
          '--disallow-code-generation-from-strings',
          '--outfile',
          binaryOut,
          generated.entryOutputPath!,
        ],
        { cwd: projectDir, stdout: 'pipe', stderr: 'pipe' }
      );
      expect(result.exitCode, result.stderr.toString()).toBe(0);

      const stagingDir = await makeTempDir('vec-compile-aot-stage-');
      const stagedBinary = join(stagingDir, process.platform === 'win32' ? 'app.exe' : 'app');
      await rename(binaryOut, stagedBinary);
      await rm(projectDir, { recursive: true, force: true });

      await verifyCompiledBinaryInEmptyDir(stagedBinary, port);
    },
    60_000
  );
});
