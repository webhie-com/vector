import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { ConfigurationError } from '../errors';
import { resolveDevFlag } from './env';
import type { GraphQLExplorerConfig } from './route';
import { escapeAttr } from './ui/lib';

export interface RenderGraphQLExplorerOptions {
  /** GraphQL endpoint path (e.g. `'/graphql'`). */
  endpoint: string;
  /** Page `<title>` (defaults to `'GraphQL Explorer'`). */
  title?: string;
  /** Optional default headers serialized safely into the boot script's `data-headers` attribute. */
  headers?: Readonly<Record<string, string>>;
  /** Optional distinct explorer page path (defaults to `endpoint`). */
  explorerPath?: string;
  /** Optional override for the explorer JS asset URL. */
  jsUrl?: string;
  /** Optional override for the explorer CSS asset URL. */
  cssUrl?: string;
}

interface CachedExplorerAsset {
  readonly contentType: string;
  readonly raw: Uint8Array<ArrayBuffer>;
  readonly etag: string;
  readonly gzipEtag: string;
  gzip?: Uint8Array<ArrayBuffer>;
}

interface ExplorerAssetBundle {
  readonly hash: string;
  readonly htmlTemplate: string;
  readonly js: CachedExplorerAsset;
  readonly css: CachedExplorerAsset;
}

const DEFAULT_EXPLORER_TITLE = 'GraphQL Explorer';
const HASH_HEX_REGEX = /^[a-f0-9]{16}$/;
const Q_VALUE_REGEX = /^(?:0(?:\.\d{0,3})?|1(?:\.0{0,3})?)$/;
const UTF8_ENCODER = new TextEncoder();

export const GRAPHQL_EXPLORER_CSP =
  "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'; frame-ancestors 'none'";

export const GRAPHQL_EXPLORER_HTML_HEADERS: Readonly<Record<string, string>> = Object.freeze({
  'content-type': 'text/html; charset=utf-8',
  'content-security-policy': GRAPHQL_EXPLORER_CSP,
  'cache-control': 'no-store',
  vary: 'Accept',
  'x-content-type-options': 'nosniff',
  'referrer-policy': 'no-referrer',
});

const ASSET_CACHE_CONTROL = 'public, max-age=31536000, immutable';
const ERROR_HEADERS: Readonly<Record<string, string>> = Object.freeze({
  'content-type': 'text/plain; charset=utf-8',
  'cache-control': 'no-store',
  'x-content-type-options': 'nosniff',
  'referrer-policy': 'no-referrer',
});

// Resolved strictly relative to `import.meta.url` (never CWD) so user files cannot shadow framework assets.
const HTML_TEMPLATE_CANDIDATES = ['./ui/explorer.html', '../../dist/graphql/ui/explorer.html'] as const;
const PREBUILT_JS_CANDIDATES = ['./assets/explorer.js', '../../dist/graphql/assets/explorer.js'] as const;
const PREBUILT_CSS_CANDIDATES = ['./assets/explorer.css', '../../dist/graphql/assets/explorer.css'] as const;
const SOURCE_JS_CANDIDATES = ['./ui/explorer.ts'] as const;
const SOURCE_CSS_CANDIDATES = ['./ui/explorer.css'] as const;
const TAILWIND_BIN_CANDIDATES = ['../../node_modules/.bin/tailwindcss'] as const;

let cachedBundle: ExplorerAssetBundle | null = null;
let pendingBundlePromise: Promise<ExplorerAssetBundle | null> | null = null;

/** Internal test helper: reports whether the lazy Explorer asset cache has been populated. */
export function isExplorerAssetCacheLoaded(): boolean {
  return cachedBundle !== null;
}

/** Internal test helper: resets the lazy Explorer asset cache. */
export function resetExplorerAssetCache(): void {
  cachedBundle = null;
  pendingBundlePromise = null;
}

function asArrayBufferBytes(bytes: Uint8Array): Uint8Array<ArrayBuffer> {
  if (bytes.buffer instanceof ArrayBuffer) {
    return bytes as Uint8Array<ArrayBuffer>;
  }
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  return copy;
}

function resolveFirstExistingPath(candidates: readonly string[]): string | null {
  for (const rel of candidates) {
    try {
      const url = new URL(rel, import.meta.url);
      if (existsSync(url)) {
        return fileURLToPath(url);
      }
    } catch {
      // Ignore invalid URL resolution and continue.
    }
  }
  return null;
}

