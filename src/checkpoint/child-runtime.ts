import { createHash, timingSafeEqual } from 'node:crypto';
import { join } from 'node:path';
import { VectorRequestContext } from '../core/context';
import { routeSpecificityScore, selectNativePaths } from '../core/native-routes';
import { decodeFallbackParams, resolveFallbackParams } from '../core/request-input';
import { errorToResponse, resultToResponse } from '../core/route-response';
import { APIError, type RouteDefinition } from '../http';
import { ROUTE_GROUP_KIND, type VectorContext, type VectorRequest } from '../types';
import { logger } from '../utils/logger';
import { buildRouteRegex } from '../utils/path';
import {
  assertContentLengthWithinLimit,
  assertValidBodyLimit,
  createBoundedRequest,
  hasBodyLimit,
  parseBody,
  parseCookies,
  parseQuery,
} from '../utils/request-input';
import { parseUrl } from '../utils/url-parse';
import { normalizeLogicalPath } from './artifacts/manifest';
import {
  CHECKPOINT_AUTH_HEADER,
  CHECKPOINT_CONTEXT_FRAME_HEADER,
  CHECKPOINT_CONTEXT_HEADER,
  CHECKPOINT_ROUTE_HEADER,
  MAX_CONTEXT_FRAME_BYTES,
} from './forwarder';

export { MAX_CONTEXT_FRAME_BYTES };

export interface CheckpointRouteOptions {
  method: string;
  path: string;
  rawResponse?: boolean;
  rawRequest?: boolean;
  responseContentType?: string;
  bodyLimit?: number;
  metadata?: Record<string, unknown>;
  [key: string]: unknown;
}

/**
 * A route module export shaped like `route()`'s return value (`entry`/`handler` from the
 * unified `RouteDefinition`), with the child runtime's structural options (extra keys
 * allowed) instead of the full `RouteOptions`/`ApiOptions`.
 */
export interface CheckpointRouteDefinition extends Omit<RouteDefinition, 'options'> {
  options: CheckpointRouteOptions;
}

export interface CheckpointForwardedContext {
  metadata?: Record<string, unknown>;
  authUser?: unknown;
  validatedInput?: unknown;
}

export type CheckpointRouteHandler = (
  request: Request,
  fallbackParams?: Record<string, string>
) => Response | Promise<Response>;

export interface CheckpointRouteTable {
  [path: string]: { [method: string]: CheckpointRouteHandler };
}

export interface CheckpointRouterBundle {
  nativeRoutes: CheckpointRouteTable;
  fetch: (request: Request) => Response | Promise<Response>;
}

export interface CheckpointRouteGroupDefinition {
  readonly kind: typeof ROUTE_GROUP_KIND;
  readonly routes: readonly unknown[];
}

export function isRouteDefinition(value: unknown): value is CheckpointRouteDefinition {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    return false;
  }
  const candidate = value as Record<string, unknown>;
  if (!('entry' in candidate) || typeof candidate.handler !== 'function') {
    return false;
  }
  const options = candidate.options;
  if (options === null || typeof options !== 'object') {
    return false;
  }
  const opts = options as Record<string, unknown>;
  return typeof opts.method === 'string' && typeof opts.path === 'string';
}

export function isRouteGroup(value: unknown): value is CheckpointRouteGroupDefinition {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    return false;
  }
  const candidate = value as Record<string, unknown>;
  return candidate.kind === ROUTE_GROUP_KIND && Array.isArray(candidate.routes);
}

const UTF8_DECODER = new TextDecoder();
let cachedCheckpointSecret: string | null | undefined;
let cachedSecretValue: string | null = null;
let cachedSecretDigest: Buffer | null = null;
let hasReadCheckpointDevelopment = false;
let cachedCheckpointDevelopment: boolean | undefined;

export function parseCheckpointDevelopmentEnv(raw: string | undefined): boolean | undefined {
  if (raw === 'true') {
    return true;
  }
  if (raw === 'false') {
    return false;
  }
  return undefined;
}

/**
 * Reads `VECTOR_CHECKPOINT_DEVELOPMENT` ONCE at startup and caches the explicit
 * boolean (`'true' -> true`, `'false' -> false`, else `undefined`).
 */
