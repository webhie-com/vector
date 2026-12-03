import { existsSync } from 'node:fs';
import type { Server } from 'bun';
import type { CheckpointGateway } from '../checkpoint/gateway';
import { renderOpenAPIDocsHtml } from '../openapi/docs-ui';
import { generateOpenAPIDocument } from '../openapi/generator';
import type {
  CorsOptions,
  DefaultVectorTypes,
  OpenAPIAuthOptions,
  OpenAPIOptions,
  VectorConfig,
  VectorTypes,
} from '../types';
import { type CorsConfig, cors } from '../utils/cors';
import { resolveDevelopmentMode } from '../utils/environment';
import { logger } from '../utils/logger';
import { escapeRegex } from '../utils/path';
import type { VectorRouter } from './router';

const OPENAPI_TARGETS: readonly string[] = ['openapi-3.0', 'draft-2020-12', 'draft-07'];

interface NormalizedOpenAPIConfig {
  enabled: boolean;
  path: string;
  target: string;
  auth?: OpenAPIAuthOptions;
  docs: {
    enabled: boolean;
    path: string;
    exposePaths?: string[];
  };
  info?: {
    title?: string;
    version?: string;
    description?: string;
  };
}

const OPENAPI_TAILWIND_ASSET_PATH = '/_vector/openapi/tailwindcdn.js';
const OPENAPI_LOGO_DARK_ASSET_PATH = '/_vector/openapi/logo_dark.svg';
const OPENAPI_LOGO_WHITE_ASSET_PATH = '/_vector/openapi/logo_white.svg';
const OPENAPI_APPLE_TOUCH_ICON_ASSET_PATH = '/_vector/openapi/favicon/apple-touch-icon.png';
const OPENAPI_FAVICON_32_ASSET_PATH = '/_vector/openapi/favicon/favicon-32x32.png';
const OPENAPI_FAVICON_16_ASSET_PATH = '/_vector/openapi/favicon/favicon-16x16.png';
const OPENAPI_FAVICON_ICO_ASSET_PATH = '/_vector/openapi/favicon/favicon.ico';
const OPENAPI_WEBMANIFEST_ASSET_PATH = '/_vector/openapi/favicon/site.webmanifest';
const OPENAPI_ANDROID_192_ASSET_PATH = '/_vector/openapi/favicon/android-chrome-192x192.png';
const OPENAPI_ANDROID_512_ASSET_PATH = '/_vector/openapi/favicon/android-chrome-512x512.png';
const OPENAPI_TAILWIND_ASSET_RELATIVE_CANDIDATES = [
  // Bundled dist entrypoints (dist/index.mjs|dist/cli.js -> dist/openapi/assets/tailwindcdn.js)
  './openapi/assets/tailwindcdn.js',
  // Source execution (src/core/server.ts -> src/openapi/assets/tailwindcdn.js)
  '../openapi/assets/tailwindcdn.js',
] as const;
const OPENAPI_LOGO_DARK_ASSET_RELATIVE_CANDIDATES = [
  // Bundled dist entrypoints (dist/index.mjs|dist/cli.js -> dist/openapi/assets/logo_dark.svg)
  './openapi/assets/logo_dark.svg',
  // Source execution (src/core/server.ts -> src/openapi/assets/logo_dark.svg)
  '../openapi/assets/logo_dark.svg',
] as const;
const OPENAPI_LOGO_WHITE_ASSET_RELATIVE_CANDIDATES = [
  // Bundled dist entrypoints (dist/index.mjs|dist/cli.js -> dist/openapi/assets/logo_white.svg)
  './openapi/assets/logo_white.svg',
  // Source execution (src/core/server.ts -> src/openapi/assets/logo_white.svg)
  '../openapi/assets/logo_white.svg',
] as const;
const OPENAPI_FAVICON_ASSET_RELATIVE_BASE_CANDIDATES = [
  './openapi/assets/favicon',
  '../openapi/assets/favicon',
] as const;
const OPENAPI_TAILWIND_ASSET_INLINE_FALLBACK = '/* OpenAPI docs runtime asset missing: tailwind disabled */';

