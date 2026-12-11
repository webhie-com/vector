import { existsSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { logger } from '../utils/logger';
import { getEmbeddedOpenAPIAsset, HAS_EMBEDDED_OPENAPI_ASSETS } from './embedded-assets';

const UTF8_DECODER = new TextDecoder();
const Q_VALUE_RE = /^(?:0(?:\.\d+)?|1(?:\.0+)?)$/;

function parseQValue(raw: string): number | null {
  const value = raw.trim();
  if (!Q_VALUE_RE.test(value)) {
    return null;
  }
  return Number(value);
}

/**
 * RFC 9110 `Accept-Encoding` negotiation for gzip/x-gzip respecting q-values
 * (`gzip;q=0` explicitly rejects gzip; malformed q-values are ignored).
 */
export function acceptsGzipEncoding(acceptEncoding: string | null): boolean {
  if (!acceptEncoding) {
    return false;
  }

  let gzipQ: number | null = null;

  for (const rawEntry of acceptEncoding.split(',')) {
    const entry = rawEntry.trim();
    if (!entry) continue;
    const parts = entry.split(';');
    const coding = (parts[0] ?? '').trim().toLowerCase();
    if (coding !== 'gzip' && coding !== 'x-gzip') {
      continue;
    }

    let q = 1;
    let valid = true;
    for (let i = 1; i < parts.length; i += 1) {
      const param = (parts[i] ?? '').trim();
      if (!param) continue;
      const eqIndex = param.indexOf('=');
      if (eqIndex === -1) continue;
      const key = param.slice(0, eqIndex).trim().toLowerCase();
      if (key !== 'q') continue;
      const parsed = parseQValue(param.slice(eqIndex + 1));
      if (parsed === null) {
        valid = false;
        break;
      }
      q = parsed;
    }

    if (!valid) {
      continue;
    }

    gzipQ = gzipQ === null ? q : Math.max(gzipQ, q);
  }

  return gzipQ !== null && gzipQ > 0;
}

function extractOpaqueEtag(tag: string): string | null {
  const trimmed = tag.trim();
  const withoutWeak = trimmed.startsWith('W/') ? trimmed.slice(2) : trimmed;
  if (withoutWeak.length >= 2 && withoutWeak.startsWith('"') && withoutWeak.endsWith('"')) {
    return withoutWeak;
  }
  return null;
}

/** RFC 9110 weak-comparison `If-None-Match` matcher supporting `*`, weak tags (`W/"..."`), and lists. */
export function matchesIfNoneMatch(headerValue: string | null, currentEtag: string): boolean {
  if (!headerValue) {
    return false;
  }
  const trimmed = headerValue.trim();
  if (trimmed === '*') {
    return true;
  }
  const currentOpaque = extractOpaqueEtag(currentEtag);
  if (currentOpaque === null) {
    return false;
  }

  let i = 0;
  const len = trimmed.length;
  while (i < len) {
    while (i < len && (trimmed[i] === ' ' || trimmed[i] === '\t' || trimmed[i] === ',')) {
      i += 1;
    }
    if (i >= len) break;

    const start = i;
    if (trimmed[i] === 'W' && trimmed[i + 1] === '/') {
      i += 2;
    }
    if (trimmed[i] === '"') {
      i += 1;
      while (i < len && trimmed[i] !== '"') {
        i += 1;
      }
      if (i < len && trimmed[i] === '"') {
        i += 1;
        const token = trimmed.slice(start, i);
        let after = i;
        while (after < len && (trimmed[after] === ' ' || trimmed[after] === '\t')) {
          after += 1;
        }
        if (after === len || trimmed[after] === ',') {
          if (extractOpaqueEtag(token) === currentOpaque) {
            return true;
          }
          i = after;
          continue;
        }
      }
    }

    while (i < len && trimmed[i] !== ',') {
      i += 1;
    }
  }

  return false;
}

function asArrayBufferUint8Array(bytes: Uint8Array): Uint8Array<ArrayBuffer> {
  if (bytes.buffer instanceof ArrayBuffer) {
    return bytes as Uint8Array<ArrayBuffer>;
  }
  return new Uint8Array(bytes);
}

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
  const moduleUrl = (import.meta as { url: string }).url;
  for (const relativePath of relativeCandidates) {
    try {
      const filePath = fileURLToPath(new URL(relativePath, moduleUrl));
      if (existsSync(filePath)) {
        const file = Bun.file(filePath);
        OPENAPI_ASSET_PATHS.set(file, filePath);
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

export function assetBytes(
  source: ReturnType<typeof Bun.file> | Uint8Array<ArrayBuffer> | string
): Uint8Array | string {
  return typeof source === 'string' || source instanceof Uint8Array ? source : readFileSync(assetPath(source));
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

export interface OpenAPIDocsAssetEntry {
  /** Versioned (content-hashed) URL path served by the docs page. */
  path: string;
  /** Legacy unversioned path, served with `max-age=0, must-revalidate`. */
  unversionedPath: string | null;
  file: ReturnType<typeof Bun.file> | Uint8Array<ArrayBuffer> | string | null;
  contentType: string;
  filename: string;
  /** True for `site.webmanifest`, whose icon URLs embed the asset hash. */
  isManifest?: boolean;
  /** True for text/SVG/JS/CSS/manifest assets eligible for gzip compression. */
  compressible?: boolean;
}

interface AssetPayloadCache {
  /** Preloaded body for compressible/manifest assets (never re-read from disk per request). */
  body?: string | Uint8Array<ArrayBuffer>;
  /** Lazily computed gzip payload on first gzip request. */
  gzip?: Uint8Array<ArrayBuffer>;
  etag: string;
  gzipEtag?: string;
}

interface OpenAPIAssetBundle {
  hash: string;
  versionedBase: string;
  assets: readonly OpenAPIDocsAssetEntry[];
  assetsByPath: Map<string, OpenAPIDocsAssetEntry>;
}

const ASSET_PAYLOAD_CACHE = new WeakMap<OpenAPIDocsAssetEntry, AssetPayloadCache>();
let resolvedAssetBundle: OpenAPIAssetBundle | null = null;

/**
 * Lazily resolves and content-hashes all OpenAPI docs assets on first access so
 * importing `vector-framework` (or running with docs disabled) performs zero
 * synchronous disk I/O or `docs.ts` bundling at module import time.
 */
function getResolvedAssets(): OpenAPIAssetBundle {
  if (resolvedAssetBundle !== null) {
    return resolvedAssetBundle;
  }

  const rawDefinitions: ReadonlyArray<{
    relPath: string;
    unversionedPath: string;
    file: ReturnType<typeof Bun.file> | Uint8Array<ArrayBuffer> | string | null;
    contentType: string;
    filename: string;
    isManifest?: boolean;
    compressible?: boolean;
  }> = [
    {
      relPath: 'docs.js',
      unversionedPath: OPENAPI_DOCS_JS_ASSET_PATH,
      file: HAS_EMBEDDED_OPENAPI_ASSETS ? getEmbeddedOpenAPIAsset('docs.js') : resolveOpenAPIDocsJs(),
      contentType: 'application/javascript; charset=utf-8',
      filename: 'docs.js',
      compressible: true,
    },
    {
      relPath: 'docs.css',
      unversionedPath: OPENAPI_DOCS_CSS_ASSET_PATH,
      file: resolveOpenAPIEmbeddedOrDisk('docs.css', OPENAPI_DOCS_CSS_ASSET_RELATIVE_CANDIDATES),
      contentType: 'text/css; charset=utf-8',
      filename: 'docs.css',
      compressible: true,
    },
    {
      relPath: 'logo_dark.svg',
      unversionedPath: OPENAPI_LOGO_DARK_ASSET_PATH,
      file: resolveOpenAPIEmbeddedOrDisk('logo_dark.svg', OPENAPI_LOGO_DARK_ASSET_RELATIVE_CANDIDATES),
      contentType: 'image/svg+xml; charset=utf-8',
      filename: 'logo_dark.svg',
      compressible: true,
    },
    {
      relPath: 'logo_white.svg',
      unversionedPath: OPENAPI_LOGO_WHITE_ASSET_PATH,
      file: resolveOpenAPIEmbeddedOrDisk('logo_white.svg', OPENAPI_LOGO_WHITE_ASSET_RELATIVE_CANDIDATES),
      contentType: 'image/svg+xml; charset=utf-8',
      filename: 'logo_white.svg',
      compressible: true,
    },
    {
      relPath: 'favicon/apple-touch-icon.png',
      unversionedPath: OPENAPI_APPLE_TOUCH_ICON_ASSET_PATH,
      file: resolveOpenAPIEmbeddedOrDisk(
        'favicon/apple-touch-icon.png',
        buildOpenAPIAssetCandidatePaths(OPENAPI_FAVICON_ASSET_RELATIVE_BASE_CANDIDATES, 'apple-touch-icon.png')
      ),
      contentType: 'image/png',
      filename: 'apple-touch-icon.png',
    },
    {
      relPath: 'favicon/favicon-32x32.png',
      unversionedPath: OPENAPI_FAVICON_32_ASSET_PATH,
      file: resolveOpenAPIEmbeddedOrDisk(
        'favicon/favicon-32x32.png',
        buildOpenAPIAssetCandidatePaths(OPENAPI_FAVICON_ASSET_RELATIVE_BASE_CANDIDATES, 'favicon-32x32.png')
      ),
      contentType: 'image/png',
      filename: 'favicon-32x32.png',
    },
    {
      relPath: 'favicon/favicon-16x16.png',
      unversionedPath: OPENAPI_FAVICON_16_ASSET_PATH,
      file: resolveOpenAPIEmbeddedOrDisk(
        'favicon/favicon-16x16.png',
        buildOpenAPIAssetCandidatePaths(OPENAPI_FAVICON_ASSET_RELATIVE_BASE_CANDIDATES, 'favicon-16x16.png')
      ),
      contentType: 'image/png',
      filename: 'favicon-16x16.png',
    },
    {
      relPath: 'favicon/favicon.ico',
      unversionedPath: OPENAPI_FAVICON_ICO_ASSET_PATH,
      file: resolveOpenAPIEmbeddedOrDisk(
        'favicon/favicon.ico',
        buildOpenAPIAssetCandidatePaths(OPENAPI_FAVICON_ASSET_RELATIVE_BASE_CANDIDATES, 'favicon.ico')
      ),
      contentType: 'image/x-icon',
      filename: 'favicon.ico',
    },
    {
      relPath: 'favicon/site.webmanifest',
      unversionedPath: OPENAPI_WEBMANIFEST_ASSET_PATH,
      file: resolveOpenAPIEmbeddedOrDisk(
        'favicon/site.webmanifest',
        buildOpenAPIAssetCandidatePaths(OPENAPI_FAVICON_ASSET_RELATIVE_BASE_CANDIDATES, 'site.webmanifest')
      ),
      contentType: 'application/manifest+json; charset=utf-8',
      filename: 'site.webmanifest',
      isManifest: true,
      compressible: true,
    },
    {
      relPath: 'favicon/android-chrome-192x192.png',
      unversionedPath: OPENAPI_ANDROID_192_ASSET_PATH,
      file: resolveOpenAPIEmbeddedOrDisk(
        'favicon/android-chrome-192x192.png',
        buildOpenAPIAssetCandidatePaths(OPENAPI_FAVICON_ASSET_RELATIVE_BASE_CANDIDATES, 'android-chrome-192x192.png')
      ),
      contentType: 'image/png',
      filename: 'android-chrome-192x192.png',
    },
    {
      relPath: 'favicon/android-chrome-512x512.png',
      unversionedPath: OPENAPI_ANDROID_512_ASSET_PATH,
      file: resolveOpenAPIEmbeddedOrDisk(
        'favicon/android-chrome-512x512.png',
        buildOpenAPIAssetCandidatePaths(OPENAPI_FAVICON_ASSET_RELATIVE_BASE_CANDIDATES, 'android-chrome-512x512.png')
      ),
      contentType: 'image/png',
      filename: 'android-chrome-512x512.png',
    },
  ];

  // Read each resolved asset once to compute both the global versioned-prefix hash
  // and per-asset ETags / precomputed manifest & compressible bodies.
  const rawContents = rawDefinitions.map((def) => (def.file ? assetBytes(def.file) : null));
  const perAssetHashes = rawDefinitions.map((def, index) => {
    const content = rawContents[index];
    return String(Bun.hash(content !== undefined && content !== null ? content : `missing:${def.filename}`));
  });

  const hash = Bun.hash(perAssetHashes.join(':')).toString(16);
  const versionedBase = `${OPENAPI_ASSET_ROOT}/${hash}`;
  const assets: OpenAPIDocsAssetEntry[] = [];
  const assetsByPath = new Map<string, OpenAPIDocsAssetEntry>();

  for (let i = 0; i < rawDefinitions.length; i += 1) {
    const def = rawDefinitions[i];
    if (!def) continue;
    const entry: OpenAPIDocsAssetEntry = {
      path: `${versionedBase}/${def.relPath}`,
      unversionedPath: def.unversionedPath,
      file: def.file,
      contentType: def.contentType,
      filename: def.filename,
      ...(def.isManifest ? { isManifest: true } : {}),
      ...(def.compressible ? { compressible: true } : {}),
    };

    const raw = rawContents[i] ?? null;
    if (raw !== null) {
      if (def.isManifest) {
        const manifestText = typeof raw === 'string' ? raw : UTF8_DECODER.decode(raw);
        const substituted = manifestText.split(MANIFEST_HASH_PLACEHOLDER).join(hash);
        const entryHash = Bun.hash(substituted).toString(16);
        ASSET_PAYLOAD_CACHE.set(entry, {
          body: substituted,
          etag: `"${entryHash}"`,
          gzipEtag: `"${entryHash}-gzip"`,
        });
      } else if (def.compressible) {
        const body = typeof raw === 'string' ? raw : asArrayBufferUint8Array(raw);
        const entryHash = Bun.hash(body).toString(16);
        ASSET_PAYLOAD_CACHE.set(entry, {
          body,
          etag: `"${entryHash}"`,
          gzipEtag: `"${entryHash}-gzip"`,
        });
      } else {
        const entryHash = Bun.hash(raw).toString(16);
        ASSET_PAYLOAD_CACHE.set(entry, {
          etag: `"${entryHash}"`,
        });
      }
    }

    assets.push(entry);
    assetsByPath.set(entry.path, entry);
    if (entry.unversionedPath) {
      assetsByPath.set(entry.unversionedPath, entry);
    }
  }

  resolvedAssetBundle = { hash, versionedBase, assets, assetsByPath };
  return resolvedAssetBundle;
}

/**
 * Content hash over every docs asset, forming the versioned URL prefix
 * `/_vector/openapi/<hash>/…` (OAPI-10). Resolved lazily on first call.
 */
export function getOpenAPIAssetHash(): string {
  return getResolvedAssets().hash;
}

/** Content-hashed docs asset URL prefix (`/_vector/openapi/<hash>`). Resolved lazily on first call. */
export function getOpenAPIVersionedAssetBase(): string {
  return getResolvedAssets().versionedBase;
}

/** Resolved docs asset table (VEC-29). Initialized lazily on first call. */
export function getOpenAPIDocAssets(): readonly OpenAPIDocsAssetEntry[] {
  return getResolvedAssets().assets;
}

function getOrCreateAssetPayload(
  asset: OpenAPIDocsAssetEntry,
  file: ReturnType<typeof Bun.file> | Uint8Array<ArrayBuffer> | string
): AssetPayloadCache {
  const existing = ASSET_PAYLOAD_CACHE.get(asset);
  if (existing) {
    return existing;
  }

  const raw = assetBytes(file);
  let payload: AssetPayloadCache;
  if (asset.isManifest) {
    const manifestText = typeof raw === 'string' ? raw : UTF8_DECODER.decode(raw);
    const substituted = manifestText.split(MANIFEST_HASH_PLACEHOLDER).join(getOpenAPIAssetHash());
    const entryHash = Bun.hash(substituted).toString(16);
    payload = {
      body: substituted,
      etag: `"${entryHash}"`,
      gzipEtag: `"${entryHash}-gzip"`,
    };
  } else if (asset.compressible) {
    const body = typeof raw === 'string' ? raw : asArrayBufferUint8Array(raw);
    const entryHash = Bun.hash(body).toString(16);
    payload = {
      body,
      etag: `"${entryHash}"`,
      gzipEtag: `"${entryHash}-gzip"`,
    };
  } else {
    const entryHash = Bun.hash(raw).toString(16);
    payload = {
      etag: `"${entryHash}"`,
    };
  }

  ASSET_PAYLOAD_CACHE.set(asset, payload);
  return payload;
}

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
 * Serves an entry of {@link getOpenAPIDocAssets}: versioned (`immutable`) vs legacy
 * (`max-age=0, must-revalidate`) cache-control, ETag / `If-None-Match` (`304`),
 * gzip compression (`Accept-Encoding` + `Vary: accept-encoding` + `-gzip` ETag)
 * for compressible assets, cached hash-substituted web manifest, the `no-store`
 * missing-asset 404 (warn-once per filename), and the `no-store` 404 for unknown
 * files inside the content-hashed namespace. Returns `null` when the pathname
 * belongs to neither (the request falls through to the router).
 */
export function buildDocsAssetResponse(
  pathname: string,
  missingAssetLogged: Set<string>,
  assets?: readonly OpenAPIDocsAssetEntry[],
  request?: Request
): Response | null {
  let asset: OpenAPIDocsAssetEntry | undefined;
  let versionedBase: string | null = null;

  if (assets === undefined) {
    if (!pathname.startsWith(`${OPENAPI_ASSET_ROOT}/`)) {
      return null;
    }
    const bundle = getResolvedAssets();
    asset = bundle.assetsByPath.get(pathname);
    versionedBase = bundle.versionedBase;
  } else {
    asset = assets.find((entry) => pathname === entry.path || pathname === entry.unversionedPath);
    if (!asset && pathname.startsWith(`${OPENAPI_ASSET_ROOT}/`)) {
      versionedBase = getOpenAPIVersionedAssetBase();
    }
  }

  if (!asset && versionedBase !== null && pathname.startsWith(`${versionedBase}/`)) {
    // Unknown files inside the content-hashed namespace never existed.
    return new Response('OpenAPI docs asset not found.', {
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
    return new Response(`OpenAPI docs runtime asset missing: ${asset.filename}`, {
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
  const payload = getOrCreateAssetPayload(asset, asset.file);
  const isCompressible = asset.compressible === true || asset.isManifest === true;

  if (isCompressible) {
    const useGzip = request ? acceptsGzipEncoding(request.headers.get('accept-encoding')) : false;
    const etag = useGzip && payload.gzipEtag ? payload.gzipEtag : payload.etag;

    if (request && matchesIfNoneMatch(request.headers.get('if-none-match'), etag)) {
      return new Response(null, {
        status: 304,
        headers: {
          etag,
          'cache-control': cacheControl,
          vary: 'accept-encoding',
          ...DOCS_SECURITY_HEADERS,
        },
      });
    }

    if (useGzip && payload.body !== undefined) {
      payload.gzip ??= Bun.gzipSync(payload.body);
      return new Response(payload.gzip, {
        status: 200,
        headers: {
          'content-type': asset.contentType,
          'content-encoding': 'gzip',
          etag,
          'cache-control': cacheControl,
          vary: 'accept-encoding',
          ...DOCS_SECURITY_HEADERS,
        },
      });
    }

    return new Response(payload.body ?? asset.file, {
      status: 200,
      headers: {
        'content-type': asset.contentType,
        etag,
        'cache-control': cacheControl,
        vary: 'accept-encoding',
        ...DOCS_SECURITY_HEADERS,
      },
    });
  }

  const etag = payload.etag;
  if (request && matchesIfNoneMatch(request.headers.get('if-none-match'), etag)) {
    return new Response(null, {
      status: 304,
      headers: {
        etag,
        'cache-control': cacheControl,
        ...DOCS_SECURITY_HEADERS,
      },
    });
  }

  return new Response(asset.file, {
    status: 200,
    headers: {
      'content-type': asset.contentType,
      etag,
      'cache-control': cacheControl,
      ...DOCS_SECURITY_HEADERS,
    },
  });
}

function resolveOpenAPIEmbeddedOrDisk(key: string, candidates: readonly string[]): OpenAPIDocsAssetEntry['file'] {
  return HAS_EMBEDDED_OPENAPI_ASSETS ? getEmbeddedOpenAPIAsset(key) : resolveOpenAPIAssetFile(candidates);
}