export function readCheckpointDevelopmentMode(): boolean | undefined {
  if (!hasReadCheckpointDevelopment) {
    cachedCheckpointDevelopment = parseCheckpointDevelopmentEnv(process.env.VECTOR_CHECKPOINT_DEVELOPMENT);
    hasReadCheckpointDevelopment = true;
  }
  return cachedCheckpointDevelopment;
}

/** Resets the cached `VECTOR_CHECKPOINT_DEVELOPMENT` value (for unit tests). */
export function resetCheckpointDevelopmentModeCache(): void {
  hasReadCheckpointDevelopment = false;
  cachedCheckpointDevelopment = undefined;
}

/** Bun's default `maxRequestBodySize` (128 MiB) when the parent opts into Bun's default (`0` / `Infinity`). */
const BUN_DEFAULT_MAX_REQUEST_BODY_SIZE = 128 * 1024 * 1024;
/** Extra bytes added to the child server's `maxRequestBodySize` to cover the parent's prepended context frame. */
const CHECKPOINT_CONTEXT_FRAME_HEADROOM_BYTES = MAX_CONTEXT_FRAME_BYTES;
const DEFAULT_CHILD_MAX_REQUEST_BODY_SIZE = BUN_DEFAULT_MAX_REQUEST_BODY_SIZE + CHECKPOINT_CONTEXT_FRAME_HEADROOM_BYTES;

export function parseCheckpointMaxRequestBodySizeEnv(raw: string | undefined): number {
  if (!raw) {
    return DEFAULT_CHILD_MAX_REQUEST_BODY_SIZE;
  }
  const parsed = Number(raw);
  if (!Number.isFinite(parsed) || parsed <= 0) {
    return DEFAULT_CHILD_MAX_REQUEST_BODY_SIZE;
  }
  return Math.min(Number.MAX_SAFE_INTEGER, Math.floor(parsed) + CHECKPOINT_CONTEXT_FRAME_HEADROOM_BYTES);
}

/**
 * Reads `VECTOR_CHECKPOINT_MAX_REQUEST_BODY_SIZE` set by the parent gateway so the
 * child's `Bun.serve({ maxRequestBodySize })` honors the parent's configured body limit
 * (plus headroom for the prepended context frame, including at Bun's 128 MiB default, CKPT-6).
 */
export function readCheckpointMaxRequestBodySize(): number {
  return parseCheckpointMaxRequestBodySizeEnv(process.env.VECTOR_CHECKPOINT_MAX_REQUEST_BODY_SIZE);
}

function getSecretDigest(secret: string): Buffer {
  if (cachedSecretValue === secret && cachedSecretDigest !== null) {
    return cachedSecretDigest;
  }
  const digest = createHash('sha256').update(secret).digest();
  cachedSecretValue = secret;
  cachedSecretDigest = digest;
  return digest;
}

/**
 * Reads `VECTOR_CHECKPOINT_SECRET` ONCE at startup and deletes it from `process.env`
 * so route handlers can never observe the per-spawn secret (CKPT-10).
 */
export function readCheckpointSecret(): string | null {
  if (cachedCheckpointSecret === undefined) {
    const raw = process.env.VECTOR_CHECKPOINT_SECRET;
    cachedCheckpointSecret = typeof raw === 'string' && raw.length > 0 ? raw : null;
    delete process.env.VECTOR_CHECKPOINT_SECRET;
  }
  return cachedCheckpointSecret;
}

/**
 * Resolve a checkpoint asset's `logicalPath` to a readable filesystem path
 * (CKPT-24): inside a spawned checkpoint (`VECTOR_CHECKPOINT_ASSETS_DIR` set by
 * the parent) this is the materialized copy under `<versionDir>/_materialized`,
 * sanitized against `..`/absolute traversal; when running live (no env) the
 * original path is returned unchanged.
 */
export function resolveCheckpointAsset(logicalPath: string): string {
  const assetsDir = process.env.VECTOR_CHECKPOINT_ASSETS_DIR?.trim();
  if (!assetsDir) {
    return logicalPath;
  }
  return join(assetsDir, normalizeLogicalPath(logicalPath));
}

