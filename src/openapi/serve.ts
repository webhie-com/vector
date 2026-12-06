import type { OpenAPIAuthOptions, OpenAPIOptions, RouteOptions } from '../types';
import { resolveDevelopmentMode } from '../utils/environment';
import { logger } from '../utils/logger';
import { escapeRegex } from '../utils/path';
import { parseUrl } from '../utils/url-parse';
import {
  buildDocsAssetResponse,
  DOCS_HTML_CACHE_CONTROL,
  DOCS_SECURITY_HEADERS,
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
 * `options` is the router-side `RouteOptions` the generator consumes (OAPI-14:
 * typed input, no `as any` at the `generateOpenAPIDocument` boundary).
 */
export interface OpenAPIRouteSource {
  getRouteDefinitions(): readonly { method: string; path: string; options: RouteOptions }[];
  getRouteTable(): Record<string, unknown>;
}

type CacheResponseOptions = { contentType: string; cacheControl: string; docsSecurityHeaders: boolean };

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

function parseQValue(raw: string): number | null {
  const value = raw.trim();
  if (!/^(?:0(?:\.\d+)?|1(?:\.0+)?)$/.test(value)) {
    return null;
  }
  return Number(value);
}

function acceptsGzipEncoding(acceptEncoding: string | null): boolean {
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

function matchesIfNoneMatch(headerValue: string | null, currentEtag: string): boolean {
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

function wildcardPatternToRegex(pattern: string): RegExp {
  let regexSource = '^';
  for (const char of pattern) {
    regexSource += char === '*' ? '.*' : escapeRegex(char);
  }
  return new RegExp(`${regexSource}$`);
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
  private openapiJsonCache: OpenAPICacheEntry | null = null;
  private openapiDocsJsonCache: OpenAPICacheEntry | null = null;
  private openapiDocsHtmlCache: OpenAPICacheEntry | null = null;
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

    const isReserved = (path: string) =>
      path === this.config.path ||
      (this.config.docs.enabled && (path === this.config.docs.path || path === this.getOpenAPIDocsSpecPath()));
    const routes = this.routeSource.getRouteDefinitions().filter((route) => !isReserved(route.path));

    const result = generateOpenAPIDocument(routes, {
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
    return acceptsGzipEncoding(request.headers.get('accept-encoding'));
  }

  private serveCacheEntry(
    entry: OpenAPICacheEntry,
    request: Request,
    isHead: boolean,
    options: CacheResponseOptions
  ): Response {
    const { body, gzip } = entry;
    const useGzip = this.requestAcceptsGzip(request);
    const etag = useGzip ? entry.gzipEtag : entry.etag;
    const docsSecurityHeaders = options.docsSecurityHeaders ? DOCS_SECURITY_HEADERS : {};
    if (matchesIfNoneMatch(request.headers.get('if-none-match'), etag)) {
      return new Response(null, {
        status: 304,
        headers: {
          etag,
          'cache-control': options.cacheControl,
          vary: 'accept-encoding',
          ...docsSecurityHeaders,
        },
      });
    }
    if (useGzip) {
      return new Response(isHead ? null : gzip, {
        status: 200,
        headers: {
          'content-type': options.contentType,
          'content-encoding': 'gzip',
          etag,
          'cache-control': options.cacheControl,
          vary: 'accept-encoding',
          ...docsSecurityHeaders,
        },
      });
    }
    return new Response(isHead ? null : body, {
      status: 200,
      headers: {
        'content-type': options.contentType,
        etag,
        'cache-control': options.cacheControl,
        vary: 'accept-encoding',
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
    return `OpenAPI reserved path conflict: ${conflicts.join(', ')}. Change your route path(s) or reconfigure openapi.path/docs.path.`;
  }

  validateReservedOpenAPIPaths(): void {
    const conflicts = this.findReservedOpenAPIPathConflicts();
    if (conflicts.length > 0) {
      throw new Error(this.formatReservedOpenAPIPathConflictMessage(conflicts));
    }
  }
  /**
   * VEC-16: `appFetch` passes its already-parsed `pathname`; direct callers (tests) may
   * still call with `(request)` alone, in which case the URL is parsed here.
   */
  tryHandleOpenAPIRequest(request: Request, pathname?: string): Response | null {
    if (!this.config.enabled || (request.method !== 'GET' && request.method !== 'HEAD')) {
      return null;
    }

    const isHead = request.method === 'HEAD';
    let requestPathname = pathname;
    if (requestPathname === undefined) {
      try {
        requestPathname = parseUrl(request.url).pathname;
      } catch {
        return null;
      }
    }
    if (requestPathname === this.config.path) {
      return this.serveCacheEntry(this.getOpenAPIJsonCacheEntry(false), request, isHead, SPEC_JSON_RESPONSE);
    }

    if (!this.config.docs.enabled) {
      return null;
    }

    if (requestPathname === this.config.docs.path) {
      return this.serveCacheEntry(this.getOpenAPIDocsHtmlCacheEntry(), request, isHead, DOCS_HTML_RESPONSE);
    }

    // Internal docs-only JSON endpoint: the page fetches the docs-filtered
    // document instead of the server inlining it into the HTML (OAPI-09).
    if (requestPathname === this.getOpenAPIDocsSpecPath()) {
      return this.serveCacheEntry(this.getOpenAPIJsonCacheEntry(true), request, isHead, DOCS_SPEC_JSON_RESPONSE);
    }

    return buildDocsAssetResponse(requestPathname, isHead, this.openapiMissingAssetLogged);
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