function buildOpenAPIAssetCandidatePaths(bases: readonly string[], filename: string): string[] {
  return bases.map((base) => `${base}/${filename}`);
}

function resolveOpenAPIAssetFile(relativeCandidates: readonly string[]): ReturnType<typeof Bun.file> | null {
  for (const relativePath of relativeCandidates) {
    try {
      const fileUrl = new URL(relativePath, import.meta.url);
      if (existsSync(fileUrl)) {
        return Bun.file(fileUrl);
      }
    } catch {
      // Ignore resolution failures and try the next candidate.
    }
  }

  return null;
}

const OPENAPI_TAILWIND_ASSET_FILE = resolveOpenAPIAssetFile(OPENAPI_TAILWIND_ASSET_RELATIVE_CANDIDATES);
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
const OPENAPI_FAVICON_ASSETS = [
  {
    path: OPENAPI_APPLE_TOUCH_ICON_ASSET_PATH,
    file: OPENAPI_APPLE_TOUCH_ICON_ASSET_FILE,
    contentType: 'image/png',
    filename: 'apple-touch-icon.png',
  },
  {
    path: OPENAPI_FAVICON_32_ASSET_PATH,
    file: OPENAPI_FAVICON_32_ASSET_FILE,
    contentType: 'image/png',
    filename: 'favicon-32x32.png',
  },
  {
    path: OPENAPI_FAVICON_16_ASSET_PATH,
    file: OPENAPI_FAVICON_16_ASSET_FILE,
    contentType: 'image/png',
    filename: 'favicon-16x16.png',
  },
  {
    path: OPENAPI_FAVICON_ICO_ASSET_PATH,
    file: OPENAPI_FAVICON_ICO_ASSET_FILE,
    contentType: 'image/x-icon',
    filename: 'favicon.ico',
  },
  {
    path: OPENAPI_WEBMANIFEST_ASSET_PATH,
    file: OPENAPI_WEBMANIFEST_ASSET_FILE,
    contentType: 'application/manifest+json; charset=utf-8',
    filename: 'site.webmanifest',
  },
  {
    path: OPENAPI_ANDROID_192_ASSET_PATH,
    file: OPENAPI_ANDROID_192_ASSET_FILE,
    contentType: 'image/png',
    filename: 'android-chrome-192x192.png',
  },
  {
    path: OPENAPI_ANDROID_512_ASSET_PATH,
    file: OPENAPI_ANDROID_512_ASSET_FILE,
    contentType: 'image/png',
    filename: 'android-chrome-512x512.png',
  },
] as const;
const DOCS_HTML_CACHE_CONTROL = 'public, max-age=0, must-revalidate';
const OPENAPI_JSON_CACHE_CONTROL = 'public, max-age=0, must-revalidate';
const DOCS_ASSET_CACHE_CONTROL = 'public, max-age=31536000, immutable';
const DOCS_ASSET_ERROR_CACHE_CONTROL = 'no-store';
const DEFAULT_PORT = 3000;
const DEFAULT_MAX_REQUEST_BODY_SIZE = 10 * 1024 * 1024; // 10 MB framework default

interface OpenAPIDocsHtmlCacheEntry {
  html: string;
  gzip: Uint8Array;
  etag: string;
}

interface OpenAPIJsonCacheEntry {
  body: string;
  gzip: Uint8Array;
  etag: string;
}

function normalizePort(port: number | string | undefined): number {
  if (port === undefined) {
    return DEFAULT_PORT;
  }

  const normalized = Number(port);
  if (!Number.isInteger(normalized) || normalized < 0 || normalized > 65535) {
    throw new Error(`Invalid port: ${String(port)}. Port must be an integer between 0 and 65535.`);
  }

  return normalized;
}

function wildcardPatternToRegex(pattern: string): RegExp {
  let regexSource = '^';
  for (const char of pattern) {
    if (char === '*') {
      regexSource += '.*';
      continue;
    }
    regexSource += escapeRegex(char);
  }
  regexSource += '$';
  return new RegExp(regexSource);
}