/**
 * Length-safe constant-time compare: both sides are hashed to a fixed 32-byte digest
 * first, so a wrong-length guess cannot be distinguished by an early `timingSafeEqual`
 * throw/return.
 */
export function isCheckpointRequestAuthorized(request: Request, secret: string | null): boolean {
  if (!secret) {
    return true;
  }
  const provided = request.headers.get(CHECKPOINT_AUTH_HEADER);
  if (provided === null) {
    return false;
  }
  const left = createHash('sha256').update(provided).digest();
  const right = getSecretDigest(secret);
  return timingSafeEqual(left, right);
}

export function checkpointForbiddenResponse(): Response {
  return new Response(JSON.stringify({ error: true, message: 'Forbidden', statusCode: 403 }), {
    status: 403,
    headers: { 'content-type': 'application/json' },
  });
}

function checkpointNotFoundResponse(): Response {
  return Response.json({ error: true, message: 'Not Found', statusCode: 404 }, { status: 404 });
}

function parseCheckpointRouteHeader(raw: string): { method: string; path: string } | null {
  const spaceIndex = raw.indexOf(' ');
  if (spaceIndex <= 0 || spaceIndex === raw.length - 1) {
    return null;
  }
  const method = raw.slice(0, spaceIndex);
  const path = raw.slice(spaceIndex + 1);
  if (/\s/.test(method)) {
    return null;
  }
  return { method: method.toUpperCase(), path };
}

/**
 * Wraps a route handler in the checkpoint child runtime: a fixed-shape context object
 * (every `VectorContext` field initialized upfront, so the JIT sees one hidden class per
 * handler), the same body-parsing rules as the live router (`GET`/`HEAD` and `rawRequest`
 * routes never consume the body; `bodyLimit`/`responseContentType` are honored), and the
 * shared `resultToResponse`/`errorToResponse` pipeline (thrown `APIError` produces the
 * same JSON error response as the live router — never Bun's HTML dev page). A `HEAD` request
 * gets the `GET` response, body included, as on the live router: the child's Bun server leaves the
 * body off and sends its Content-Length, which the parent passes on (VEC-143).
 */
export function createCheckpointRouteHandler(
  options: CheckpointRouteOptions,
  handler: (context: VectorContext) => unknown
): (request: Request, fallbackParams?: Record<string, string>) => Promise<Response> {
  const routeMatcher = options.path.includes(':') || options.path.includes('*') ? buildRouteRegex(options.path) : null;
  const development = readCheckpointDevelopmentMode();
  return async (request: Request, fallbackParams?: Record<string, string>): Promise<Response> => {
    try {
      if (!isCheckpointRequestAuthorized(request, readCheckpointSecret())) {
        return checkpointForbiddenResponse();
      }
      const context = await createCheckpointContext(request, options, fallbackParams, routeMatcher, development);
      const result = await handler(context);
      return resultToResponse(result, options);
    } catch (error) {
      return errorToResponse(error, {
        responseContentType: options.responseContentType,
        development,
      });
    }
  };
}

/**
 * Splits a checkpoint child's route table into Bun-native routes (`selectNativePaths`)
 * and a Vector JS fallback `fetch` handler (`buildRouteRegex` + `routeSpecificityScore`)
 * so trailing slashes, greedy params (`:path+`), dot-params (`:id.:ext`), wildcards
 * (`*`), and overlapping patterns match identically to the live Vector router.
 */
