import type { OpenAPIAuthOptions, OpenAPIOptions, RouteOptions } from '../types';
import { resolveDevelopmentMode } from '../utils/environment';
import { logger } from '../utils/logger';
import { escapeRegex } from '../utils/path';
import { parseUrl } from '../utils/url-parse';
import {
  acceptsGzipEncoding,
  buildDocsAssetResponse,
  DOCS_HTML_CACHE_CONTROL,
  DOCS_SECURITY_HEADERS,
  getOpenAPIDocAssets,
  getOpenAPIVersionedAssetBase,
  matchesIfNoneMatch,
  OPENAPI_JSON_CACHE_CONTROL,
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
 * `options` is the router-side `RouteOptions` the generator consumes (OAPI-14:
 * typed input, no `as any` at the `generateOpenAPIDocument` boundary).
 */
export interface OpenAPIRouteSource {
  getRouteDefinitions(): readonly { method: string; path: string; options: RouteOptions }[];
  getRouteTable(): Record<string, unknown>;
}

type CacheResponseOptions = { contentType: string; cacheControl: string; docsSecurityHeaders: boolean };

const SPEC_SECURITY_HEADERS: Readonly<Record<string, string>> = {
  'x-content-type-options': 'nosniff',
};

const SPEC_JSON_RESPONSE: CacheResponseOptions = {
  contentType: 'application/json; charset=utf-8',
  cacheControl: OPENAPI_JSON_CACHE_CONTROL,
  docsSecurityHeaders: false,
};
const DOCS_SPEC_JSON_RESPONSE: CacheResponseOptions = { ...SPEC_JSON_RESPONSE, docsSecurityHeaders: true };
const DOCS_HTML_RESPONSE: CacheResponseOptions = {
  contentType: 'text/html; charset=utf-8',
  cacheControl: DOCS_HTML_CACHE_CONTROL,
  docsSecurityHeaders: true,
};

interface OpenAPICacheEntry {
  body: string;
  gzip: Uint8Array;
  etag: string;
  gzipEtag: string;
}

const COMPONENT_SCHEMA_REF_PREFIX = '#/components/schemas/';

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function normalizeEndpointPath(rawPath: string | undefined, fallback: string): string {
  const trimmed = typeof rawPath === 'string' ? rawPath.trim() : '';
  if (!trimmed) {
    return fallback;
  }
  const withLeadingSlash = trimmed.startsWith('/') ? trimmed : `/${trimmed}`;
  const withoutTrailingSlashes = withLeadingSlash.replace(/\/+$/, '');
  return withoutTrailingSlashes.length > 0 ? withoutTrailingSlashes : '/';
}

function extractSchemaRefName(ref: string): string | null {
  if (!ref.startsWith(COMPONENT_SCHEMA_REF_PREFIX)) {
    return null;
  }
  const rest = ref.slice(COMPONENT_SCHEMA_REF_PREFIX.length);
  const slashIndex = rest.indexOf('/');
  const rawSegment = slashIndex === -1 ? rest : rest.slice(0, slashIndex);
  if (rawSegment.length === 0) {
    return null;
  }
  return rawSegment.replace(/~1/g, '/').replace(/~0/g, '~');
}

function collectReferencedSchemaNames(node: unknown, out: Set<string>): void {
  if (Array.isArray(node)) {
    for (const item of node) {
      collectReferencedSchemaNames(item, out);
    }
    return;
  }
  if (!isPlainObject(node)) {
    return;
  }

  if (typeof node.$ref === 'string') {
    const name = extractSchemaRefName(node.$ref);
    if (name) {
      out.add(name);
    }
  }

  if (isPlainObject(node.discriminator) && isPlainObject(node.discriminator.mapping)) {
    for (const mappedRef of Object.values(node.discriminator.mapping)) {
      if (typeof mappedRef === 'string') {
        const name = extractSchemaRefName(mappedRef);
        if (name) {
          out.add(name);
        }
      }
    }
  }

  for (const [key, value] of Object.entries(node)) {
    if (key === '$ref') continue;
    collectReferencedSchemaNames(value, out);
  }
}

function collectReferencedSecuritySchemes(
  document: Record<string, unknown>,
  filteredPaths: Record<string, unknown>
): Set<string> {
  const referenced = new Set<string>();

  const addRequirements = (security: unknown) => {
    if (!Array.isArray(security)) return;
    for (const requirement of security) {
      if (!isPlainObject(requirement)) continue;
      for (const schemeName of Object.keys(requirement)) {
        referenced.add(schemeName);
      }
    }
  };

  addRequirements(document.security);

  for (const pathItem of Object.values(filteredPaths)) {
    if (!isPlainObject(pathItem)) continue;
    for (const operation of Object.values(pathItem)) {
      if (isPlainObject(operation)) {
        addRequirements(operation.security);
      }
    }
  }

  return referenced;
}

function pruneDocumentComponents(
  document: Record<string, unknown>,
  filteredPaths: Record<string, unknown>
): Record<string, unknown> | undefined {
  if (!isPlainObject(document.components)) {
    return undefined;
  }

  const nextComponents: Record<string, unknown> = { ...document.components };

  if (isPlainObject(document.components.schemas)) {
    const allSchemas = document.components.schemas;
    const reachable = new Set<string>();
    const initialRefs = new Set<string>();
    collectReferencedSchemaNames(filteredPaths, initialRefs);
    const queue = Array.from(initialRefs);

    while (queue.length > 0) {
      const name = queue.pop();
      if (!name || reachable.has(name) || !Object.prototype.hasOwnProperty.call(allSchemas, name)) {
        continue;
      }
      reachable.add(name);
      const nestedRefs = new Set<string>();
      collectReferencedSchemaNames(allSchemas[name], nestedRefs);
      for (const nested of nestedRefs) {
        if (!reachable.has(nested)) {
          queue.push(nested);
        }
      }
    }

    const prunedSchemas: Record<string, unknown> = {};
    for (const [name, schema] of Object.entries(allSchemas)) {
      if (reachable.has(name)) {
        prunedSchemas[name] = schema;
      }
    }

    if (Object.keys(prunedSchemas).length > 0) {
      nextComponents.schemas = prunedSchemas;
    } else {
      delete nextComponents.schemas;
    }
  }

  if (isPlainObject(document.components.securitySchemes)) {
    const allSchemes = document.components.securitySchemes;
    const reachableSchemes = collectReferencedSecuritySchemes(document, filteredPaths);
    const prunedSchemes: Record<string, unknown> = {};
    for (const [name, scheme] of Object.entries(allSchemes)) {
      if (reachableSchemes.has(name)) {
        prunedSchemes[name] = scheme;
      }
    }

    if (Object.keys(prunedSchemes).length > 0) {
      nextComponents.securitySchemes = prunedSchemes;
    } else {
      delete nextComponents.securitySchemes;
    }
  }

  return Object.keys(nextComponents).length > 0 ? nextComponents : undefined;
}

function wildcardPatternToRegex(pattern: string): RegExp {
  let regexSource = '^';
  for (const char of pattern) {
    regexSource += char === '*' ? '.*' : escapeRegex(char);
  }
  return new RegExp(`${regexSource}$`);
}

function compileExposePathMatchers(patterns: readonly string[] | undefined): Array<string | RegExp> | null {
  if (!Array.isArray(patterns) || patterns.length === 0) {
    return null;
  }
  return patterns.map((pattern) => (pattern.includes('*') ? wildcardPatternToRegex(pattern) : pattern));
}

function matchesCompiledExposePath(path: string, matcher: string | RegExp): boolean {
  return typeof matcher === 'string' ? path === matcher : matcher.test(path);
}

/**
 * The built-in OpenAPI endpoints: config normalization, document/docs-HTML caches
 * (gzip + ETag), `exposePaths` filtering, reserved-path validation and request
 * handling for `/openapi.json`, `/docs`, the docs spec and every versioned asset.
 */
export class OpenAPIEndpoints {
  readonly config: NormalizedOpenAPIConfig;
  private exposePathMatchers: Array<string | RegExp> | null;
  private routeSource: OpenAPIRouteSource;
  private development: boolean | undefined;
  private openapiDocCache: Record<string, unknown> | null = null;
  // A failed generation is rethrown until routes change instead of rerunning on every request.
  private openapiDocError: { error: unknown } | null = null;
  private openapiJsonCache: OpenAPICacheEntry | null = null;
  private openapiDocsJsonCache: OpenAPICacheEntry | null = null;
  private openapiDocsHtmlCache: OpenAPICacheEntry | null = null;
  private openapiWarningsLogged = new Set<string>();
  private openapiMissingAssetLogged = new Set<string>();

  constructor(
    openapi: OpenAPIOptions | boolean | undefined,
    development: boolean | undefined,
    routeSource: OpenAPIRouteSource
  ) {
    this.config = this.normalizeOpenAPIConfig(openapi, development);
    this.exposePathMatchers = compileExposePathMatchers(this.config.docs.exposePaths);
    this.development = development;
    this.routeSource = routeSource;
  }

  private normalizeOpenAPIConfig(
    openapi: OpenAPIOptions | boolean | undefined,
    development: boolean | undefined
  ): NormalizedOpenAPIConfig {
    const defaultEnabled = resolveDevelopmentMode(development);

    if (openapi === false || openapi === true) {
      return {
        enabled: openapi === true,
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
            path: normalizeEndpointPath(docsValue?.path, '/docs'),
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
      path: normalizeEndpointPath(openapiObject.path, '/openapi.json'),
      target,
      docs,
      info: openapiObject.info,
      auth: openapiObject.auth,
    };
  }

  private getOpenAPIDocsSpecPath(): string {
    return this.config.docs.path === '/' ? '/openapi.json' : `${this.config.docs.path}/openapi.json`;
  }

  /**
   * Generation warnings are for developers: logged at `warn` (so `VECTOR_LOG_LEVEL` applies) in
   * development only, each distinct one once, so a rebuild after routes change logs only new ones.
   */
  private logOpenAPIConversionWarnings(warnings: readonly string[]): void {
    if (!resolveDevelopmentMode(this.development)) {
      return;
    }
    for (const warning of warnings) {
      if (!this.openapiWarningsLogged.has(warning)) {
        this.openapiWarningsLogged.add(warning);
        logger.warn(warning);
      }
    }
  }

  private getOpenAPIDocument(): Record<string, unknown> {
    if (this.openapiDocCache) {
      return this.openapiDocCache;
    }
    if (this.openapiDocError) {
      throw this.openapiDocError.error;
    }

    const isReserved = (path: string) =>
      path === this.config.path ||
      (this.config.docs.enabled && (path === this.config.docs.path || path === this.getOpenAPIDocsSpecPath()));
    const routes = this.routeSource.getRouteDefinitions().filter((route) => !isReserved(route.path));

    let result: ReturnType<typeof generateOpenAPIDocument>;
    try {
      result = generateOpenAPIDocument(routes, {
        target: this.config.target,
        info: this.config.info,
        auth: this.config.auth,
      });
    } catch (error) {
      this.openapiDocError = { error };
      throw error;
    }

    this.logOpenAPIConversionWarnings(result.warnings);

    this.openapiDocCache = result.document;
    return this.openapiDocCache;
  }

  private getOpenAPIDocumentForDocs(): Record<string, unknown> {
    const matchers = this.exposePathMatchers;
    const document = this.getOpenAPIDocument();

    if (!matchers || matchers.length === 0) {
      return document;
    }

    const existingPaths =
      document.paths && typeof document.paths === 'object' && !Array.isArray(document.paths)
        ? (document.paths as Record<string, unknown>)
        : {};

    const filteredPaths: Record<string, unknown> = {};
    for (const [path, value] of Object.entries(existingPaths)) {
      if (matchers.some((matcher) => matchesCompiledExposePath(path, matcher))) {
        filteredPaths[path] = value;
      }
    }

    const filteredDocument: Record<string, unknown> = {
      ...document,
      paths: filteredPaths,
    };

    const prunedComponents = pruneDocumentComponents(document, filteredPaths);
    if (prunedComponents) {
      filteredDocument.components = prunedComponents;
    } else {
      delete filteredDocument.components;
    }

    return filteredDocument;
  }

  private getOpenAPIDocsHtmlCacheEntry(): OpenAPICacheEntry {
    if (this.openapiDocsHtmlCache) {
      return this.openapiDocsHtmlCache;
    }

    const document = this.getOpenAPIDocument();
    const info = document.info as { title?: unknown } | undefined;
    const title = info && typeof info.title === 'string' && info.title ? info.title : 'Vector API';
    const assetBase = getOpenAPIVersionedAssetBase();

    const assets: OpenAPIDocsAssetUrls = {
      specUrl: this.getOpenAPIDocsSpecPath(),
      cssUrl: `${assetBase}/docs.css`,
      jsUrl: `${assetBase}/docs.js`,
      logoDarkUrl: `${assetBase}/logo_dark.svg`,
      logoWhiteUrl: `${assetBase}/logo_white.svg`,
      appleTouchIconUrl: `${assetBase}/favicon/apple-touch-icon.png`,
      favicon32Url: `${assetBase}/favicon/favicon-32x32.png`,
      favicon16Url: `${assetBase}/favicon/favicon-16x16.png`,
      webManifestUrl: `${assetBase}/favicon/site.webmanifest`,
    };

    const html = renderOpenAPIDocsHtml({ title, openapiPath: this.config.path, assets });

    this.openapiDocsHtmlCache = serializeCacheEntry(html);
    return this.openapiDocsHtmlCache;
  }

  private getOpenAPIJsonCacheEntry(isDocs: boolean): OpenAPICacheEntry {
    const cached = isDocs ? this.openapiDocsJsonCache : this.openapiJsonCache;
    if (cached) {
      return cached;
    }
    const entry = serializeCacheEntry(
      JSON.stringify(isDocs ? this.getOpenAPIDocumentForDocs() : this.getOpenAPIDocument())
    );
    if (isDocs) {
      this.openapiDocsJsonCache = entry;
    } else {
      this.openapiJsonCache = entry;
    }
    return entry;
  }

  invalidateOpenAPICaches(): void {
    this.openapiDocCache = null;
    this.openapiDocError = null;
    this.openapiJsonCache = null;
    this.openapiDocsJsonCache = null;
    this.openapiDocsHtmlCache = null;
  }

  private requestAcceptsGzip(request: Request): boolean {
    return acceptsGzipEncoding(request.headers.get('accept-encoding'));
  }

  private serveCacheEntry(entry: OpenAPICacheEntry, request: Request, options: CacheResponseOptions): Response {
    const { body, gzip } = entry;
    const useGzip = this.requestAcceptsGzip(request);
    const etag = useGzip ? entry.gzipEtag : entry.etag;
    const securityHeaders = options.docsSecurityHeaders ? DOCS_SECURITY_HEADERS : SPEC_SECURITY_HEADERS;
    if (matchesIfNoneMatch(request.headers.get('if-none-match'), etag)) {
      return new Response(null, {
        status: 304,
        headers: {
          etag,
          'cache-control': options.cacheControl,
          vary: 'accept-encoding',
          ...securityHeaders,
        },
      });
    }
    if (useGzip) {
      return new Response(gzip, {
        status: 200,
        headers: {
          'content-type': options.contentType,
          'content-encoding': 'gzip',
          etag,
          'cache-control': options.cacheControl,
          vary: 'accept-encoding',
          ...securityHeaders,
        },
      });
    }
    return new Response(body, {
      status: 200,
      headers: {
        'content-type': options.contentType,
        etag,
        'cache-control': options.cacheControl,
        vary: 'accept-encoding',
        ...securityHeaders,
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
      for (const asset of getOpenAPIDocAssets()) {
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
    return `OpenAPI reserved path conflict: ${conflicts.join(', ')}. Change your route path(s) or reconfigure openapi.path/docs.path.`;
  }

  validateReservedOpenAPIPaths(): void {
    const conflicts = this.findReservedOpenAPIPathConflicts();
    if (conflicts.length > 0) {
      throw new Error(this.formatReservedOpenAPIPathConflictMessage(conflicts));
    }
  }

  /**
   * Startup checks when OpenAPI is enabled: the docs page must not share the document's path, nor
   * may its filtered document when `exposePaths` filters it (it would be served unfiltered); no route
   * may take a reserved path; and the document is generated now, so a broken one (e.g. a duplicate
   * operationId) fails startup instead of requests.
   */
  validateAtStartup(): void {
    if (!this.config.enabled) {
      return;
    }
    const { path, docs } = this.config;
    if (docs.enabled && path === docs.path) {
      throw new Error(
        `[OpenAPI] openapi.path and docs.path are both "${path}", so the docs page would be unreachable; give them different values.`
      );
    }
    if (docs.enabled && this.exposePathMatchers && path === this.getOpenAPIDocsSpecPath()) {
      throw new Error(
        `[OpenAPI] openapi.path "${path}" is where the docs page (docs.path "${docs.path}") loads its document, so docs.exposePaths would not filter it; change openapi.path or docs.path.`
      );
    }
    this.validateReservedOpenAPIPaths();
    this.getOpenAPIDocument();
  }

  /**
   * Direct dispatch for a known reserved OpenAPI/docs/asset path (used by Bun's
   * native route table in `VectorServer.buildNativeRoutes` without URL parsing).
   */
  handleReservedPath(pathname: string, request: Request): Response | null {
    return this.tryHandleOpenAPIRequest(request, pathname);
  }

  /**
   * VEC-16: `appFetch` passes its already-parsed `pathname`; direct callers (tests) may
   * still call with `(request)` alone, in which case the URL is parsed here.
   *
   * `HEAD` gets the `GET` response, body included: Bun's server leaves the body off the wire and
   * sends its Content-Length (VEC-143). A `null` body would make it send `content-length: 0`.
   */
  tryHandleOpenAPIRequest(request: Request, pathname?: string): Response | null {
    if (!this.config.enabled || (request.method !== 'GET' && request.method !== 'HEAD')) {
      return null;
    }

    let requestPathname = pathname;
    if (requestPathname === undefined) {
      try {
        requestPathname = parseUrl(request.url).pathname;
      } catch {
        return null;
      }
    }
    if (requestPathname === this.config.path) {
      return this.serveCacheEntry(this.getOpenAPIJsonCacheEntry(false), request, SPEC_JSON_RESPONSE);
    }

    if (!this.config.docs.enabled) {
      return null;
    }

    if (requestPathname === this.config.docs.path) {
      return this.serveCacheEntry(this.getOpenAPIDocsHtmlCacheEntry(), request, DOCS_HTML_RESPONSE);
    }

    // Internal docs-only JSON endpoint: the page fetches the docs-filtered
    // document instead of the server inlining it into the HTML (OAPI-09).
    if (requestPathname === this.getOpenAPIDocsSpecPath()) {
      return this.serveCacheEntry(this.getOpenAPIJsonCacheEntry(true), request, DOCS_SPEC_JSON_RESPONSE);
    }

    return buildDocsAssetResponse(requestPathname as string, this.openapiMissingAssetLogged, undefined, request);
  }
}

function serializeCacheEntry(body: string): OpenAPICacheEntry {
  const hash = Bun.hash(body).toString(16);
  return {
    body,
    gzip: Bun.gzipSync(body),
    etag: `"${hash}"`,
    gzipEtag: `"${hash}-gzip"`,
  };
}
