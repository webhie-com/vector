import { readFileSync } from 'node:fs';
import type { OpenAPIAuthOptions, OpenAPIOptions } from '../types';
import { resolveDevelopmentMode } from '../utils/environment';
import { logger } from '../utils/logger';
import { escapeRegex } from '../utils/path';
import {
  assetPath,
  DOCS_ASSET_CACHE_CONTROL,
  DOCS_ASSET_ERROR_CACHE_CONTROL,
  DOCS_HTML_CACHE_CONTROL,
  DOCS_SECURITY_HEADERS,
  MANIFEST_HASH_PLACEHOLDER,
  OPENAPI_ASSET_HASH,
  OPENAPI_DOC_ASSETS,
  OPENAPI_JSON_CACHE_CONTROL,
  OPENAPI_VERSIONED_ASSET_BASE,
} from './assets';
import { type OpenAPIDocsAssetUrls, renderOpenAPIDocsHtml } from './docs-ui';
import { generateOpenAPIDocument } from './generator';

const OPENAPI_TARGETS: readonly string[] = ['openapi-3.0', 'draft-2020-12', 'draft-07'];

export interface NormalizedOpenAPIConfig {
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

/**
 * Structural view of the router used for document generation and reserved-path
 * conflict detection; `serve.ts` must not import `core/router.ts` (VEC-43).
 */
export interface OpenAPIRouteSource {
  getRouteDefinitions(): readonly { method: string; path: string }[];
  getRouteTable(): Record<string, unknown>;
}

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

/**
 * The built-in OpenAPI endpoints: config normalization, document/docs-HTML caches
 * (gzip + ETag), `exposePaths` filtering, reserved-path validation and request
 * handling for `/openapi.json`, `/docs`, the docs spec and every versioned asset.
 */
export class OpenAPIEndpoints {
  readonly config: NormalizedOpenAPIConfig;
  private routeSource: OpenAPIRouteSource;
  private development: boolean | undefined;
  private openapiDocCache: Record<string, unknown> | null = null;
  private openapiJsonCache: OpenAPIJsonCacheEntry | null = null;
  private openapiDocsJsonCache: OpenAPIJsonCacheEntry | null = null;
  private openapiDocsHtmlCache: OpenAPIDocsHtmlCacheEntry | null = null;
  private openapiWarningsLogged = false;
  private openapiMissingAssetLogged = new Set<string>();