function matchesExposePath(path: string, exposePathPattern: string): boolean {
  if (!exposePathPattern.includes('*')) {
    return path === exposePathPattern;
  }
  return wildcardPatternToRegex(exposePathPattern).test(path);
}

export class VectorServer<TTypes extends VectorTypes = DefaultVectorTypes> {
  private server: Server<any> | null = null;
  private router: VectorRouter<TTypes>;
  private config: VectorConfig<TTypes>;
  private openapiConfig: NormalizedOpenAPIConfig;
  private openapiDocCache: Record<string, unknown> | null = null;
  private openapiJsonCache: OpenAPIJsonCacheEntry | null = null;
  private openapiDocsHtmlCache: OpenAPIDocsHtmlCacheEntry | null = null;
  private openapiWarningsLogged = false;
  private openapiTailwindMissingLogged = false;
  private openapiLogoDarkMissingLogged = false;
  private openapiLogoWhiteMissingLogged = false;
  private corsHandler: {
    preflight: (request: Request) => Response;
    corsify: (response: Response, request: Request) => Response;
  } | null = null;
  private corsHeadersEntries: [string, string][] | null = null;
  private nativeRoutesReloadScheduled = false;
  private unsubscribeRoutesChanged: (() => void) | null = null;

  constructor(router: VectorRouter<TTypes>, config: VectorConfig<TTypes>) {
    this.router = router;
    this.config = config;
    this.openapiConfig = this.normalizeOpenAPIConfig(config.openapi, config.development);

    if (this.openapiConfig.enabled && config.development !== true) {
      logger.warn('[vector] OpenAPI is enabled outside development; /openapi.json is public');
    }

    if (config.cors) {
      const opts = this.normalizeCorsOptions(config.cors);
      const { preflight, corsify } = cors(opts);
      this.corsHandler = { preflight, corsify };

      // Pre-build static CORS headers when origin does not require per-request reflection.
      // `origin: "*"` + `credentials: true` throws in normalizeCorsOptions, so any
      // string origin (including "*") is safe to emit as a static header.
      if (typeof opts.origin === 'string') {
        const corsHeaders: Record<string, string> = {
          'access-control-allow-origin': opts.origin,
          'access-control-allow-methods': opts.allowMethods,
          'access-control-allow-headers': opts.allowHeaders,
          'access-control-expose-headers': opts.exposeHeaders,
          'access-control-max-age': String(opts.maxAge),
        };
        if (opts.credentials) {
          corsHeaders['access-control-allow-credentials'] = 'true';
        }
        this.corsHeadersEntries = Object.entries(corsHeaders);
      }

      // Pass CORS behavior to router so matched routes also receive CORS headers.
      this.router.setCorsHeaders(this.corsHeadersEntries);
      this.router.setCorsHandler(this.corsHeadersEntries ? null : this.corsHandler.corsify);
    }
  }

  setCheckpointGateway(gateway: CheckpointGateway): void {
    this.router.setCheckpointGateway(gateway);
  }

  private normalizeOpenAPIConfig(
    openapi: OpenAPIOptions | boolean | undefined,
    development: boolean | undefined
  ): NormalizedOpenAPIConfig {
    const defaultEnabled = resolveDevelopmentMode(development);

    if (openapi === false) {
      return {
        enabled: false,
        path: '/openapi.json',
        target: 'openapi-3.0',
        docs: { enabled: false, path: '/docs' },
      };
    }

    if (openapi === true) {
      return {
        enabled: true,
        path: '/openapi.json',
        target: 'openapi-3.0',
        docs: { enabled: false, path: '/docs' },
      };
    }

    const openapiObject = openapi || {};
    const docsValue = openapiObject.docs;
    const docs =
      typeof docsValue === 'boolean'
        ? { enabled: docsValue, path: '/docs', exposePaths: undefined }
        : {
            enabled: docsValue?.enabled === true,
            path: docsValue?.path || '/docs',
            exposePaths: Array.isArray(docsValue?.exposePaths)
              ? docsValue.exposePaths
                  .map((path) => (typeof path === 'string' ? path.trim() : ''))
                  .filter((path) => path.length > 0)
              : undefined,
          };

    const target = openapiObject.target || 'openapi-3.0';
    if (!OPENAPI_TARGETS.includes(target)) {
      throw new Error(`[OpenAPI] Invalid openapi.target "${target}"; expected one of: ${OPENAPI_TARGETS.join(', ')}.`);
    }

    return {
      enabled: openapiObject.enabled ?? defaultEnabled,
      path: openapiObject.path || '/openapi.json',
      target,
      docs,
      info: openapiObject.info,
      auth: openapiObject.auth,
    };
  }

