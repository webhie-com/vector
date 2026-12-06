import { existsSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { logger } from '../utils/logger';

/**
 * OpenAPI docs asset table and resolution (E3/VEC-29), moved from `src/core/server.ts`
 * unchanged: same candidate lists, warning texts, 404 bodies and cache-control values.
 */

export const OPENAPI_ASSET_ROOT = '/_vector/openapi';
const OPENAPI_DOCS_JS_ASSET_PATH = `${OPENAPI_ASSET_ROOT}/docs.js`;
const OPENAPI_DOCS_CSS_ASSET_PATH = `${OPENAPI_ASSET_ROOT}/docs.css`;
const OPENAPI_LOGO_DARK_ASSET_PATH = `${OPENAPI_ASSET_ROOT}/logo_dark.svg`;
const OPENAPI_LOGO_WHITE_ASSET_PATH = `${OPENAPI_ASSET_ROOT}/logo_white.svg`;
const OPENAPI_APPLE_TOUCH_ICON_ASSET_PATH = `${OPENAPI_ASSET_ROOT}/favicon/apple-touch-icon.png`;
const OPENAPI_FAVICON_32_ASSET_PATH = `${OPENAPI_ASSET_ROOT}/favicon/favicon-32x32.png`;
const OPENAPI_FAVICON_16_ASSET_PATH = `${OPENAPI_ASSET_ROOT}/favicon/favicon-16x16.png`;
const OPENAPI_FAVICON_ICO_ASSET_PATH = `${OPENAPI_ASSET_ROOT}/favicon/favicon.ico`;
const OPENAPI_WEBMANIFEST_ASSET_PATH = `${OPENAPI_ASSET_ROOT}/favicon/site.webmanifest`;
const OPENAPI_ANDROID_192_ASSET_PATH = `${OPENAPI_ASSET_ROOT}/favicon/android-chrome-192x192.png`;
const OPENAPI_ANDROID_512_ASSET_PATH = `${OPENAPI_ASSET_ROOT}/favicon/android-chrome-512x512.png`;
// Asset files resolve ONLY relative to `import.meta.url` (never CWD), so a
// user project file can never shadow a framework asset (OAPI-10).
const OPENAPI_LOGO_DARK_ASSET_RELATIVE_CANDIDATES = [
  // Bundled dist entrypoints (dist/index.mjs|dist/cli.js -> dist/openapi/assets/logo_dark.svg)
  './openapi/assets/logo_dark.svg',
  // Source execution (src/openapi/assets.ts -> src/openapi/assets/logo_dark.svg)
  '../openapi/assets/logo_dark.svg',
] as const;
const OPENAPI_LOGO_WHITE_ASSET_RELATIVE_CANDIDATES = [
  // Bundled dist entrypoints (dist/index.mjs|dist/cli.js -> dist/openapi/assets/logo_white.svg)
  './openapi/assets/logo_white.svg',
  // Source execution (src/openapi/assets.ts -> src/openapi/assets/logo_white.svg)
  '../openapi/assets/logo_white.svg',
] as const;
const OPENAPI_FAVICON_ASSET_RELATIVE_BASE_CANDIDATES = [
  './openapi/assets/favicon',
  '../openapi/assets/favicon',
] as const;
const OPENAPI_DOCS_JS_ASSET_RELATIVE_CANDIDATES = [
  // Bundled dist entrypoint (dist/index.mjs|dist/cli.js -> dist/openapi/assets/docs.js)
  './openapi/assets/docs.js',
  '../openapi/assets/docs.js',
] as const;
const OPENAPI_DOCS_CSS_ASSET_RELATIVE_CANDIDATES = [
  // Bundled dist entrypoint (dist/index.mjs|dist/cli.js -> dist/openapi/assets/docs.css)
  './openapi/assets/docs.css',
  // Source execution (src/openapi/assets.ts -> src/openapi/assets/docs.css)
  '../openapi/assets/docs.css',
] as const;
const OPENAPI_DOCS_TS_SOURCE_RELATIVE_CANDIDATES = [
  // Source execution fallback (src/core/server.ts -> src/openapi/ui/docs.ts)
  '../openapi/ui/docs.ts',
  './openapi/ui/docs.ts',
] as const;
export const MANIFEST_HASH_PLACEHOLDER = '__ASSET_HASH__';

function buildOpenAPIAssetCandidatePaths(bases: readonly string[], filename: string): string[] {
  return bases.map((base) => `${base}/${filename}`);
}

// `Bun.file(url)` does not expose its absolute path, and `Blob.toString()` is
// `[object Blob]`; remember the resolved path for synchronous reads.
const OPENAPI_ASSET_PATHS = new WeakMap<Blob, string>();

export function resolveOpenAPIAssetFile(relativeCandidates: readonly string[]): ReturnType<typeof Bun.file> | null {
  for (const relativePath of relativeCandidates) {
    try {
      const fileUrl = new URL(relativePath, import.meta.url);
      if (existsSync(fileUrl)) {
        const file = Bun.file(fileUrl);
        OPENAPI_ASSET_PATHS.set(file, fileURLToPath(fileUrl));
        return file;
      }
    } catch {
      // Ignore resolution failures and try the next candidate.
    }
  }

  return null;
}

export function assetPath(source: ReturnType<typeof Bun.file>): string {
  const known = OPENAPI_ASSET_PATHS.get(source);
  if (known) {
    return known;
  }

  // Defensive: `Bun.file` objects created outside the resolver (or under a
  // non-file URL scheme) have no recorded path; `fileURLToPath` would throw.
  const text = source.toString();
  return text.startsWith('/') ? text : '';
}

export function assetBytes(source: ReturnType<typeof Bun.file> | string): Uint8Array | string {
  return typeof source === 'string' ? source : readFileSync(assetPath(source));
}

/**
 * The docs client is compiled by `bun build` into `dist/openapi/assets/docs.js`
 * for packaged runs; from source (`src/openapi/assets.ts`) it is bundled
 * synchronously via `bun build` from `src/openapi/ui/docs.ts` into a classic
 * self-contained browser script so dev servers serve current code with zero
 * unresolved `import`/`export` statements.
 */
export function resolveOpenAPIDocsJs(
  jsCandidates: readonly string[] = OPENAPI_DOCS_JS_ASSET_RELATIVE_CANDIDATES,
  tsCandidates: readonly string[] = OPENAPI_DOCS_TS_SOURCE_RELATIVE_CANDIDATES
): ReturnType<typeof Bun.file> | string | null {
  const bundled = resolveOpenAPIAssetFile(jsCandidates);
  if (bundled) {
    return bundled;
  }

  const source = resolveOpenAPIAssetFile(tsCandidates);
  if (source) {
    const sourcePath = assetPath(source);
    // Like the production build (`--minify-whitespace`), identifiers and string
    // literals are preserved so tests can assert on the served bundle, while
    // `--format iife` guarantees a classic browser script with no top-level
    // `import`/`export` statements.
    const result = Bun.spawnSync(
      [process.execPath, 'build', sourcePath, '--target', 'browser', '--format', 'iife', '--minify-whitespace'],
      { stdout: 'pipe', stderr: 'pipe' }
    );
    if (result.exitCode === 0) {
      const output = result.stdout.toString();
      if (output.length > 0) {
        return output;
      }
    }

    const stderr = result.stderr.toString().trim();
    logger.warn(`[OpenAPI] Failed to bundle docs client from "${sourcePath}"${stderr ? `: ${stderr}` : ''}.`);
    return null;
  }

  return null;
}

const OPENAPI_DOCS_JS_SOURCE = resolveOpenAPIDocsJs();
const OPENAPI_DOCS_CSS_FILE = resolveOpenAPIAssetFile(OPENAPI_DOCS_CSS_ASSET_RELATIVE_CANDIDATES);
const OPENAPI_LOGO_DARK_ASSET_FILE = resolveOpenAPIAssetFile(OPENAPI_LOGO_DARK_ASSET_RELATIVE_CANDIDATES);
const OPENAPI_LOGO_WHITE_ASSET_FILE = resolveOpenAPIAssetFile(OPENAPI_LOGO_WHITE_ASSET_RELATIVE_CANDIDATES);
const OPENAPI_APPLE_TOUCH_ICON_ASSET_FILE = resolveOpenAPIAssetFile(
  buildOpenAPIAssetCandidatePaths(OPENAPI_FAVICON_ASSET_RELATIVE_BASE_CANDIDATES, 'apple-touch-icon.png')
);
const OPENAPI_FAVICON_32_ASSET_FILE = resolveOpenAPIAssetFile(
  buildOpenAPIAssetCandidatePaths(OPENAPI_FAVICON_ASSET_RELATIVE_BASE_CANDIDATES, 'favicon-32x32.png')
);
const OPENAPI_FAVICON_16_ASSET_FILE = resolveOpenAPIAssetFile(
  buildOpenAPIAssetCandidatePaths(OPENAPI_FAVICON_ASSET_RELATIVE_BASE_CANDIDATES, 'favicon-16x16.png')
);
const OPENAPI_FAVICON_ICO_ASSET_FILE = resolveOpenAPIAssetFile(
  buildOpenAPIAssetCandidatePaths(OPENAPI_FAVICON_ASSET_RELATIVE_BASE_CANDIDATES, 'favicon.ico')
);
const OPENAPI_WEBMANIFEST_ASSET_FILE = resolveOpenAPIAssetFile(
  buildOpenAPIAssetCandidatePaths(OPENAPI_FAVICON_ASSET_RELATIVE_BASE_CANDIDATES, 'site.webmanifest')
);
const OPENAPI_ANDROID_192_ASSET_FILE = resolveOpenAPIAssetFile(
  buildOpenAPIAssetCandidatePaths(OPENAPI_FAVICON_ASSET_RELATIVE_BASE_CANDIDATES, 'android-chrome-192x192.png')
);
const OPENAPI_ANDROID_512_ASSET_FILE = resolveOpenAPIAssetFile(
  buildOpenAPIAssetCandidatePaths(OPENAPI_FAVICON_ASSET_RELATIVE_BASE_CANDIDATES, 'android-chrome-512x512.png')
);

/**
 * Content hash over every docs asset, forming the versioned URL prefix
 * `/_vector/openapi/<hash>/…` (OAPI-10). The hash changes whenever any asset
 * bytes change, so `immutable` responses are safe.
 */
export const OPENAPI_ASSET_HASH = Bun.hash(
  [
    OPENAPI_DOCS_JS_SOURCE ? assetBytes(OPENAPI_DOCS_JS_SOURCE) : 'missing:docs.js',
    OPENAPI_DOCS_CSS_FILE ? assetBytes(OPENAPI_DOCS_CSS_FILE) : 'missing:docs.css',
    OPENAPI_LOGO_DARK_ASSET_FILE ? assetBytes(OPENAPI_LOGO_DARK_ASSET_FILE) : 'missing:logo_dark.svg',
    OPENAPI_LOGO_WHITE_ASSET_FILE ? assetBytes(OPENAPI_LOGO_WHITE_ASSET_FILE) : 'missing:logo_white.svg',
    OPENAPI_APPLE_TOUCH_ICON_ASSET_FILE
      ? assetBytes(OPENAPI_APPLE_TOUCH_ICON_ASSET_FILE)
      : 'missing:apple-touch-icon.png',
    OPENAPI_FAVICON_32_ASSET_FILE ? assetBytes(OPENAPI_FAVICON_32_ASSET_FILE) : 'missing:favicon-32x32.png',
    OPENAPI_FAVICON_16_ASSET_FILE ? assetBytes(OPENAPI_FAVICON_16_ASSET_FILE) : 'missing:favicon-16x16.png',
    OPENAPI_FAVICON_ICO_ASSET_FILE ? assetBytes(OPENAPI_FAVICON_ICO_ASSET_FILE) : 'missing:favicon.ico',
    OPENAPI_WEBMANIFEST_ASSET_FILE ? assetBytes(OPENAPI_WEBMANIFEST_ASSET_FILE) : 'missing:site.webmanifest',
    OPENAPI_ANDROID_192_ASSET_FILE ? assetBytes(OPENAPI_ANDROID_192_ASSET_FILE) : 'missing:android-chrome-192x192.png',
    OPENAPI_ANDROID_512_ASSET_FILE ? assetBytes(OPENAPI_ANDROID_512_ASSET_FILE) : 'missing:android-chrome-512x512.png',
  ]
    .map((bytes) => String(Bun.hash(bytes as string | Uint8Array)))
    .join(':')
).toString(16);
export const OPENAPI_VERSIONED_ASSET_BASE = `${OPENAPI_ASSET_ROOT}/${OPENAPI_ASSET_HASH}`;

export interface OpenAPIDocsAssetEntry {
  /** Versioned (content-hashed) URL path served by the docs page. */
  path: string;
  /** Legacy unversioned path, served with `max-age=0, must-revalidate`. */
  unversionedPath: string | null;
  file: ReturnType<typeof Bun.file> | string | null;
  contentType: string;
  filename: string;
  /** True for `site.webmanifest`, whose icon URLs embed the asset hash. */
  isManifest?: boolean;
}

// Single asset table (VEC-29): one loop serves every docs asset instead of
// per-asset copy-pasted branches.
export const OPENAPI_DOC_ASSETS: readonly OpenAPIDocsAssetEntry[] = [
  {
    path: `${OPENAPI_VERSIONED_ASSET_BASE}/docs.js`,
    unversionedPath: OPENAPI_DOCS_JS_ASSET_PATH,
    file: OPENAPI_DOCS_JS_SOURCE,
    contentType: 'application/javascript; charset=utf-8',
    filename: 'docs.js',
  },
  {
    path: `${OPENAPI_VERSIONED_ASSET_BASE}/docs.css`,
    unversionedPath: OPENAPI_DOCS_CSS_ASSET_PATH,
    file: OPENAPI_DOCS_CSS_FILE,
    contentType: 'text/css; charset=utf-8',
    filename: 'docs.css',
  },
  {
    path: `${OPENAPI_VERSIONED_ASSET_BASE}/logo_dark.svg`,
    unversionedPath: OPENAPI_LOGO_DARK_ASSET_PATH,
    file: OPENAPI_LOGO_DARK_ASSET_FILE,
    contentType: 'image/svg+xml; charset=utf-8',
    filename: 'logo_dark.svg',
  },
  {
    path: `${OPENAPI_VERSIONED_ASSET_BASE}/logo_white.svg`,
    unversionedPath: OPENAPI_LOGO_WHITE_ASSET_PATH,
    file: OPENAPI_LOGO_WHITE_ASSET_FILE,
    contentType: 'image/svg+xml; charset=utf-8',
    filename: 'logo_white.svg',
  },
  {
    path: `${OPENAPI_VERSIONED_ASSET_BASE}/favicon/apple-touch-icon.png`,
    unversionedPath: OPENAPI_APPLE_TOUCH_ICON_ASSET_PATH,
    file: OPENAPI_APPLE_TOUCH_ICON_ASSET_FILE,
    contentType: 'image/png',
    filename: 'apple-touch-icon.png',
  },
  {
    path: `${OPENAPI_VERSIONED_ASSET_BASE}/favicon/favicon-32x32.png`,
    unversionedPath: OPENAPI_FAVICON_32_ASSET_PATH,
    file: OPENAPI_FAVICON_32_ASSET_FILE,
    contentType: 'image/png',
    filename: 'favicon-32x32.png',
  },
  {
    path: `${OPENAPI_VERSIONED_ASSET_BASE}/favicon/favicon-16x16.png`,
    unversionedPath: OPENAPI_FAVICON_16_ASSET_PATH,
    file: OPENAPI_FAVICON_16_ASSET_FILE,
    contentType: 'image/png',
    filename: 'favicon-16x16.png',
  },
  {
    path: `${OPENAPI_VERSIONED_ASSET_BASE}/favicon/favicon.ico`,
    unversionedPath: OPENAPI_FAVICON_ICO_ASSET_PATH,
    file: OPENAPI_FAVICON_ICO_ASSET_FILE,
    contentType: 'image/x-icon',
    filename: 'favicon.ico',
  },
  {
    path: `${OPENAPI_VERSIONED_ASSET_BASE}/favicon/site.webmanifest`,
    unversionedPath: OPENAPI_WEBMANIFEST_ASSET_PATH,
    file: OPENAPI_WEBMANIFEST_ASSET_FILE,
    contentType: 'application/manifest+json; charset=utf-8',
    filename: 'site.webmanifest',
    isManifest: true,
  },
  {
    path: `${OPENAPI_VERSIONED_ASSET_BASE}/favicon/android-chrome-192x192.png`,
    unversionedPath: OPENAPI_ANDROID_192_ASSET_PATH,
    file: OPENAPI_ANDROID_192_ASSET_FILE,
    contentType: 'image/png',
    filename: 'android-chrome-192x192.png',
  },
  {
    path: `${OPENAPI_VERSIONED_ASSET_BASE}/favicon/android-chrome-512x512.png`,
    unversionedPath: OPENAPI_ANDROID_512_ASSET_PATH,
    file: OPENAPI_ANDROID_512_ASSET_FILE,
    contentType: 'image/png',
    filename: 'android-chrome-512x512.png',
  },
] as const;

export const DOCS_HTML_CACHE_CONTROL = 'public, max-age=0, must-revalidate';
export const OPENAPI_JSON_CACHE_CONTROL = 'public, max-age=0, must-revalidate';
export const DOCS_ASSET_CACHE_CONTROL = 'public, max-age=31536000, immutable';
export const DOCS_ASSET_ERROR_CACHE_CONTROL = 'no-store';
// Applied to `/docs`, the docs spec endpoint and every asset response
// (including 404 fallbacks) so the docs page can only load same-origin
// scripts/styles/images and never leaks referrer or MIME guesses (OAPI-10).
export const DOCS_SECURITY_HEADERS: Readonly<Record<string, string>> = {
  'content-security-policy':
    "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'; font-src 'self'; manifest-src 'self'; frame-ancestors 'none'; base-uri 'none'",
  'x-content-type-options': 'nosniff',
  'referrer-policy': 'no-referrer',
};

/**
 * Serves an entry of {@link OPENAPI_DOC_ASSETS}: versioned (`immutable`) vs legacy
 * (`max-age=0, must-revalidate`) cache-control, the hash-substituted web manifest, the
 * `no-store` missing-asset 404 (warn-once per filename) and the `no-store` 404 for
 * unknown files inside the content-hashed namespace. Returns `null` when the pathname
 * belongs to neither (the request falls through to the router).
 */
export function buildDocsAssetResponse(
  pathname: string,
  isHead: boolean,
  missingAssetLogged: Set<string>,
  assets: readonly OpenAPIDocsAssetEntry[] = OPENAPI_DOC_ASSETS
): Response | null {
  const asset = assets.find((entry) => pathname === entry.path || pathname === entry.unversionedPath);
  if (!asset && pathname.startsWith(`${OPENAPI_VERSIONED_ASSET_BASE}/`)) {
    // Unknown files inside the content-hashed namespace never existed.
    return new Response(isHead ? null : 'OpenAPI docs asset not found.', {
      status: 404,
      headers: {
        'content-type': 'text/plain; charset=utf-8',
        'cache-control': DOCS_ASSET_ERROR_CACHE_CONTROL,
        ...DOCS_SECURITY_HEADERS,
      },
    });
  }

  if (!asset) {
    return null;
  }

  if (!asset.file) {
    if (!missingAssetLogged.has(asset.filename)) {
      missingAssetLogged.add(asset.filename);
      logger.warn(`[OpenAPI] Missing docs runtime asset "${asset.filename}".`);
    }

    // Every fallback/missing-asset response is `no-store` (OAPI-10).
    return new Response(isHead ? null : `OpenAPI docs runtime asset missing: ${asset.filename}`, {
      status: 404,
      headers: {
        'content-type': 'text/plain; charset=utf-8',
        'cache-control': DOCS_ASSET_ERROR_CACHE_CONTROL,
        ...DOCS_SECURITY_HEADERS,
      },
    });
  }

  const isVersioned = pathname === asset.path;
  const cacheControl = isVersioned ? DOCS_ASSET_CACHE_CONTROL : DOCS_HTML_CACHE_CONTROL;

  if (asset.isManifest) {
    // The web manifest embeds icon URLs under the content-hashed prefix.
    const manifestText = typeof asset.file === 'string' ? asset.file : readFileSync(assetPath(asset.file), 'utf8');
    return new Response(isHead ? null : manifestText.split(MANIFEST_HASH_PLACEHOLDER).join(OPENAPI_ASSET_HASH), {
      status: 200,
      headers: {
        'content-type': asset.contentType,
        'cache-control': cacheControl,
        ...DOCS_SECURITY_HEADERS,
      },
    });
  }

  return new Response(isHead ? null : asset.file, {
    status: 200,
    headers: {
      'content-type': asset.contentType,
      'cache-control': cacheControl,
      ...DOCS_SECURITY_HEADERS,
    },
  });
}
