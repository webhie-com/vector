import { describe, expect, it } from 'bun:test';
import {
  buildDocsAssetResponse,
  OPENAPI_VERSIONED_ASSET_BASE,
  type OpenAPIDocsAssetEntry,
  resolveOpenAPIDocsJs,
} from '../../../src/openapi/assets';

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
    const assets: readonly OpenAPIDocsAssetEntry[] = [
      {
        path: `${OPENAPI_VERSIONED_ASSET_BASE}/docs.js`,
        unversionedPath: '/_vector/openapi/docs.js',
        file: missingDocsJs,
        contentType: 'application/javascript; charset=utf-8',
        filename: 'docs.js',
      },
    ];

    const missingLogged = new Set<string>();
    const response = buildDocsAssetResponse(`${OPENAPI_VERSIONED_ASSET_BASE}/docs.js`, false, missingLogged, assets);

    expect(response).toBeInstanceOf(Response);
    expect(response!.status).toBe(404);
    expect(response!.headers.get('cache-control')).toBe('no-store');
    expect(response!.headers.get('x-content-type-options')).toBe('nosniff');
    expect(response!.headers.get('referrer-policy')).toBe('no-referrer');
    expect(await response!.text()).toContain('docs.js');
    expect(missingLogged.has('docs.js')).toBe(true);

    const headResponse = buildDocsAssetResponse('/_vector/openapi/docs.js', true, missingLogged, assets);
    expect(headResponse).toBeInstanceOf(Response);
    expect(headResponse!.status).toBe(404);
    expect(headResponse!.headers.get('cache-control')).toBe('no-store');
    expect(await headResponse!.text()).toBe('');
  });
});