  private isDocsReservedPath(path: string): boolean {
    return (
      path === this.openapiConfig.path || (this.openapiConfig.docs.enabled && path === this.openapiConfig.docs.path)
    );
  }

  private shouldLogOpenAPIConversionWarnings(): boolean {
    if (!resolveDevelopmentMode(this.config.development)) {
      return false;
    }

    const logLevel = process.env.LOG_LEVEL;
    return typeof logLevel === 'string' && logLevel.toLowerCase() === 'debug';
  }

  private getOpenAPIDocument(): Record<string, unknown> {
    if (this.openapiDocCache) {
      return this.openapiDocCache;
    }

    const routes = this.router.getRouteDefinitions().filter((route) => !this.isDocsReservedPath(route.path));

    const result = generateOpenAPIDocument(routes as any, {
      target: this.openapiConfig.target,
      info: this.openapiConfig.info,
      auth: this.openapiConfig.auth,
    });

    if (!this.openapiWarningsLogged && result.warnings.length > 0) {
      if (this.shouldLogOpenAPIConversionWarnings()) {
        for (const warning of result.warnings) {
          logger.warn(warning);
        }
      }
      this.openapiWarningsLogged = true;
    }

    this.openapiDocCache = result.document;
    return this.openapiDocCache;
  }

  private getOpenAPIDocumentForDocs(): Record<string, unknown> {
    const exposePaths = this.openapiConfig.docs.exposePaths;
    const document = this.getOpenAPIDocument();

    if (!Array.isArray(exposePaths) || exposePaths.length === 0) {
      return document;
    }

    const existingPaths =
      document.paths && typeof document.paths === 'object' && !Array.isArray(document.paths)
        ? (document.paths as Record<string, unknown>)
        : {};

    const filteredPaths: Record<string, unknown> = {};
    for (const [path, value] of Object.entries(existingPaths)) {
      if (exposePaths.some((pattern) => matchesExposePath(path, pattern))) {
        filteredPaths[path] = value;
      }
    }

    return {
      ...document,
      paths: filteredPaths,
    };
  }

  private getOpenAPIDocsHtmlCacheEntry(): OpenAPIDocsHtmlCacheEntry {
    if (this.openapiDocsHtmlCache) {
      return this.openapiDocsHtmlCache;
    }

    const html = renderOpenAPIDocsHtml(
      this.getOpenAPIDocumentForDocs(),
      this.openapiConfig.path,
      OPENAPI_TAILWIND_ASSET_PATH,
      OPENAPI_LOGO_DARK_ASSET_PATH,
      OPENAPI_LOGO_WHITE_ASSET_PATH,
      OPENAPI_APPLE_TOUCH_ICON_ASSET_PATH,
      OPENAPI_FAVICON_32_ASSET_PATH,
      OPENAPI_FAVICON_16_ASSET_PATH,
      OPENAPI_WEBMANIFEST_ASSET_PATH
    );
    const gzip = Bun.gzipSync(html);
    const etag = `"${Bun.hash(html).toString(16)}"`;

    this.openapiDocsHtmlCache = { html, gzip, etag };
    return this.openapiDocsHtmlCache;
  }

