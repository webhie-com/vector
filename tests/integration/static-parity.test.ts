import { afterEach, describe, expect, it } from 'bun:test';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { Vector } from '../../src/core/vector';
import { generateStaticRouteManifest } from '../../src/dev/route-generator';
import { startVector } from '../../src/start-vector';
import { startVector as startStaticVector } from '../../src/static';
import type { LegacyRouteEntry, StartedVectorApp, VectorConfigSchema } from '../../src/types';
import { toFileUrl } from '../../src/utils/path';
import { tempDir } from '../helpers/tmp';

interface ProbeSnapshot {
  unauthProtectedStatus: number;
  unauthDefaultFnStatus: number;
  authProtectedStatus: number;
  authProtectedBody: unknown;
  authProtectedAfterHeader: string | null;
  authDefaultFnStatus: number;
  authDefaultFnBody: unknown;
  dupExportAlphaBody: unknown;
  dupExportBetaBody: unknown;
  cachedFirst: unknown;
  cachedSecond: unknown;
  validatedBadStatus: number;
  validatedGoodStatus: number;
  validatedGoodBody: unknown;
  corsOrigin: string | null;
  corsCreds: string | null;
  preflightStatus: number;
  excludedSpecStatus: number;
  excludedTestStatus: number;
  excludedCustomStatus: number;
  excludedDirStatus: number;
  openapiStatus: number;
  openapiPaths: string[];
  docsSpecStatus: number;
  docsSpecPaths: string[];
  docsHtmlStatus: number;
}

async function probeServer(baseUrl: string, origin: string): Promise<ProbeSnapshot> {
  const unauthProtected = await fetch(`${baseUrl}/alpha`);
  const unauthDefaultFn = await fetch(`${baseUrl}/ping`);

  const authHeaders = { authorization: 'Bearer valid-token', origin };
  const authProtected = await fetch(`${baseUrl}/alpha`, { headers: authHeaders });
  const authDefaultFn = await fetch(`${baseUrl}/ping`, { headers: authHeaders });
  const dupBeta = await fetch(`${baseUrl}/beta`, { headers: authHeaders });

  const cached1 = await fetch(`${baseUrl}/cached`, { headers: { origin } });
  const cached2 = await fetch(`${baseUrl}/cached`, { headers: { origin } });

  const validatedBad = await fetch(`${baseUrl}/echo`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...authHeaders },
    body: JSON.stringify({ name: 123 }),
  });
  const validatedGood = await fetch(`${baseUrl}/echo`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...authHeaders },
    body: JSON.stringify({ name: 'Ada' }),
  });

  const preflight = await fetch(`${baseUrl}/alpha`, {
    method: 'OPTIONS',
    headers: { origin, 'access-control-request-method': 'GET' },
  });

  const excludedSpec = await fetch(`${baseUrl}/ignored-spec`, { headers: authHeaders });
  const excludedTest = await fetch(`${baseUrl}/ignored-test`, { headers: authHeaders });
  const excludedCustom = await fetch(`${baseUrl}/ignored-custom`, { headers: authHeaders });
  const excludedDir = await fetch(`${baseUrl}/ignored-dir`, { headers: authHeaders });

  const openapiRes = await fetch(`${baseUrl}/openapi.json`);
  const openapiDoc = (await openapiRes.json()) as { paths: Record<string, unknown> };

  const docsSpecRes = await fetch(`${baseUrl}/docs/openapi.json`);
  const docsSpecDoc = (await docsSpecRes.json()) as { paths: Record<string, unknown> };

  const docsHtmlRes = await fetch(`${baseUrl}/docs`);

  return {
    unauthProtectedStatus: unauthProtected.status,
    unauthDefaultFnStatus: unauthDefaultFn.status,
    authProtectedStatus: authProtected.status,
    authProtectedBody: await authProtected.json(),
    authProtectedAfterHeader: authProtected.headers.get('x-after-mw'),
    authDefaultFnStatus: authDefaultFn.status,
    authDefaultFnBody: await authDefaultFn.json(),
    dupExportAlphaBody: null,
    dupExportBetaBody: await dupBeta.json(),
    cachedFirst: await cached1.json(),
    cachedSecond: await cached2.json(),
    validatedBadStatus: validatedBad.status,
    validatedGoodStatus: validatedGood.status,
    validatedGoodBody: await validatedGood.json(),
    corsOrigin: authProtected.headers.get('access-control-allow-origin'),
    corsCreds: authProtected.headers.get('access-control-allow-credentials'),
    preflightStatus: preflight.status,
    excludedSpecStatus: excludedSpec.status,
    excludedTestStatus: excludedTest.status,
    excludedCustomStatus: excludedCustom.status,
    excludedDirStatus: excludedDir.status,
    openapiStatus: openapiRes.status,
    openapiPaths: Object.keys(openapiDoc.paths).sort(),
    docsSpecStatus: docsSpecRes.status,
    docsSpecPaths: Object.keys(docsSpecDoc.paths).sort(),
    docsHtmlStatus: docsHtmlRes.status,
  };
}