export function createCheckpointRouter(
  routeTable: CheckpointRouteTable,
  checkpointSecret: string | null
): CheckpointRouterBundle {
  const allPaths = Object.keys(routeTable);
  const selectedNative = selectNativePaths(allPaths);

  const routesByPath = new Map<
    string,
    {
      methods: Map<string, CheckpointRouteHandler>;
      regex: RegExp;
      isLiteral: boolean;
    }
  >();
  const literalRoutes = new Map<string, { [method: string]: CheckpointRouteHandler }>();
  for (const path of allPaths) {
    const methods = routeTable[path];
    if (!methods) {
      continue;
    }
    const isLiteral = !path.includes(':') && !path.includes('*');
    const methodMap = new Map<string, CheckpointRouteHandler>();
    for (const [m, handler] of Object.entries(methods)) {
      methodMap.set(m.toUpperCase(), handler);
    }
    routesByPath.set(path, {
      methods: methodMap,
      regex: buildRouteRegex(path),
      isLiteral,
    });
    if (isLiteral) {
      literalRoutes.set(path, methods);
    }
  }

  const matchers = [...routesByPath.entries()]
    .map(([path, entry]) => ({
      path,
      regex: entry.regex,
      methods: entry.methods,
      specificity: routeSpecificityScore(path),
    }))
    .sort((a, b) => {
      if (a.specificity !== b.specificity) {
        return b.specificity - a.specificity;
      }
      return a.path < b.path ? -1 : a.path > b.path ? 1 : 0;
    });

  const fetch = (request: Request): Response | Promise<Response> => {
    if (!isCheckpointRequestAuthorized(request, checkpointSecret)) {
      return checkpointForbiddenResponse();
    }

    let pathname: string;
    try {
      pathname = parseUrl(request.url).pathname;
    } catch {
      return Response.json({ error: true, message: 'Malformed request URL', statusCode: 400 }, { status: 400 });
    }

    const method = request.method.toUpperCase();
    const expectedRouteHeader = request.headers.get(CHECKPOINT_ROUTE_HEADER);
    if (expectedRouteHeader !== null) {
      const target = parseCheckpointRouteHeader(expectedRouteHeader);
      if (!target) {
        return checkpointNotFoundResponse();
      }
      const entry = routesByPath.get(target.path);
      if (!entry) {
        return checkpointNotFoundResponse();
      }
      const handler =
        entry.methods.get(target.method) ??
        (target.method === 'HEAD' && method === 'HEAD' ? entry.methods.get('GET') : undefined);
      if (!handler) {
        return checkpointNotFoundResponse();
      }
      if (entry.isLiteral && pathname === target.path) {
        return handler(request, {});
      }
      const match = pathname.match(entry.regex);
      if (!match) {
        return checkpointNotFoundResponse();
      }
      const params = match.groups ? decodeFallbackParams(match.groups) : {};
      return handler(request, params);
    }

    const exactMethodMap = literalRoutes.get(pathname);
    if (exactMethodMap) {
      const handler = exactMethodMap[method] ?? (method === 'HEAD' ? exactMethodMap.GET : undefined);
      if (handler) {
        return handler(request, {});
      }
    }

    for (const matcher of matchers) {
      const handler = matcher.methods.get(method) ?? (method === 'HEAD' ? matcher.methods.get('GET') : undefined);
      if (!handler) {
        continue;
      }
      const match = pathname.match(matcher.regex);
      if (!match) {
        continue;
      }
      const params = match.groups ? decodeFallbackParams(match.groups) : {};
      return handler(request, params);
    }

    return checkpointNotFoundResponse();
  };

  const nativeRoutes: CheckpointRouteTable = {};
  for (const path of selectedNative) {
    const methods = routeTable[path];
    if (methods) {
      // Bun calls native handlers as `(request, server)`; never let the server become `fallbackParams`.
      // VEC-93: when `x-vector-checkpoint-route` names a different route than this native entry
      // (e.g. live matched `GET /items/:id` while this native entry is `GET /items/legacy`), delegate
      // to `fetch` so exact-pattern gating enforces live-route dispatch without shadowing.
      nativeRoutes[path] = Object.fromEntries(
        Object.entries(methods).map(([m, h]) => {
          const routeKey = `${m.toUpperCase()} ${path}`;
          return [
            m,
            (req: Request) => {
              const expectedRoute = req.headers.get(CHECKPOINT_ROUTE_HEADER);
              if (expectedRoute !== null && expectedRoute !== routeKey) {
                return fetch(req);
              }
              return h(req);
            },
          ];
        })
      );
    }
  }

  return { nativeRoutes, fetch };
}