  private getOpenAPIJsonCacheEntry(): OpenAPIJsonCacheEntry {
    if (this.openapiJsonCache) {
      return this.openapiJsonCache;
    }

    const body = JSON.stringify(this.getOpenAPIDocument());
    const gzip = Bun.gzipSync(body);
    const etag = `"${Bun.hash(body).toString(16)}"`;

    this.openapiJsonCache = { body, gzip, etag };
    return this.openapiJsonCache;
  }

  private invalidateOpenAPICaches(): void {
    this.openapiDocCache = null;
    this.openapiJsonCache = null;
    this.openapiDocsHtmlCache = null;
  }

  private requestAcceptsGzip(request: Request): boolean {
    const acceptEncoding = request.headers.get('accept-encoding');
    return Boolean(acceptEncoding && /\bgzip\b/i.test(acceptEncoding));
  }

  private getReservedOpenAPIPaths(): Set<string> {
    const reserved = new Set<string>();
    if (!this.openapiConfig.enabled) {
      return reserved;
    }

    reserved.add(this.openapiConfig.path);
    if (this.openapiConfig.docs.enabled) {
      reserved.add(this.openapiConfig.docs.path);
      reserved.add(OPENAPI_TAILWIND_ASSET_PATH);
      reserved.add(OPENAPI_LOGO_DARK_ASSET_PATH);
      reserved.add(OPENAPI_LOGO_WHITE_ASSET_PATH);
      for (const asset of OPENAPI_FAVICON_ASSETS) {
        reserved.add(asset.path);
      }
    }
    return reserved;
  }

  private findReservedOpenAPIPathConflicts(): string[] {
    const reserved = this.getReservedOpenAPIPaths();
    if (reserved.size === 0) {
      return [];
    }

    const methodConflicts = this.router
      .getRouteDefinitions()
      .filter((route) => reserved.has(route.path))
      .map((route) => `${route.method} ${route.path}`);

    const staticConflicts = Object.entries(this.router.getRouteTable())
      .filter(([path, value]) => reserved.has(path) && value instanceof Response)
      .map(([path]) => `STATIC ${path}`);

    return [...methodConflicts, ...staticConflicts];
  }

  private formatReservedOpenAPIPathConflictMessage(conflicts: string[]): string {
    return `OpenAPI reserved path conflict: ${conflicts.join(
      ', '
    )}. Change your route path(s) or reconfigure openapi.path/docs.path.`;
  }

  private validateReservedOpenAPIPaths(): void {
    const conflicts = this.findReservedOpenAPIPathConflicts();
    if (conflicts.length > 0) {
      throw new Error(this.formatReservedOpenAPIPathConflictMessage(conflicts));
    }
  }

