import { readFileSync } from 'node:fs';
import type { Server } from 'bun';
import type { CheckpointGateway } from '../checkpoint/gateway';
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
} from '../openapi/assets';
import { type OpenAPIDocsAssetUrls, renderOpenAPIDocsHtml } from '../openapi/docs-ui';
import { generateOpenAPIDocument } from '../openapi/generator';
import type { DefaultVectorTypes, OpenAPIAuthOptions, OpenAPIOptions, VectorConfig, VectorTypes } from '../types';
import { cors } from '../utils/cors';
import { resolveDevelopmentMode } from '../utils/environment';
import { logger } from '../utils/logger';
import { escapeRegex } from '../utils/path';
import { applyCors, buildStaticCorsEntries, type CorsRuntimeState, normalizeCorsOptions } from './cors-runtime';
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
  private openapiDocsJsonCache: OpenAPIJsonCacheEntry | null = null;
  private openapiDocsHtmlCache: OpenAPIDocsHtmlCacheEntry | null = null;
  private openapiWarningsLogged = false;
  private openapiMissingAssetLogged = new Set<string>();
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
      const opts = normalizeCorsOptions(config.cors);
      const { preflight, corsify } = cors(opts);
      this.corsHandler = { preflight, corsify };

      // Pre-build static CORS headers when origin does not require per-request reflection.
      this.corsHeadersEntries = buildStaticCorsEntries(opts);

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

  private getOpenAPIDocsSpecPath(): string {
    return `${this.openapiConfig.docs.path}/openapi.json`;
  }

  private isDocsReservedPath(path: string): boolean {
    return (
      path === this.openapiConfig.path ||
      (this.openapiConfig.docs.enabled &&
        (path === this.openapiConfig.docs.path || path === this.getOpenAPIDocsSpecPath()))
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
      openapiPath: this.openapiConfig.path,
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

  private invalidateOpenAPICaches(): void {
    this.openapiDocCache = null;
    this.openapiJsonCache = null;
    this.openapiDocsJsonCache = null;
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

    if (!this.openapiConfig.docs.enabled) {
      return null;
    }

    if (pathname === this.openapiConfig.docs.path) {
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
      const { body, gzip, etag } = this.getOpenAPIDocsJsonCacheEntry();

      if (request.headers.get('if-none-match') === etag) {
        return new Response(null, {
          status: 304,
          headers: {
            etag,
            'cache-control': OPENAPI_JSON_CACHE_CONTROL,
            ...DOCS_SECURITY_HEADERS,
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
            ...DOCS_SECURITY_HEADERS,
          },
        });
      }

      return new Response(isHead ? null : body, {
        status: 200,
        headers: {
          'content-type': 'application/json; charset=utf-8',
          etag,
          'cache-control': OPENAPI_JSON_CACHE_CONTROL,
          ...DOCS_SECURITY_HEADERS,
        },
      });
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

  private get corsState(): CorsRuntimeState {
    return { entries: this.corsHeadersEntries, handler: this.corsHandler?.corsify ?? null };
  }

  private applyCors(response: Response, request?: Request): Response {
    return applyCors(response, request, this.corsState);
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
      this.openapiDocsJsonCache = null;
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