function sha256ShortHex(...parts: readonly (string | Uint8Array)[]): string {
  const hash = createHash('sha256');
  for (let i = 0; i < parts.length; i += 1) {
    if (i > 0) hash.update('\0');
    const part = parts[i];
    if (part !== undefined) {
      hash.update(part);
    }
  }
  return hash.digest('hex').slice(0, 16);
}

function createCachedAsset(raw: Uint8Array<ArrayBuffer>, contentType: string): CachedExplorerAsset {
  const shortHash = sha256ShortHex(raw);
  return {
    contentType,
    raw,
    etag: `"${shortHash}"`,
    gzipEtag: `"${shortHash}-gzip"`,
  };
}

function finalizeBundle(
  htmlTemplate: string,
  jsBytes: Uint8Array<ArrayBuffer>,
  cssBytes: Uint8Array<ArrayBuffer>
): ExplorerAssetBundle {
  const hash = sha256ShortHex(htmlTemplate, jsBytes, cssBytes);
  return {
    hash,
    htmlTemplate,
    js: createCachedAsset(jsBytes, 'application/javascript; charset=utf-8'),
    css: createCachedAsset(cssBytes, 'text/css; charset=utf-8'),
  };
}

function readBytesFile(filePath: string): Uint8Array<ArrayBuffer> {
  return asArrayBufferBytes(readFileSync(filePath));
}

function compileDevCssSync(cssSourcePath: string): Uint8Array<ArrayBuffer> {
  const twBin = resolveFirstExistingPath(TAILWIND_BIN_CANDIDATES);
  if (twBin) {
    const res = Bun.spawnSync([twBin, '-i', cssSourcePath, '-o', '-', '--minify'], {
      stdout: 'pipe',
      stderr: 'pipe',
    });
    if (res.exitCode === 0 && res.stdout.byteLength > 0) {
      return asArrayBufferBytes(res.stdout);
    }
  }
  return readBytesFile(cssSourcePath);
}

async function compileDevCssAsync(cssSourcePath: string): Promise<Uint8Array<ArrayBuffer>> {
  const twBin = resolveFirstExistingPath(TAILWIND_BIN_CANDIDATES);
  if (twBin) {
    try {
      const proc = Bun.spawn([twBin, '-i', cssSourcePath, '-o', '-', '--minify'], {
        stdout: 'pipe',
        stderr: 'pipe',
      });
      const [exitCode, stdoutBytes] = await Promise.all([proc.exited, new Response(proc.stdout).arrayBuffer()]);
      if (exitCode === 0 && stdoutBytes.byteLength > 0) {
        return new Uint8Array(stdoutBytes);
      }
    } catch {
      // Fall back to raw stylesheet below.
    }
  }
  return readBytesFile(cssSourcePath);
}

function bundleDevJsSync(tsSourcePath: string): Uint8Array<ArrayBuffer> | null {
  const res = Bun.spawnSync(
    [process.execPath, 'build', tsSourcePath, '--target', 'browser', '--format', 'iife', '--minify'],
    {
      stdout: 'pipe',
      stderr: 'pipe',
    }
  );
  if (res.exitCode === 0 && res.stdout.byteLength > 0) {
    return asArrayBufferBytes(res.stdout);
  }
  return null;
}

async function bundleDevJsAsync(tsSourcePath: string): Promise<Uint8Array<ArrayBuffer> | null> {
  try {
    const build = await Bun.build({
      entrypoints: [tsSourcePath],
      target: 'browser',
      format: 'iife',
      minify: true,
    });
    const output = build.outputs[0];
    if (build.success && output) {
      return new Uint8Array(await output.arrayBuffer());
    }
  } catch {
    // Fall back to synchronous spawn bundler if Bun.build fails.
  }
  return bundleDevJsSync(tsSourcePath);
}

/**
 * Loads Explorer HTML/JS/CSS assets synchronously and caches them in memory.
 * Only called lazily when Explorer is actually rendered.
 */