  private tryHandleOpenAPIRequest(request: Request): Response | null {
    if (!this.openapiConfig.enabled || (request.method !== 'GET' && request.method !== 'HEAD')) {
      return null;
    }

    const isHead = request.method === 'HEAD';
    const pathname = new URL(request.url).pathname;
    if (pathname === this.openapiConfig.path) {
      const { body, gzip, etag } = this.getOpenAPIJsonCacheEntry();

      if (request.headers.get('if-none-match') === etag) {
        return new Response(null, {
          status: 304,
          headers: {
            etag,
            'cache-control': OPENAPI_JSON_CACHE_CONTROL,
          },
        });
      }

      if (this.requestAcceptsGzip(request)) {
        return new Response(isHead ? null : gzip, {
          status: 200,
          headers: {
            'content-type': 'application/json; charset=utf-8',
            'content-encoding': 'gzip',
            etag,
            'cache-control': OPENAPI_JSON_CACHE_CONTROL,
            vary: 'accept-encoding',
          },
        });
      }

      return new Response(isHead ? null : body, {
        status: 200,
        headers: {
          'content-type': 'application/json; charset=utf-8',
          etag,
          'cache-control': OPENAPI_JSON_CACHE_CONTROL,
        },
      });
    }

    if (this.openapiConfig.docs.enabled && pathname === this.openapiConfig.docs.path) {
      const { html, gzip, etag } = this.getOpenAPIDocsHtmlCacheEntry();
      if (request.headers.get('if-none-match') === etag) {
        return new Response(null, {
          status: 304,
          headers: {
            etag,
            'cache-control': DOCS_HTML_CACHE_CONTROL,
            vary: 'accept-encoding',
          },
        });
      }

      if (this.requestAcceptsGzip(request)) {
        return new Response(isHead ? null : gzip, {
          status: 200,
          headers: {
            'content-type': 'text/html; charset=utf-8',
            'content-encoding': 'gzip',
            etag,
            'cache-control': DOCS_HTML_CACHE_CONTROL,
            vary: 'accept-encoding',
          },
        });
      }

      return new Response(isHead ? null : html, {
        status: 200,
        headers: {
          'content-type': 'text/html; charset=utf-8',
          etag,
          'cache-control': DOCS_HTML_CACHE_CONTROL,
          vary: 'accept-encoding',
        },
      });
    }

    if (this.openapiConfig.docs.enabled && pathname === OPENAPI_TAILWIND_ASSET_PATH) {
      if (!OPENAPI_TAILWIND_ASSET_FILE) {
        if (!this.openapiTailwindMissingLogged) {
          this.openapiTailwindMissingLogged = true;
          logger.warn('[OpenAPI] Missing docs runtime asset "tailwindcdn.js". Serving inline fallback script instead.');
        }

        return new Response(isHead ? null : OPENAPI_TAILWIND_ASSET_INLINE_FALLBACK, {
          status: 200,
          headers: {
            'content-type': 'application/javascript; charset=utf-8',
            'cache-control': DOCS_ASSET_CACHE_CONTROL,
          },
        });
      }

      return new Response(isHead ? null : OPENAPI_TAILWIND_ASSET_FILE, {
        status: 200,
        headers: {
          'content-type': 'application/javascript; charset=utf-8',
          'cache-control': DOCS_ASSET_CACHE_CONTROL,
        },
      });
    }

    if (this.openapiConfig.docs.enabled && pathname === OPENAPI_LOGO_DARK_ASSET_PATH) {
      if (!OPENAPI_LOGO_DARK_ASSET_FILE) {
        if (!this.openapiLogoDarkMissingLogged) {
          this.openapiLogoDarkMissingLogged = true;
          logger.warn('[OpenAPI] Missing docs runtime asset "logo_dark.svg".');
        }

        return new Response(isHead ? null : 'OpenAPI docs runtime asset missing: logo_dark.svg', {
          status: 404,
          headers: {
            'content-type': 'text/plain; charset=utf-8',
            'cache-control': DOCS_ASSET_ERROR_CACHE_CONTROL,
          },
        });
      }

      return new Response(isHead ? null : OPENAPI_LOGO_DARK_ASSET_FILE, {
        status: 200,
        headers: {
          'content-type': 'image/svg+xml; charset=utf-8',
          'cache-control': DOCS_ASSET_CACHE_CONTROL,
        },
      });
    }

    if (this.openapiConfig.docs.enabled && pathname === OPENAPI_LOGO_WHITE_ASSET_PATH) {
      if (!OPENAPI_LOGO_WHITE_ASSET_FILE) {
        if (!this.openapiLogoWhiteMissingLogged) {
          this.openapiLogoWhiteMissingLogged = true;
          logger.warn('[OpenAPI] Missing docs runtime asset "logo_white.svg".');
        }

        return new Response(isHead ? null : 'OpenAPI docs runtime asset missing: logo_white.svg', {
          status: 404,
          headers: {
            'content-type': 'text/plain; charset=utf-8',
            'cache-control': DOCS_ASSET_ERROR_CACHE_CONTROL,
          },
        });
      }

      return new Response(isHead ? null : OPENAPI_LOGO_WHITE_ASSET_FILE, {
        status: 200,
        headers: {
          'content-type': 'image/svg+xml; charset=utf-8',
          'cache-control': DOCS_ASSET_CACHE_CONTROL,
        },
      });
    }

    if (this.openapiConfig.docs.enabled) {
      const faviconAsset = OPENAPI_FAVICON_ASSETS.find((asset) => asset.path === pathname);
      if (faviconAsset) {
        if (!faviconAsset.file) {
          return new Response(isHead ? null : `OpenAPI docs runtime asset missing: ${faviconAsset.filename}`, {
            status: 404,
            headers: {
              'content-type': 'text/plain; charset=utf-8',
              'cache-control': DOCS_ASSET_ERROR_CACHE_CONTROL,
            },
          });
        }

        return new Response(isHead ? null : faviconAsset.file, {
          status: 200,
          headers: {
            'content-type': faviconAsset.contentType,
            'cache-control': DOCS_ASSET_CACHE_CONTROL,
          },
        });
      }
    }

    return null;
  }