function registerCheckpointRouteDefinition(
  routeTable: CheckpointRouteTable,
  definition: CheckpointRouteDefinition
): void {
  const path = definition.options.path;
  const method = definition.options.method.toUpperCase();
  // Same rule as the live router, so the child fails to boot instead of serving without a limit.
  assertValidBodyLimit(method, path, definition.options.bodyLimit);
  if (!routeTable[path]) {
    routeTable[path] = {};
  }
  routeTable[path][method] = createCheckpointRouteHandler(definition.options, definition.handler);
}

/**
 * Registers every `RouteDefinition` and `RouteGroupDefinition` export of a route module
 * into the child route table. Invalid group members are ignored with a warning.
 * Default-export functions need path context the checkpoint runtime does not have, so they
 * stay skipped (same as before this restructure).
 */
export function registerCheckpointModule(routeTable: CheckpointRouteTable, module: Record<string, unknown>): void {
  for (const [name, value] of Object.entries(module)) {
    if (isRouteGroup(value)) {
      for (let i = 0; i < value.routes.length; i += 1) {
        const member = value.routes[i];
        if (!isRouteDefinition(member)) {
          logger.warn(`[vector] Ignoring invalid route group member at index ${i} in checkpoint export "${name}"`);
          continue;
        }
        registerCheckpointRouteDefinition(routeTable, member);
      }
      continue;
    }
    if (!isRouteDefinition(value)) {
      continue;
    }
    registerCheckpointRouteDefinition(routeTable, value);
  }
}

/**
 * Collects the declared `{ method, path }` of every route and route-group export, used at
 * publish time to record accurate `manifest.routes` (instead of filename-derived `{ method: '*' }`).
 */
export function collectDeclaredRoutes(module: Record<string, unknown>): Array<{ method: string; path: string }> {
  const routes: Array<{ method: string; path: string }> = [];
  for (const value of Object.values(module)) {
    if (isRouteGroup(value)) {
      for (const member of value.routes) {
        if (isRouteDefinition(member)) {
          routes.push({ method: member.options.method, path: member.options.path });
        }
      }
      continue;
    }
    if (isRouteDefinition(value)) {
      routes.push({ method: value.options.method, path: value.options.path });
    }
  }
  return routes;
}

function extractRouteParams(
  request: Request,
  fallbackParams?: Record<string, string>,
  routeMatcher: RegExp | null = null
): Record<string, string> {
  // Prefer explicit JS-matched params over Bun's `request.params` so a native route that
  // delegated to `fetch` under `x-vector-checkpoint-route` never leaks its own params (VEC-93).
  if (fallbackParams !== undefined) {
    return fallbackParams;
  }
  const nativeParams = (request as Request & { params?: Record<string, string> }).params;
  if (nativeParams && typeof nativeParams === 'object' && !Array.isArray(nativeParams)) {
    for (const _ in nativeParams) {
      return nativeParams;
    }
  }
  if (routeMatcher) {
    try {
      return resolveFallbackParams(parseUrl(request.url).pathname, routeMatcher) ?? {};
    } catch {
      return {};
    }
  }
  return {};
}

function parseRequestQuery(request: Request): Record<string, string | string[]> {
  const url = request.url;
  const queryStart = url.indexOf('?');
  if (queryStart === -1 || queryStart === url.length - 1) {
    return {};
  }
  const hashIndex = url.indexOf('#');
  if (hashIndex !== -1 && hashIndex < queryStart) {
    return {};
  }
  const search = hashIndex === -1 ? url.slice(queryStart + 1) : url.slice(queryStart + 1, hashIndex);
  return search.length > 0 ? parseQuery(search) : {};
}

function parseHeaderContext(request: Request): CheckpointForwardedContext {
  const encoded = request.headers.get(CHECKPOINT_CONTEXT_HEADER);
  if (!encoded) {
    return {};
  }

  try {
    const parsed = JSON.parse(Buffer.from(encoded, 'base64url').toString('utf-8'));
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return {};
    }
    return pickForwardedContextKeys(parsed as Record<string, unknown>);
  } catch {
    return {};
  }
}