  constructor(
    openapi: OpenAPIOptions | boolean | undefined,
    development: boolean | undefined,
    routeSource: OpenAPIRouteSource
  ) {
    this.config = this.normalizeOpenAPIConfig(openapi, development);
    this.development = development;
    this.routeSource = routeSource;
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

  private getOpenAPIDocsSpecPath(): string {
    return `${this.config.docs.path}/openapi.json`;
  }

  private isDocsReservedPath(path: string): boolean {
    return (
      path === this.config.path ||
      (this.config.docs.enabled && (path === this.config.docs.path || path === this.getOpenAPIDocsSpecPath()))
    );
  }

  private shouldLogOpenAPIConversionWarnings(): boolean {
    if (!resolveDevelopmentMode(this.development)) {
      return false;
    }

    const logLevel = process.env.LOG_LEVEL;
    return typeof logLevel === 'string' && logLevel.toLowerCase() === 'debug';
  }

  private getOpenAPIDocument(): Record<string, unknown> {
    if (this.openapiDocCache) {
      return this.openapiDocCache;
    }

    const routes = this.routeSource.getRouteDefinitions().filter((route) => !this.isDocsReservedPath(route.path));

    const result = generateOpenAPIDocument(routes as any, {
      target: this.config.target,
      info: this.config.info,
      auth: this.config.auth,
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
    const exposePaths = this.config.docs.exposePaths;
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

    const docsDocument = this.getOpenAPIDocumentForDocs();
    const info = docsDocument.info as { title?: unknown } | undefined;
    const title = info && typeof info.title === 'string' && info.title ? info.title : 'Vector API';

    const assets: OpenAPIDocsAssetUrls = {
      specUrl: this.getOpenAPIDocsSpecPath(),
      cssUrl: `${OPENAPI_VERSIONED_ASSET_BASE}/docs.css`,
      jsUrl: `${OPENAPI_VERSIONED_ASSET_BASE}/docs.js`,
      logoDarkUrl: `${OPENAPI_VERSIONED_ASSET_BASE}/logo_dark.svg`,
      logoWhiteUrl: `${OPENAPI_VERSIONED_ASSET_BASE}/logo_white.svg`,
      appleTouchIconUrl: `${OPENAPI_VERSIONED_ASSET_BASE}/favicon/apple-touch-icon.png`,
      favicon32Url: `${OPENAPI_VERSIONED_ASSET_BASE}/favicon/favicon-32x32.png`,
      favicon16Url: `${OPENAPI_VERSIONED_ASSET_BASE}/favicon/favicon-16x16.png`,
      webManifestUrl: `${OPENAPI_VERSIONED_ASSET_BASE}/favicon/site.webmanifest`,
    };

    const html = renderOpenAPIDocsHtml({
      title,
      openapiPath: this.config.path,
      assets,
    });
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

  private getOpenAPIDocsJsonCacheEntry(): OpenAPIJsonCacheEntry {
    if (this.openapiDocsJsonCache) {
      return this.openapiDocsJsonCache;
    }

    const body = JSON.stringify(this.getOpenAPIDocumentForDocs());
    const gzip = Bun.gzipSync(body);
    const etag = `"${Bun.hash(body).toString(16)}"`;

    this.openapiDocsJsonCache = { body, gzip, etag };
    return this.openapiDocsJsonCache;
  }

  invalidateOpenAPICaches(): void {
    this.openapiDocCache = null;
    this.openapiJsonCache = null;
    this.openapiDocsJsonCache = null;
    this.openapiDocsHtmlCache = null;
  }

  /** Server `stop()` state reset: drop caches and allow conversion warnings once more. */
  reset(): void {
    this.invalidateOpenAPICaches();
    this.openapiWarningsLogged = false;
  }

  private requestAcceptsGzip(request: Request): boolean {
    const acceptEncoding = request.headers.get('accept-encoding');
    return Boolean(acceptEncoding && /\bgzip\b/i.test(acceptEncoding));
  }

  private serveOpenAPIJsonCacheEntry(
    entry: OpenAPIJsonCacheEntry,
    request: Request,
    isHead: boolean,
    withDocsSecurityHeaders: boolean
  ): Response {
    const { body, gzip, etag } = entry;
    const docsSecurityHeaders = withDocsSecurityHeaders ? DOCS_SECURITY_HEADERS : {};

    if (request.headers.get('if-none-match') === etag) {
      return new Response(null, {
        status: 304,
        headers: {
          etag,
          'cache-control': OPENAPI_JSON_CACHE_CONTROL,
          ...docsSecurityHeaders,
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
          ...docsSecurityHeaders,
        },
      });
    }

    return new Response(isHead ? null : body, {
      status: 200,
      headers: {
        'content-type': 'application/json; charset=utf-8',
        etag,
        'cache-control': OPENAPI_JSON_CACHE_CONTROL,
        ...docsSecurityHeaders,
      },
    });
  }

  getReservedOpenAPIPaths(): Set<string> {
    const reserved = new Set<string>();
    if (!this.config.enabled) {
      return reserved;
    }

    reserved.add(this.config.path);
    if (this.config.docs.enabled) {
      reserved.add(this.config.docs.path);
      reserved.add(this.getOpenAPIDocsSpecPath());
      for (const asset of OPENAPI_DOC_ASSETS) {
        reserved.add(asset.path);
        if (asset.unversionedPath) {
          reserved.add(asset.unversionedPath);
        }
      }
    }
    return reserved;
  }

  findReservedOpenAPIPathConflicts(): string[] {
    const reserved = this.getReservedOpenAPIPaths();
    if (reserved.size === 0) {
      return [];
    }

    const methodConflicts = this.routeSource
      .getRouteDefinitions()
      .filter((route) => reserved.has(route.path))
      .map((route) => `${route.method} ${route.path}`);

    const staticConflicts = Object.entries(this.routeSource.getRouteTable())
      .filter(([path, value]) => reserved.has(path) && value instanceof Response)
      .map(([path]) => `STATIC ${path}`);

    return [...methodConflicts, ...staticConflicts];
  }

  formatReservedOpenAPIPathConflictMessage(conflicts: string[]): string {
    return `OpenAPI reserved path conflict: ${conflicts.join(
      ', '
    )}. Change your route path(s) or reconfigure openapi.path/docs.path.`;
  }

  validateReservedOpenAPIPaths(): void {
    const conflicts = this.findReservedOpenAPIPathConflicts();
    if (conflicts.length > 0) {
      throw new Error(this.formatReservedOpenAPIPathConflictMessage(conflicts));
    }
  }

  tryHandleOpenAPIRequest(request: Request): Response | null {
    if (!this.config.enabled || (request.method !== 'GET' && request.method !== 'HEAD')) {
      return null;
    }

    const isHead = request.method === 'HEAD';
    const pathname = new URL(request.url).pathname;
    if (pathname === this.config.path) {
      return this.serveOpenAPIJsonCacheEntry(this.getOpenAPIJsonCacheEntry(), request, isHead, false);
    }

    if (!this.config.docs.enabled) {
      return null;
    }

    if (pathname === this.config.docs.path) {
      const { html, gzip, etag } = this.getOpenAPIDocsHtmlCacheEntry();
      if (request.headers.get('if-none-match') === etag) {
        return new Response(null, {
          status: 304,
          headers: {
            etag,
            'cache-control': DOCS_HTML_CACHE_CONTROL,
            vary: 'accept-encoding',
            ...DOCS_SECURITY_HEADERS,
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
            ...DOCS_SECURITY_HEADERS,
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
          ...DOCS_SECURITY_HEADERS,
        },
      });
    }

    // Internal docs-only JSON endpoint: the page fetches the docs-filtered
    // document instead of the server inlining it into the HTML (OAPI-09).
    if (pathname === this.getOpenAPIDocsSpecPath()) {
      return this.serveOpenAPIJsonCacheEntry(this.getOpenAPIDocsJsonCacheEntry(), request, isHead, true);
    }

    const asset = OPENAPI_DOC_ASSETS.find((entry) => pathname === entry.path || pathname === entry.unversionedPath);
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

    if (asset) {
      if (!asset.file) {
        if (!this.openapiMissingAssetLogged.has(asset.filename)) {
          this.openapiMissingAssetLogged.add(asset.filename);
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

    return null;
  }
}