  private normalizeCorsOptions(options: CorsOptions): CorsConfig {
    const origin = options.origin || '*';
    const credentials = options.credentials === true;

    if (origin === '*' && credentials) {
      throw new Error(
        '[vector] cors: origin "*" cannot be combined with credentials: true. Use an explicit origin list or an origin predicate function.'
      );
    }

    return {
      origin,
      credentials,
      allowHeaders: Array.isArray(options.allowHeaders)
        ? options.allowHeaders.join(', ')
        : options.allowHeaders || 'Content-Type, Authorization',
      allowMethods: Array.isArray(options.allowMethods)
        ? options.allowMethods.join(', ')
        : options.allowMethods || 'GET, POST, PUT, PATCH, DELETE, OPTIONS',
      exposeHeaders: Array.isArray(options.exposeHeaders)
        ? options.exposeHeaders.join(', ')
        : options.exposeHeaders || 'Authorization',
      maxAge: options.maxAge || 86400,
    };
  }

  /**
   * A CORS preflight is an `OPTIONS` request carrying BOTH `Origin` and
   * `Access-Control-Request-Method`. Any other `OPTIONS` is a normal request the
   * router answers with `204 + Allow` (known path) or `404` (unknown path).
   */
  private isCorsPreflightRequest(request: Request): boolean {
    return (
      request.method === 'OPTIONS' &&
      request.headers.has('origin') &&
      request.headers.has('access-control-request-method')
    );
  }

  private applyCors(response: Response, request?: Request): Response {
    if (this.corsHeadersEntries) {
      for (const [k, v] of this.corsHeadersEntries) {
        response.headers.set(k, v);
      }
      return response;
    }

    if (this.corsHandler && request) {
      return this.corsHandler.corsify(response, request);
    }

    return response;
  }