function parseFrameLength(request: Request, responseContentType?: string): number | null {
  const raw = request.headers.get(CHECKPOINT_CONTEXT_FRAME_HEADER);
  if (raw === null) {
    return null;
  }
  if (!STRICT_NON_NEGATIVE_INT.test(raw)) {
    throw APIError.badRequest('Invalid checkpoint context frame length', responseContentType);
  }
  const length = Number(raw);
  if (!Number.isSafeInteger(length) || length > MAX_CONTEXT_FRAME_BYTES) {
    throw APIError.payloadTooLarge('Checkpoint context frame too large', responseContentType);
  }
  return length;
}

function pickForwardedContextKeys(source: Record<string, unknown>): CheckpointForwardedContext {
  const context: CheckpointForwardedContext = {};
  if (Object.prototype.hasOwnProperty.call(source, 'metadata')) {
    context.metadata = source.metadata as Record<string, unknown> | undefined;
  }
  if (Object.prototype.hasOwnProperty.call(source, 'authUser')) {
    context.authUser = source.authUser;
  }
  if (Object.prototype.hasOwnProperty.call(source, 'validatedInput')) {
    context.validatedInput = source.validatedInput;
  }
  return context;
}

const STRICT_NON_NEGATIVE_INT = /^\d+$/;

function parseStrictContentLength(raw: string | null): number | null {
  if (raw === null || !STRICT_NON_NEGATIVE_INT.test(raw)) {
    return null;
  }
  const parsed = Number(raw);
  return Number.isSafeInteger(parsed) ? parsed : null;
}

/**
 * Splits the forwarded body into `[frame JSON][original body]`, returning the parsed
 * context and a `Request` whose stream yields only the original bytes (so `parseBody`
 * sees the untouched payload, including `multipart/form-data`).
 */
async function splitContextFrame(
  request: Request,
  frameLength: number
): Promise<{ context: CheckpointForwardedContext; request: Request }> {
  if (!request.body) {
    return { context: {}, request: stripControlHeaders(request) };
  }

  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let collected = 0;
  while (collected < frameLength) {
    const { done, value } = await reader.read();
    if (done) {
      break;
    }
    if (value) {
      chunks.push(value);
      collected += value.byteLength;
    }
  }

  const frameBytes = new Uint8Array(Math.min(collected, frameLength));
  const leftoverParts: Uint8Array[] = [];
  let remainingFrame = frameLength;
  let offset = 0;
  for (const chunk of chunks) {
    if (remainingFrame > 0) {
      const take = Math.min(remainingFrame, chunk.byteLength);
      frameBytes.set(chunk.subarray(0, take), offset);
      offset += take;
      remainingFrame -= take;
      if (remainingFrame > 0) {
        // Chunk fully consumed into the frame; no leftover bytes from it yet.
        continue;
      }
      if (take < chunk.byteLength) {
        leftoverParts.push(chunk.subarray(take));
      }
      continue;
    }
    leftoverParts.push(chunk);
  }

  let context: CheckpointForwardedContext = {};
  try {
    const parsed = JSON.parse(UTF8_DECODER.decode(frameBytes));
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      context = pickForwardedContextKeys(parsed as Record<string, unknown>);
    }
  } catch {
    context = {};
  }

  const headers = new Headers(request.headers);
  headers.delete(CHECKPOINT_CONTEXT_FRAME_HEADER);
  headers.delete(CHECKPOINT_CONTEXT_HEADER);
  headers.delete(CHECKPOINT_AUTH_HEADER);
  headers.delete(CHECKPOINT_ROUTE_HEADER);
  const declaredLength = parseStrictContentLength(headers.get('content-length'));
  if (declaredLength !== null && declaredLength >= frameLength) {
    headers.set('content-length', String(declaredLength - frameLength));
  } else {
    headers.delete('content-length');
  }

  const originalInit: RequestInit & { duplex: 'half' } = {
    method: request.method,
    headers,
    body: buildLeftoverStream(reader, leftoverParts),
    // Preserve client-disconnect propagation: `ctx.request.signal` aborts like the live
    // router's `req.signal` (a fresh `new Request` would otherwise carry a dead signal).
    signal: request.signal,
    duplex: 'half',
  };
  const originalRequest = new Request(request.url, originalInit as RequestInit);

  return { context, request: originalRequest };
}

interface FrameStreamReader {
  read(): Promise<{ done?: boolean; value?: Uint8Array | undefined }>;
  cancel(reason?: unknown): Promise<void>;
}