afterEach(() => {
  Vector.resetInstance();
});

describe('dynamic autoDiscover vs static config + static routes parity', () => {
  it('matches 1:1 across defaults.route, duplicate exports, default function exports, exclusions, middleware, CORS, cache, and OpenAPI', async () => {
    await using tmp = await tempDir('vec-parity-');
    const root = tmp.path;
    const routesDir = join(root, 'routes');
    await mkdir(join(routesDir, '__tests__'), { recursive: true });

    const repoRoot = join(import.meta.dir, '../..');
    const httpImport = JSON.stringify(join(repoRoot, 'src', 'http.ts'));
    const zodImport = JSON.stringify(join(repoRoot, 'node_modules', 'zod', 'index.js'));

    // Route file A: exports `list` omitting `auth` (must inherit defaults.route.auth = true)
    await writeFile(
      join(routesDir, 'alpha.ts'),
      `
      import { route } from ${httpImport};
      export const list = route(
        { method: 'GET', path: '/alpha' },
        (ctx) => ({ source: 'alpha', user: ctx.authUser?.id, beforeTag: ctx.state.beforeTag })
      );
      `
    );

    // Route file B: ALSO exports `list` (duplicate export name!) + public cached route + validated route
    await writeFile(
      join(routesDir, 'beta.ts'),
      `
      import { z } from ${zodImport};
      import { route } from ${httpImport};
      let counter = 0;
      export const list = route(
        { method: 'GET', path: '/beta' },
        (ctx) => ({ source: 'beta', user: ctx.authUser?.id })
      );
      export const cached = route(
        { method: 'GET', path: '/cached', auth: false, cache: 60 },
        () => {
          counter += 1;
          return { hits: counter };
        }
      );
      export const echo = route(
        {
          method: 'POST',
          path: '/echo',
          schema: { input: z.object({ body: z.object({ name: z.string() }) }) },
        },
        (ctx) => ({ hello: ctx.validatedInput.body.name })
      );
      `
    );

    // Default function export (inferred GET /ping, inherits defaults.route.auth = true)
    await writeFile(
      join(routesDir, 'ping.ts'),
      `export default (ctx: any) => ({ pong: true, user: ctx.authUser?.id });\n`
    );

    // Excluded files (built-in and custom routeExcludePatterns)
    await writeFile(
      join(routesDir, 'a.spec.ts'),
      `import { route } from ${httpImport}; export const x = route({ method: 'GET', path: '/ignored-spec', auth: false }, () => 'no');\n`
    );
    await writeFile(
      join(routesDir, 'b.test.ts'),
      `import { route } from ${httpImport}; export const x = route({ method: 'GET', path: '/ignored-test', auth: false }, () => 'no');\n`
    );
    await writeFile(
      join(routesDir, 'c.skip.ts'),
      `import { route } from ${httpImport}; export const x = route({ method: 'GET', path: '/ignored-custom', auth: false }, () => 'no');\n`
    );
    await writeFile(
      join(routesDir, '__tests__', 'd.ts'),
      `import { route } from ${httpImport}; export const x = route({ method: 'GET', path: '/ignored-dir', auth: false }, () => 'no');\n`
    );

    const buildConfig = (corsOption: VectorConfigSchema['cors'], hooks: string[]): VectorConfigSchema => {
      const store = new Map<string, unknown>();
      return {
        port: 0,
        hostname: '127.0.0.1',
        routesDir,
        routeExcludePatterns: ['*.skip.ts'],
        defaults: {
          route: {
            auth: true,
            expose: true,
            validate: true,
            rawRequest: false,
            rawResponse: false,
          },
        },
        cors: corsOption,
        auth: async (ctx) => {
          if (ctx.request.headers.get('authorization') !== 'Bearer valid-token') {
            throw new Error('unauthorized');
          }
          return { id: 'parity-user' };
        },
        cache: async (key, factory) => {
          if (store.has(key)) {
            return store.get(key);
          }
          const value = await factory();
          store.set(key, value);
          return value;
        },
        before: [
          (ctx) => {
            ctx.state.beforeTag = 'mw-ok';
          },
        ],
        after: [
          (res) => {
            const copy = new Response(res.body, res);
            copy.headers.set('x-after-mw', 'yes');
            return copy;
          },
        ],
        openapi: {
          enabled: true,
          docs: { enabled: true },
          info: { title: 'Parity API', version: '1.0.0' },
        },
        startup: () => {
          hooks.push('startup');
        },
        shutdown: () => {
          hooks.push('shutdown');
        },
      };
    };

    // Write disk config for dynamic autoDiscover run (testing object CORS first)
    const objectCors = { origin: 'https://parity.example', credentials: true };
    const configPath = join(root, 'vector.config.ts');
    await writeFile(
      configPath,
      `
      const store = new Map();
      export default {
        port: 0,
        hostname: '127.0.0.1',
        routesDir: ${JSON.stringify(routesDir)},
        routeExcludePatterns: ['*.skip.ts'],
        defaults: {
          route: {
            auth: true,
            expose: true,
            validate: true,
            rawRequest: false,
            rawResponse: false,
          },
        },
        cors: ${JSON.stringify(objectCors)},
        auth: async (ctx) => {
          if (ctx.request.headers.get('authorization') !== 'Bearer valid-token') {
            throw new Error('unauthorized');
          }
          return { id: 'parity-user' };
        },
        cache: async (key, factory) => {
          if (store.has(key)) return store.get(key);
          const value = await factory();
          store.set(key, value);
          return value;
        },
        before: [(ctx) => { ctx.state.beforeTag = 'mw-ok'; }],
        after: [(res) => { const c = new Response(res.body, res); c.headers.set('x-after-mw', 'yes'); return c; }],
        openapi: { enabled: true, docs: { enabled: true }, info: { title: 'Parity API', version: '1.0.0' } },
      };
      `
    );

    // 1. Dynamic run (`autoDiscover: true`)
    const dynamicApp: StartedVectorApp = await startVector({ configPath });
    let dynamicSnapshot: ProbeSnapshot;
    try {
      dynamicSnapshot = await probeServer(`http://127.0.0.1:${dynamicApp.config.port}`, 'https://parity.example');
    } finally {
      await dynamicApp.shutdown();
    }

    // 2. Generate static route manifest and run static via `startVector` and `vector-framework/static`
    const generated = await generateStaticRouteManifest({
      cwd: root,
      routesDir,
      routeExcludePatterns: ['*.skip.ts'],
    });
    const manifest = await import(toFileUrl(generated.outputPath));

    // Note: beta.ts module-level `counter` already incremented once during dynamic run;
    // verify cachedFirst === cachedSecond on both rather than absolute counter value.
    const staticHooks: string[] = [];
    const staticApp = await startVector({
      config: buildConfig(objectCors, staticHooks),
      routes: manifest.routes,
    });
    let staticSnapshot: ProbeSnapshot;
    try {
      staticSnapshot = await probeServer(`http://127.0.0.1:${staticApp.config.port}`, 'https://parity.example');
    } finally {
      await staticApp.shutdown();
    }
    expect(staticHooks).toEqual(['startup', 'shutdown']);

    // Compare snapshots 1:1 (normalizing cached hit value to verify cache hit equality)
    expect(dynamicSnapshot.cachedFirst).toEqual(dynamicSnapshot.cachedSecond);
    expect(staticSnapshot.cachedFirst).toEqual(staticSnapshot.cachedSecond);

    const normalizeCache = (s: ProbeSnapshot) => ({ ...s, cachedFirst: 'CACHED', cachedSecond: 'CACHED' });
    expect(normalizeCache(staticSnapshot)).toEqual(normalizeCache(dynamicSnapshot));

    // Verify specific expected invariants on the parity snapshot
    expect(staticSnapshot.unauthProtectedStatus).toBe(401);
    expect(staticSnapshot.unauthDefaultFnStatus).toBe(401);
    expect(staticSnapshot.authProtectedStatus).toBe(200);
    expect(staticSnapshot.authProtectedBody).toEqual({ source: 'alpha', user: 'parity-user', beforeTag: 'mw-ok' });
    expect(staticSnapshot.authProtectedAfterHeader).toBe('yes');
    expect(staticSnapshot.authDefaultFnStatus).toBe(200);
    expect(staticSnapshot.authDefaultFnBody).toEqual({ pong: true, user: 'parity-user' });
    expect(staticSnapshot.dupExportBetaBody).toEqual({ source: 'beta', user: 'parity-user' });
    expect(staticSnapshot.validatedBadStatus).toBe(422);
    expect(staticSnapshot.validatedGoodStatus).toBe(200);
    expect(staticSnapshot.validatedGoodBody).toEqual({ hello: 'Ada' });
    expect(staticSnapshot.corsOrigin).toBe('https://parity.example');
    expect(staticSnapshot.corsCreds).toBe('true');
    expect(staticSnapshot.preflightStatus).toBe(204);
    expect(staticSnapshot.excludedSpecStatus).toBe(404);
    expect(staticSnapshot.excludedTestStatus).toBe(404);
    expect(staticSnapshot.excludedCustomStatus).toBe(404);
    expect(staticSnapshot.excludedDirStatus).toBe(404);
    expect(staticSnapshot.openapiPaths).toEqual(['/alpha', '/beta', '/cached', '/echo', '/ping']);
    expect(staticSnapshot.docsSpecPaths).toEqual(['/alpha', '/beta', '/cached', '/echo', '/ping']);
    expect(staticSnapshot.docsHtmlStatus).toBe(200);

    // 3. Also verify `cors: true` + legacy RouteEntry tuple via `vector-framework/static`
    const legacyTuple: LegacyRouteEntry = ['GET', /^\/legacy$/, [() => new Response('legacy-tuple')], '/legacy'];
    const staticRuntimeHooks: string[] = [];
    const staticEntryApp = await startStaticVector({
      config: buildConfig(true, staticRuntimeHooks),
      routes: [...manifest.routes, legacyTuple],
    });
    try {
      const base = `http://127.0.0.1:${staticEntryApp.config.port}`;
      const corsRes = await fetch(`${base}/cached`, { headers: { origin: 'https://any.example' } });
      expect(corsRes.status).toBe(200);
      expect(corsRes.headers.get('access-control-allow-origin')).toBe('*');

      const legacyRes = await fetch(`${base}/legacy`);
      expect(legacyRes.status).toBe(200);
      expect(await legacyRes.text()).toBe('legacy-tuple');

      const spec = (await (await fetch(`${base}/openapi.json`)).json()) as { paths: Record<string, unknown> };
      expect(Object.keys(spec.paths).sort()).toEqual(['/alpha', '/beta', '/cached', '/echo', '/legacy', '/ping']);
    } finally {
      await staticEntryApp.shutdown();
    }
    expect(staticRuntimeHooks).toEqual(['startup', 'shutdown']);
  });
});