  async start(): Promise<Server<any>> {
    const port = normalizePort(this.config.port);
    const hostname = this.config.hostname || 'localhost';

    this.validateReservedOpenAPIPaths();

    const appFetch = async (request: Request): Promise<Response> => {
      try {
        // Handle CORS preflight for any path (only true preflights; bare OPTIONS goes to the router)
        if (this.corsHandler && this.isCorsPreflightRequest(request)) {
          return this.corsHandler.preflight(request);
        }

        // Handle built-in docs endpoints for requests that fell through the Bun route table.
        const openapiResponse = this.tryHandleOpenAPIRequest(request);
        if (openapiResponse) {
          return this.applyCors(openapiResponse, request);
        }

        // Route through Vector router (includes middleware/auth/validation + CORS).
        return await this.router.handle(request);
      } catch (error) {
        logger.error('Server error:', error);
        return this.applyCors(new Response('Internal Server Error', { status: 500 }), request);
      }
    };

    const errorHandler = (error: Error, request?: Request): Response => {
      logger.error('[ERROR] Server error:', error);
      return this.applyCors(new Response('Internal Server Error', { status: 500 }), request);
    };

    try {
      this.server = Bun.serve({
        port,
        hostname,
        reusePort: this.config.reusePort === true,
        // Bun matches these natively; everything else falls through to appFetch and the JS router.
        routes: this.buildNativeRoutes(appFetch) as any,
        fetch: appFetch,
        idleTimeout: this.config.idleTimeout ?? 60,
        maxRequestBodySize: this.resolveMaxRequestBodySize(),
        error: errorHandler as any,
      });

      if (!this.server || !this.server.port) {
        throw new Error(`Failed to start server on ${hostname}:${port} - server object is invalid`);
      }

      // Routes added or cleared after startup must reach Bun's native table too, or a stale native
      // route could shadow a newer, more specific one.
      this.unsubscribeRoutesChanged = this.router.onRoutesChanged(() => {
        // Drop the cached document, serialized JSON and docs HTML synchronously so the next
        // request regenerates them from the current route table, even if a reload is coalesced.
        this.invalidateOpenAPICaches();

        // Built-in paths keep precedence at runtime; late conflicts are reported, not thrown.
        const conflicts = this.findReservedOpenAPIPathConflicts();
        if (conflicts.length > 0) {
          logger.error(this.formatReservedOpenAPIPathConflictMessage(conflicts));
        }

        if (this.nativeRoutesReloadScheduled) {
          return;
        }
        this.nativeRoutesReloadScheduled = true;
        queueMicrotask(() => {
          this.nativeRoutesReloadScheduled = false;
          this.server?.reload({
            routes: this.buildNativeRoutes(appFetch) as any,
            fetch: appFetch,
            error: errorHandler,
          } as any);
        });
      });

      return this.server;
    } catch (error: any) {
      if (error.code === 'EADDRINUSE' || error.message?.includes('address already in use')) {
        error.message = `Port ${port} is already in use`;
        error.port = port;
      } else if (error.code === 'EACCES' || error.message?.includes('permission denied')) {
        error.message = `Permission denied to bind to port ${port}`;
        error.port = port;
      } else if (error.message?.includes('EADDRNOTAVAIL')) {
        error.message = `Cannot bind to hostname ${hostname}`;
        error.hostname = hostname;
      }

      throw error;
    }
  }

  /**
   * Bun's `maxRequestBodySize` in bytes: 10 MB framework default; `0` or `Infinity` opts
   * back into Bun's own default (128 MB).
   */
  private resolveMaxRequestBodySize(): number | undefined {
    const value = this.config.maxRequestBodySize;
    if (value === undefined) {
      return DEFAULT_MAX_REQUEST_BODY_SIZE;
    }
    if (!Number.isFinite(value) || value <= 0) {
      return undefined;
    }
    return value;
  }

  private buildNativeRoutes(appFetch: (request: Request) => Promise<Response>): Record<string, unknown> {
    const routes = this.router.getNativeRoutes({ corsEnabled: this.corsHandler !== null }) as Record<string, unknown>;
    // The built-in OpenAPI endpoints answer GET before any user route, as they do in appFetch.
    // Registering them as static paths keeps a native param route from capturing them.
    for (const path of this.getReservedOpenAPIPaths()) {
      routes[path] = { GET: appFetch };
    }
    return routes;
  }

  stop(): Promise<void> | void {
    this.unsubscribeRoutesChanged?.();
    this.unsubscribeRoutesChanged = null;
    this.nativeRoutesReloadScheduled = false;
    if (this.server) {
      // `Bun.serve().stop()` resolves once in-flight requests have drained;
      // return the promise so `Vector.shutdown()` can await it before hooks.
      const drain = this.server.stop();
      this.server = null;
      this.openapiDocCache = null;
      this.openapiJsonCache = null;
      this.openapiDocsHtmlCache = null;
      this.openapiWarningsLogged = false;
      logger.debug('Server stopped');
      return drain;
    }
    return undefined;
  }

  getServer(): Server<any> | null {
    return this.server;
  }

  getPort(): number {
    return this.server?.port ?? normalizePort(this.config.port);
  }

  getHostname(): string {
    return this.server?.hostname || this.config.hostname || 'localhost';
  }

  getUrl(): string {
    const port = this.getPort();
    const hostname = this.getHostname();
    return `http://${hostname}:${port}`;
  }
}