function stripControlHeaders(request: Request): Request {
  if (
    !request.headers.has(CHECKPOINT_AUTH_HEADER) &&
    !request.headers.has(CHECKPOINT_CONTEXT_HEADER) &&
    !request.headers.has(CHECKPOINT_CONTEXT_FRAME_HEADER) &&
    !request.headers.has(CHECKPOINT_ROUTE_HEADER)
  ) {
    return request;
  }
  const headers = new Headers(request.headers);
  headers.delete(CHECKPOINT_AUTH_HEADER);
  headers.delete(CHECKPOINT_CONTEXT_HEADER);
  headers.delete(CHECKPOINT_CONTEXT_FRAME_HEADER);
  headers.delete(CHECKPOINT_ROUTE_HEADER);
  const init: RequestInit & { duplex?: 'half' } = {
    method: request.method,
    headers,
    signal: request.signal,
  };
  if (request.body !== null && request.method !== 'GET' && request.method !== 'HEAD') {
    init.body = request.body;
    init.duplex = 'half';
  }
  return new Request(request.url, init as RequestInit);
}

function buildLeftoverStream(reader: FrameStreamReader, parts: Uint8Array[]): ReadableStream<Uint8Array> {
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      if (parts.length > 0) {
        controller.enqueue(parts.shift());
        return;
      }
      const { done, value } = await reader.read();
      if (done) {
        controller.close();
      } else if (value) {
        controller.enqueue(value);
      }
    },
    cancel(reason) {
      return reader.cancel(reason);
    },
  });
}

async function createCheckpointContext(
  request: Request,
  options: CheckpointRouteOptions,
  fallbackParams?: Record<string, string>,
  routeMatcher: RegExp | null = null,
  development?: boolean
): Promise<VectorRequestContext> {
  const frameLength = parseFrameLength(request, options.responseContentType);

  let forwardedContext: CheckpointForwardedContext;
  let bodyRequest = request;
  if (frameLength !== null) {
    const split = await splitContextFrame(request, frameLength);
    forwardedContext = split.context;
    bodyRequest = split.request;
  } else {
    forwardedContext = parseHeaderContext(request);
    bodyRequest = stripControlHeaders(request);
  }

  if (request.method !== 'GET' && request.method !== 'HEAD' && hasBodyLimit(options.bodyLimit)) {
    assertContentLengthWithinLimit(bodyRequest, options.bodyLimit, options.responseContentType);
    if (options.rawRequest && bodyRequest.body !== null && !bodyRequest.bodyUsed) {
      bodyRequest = createBoundedRequest(bodyRequest, options.bodyLimit, options.responseContentType);
    }
  }

  // Fixed layout (VEC-64): the shared `VectorRequestContext` constructor initializes every
  // always-present VectorContext field in one order, so all requests through this handler
  // share one hidden class. `bodyRequest` carries the original bytes after the frame (the
  // raw request's stream is already locked here) and never exposes the internal frame
  // header to handlers.
  const context = new VectorRequestContext(bodyRequest as unknown as VectorRequest, {
    params: extractRouteParams(request, fallbackParams, routeMatcher),
    query: parseRequestQuery(request),
    cookies: parseCookies(request.headers.get('cookie')),
    metadata: (forwardedContext.metadata ?? options.metadata ?? {}) as Record<string, unknown>,
    development,
  });
  context.authUser = forwardedContext.authUser as typeof context.authUser;
  context.validatedInput = forwardedContext.validatedInput;

  // Same gating as the live router: rawRequest and GET/HEAD requests never parse a body.
  if (!options.rawRequest && request.method !== 'GET' && request.method !== 'HEAD') {
    context.setContent(
      await parseBody(bodyRequest, {
        mode: 'content',
        bodyLimit: options.bodyLimit,
        responseContentType: options.responseContentType,
      })
    );
    if (hasBodyLimit(options.bodyLimit) && bodyRequest.body !== null && !bodyRequest.bodyUsed) {
      context.request = createBoundedRequest(
        bodyRequest,
        options.bodyLimit,
        options.responseContentType
      ) as unknown as VectorRequest;
    }
  }

  return context;
}