function loadExplorerBundleSync(): ExplorerAssetBundle | null {
  if (cachedBundle !== null) {
    return cachedBundle;
  }

  const htmlPath = resolveFirstExistingPath(HTML_TEMPLATE_CANDIDATES);
  if (!htmlPath) {
    return null;
  }
  const htmlTemplate = readFileSync(htmlPath, 'utf8');

  let jsBytes: Uint8Array<ArrayBuffer> | null = null;
  const prebuiltJs = resolveFirstExistingPath(PREBUILT_JS_CANDIDATES);
  if (prebuiltJs) {
    jsBytes = readBytesFile(prebuiltJs);
  } else {
    const sourceJs = resolveFirstExistingPath(SOURCE_JS_CANDIDATES);
    if (sourceJs) {
      jsBytes = bundleDevJsSync(sourceJs);
    }
  }

  let cssBytes: Uint8Array<ArrayBuffer> | null = null;
  const prebuiltCss = resolveFirstExistingPath(PREBUILT_CSS_CANDIDATES);
  if (prebuiltCss) {
    cssBytes = readBytesFile(prebuiltCss);
  } else {
    const sourceCss = resolveFirstExistingPath(SOURCE_CSS_CANDIDATES);
    if (sourceCss) {
      cssBytes = compileDevCssSync(sourceCss);
    }
  }

  if (!jsBytes || !cssBytes) {
    return null;
  }

  cachedBundle = finalizeBundle(htmlTemplate, jsBytes, cssBytes);
  return cachedBundle;
}

/**
 * Loads Explorer HTML/JS/CSS assets asynchronously via `Bun.build` (when running
 * from source without prebuilt dist assets) and caches them in memory.
 */
async function loadExplorerBundleAsync(): Promise<ExplorerAssetBundle | null> {
  if (cachedBundle !== null) {
    return cachedBundle;
  }
  if (pendingBundlePromise !== null) {
    return pendingBundlePromise;
  }

  pendingBundlePromise = (async (): Promise<ExplorerAssetBundle | null> => {
    const htmlPath = resolveFirstExistingPath(HTML_TEMPLATE_CANDIDATES);
    if (!htmlPath) {
      return null;
    }
    const htmlTemplate = readFileSync(htmlPath, 'utf8');

    let jsBytes: Uint8Array<ArrayBuffer> | null = null;
    const prebuiltJs = resolveFirstExistingPath(PREBUILT_JS_CANDIDATES);
    if (prebuiltJs) {
      jsBytes = readBytesFile(prebuiltJs);
    } else {
      const sourceJs = resolveFirstExistingPath(SOURCE_JS_CANDIDATES);
      if (sourceJs) {
        jsBytes = await bundleDevJsAsync(sourceJs);
      }
    }

    let cssBytes: Uint8Array<ArrayBuffer> | null = null;
    const prebuiltCss = resolveFirstExistingPath(PREBUILT_CSS_CANDIDATES);
    if (prebuiltCss) {
      cssBytes = readBytesFile(prebuiltCss);
    } else {
      const sourceCss = resolveFirstExistingPath(SOURCE_CSS_CANDIDATES);
      if (sourceCss) {
        cssBytes = await compileDevCssAsync(sourceCss);
      }
    }

    if (!jsBytes || !cssBytes) {
      return null;
    }

    cachedBundle = finalizeBundle(htmlTemplate, jsBytes, cssBytes);
    return cachedBundle;
  })();

  try {
    return await pendingBundlePromise;
  } finally {
    pendingBundlePromise = null;
  }
}

function normalizeEndpointPrefix(endpoint: string): string {
  const trimmed = endpoint.trim();
  if (!trimmed || trimmed === '/') return '';
  const withLeading = trimmed.startsWith('/') ? trimmed : `/${trimmed}`;
  const stripped = withLeading.replace(/\/+/g, '/').replace(/\/+$/, '');
  return stripped === '/' ? '' : stripped;
}

/** Computes the endpoint-scoped asset route pattern (`${endpoint}/_explorer/:hash/:file`). */
export function buildExplorerAssetRoutePath(normalizedEndpointPath: string): string {
  const prefix = normalizeEndpointPrefix(normalizedEndpointPath);
  return `${prefix}/_explorer/:hash/:file`;
}

function renderHtmlFromBundle(bundle: ExplorerAssetBundle, options: RenderGraphQLExplorerOptions): string {
  const endpointPrefix = normalizeEndpointPrefix(options.endpoint);
  const normalizedEndpoint = endpointPrefix === '' ? '/' : endpointPrefix;
  const explorerPath = options.explorerPath ? normalizeEndpointPrefix(options.explorerPath) || '/' : normalizedEndpoint;
  const title =
    typeof options.title === 'string' && options.title.trim().length > 0
      ? options.title.trim()
      : DEFAULT_EXPLORER_TITLE;
  const jsUrl = options.jsUrl ?? `${endpointPrefix}/_explorer/${bundle.hash}/explorer.js`;
  const cssUrl = options.cssUrl ?? `${endpointPrefix}/_explorer/${bundle.hash}/explorer.css`;
  const serializedHeaders =
    options.headers && Object.keys(options.headers).length > 0 ? JSON.stringify(options.headers) : '';

  const replacements: Record<string, string> = {
    '{{TITLE}}': escapeAttr(title),
    '{{ENDPOINT}}': escapeAttr(normalizedEndpoint),
    '{{EXPLORER_PATH}}': escapeAttr(explorerPath),
    '{{DEFAULT_HEADERS}}': escapeAttr(serializedHeaders),
    '{{JS_URL}}': escapeAttr(jsUrl),
    '{{CSS_URL}}': escapeAttr(cssUrl),
  };

  return bundle.htmlTemplate.replace(/\{\{[A-Z0-9_]+\}\}/g, (token) => replacements[token] ?? token);
}

