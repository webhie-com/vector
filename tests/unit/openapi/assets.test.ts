import { describe, expect, it, spyOn } from 'bun:test';
import * as fs from 'node:fs';
import { resolve } from 'node:path';
import {
  buildDocsAssetResponse,
  getOpenAPIDocAssets,
  getOpenAPIVersionedAssetBase,
  type OpenAPIDocsAssetEntry,
  resolveOpenAPIDocsJs,
} from '../../../src/openapi/assets';

const REPO_ROOT = resolve(import.meta.dir, '../../..');

describe('OpenAPI docs assets', () => {
  it('returns null from resolveOpenAPIDocsJs when neither bundled docs.js nor source docs.ts exists', () => {
    const resolved = resolveOpenAPIDocsJs(['./nonexistent/docs.js'], ['./nonexistent/docs.ts']);
    expect(resolved).toBeNull();
  });

  it('bundles source docs.ts into a classic browser script with no import/export statements (VEC-81)', () => {
    const resolved = resolveOpenAPIDocsJs(['./nonexistent/docs.js']);
    expect(typeof resolved).toBe('string');
    const jsText = resolved as string;
    expect(jsText.length).toBeGreaterThan(10_000);
    expect(/(?:^|[;\n])\s*import\b/.test(jsText)).toBe(false);
    expect(/(?:^|[;\n])\s*export\b/.test(jsText)).toBe(false);
    expect(() => new Function(jsText)).not.toThrow();
    // Bundled source script includes inlined pure helpers from lib.ts.
    expect(jsText).toContain('highlightJson');
    expect(jsText).toContain('encodeBasicCredentials');
    // Zero CSP-violating inline style="..." HTML attributes.
    expect(jsText).not.toContain('style="');
  });

  it('returns null without throwing when source docs.ts fails to bundle', () => {
    const resolved = resolveOpenAPIDocsJs(
      ['./nonexistent/docs.js'],
      ['../../tests/fixtures/routes-syntax-error/broken.ts']
    );
    expect(resolved).toBeNull();
  });

  it('serves 404 with cache-control: no-store when docs.js asset is missing', async () => {
    const missingDocsJs = resolveOpenAPIDocsJs(['./nonexistent/docs.js'], ['./nonexistent/docs.ts']);
    const assetBase = getOpenAPIVersionedAssetBase();
    const assets: readonly OpenAPIDocsAssetEntry[] = [
      {
        path: `${assetBase}/docs.js`,
        unversionedPath: '/_vector/openapi/docs.js',
        file: missingDocsJs,
        contentType: 'application/javascript; charset=utf-8',
        filename: 'docs.js',
      },
    ];

    const missingLogged = new Set<string>();
    const response = buildDocsAssetResponse(`${assetBase}/docs.js`, missingLogged, assets);

    expect(response).toBeInstanceOf(Response);
    expect(response!.status).toBe(404);
    expect(response!.headers.get('cache-control')).toBe('no-store');
    expect(response!.headers.get('x-content-type-options')).toBe('nosniff');
    expect(response!.headers.get('referrer-policy')).toBe('no-referrer');
    expect(await response!.text()).toContain('docs.js');
    expect(missingLogged.has('docs.js')).toBe(true);

    const unversioned = buildDocsAssetResponse('/_vector/openapi/docs.js', missingLogged, assets);
    expect(unversioned).toBeInstanceOf(Response);
    expect(unversioned!.status).toBe(404);
    expect(unversioned!.headers.get('cache-control')).toBe('no-store');
    expect(await unversioned!.text()).toContain('docs.js');

    // Unknown file inside the content-hashed namespace -> no-store 404; unrelated paths -> null.
    const unknownInNamespace = buildDocsAssetResponse(`${assetBase}/missing.js`, missingLogged);
    expect(unknownInNamespace).toBeInstanceOf(Response);
    expect(unknownInNamespace!.status).toBe(404);
    expect(unknownInNamespace!.headers.get('cache-control')).toBe('no-store');
    expect(unknownInNamespace!.headers.get('x-content-type-options')).toBe('nosniff');
    expect(await unknownInNamespace!.text()).toBe('OpenAPI docs asset not found.');
    expect(buildDocsAssetResponse('/other/path', missingLogged)).toBeNull();
    expect(buildDocsAssetResponse('/_vector/openapi/nonexistent.js', missingLogged)).toBeNull();
  });

  it('performs zero sync disk reads or Bun.spawnSync calls when importing assets.ts or vector-framework (VEC-84)', () => {
    const probeScript = `
      import { mock } from 'bun:test';
      import * as realFs from 'node:fs';
      let existsCalls = 0;
      let readCalls = 0;
      let spawnCalls = 0;
      const origExists = realFs.existsSync;
      const origRead = realFs.readFileSync;
      const origSpawn = Bun.spawnSync;
      Bun.spawnSync = (...args) => { spawnCalls += 1; return origSpawn(...args); };
      mock.module('node:fs', () => ({
        ...realFs,
        existsSync: (...args) => { existsCalls += 1; return origExists(...args); },
        readFileSync: (...args) => { readCalls += 1; return origRead(...args); },
      }));

      const assets = await import('./src/openapi/assets.ts');
      await import('./src/index.ts');
      const { VectorServer } = await import('./src/core/server.ts');
      const { VectorRouter } = await import('./src/core/router.ts');
      const { MiddlewareManager } = await import('./src/middleware/manager.ts');
      const { AuthManager } = await import('./src/auth/protected.ts');
      const { CacheManager } = await import('./src/cache/manager.ts');

      const router = new VectorRouter(new MiddlewareManager(), new AuthManager(), new CacheManager());
      const disabledServer = new VectorServer(router, { development: true, openapi: false });
      disabledServer.getPort();
      const noDocsServer = new VectorServer(router, { development: true, openapi: { enabled: true, docs: false } });
      noDocsServer.getPort();

      const before = { existsCalls, readCalls, spawnCalls };
      // First explicit access triggers lazy resolution once.
      assets.getOpenAPIAssetHash();
      const afterFirst = { existsCalls, readCalls, spawnCalls };
      // Second access hits memoized bundle with zero extra I/O.
      assets.getOpenAPIVersionedAssetBase();
      assets.getOpenAPIDocAssets();
      const afterSecond = { existsCalls, readCalls, spawnCalls };

      console.log(JSON.stringify({ before, afterFirst, afterSecond }));
    `;

    const proc = Bun.spawnSync([process.execPath, '-e', probeScript], {
      cwd: REPO_ROOT,
      stdout: 'pipe',
      stderr: 'pipe',
    });

    expect(proc.exitCode).toBe(0);
    const result = JSON.parse(proc.stdout.toString().trim()) as {
      before: { existsCalls: number; readCalls: number; spawnCalls: number };
      afterFirst: { existsCalls: number; readCalls: number; spawnCalls: number };
      afterSecond: { existsCalls: number; readCalls: number; spawnCalls: number };
    };
    expect(result.before).toEqual({ existsCalls: 0, readCalls: 0, spawnCalls: 0 });
    expect(result.afterFirst.existsCalls).toBeGreaterThan(0);
    expect(result.afterFirst.readCalls).toBeGreaterThan(0);
    expect(result.afterFirst.spawnCalls).toBeGreaterThanOrEqual(1);
    expect(result.afterSecond).toEqual(result.afterFirst);
  });

  it('supports ETag/304, gzip negotiation with distinct -gzip ETag, and cached webmanifest (VEC-84)', async () => {
    const assetBase = getOpenAPIVersionedAssetBase();
    const missingLogged = new Set<string>();

    // Compressible asset: docs.js supports identity & gzip ETags, Vary, and 304.
    const jsPath = `${assetBase}/docs.js`;
    const plainRes = buildDocsAssetResponse(
      jsPath,
      missingLogged,
      undefined,
      new Request(`http://localhost${jsPath}`)
    )!;
    expect(plainRes.status).toBe(200);
    expect(plainRes.headers.get('content-encoding')).toBeNull();
    expect(plainRes.headers.get('vary')).toBe('accept-encoding');
    const plainEtag = plainRes.headers.get('etag');
    expect(plainEtag).toBeTruthy();

    const plain304 = buildDocsAssetResponse(
      jsPath,
      missingLogged,
      undefined,
      new Request(`http://localhost${jsPath}`, { headers: { 'if-none-match': plainEtag! } })
    )!;
    expect(plain304.status).toBe(304);
    expect(plain304.headers.get('etag')).toBe(plainEtag);
    expect(plain304.headers.get('vary')).toBe('accept-encoding');

    // Accept-Encoding: gzip -> compressed response with distinct -gzip ETag.
    const gzipRes = buildDocsAssetResponse(
      jsPath,
      missingLogged,
      undefined,
      new Request(`http://localhost${jsPath}`, { headers: { 'accept-encoding': 'br, gzip;q=0.8' } })
    )!;
    expect(gzipRes.status).toBe(200);
    expect(gzipRes.headers.get('content-encoding')).toBe('gzip');
    expect(gzipRes.headers.get('vary')).toBe('accept-encoding');
    const gzipEtag = gzipRes.headers.get('etag');
    expect(gzipEtag).toBeTruthy();
    expect(gzipEtag).not.toBe(plainEtag);
    expect(gzipEtag).toContain('-gzip"');
    const gunzipped = new TextDecoder().decode(Bun.gunzipSync(new Uint8Array(await gzipRes.arrayBuffer())));
    expect(gunzipped).toBe(await plainRes.text());

    // gzip;q=0 must NOT return gzip.
    const rejectedGzipRes = buildDocsAssetResponse(
      jsPath,
      missingLogged,
      undefined,
      new Request(`http://localhost${jsPath}`, { headers: { 'accept-encoding': 'gzip;q=0' } })
    )!;
    expect(rejectedGzipRes.status).toBe(200);
    expect(rejectedGzipRes.headers.get('content-encoding')).toBeNull();
    expect(rejectedGzipRes.headers.get('etag')).toBe(plainEtag);

    // Non-compressible PNG asset supports ETag/304 without gzip or Vary.
    const pngPath = `${assetBase}/favicon/favicon-32x32.png`;
    const pngRes = buildDocsAssetResponse(
      pngPath,
      missingLogged,
      undefined,
      new Request(`http://localhost${pngPath}`, { headers: { 'accept-encoding': 'gzip' } })
    )!;
    expect(pngRes.status).toBe(200);
    expect(pngRes.headers.get('content-encoding')).toBeNull();
    expect(pngRes.headers.get('vary')).toBeNull();
    const pngEtag = pngRes.headers.get('etag');
    expect(pngEtag).toBeTruthy();
    const png304 = buildDocsAssetResponse(
      pngPath,
      missingLogged,
      undefined,
      new Request(`http://localhost${pngPath}`, { headers: { 'if-none-match': pngEtag! } })
    )!;
    expect(png304.status).toBe(304);

    // Cached site.webmanifest: after initial resolution, serving it does zero readFileSync calls.
    expect(getOpenAPIDocAssets().length).toBeGreaterThan(0);
    const manifestPath = `${assetBase}/favicon/site.webmanifest`;
    const readSpy = spyOn(fs, 'readFileSync');
    try {
      const m1 = buildDocsAssetResponse(
        manifestPath,
        missingLogged,
        undefined,
        new Request(`http://localhost${manifestPath}`, { headers: { 'accept-encoding': 'gzip' } })
      )!;
      const m2 = buildDocsAssetResponse(
        manifestPath,
        missingLogged,
        undefined,
        new Request(`http://localhost${manifestPath}`)
      )!;
      expect(readSpy).not.toHaveBeenCalled();
      expect(m1.headers.get('content-encoding')).toBe('gzip');
      expect(m2.headers.get('content-encoding')).toBeNull();
      const text = await m2.text();
      expect(text).toContain(assetBase);
      expect(text).not.toContain('__ASSET_HASH__');
    } finally {
      readSpy.mockRestore();
    }
  });
});