/**
 * Renders Vector's zero-CDN GraphQL Query Explorer HTML shell with strictly
 * escaped configuration attributes and lazily content-hashed asset URLs.
 */
export function renderGraphQLExplorer(options: RenderGraphQLExplorerOptions): string {
  const bundle = loadExplorerBundleSync();
  if (bundle === null) {
    throw new ConfigurationError(
      'GraphQL Explorer UI assets are missing on disk; run "bun run build" or ensure package assets are installed.'
    );
  }
  return renderHtmlFromBundle(bundle, options);
}

function parseAcceptQ(raw: string): number | null {
  const value = raw.trim();
  if (!Q_VALUE_REGEX.test(value)) {
    return null;
  }
  return Number(value);
}

function acceptsGzipEncoding(acceptEncoding: string | null): boolean {
  if (!acceptEncoding) return false;
  let gzipQ: number | null = null;
  for (const rawEntry of acceptEncoding.split(',')) {
    const entry = rawEntry.trim();
    if (!entry) continue;
    const parts = entry.split(';');
    const coding = (parts[0] ?? '').trim().toLowerCase();
    if (coding !== 'gzip' && coding !== 'x-gzip') continue;

    let q = 1;
    let valid = true;
    for (let i = 1; i < parts.length; i += 1) {
      const param = (parts[i] ?? '').trim();
      const eqIdx = param.indexOf('=');
      if (eqIdx === -1) continue;
      if (param.slice(0, eqIdx).trim().toLowerCase() !== 'q') continue;
      const parsed = parseAcceptQ(param.slice(eqIdx + 1));
      if (parsed === null) {
        valid = false;
        break;
      }
      q = parsed;
    }
    if (valid) {
      gzipQ = gzipQ === null ? q : Math.max(gzipQ, q);
    }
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
  if (!headerValue) return false;
  const trimmed = headerValue.trim();
  if (trimmed === '*') return true;
  const currentOpaque = extractOpaqueEtag(currentEtag);
  if (currentOpaque === null) return false;

  for (const part of trimmed.split(',')) {
    const opaque = extractOpaqueEtag(part);
    if (opaque !== null && opaque === currentOpaque) {
      return true;
    }
  }
  return false;
}

/**
 * Returns `true` iff the RFC 9110 `Accept` header explicitly prefers `text/html`
 * over `application/graphql-response+json` and `application/json`.
 */
export function prefersHtmlAccept(acceptHeader: string | null): boolean {
  if (!acceptHeader || acceptHeader.length < 9) {
    return false;
  }
  if (!acceptHeader.toLowerCase().includes('text/html')) {
    return false;
  }

  let htmlQ = -1;
  let gqlSpecificity = -1;
  let gqlQ = -1;
  let jsonSpecificity = -1;
  let jsonQ = -1;

  for (const rawRange of acceptHeader.split(',')) {
    const trimmed = rawRange.trim();
    if (!trimmed) continue;
    const parts = trimmed.split(';');
    const media = (parts[0] ?? '').trim().toLowerCase();
    const slash = media.indexOf('/');
    if (slash <= 0 || slash === media.length - 1) continue;
    const type = media.slice(0, slash).trim();
    const subtype = media.slice(slash + 1).trim();

    let q = 1;
    let valid = true;
    for (let i = 1; i < parts.length; i += 1) {
      const param = (parts[i] ?? '').trim();
      if (!param) continue;
      const eqIdx = param.indexOf('=');
      if (eqIdx <= 0) {
        valid = false;
        break;
      }
      const key = param.slice(0, eqIdx).trim().toLowerCase();
      if (key === 'q') {
        const parsed = parseAcceptQ(param.slice(eqIdx + 1));
        if (parsed === null) {
          valid = false;
          break;
        }
        q = parsed;
        break;
      }
    }
    if (!valid) continue;

    if (type === 'text' && subtype === 'html') {
      htmlQ = Math.max(htmlQ, q);
      continue;
    }

    let matchesGql = -1;
    let matchesJson = -1;
    if (type === '*' && subtype === '*') {
      matchesGql = 0;
      matchesJson = 0;
    } else if (type === 'application' && subtype === '*') {
      matchesGql = 1;
      matchesJson = 1;
    } else if (type === 'application' && subtype === 'graphql-response+json') {
      matchesGql = 2;
    } else if (type === 'application' && subtype === 'json') {
      matchesJson = 2;
    }

    if (matchesGql >= 0 && (matchesGql > gqlSpecificity || (matchesGql === gqlSpecificity && q > gqlQ))) {
      gqlSpecificity = matchesGql;
      gqlQ = q;
    }
    if (matchesJson >= 0 && (matchesJson > jsonSpecificity || (matchesJson === jsonSpecificity && q > jsonQ))) {
      jsonSpecificity = matchesJson;
      jsonQ = q;
    }
  }

  if (htmlQ <= 0) {
    return false;
  }

  const gqlAcceptable = gqlQ > 0;
  const jsonAcceptable = jsonQ > 0;
  let bestApiQ = -1;
  let bestApiSpecificity = -1;

  if (gqlAcceptable && !jsonAcceptable) {
    bestApiQ = gqlQ;
    bestApiSpecificity = gqlSpecificity;
  } else if (!gqlAcceptable && jsonAcceptable) {
    bestApiQ = jsonQ;
    bestApiSpecificity = jsonSpecificity;
  } else if (gqlAcceptable && jsonAcceptable) {
    if (gqlQ > jsonQ) {
      bestApiQ = gqlQ;
      bestApiSpecificity = gqlSpecificity;
    } else if (jsonQ > gqlQ) {
      bestApiQ = jsonQ;
      bestApiSpecificity = jsonSpecificity;
    } else {
      bestApiQ = gqlQ;
      bestApiSpecificity = Math.max(gqlSpecificity, jsonSpecificity);
    }
  }

  if (bestApiQ <= 0) {
    return true;
  }
  if (htmlQ > bestApiQ) {
    return true;
  }
  if (htmlQ === bestApiQ && bestApiSpecificity < 2) {
    return true;
  }
  return false;
}

/**
 * Fast, allocation-free check for whether a request URL contains a `?query`
 * query parameter (used to route `GET /graphql?query=...` straight to GraphQL).
 */
export function hasQuerySearchParam(url: string): boolean {
  const qIdx = url.indexOf('?');
  if (qIdx === -1) return false;
  const hashIdx = url.indexOf('#', qIdx + 1);
  const queryStr = hashIdx === -1 ? url.slice(qIdx + 1) : url.slice(qIdx + 1, hashIdx);
  if (queryStr.length === 0) return false;

  let start = 0;
  const len = queryStr.length;
  while (start <= len) {
    const ampIdx = queryStr.indexOf('&', start);
    const segEnd = ampIdx === -1 ? len : ampIdx;
    const eqIdx = queryStr.indexOf('=', start);
    const keyEnd = eqIdx !== -1 && eqIdx < segEnd ? eqIdx : segEnd;
    if (keyEnd - start === 5 && queryStr.slice(start, keyEnd) === 'query') {
      return true;
    }
    if (ampIdx === -1) break;
    start = ampIdx + 1;
  }
  return false;
}

function buildHtmlResponse(html: string, isHead: boolean): Response {
  const headers = new Headers(GRAPHQL_EXPLORER_HTML_HEADERS);
  headers.set('content-length', String(UTF8_ENCODER.encode(html).byteLength));
  return new Response(isHead ? null : html, { status: 200, headers });
}

function buildNotFoundResponse(isHead: boolean, message = 'Not Found'): Response {
  return new Response(isHead ? null : message, {
    status: 404,
    headers: ERROR_HEADERS,
  });
}

/**
 * Builds an Explorer HTML response asynchronously (or synchronously once the
 * lazy asset cache is warm). Never performs disk I/O when disabled.
 */
export function serveGraphQLExplorerHtml(
  config: GraphQLExplorerConfig,
  request: Request
): Response | Promise<Response> {
  const isHead = request.method.toUpperCase() === 'HEAD';
  const renderOpts: RenderGraphQLExplorerOptions = {
    endpoint: config.endpointPath,
    explorerPath: config.path,
    title: config.title,
    headers: config.headers,
  };

  if (cachedBundle !== null) {
    return buildHtmlResponse(renderHtmlFromBundle(cachedBundle, renderOpts), isHead);
  }

  return loadExplorerBundleAsync().then((bundle) => {
    if (bundle === null) {
      return buildNotFoundResponse(isHead, 'GraphQL Explorer UI assets are not available.');
    }
    return buildHtmlResponse(renderHtmlFromBundle(bundle, renderOpts), isHead);
  });
}

function extractAssetParams(
  request: Request,
  params: Readonly<Record<string, string>> | undefined,
  normalizedEndpointPath: string
): { hash: string; file: string } | null {
  if (params && typeof params.hash === 'string' && typeof params.file === 'string') {
    return { hash: params.hash, file: params.file };
  }
  try {
    const pathname = new URL(request.url).pathname;
    const prefix = `${normalizeEndpointPrefix(normalizedEndpointPath)}/_explorer/`;
    if (!pathname.startsWith(prefix)) return null;
    const rest = pathname.slice(prefix.length);
    const slash = rest.indexOf('/');
    if (slash <= 0 || rest.indexOf('/', slash + 1) !== -1) return null;
    return { hash: rest.slice(0, slash), file: rest.slice(slash + 1) };
  } catch {
    return null;
  }
}

function buildAssetResponse(asset: CachedExplorerAsset, request: Request, isHead: boolean): Response {
  const useGzip = acceptsGzipEncoding(request.headers.get('accept-encoding'));
  const etag = useGzip ? asset.gzipEtag : asset.etag;

  if (matchesIfNoneMatch(request.headers.get('if-none-match'), etag)) {
    return new Response(null, {
      status: 304,
      headers: {
        etag,
        'cache-control': ASSET_CACHE_CONTROL,
        vary: 'Accept-Encoding',
        'x-content-type-options': 'nosniff',
        'referrer-policy': 'no-referrer',
      },
    });
  }

  if (useGzip) {
    asset.gzip ??= asArrayBufferBytes(Bun.gzipSync(asset.raw));
    return new Response(isHead ? null : asset.gzip, {
      status: 200,
      headers: {
        'content-type': asset.contentType,
        'content-encoding': 'gzip',
        etag,
        'cache-control': ASSET_CACHE_CONTROL,
        vary: 'Accept-Encoding',
        'x-content-type-options': 'nosniff',
        'referrer-policy': 'no-referrer',
      },
    });
  }

  return new Response(isHead ? null : asset.raw, {
    status: 200,
    headers: {
      'content-type': asset.contentType,
      etag,
      'cache-control': ASSET_CACHE_CONTROL,
      vary: 'Accept-Encoding',
      'x-content-type-options': 'nosniff',
      'referrer-policy': 'no-referrer',
    },
  });
}

/**
 * Serves an endpoint-scoped content-hashed Explorer asset (`explorer.js` or
 * `explorer.css`). Returns `404` immediately with ZERO disk I/O when disabled
 * or when `:file` / `:hash` fails allowlist validation.
 */
export function serveGraphQLExplorerAsset(
  config: GraphQLExplorerConfig,
  ctx: { readonly request: Request; readonly params?: Readonly<Record<string, string>> }
): Response | Promise<Response> {
  const request = ctx.request;
  const isHead = request.method.toUpperCase() === 'HEAD';

  // Fail-closed with ZERO disk I/O whenever Explorer is disabled!
  if (!resolveDevFlag(config.enabled, ctx)) {
    return buildNotFoundResponse(isHead);
  }

  const parsed = extractAssetParams(request, ctx.params, config.endpointPath);
  if (!parsed) {
    return buildNotFoundResponse(isHead);
  }

  const { hash, file } = parsed;
  if ((file !== 'explorer.js' && file !== 'explorer.css') || !HASH_HEX_REGEX.test(hash)) {
    return buildNotFoundResponse(isHead);
  }

  if (cachedBundle !== null) {
    if (hash !== cachedBundle.hash) {
      return buildNotFoundResponse(isHead);
    }
    const asset = file === 'explorer.js' ? cachedBundle.js : cachedBundle.css;
    return buildAssetResponse(asset, request, isHead);
  }

  return loadExplorerBundleAsync().then((bundle) => {
    if (bundle === null || hash !== bundle.hash) {
      return buildNotFoundResponse(isHead);
    }
    const asset = file === 'explorer.js' ? bundle.js : bundle.css;
    return buildAssetResponse(asset, request, isHead);
  });
}
