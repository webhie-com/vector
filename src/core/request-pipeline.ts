import type { AuthManager } from '../auth/protected';
import {
  type CachedResponseEnvelope,
  envelopeToResponse,
  hasShareableHeaders,
  isCacheableResponse,
  isCachedResponseEnvelope,
  isInternalResponseEnvelope,
  NULL_BODY_STATUSES,
  responseToEnvelope,
  UncacheableResult,
} from '../cache/envelope';
import type { CacheManager } from '../cache/manager';
import { isVectorError, mapErrorToResponse } from '../errors';
import { APIError, createResponse } from '../http';
import type { MiddlewareManager } from '../middleware/manager';
import {
  type AuthRouteInfo,
  type CheckpointGatewayLike,
  type DefaultVectorTypes,
  type RouteHandler,
  type RouteOptions,
  type VectorRequest,
  type VectorTypes,
} from '../types';
import { logger } from '../utils/logger';
import { buildRouteRegex } from '../utils/path';
import { assertContentLengthWithinLimit, createBoundedRequest, hasBodyLimit } from '../utils/request-input';
import { formatThrownMessage, isResponse } from '../utils/thrown-value';
import { parseUrl } from '../utils/url-parse';
import { buildCheckpointContextPayload, getRequestedCheckpointVersion } from './checkpoint-bridge';
import {
  type RequestIPSource,
  type VectorContextCacheRuntime,
  VectorRequestContext,
  type VectorRequestContextOptions,
} from './context';
import { applyCors, type CorsRuntimeState } from './cors-runtime';
import { validateInputSchema } from './input-validation';
import {
  decodeFallbackParams,
  getRequestCookies,
  getRequestParams,
  getRequestQuery,
  isLikelyStreamingBodyRequest,
  parseRequestBodyForContext,
  type RequestInputs,
  type RequestRoutingInfo,
  readRequestObjectField,
  resolveFallbackParams,
} from './request-input';
import { buildRouteCacheKey, type RouteCacheDeps } from './route-cache';
import { errorToResponse, resultToResponse } from './route-response';

export interface RequestHandlerDeps<TTypes extends VectorTypes = DefaultVectorTypes> {
  middlewareManager: MiddlewareManager<TTypes>;
  authManager: AuthManager<TTypes>;
  cacheManager: CacheManager<TTypes>;
  /** Live CORS state accessor: CORS wiring may change after route registration. */
  getCorsState: () => CorsRuntimeState;
  /** Live gateway accessor: `setCheckpointGateway()` may run after route registration. */
  getCheckpointGateway: () => CheckpointGatewayLike | null;
  /** `development ?? NODE_ENV === 'development'` at request time. */
  isDevelopmentMode: () => boolean;
  /** Raw `development` config value (`undefined` = resolve from environment) for error mapping. */
  getDevelopmentMode: () => boolean | undefined;
  routeCacheDeps: RouteCacheDeps<TTypes>;
  /** Shared immutable runtime backing `ctx.cache(key, factory, ttl)` (zero allocation per request). */
  contextCacheRuntime: VectorContextCacheRuntime;
}

/**
 * Constructs the fixed-layout `VectorRequestContext` (VEC-64): every framework field is
 * initialized once in constructor order for GET, POST, auth and validated routes alike.
 */
export function createContext<TTypes extends VectorTypes = DefaultVectorTypes>(
  request: VectorRequest<TTypes>,
  options?: VectorRequestContextOptions<TTypes>
): VectorRequestContext<TTypes> {
  return new VectorRequestContext<TTypes>(request, options);
}

const BODY_ALREADY_USED_MESSAGE =
  'Response body already used. A Response body can only be sent once; create a new Response for each request.';

function logRouteHandlerError(error: unknown): void {
  try {
    logger.error('Route handler error:', error);
  } catch {
    logger.error('Route handler error:', formatThrownMessage(error));
  }
}

function createBodyUsedErrorResponse(development: boolean | undefined, responseContentType?: string): Response {
  const error = new TypeError(BODY_ALREADY_USED_MESSAGE);
  logger.error('Route handler error:', error);
  return mapErrorToResponse(error, { development, contentType: responseContentType });
}

function ensureUsableResponse(
  response: Response,
  development: boolean | undefined,
  responseContentType?: string
): Response {
  let bodyUsed: boolean;
  try {
    bodyUsed = response.bodyUsed;
  } catch (error) {
    logRouteHandlerError(error);
    return mapErrorToResponse(error, { development, contentType: responseContentType });
  }
  return bodyUsed ? createBodyUsedErrorResponse(development, responseContentType) : response;
}

function applyCorsSafe(response: Response, request: Request, corsState: CorsRuntimeState): Response {
  try {
    return applyCors(response, request, corsState);
  } catch (error) {
    logger.error('CORS error:', error);
    return new Response('Internal Server Error', { status: 500 });
  }
}

async function finalizeUnmatchedWithMiddleware<TTypes extends VectorTypes = DefaultVectorTypes>(
  middlewareManager: MiddlewareManager<TTypes>,
  response: Response,
  request: Request,
  context: VectorRequestContext<TTypes>,
  corsState: CorsRuntimeState,
  development?: boolean
): Promise<Response> {
  const finalized = await middlewareManager.executeFinally(response, context);
  const usable = ensureUsableResponse(finalized, development);
  return applyCorsSafe(usable, request, corsState);
}

/**
 * Runs the global `finally` middleware for a response with no matched route (404; VEC-15 will
 * reuse for 405), then applies CORS. Context is minimal (only `ctx.clientIp` is wired): no
 * params/query/cookies parsing, no `authUser`, no route `metadata`. Like `finalizeResponse`, it
 * leaves a `HEAD` response's body to Bun's server.
 */
export function finalizeUnmatched<TTypes extends VectorTypes = DefaultVectorTypes>(
  middlewareManager: MiddlewareManager<TTypes>,
  response: Response,
  request: Request,
  corsState: CorsRuntimeState,
  server?: RequestIPSource,
  development?: boolean
): Response | Promise<Response> {
  if (!middlewareManager.hasFinally()) {
    return applyCorsSafe(response, request, corsState);
  }
  const context = createContext<TTypes>(request as unknown as VectorRequest<TTypes>, { server });
  return finalizeUnmatchedWithMiddleware(middlewareManager, response, request, context, corsState, development);
}

async function finalizeWithMiddleware<TTypes extends VectorTypes = DefaultVectorTypes>(
  deps: RequestHandlerDeps<TTypes>,
  response: Response,
  request: Request,
  context: VectorRequestContext<TTypes>,
  responseContentType?: string
): Promise<Response> {
  const finalized = await deps.middlewareManager.executeFinally(response, context);
  const usable = ensureUsableResponse(finalized, deps.getDevelopmentMode(), responseContentType);
  return applyCorsSafe(usable, request, deps.getCorsState());
}

/**
 * Runs `finally` middleware (when registered) then applies CORS for a matched route's response.
 * VEC-16/VEC-65: hoisted out of `wrapHandler` and stays synchronous when no `finally` middleware
 * is registered so the fast path avoids an extra Promise hop.
 *
 * A `Response` whose body has already been used (e.g. the same object returned or thrown across
 * two requests) is replaced here with a fresh 500 error response so Vector logs the error,
 * applies per-request CORS, and lets Bun answer `HEAD` with the matching `GET` status and headers
 * instead of falling through to Bun's request-less `error` handler or an empty 200 on `HEAD`
 * (VEC-150).
 *
 * A `HEAD` response keeps the body the `GET` route made (RFC 9110 §9.3.2): Bun's server leaves it
 * off the wire, sends the Content-Length of a known-length body, sends none for a stream and
 * cancels the stream. Replacing the body with `null` here made Bun send `content-length: 0` (VEC-130).
 */
function finalizeResponse<TTypes extends VectorTypes = DefaultVectorTypes>(
  deps: RequestHandlerDeps<TTypes>,
  response: Response,
  context: VectorRequestContext<TTypes>,
  responseContentType?: string
): Response | Promise<Response> {
  const usable = ensureUsableResponse(response, deps.getDevelopmentMode(), responseContentType);
  const request = context.request as unknown as Request;
  if (!deps.middlewareManager.hasFinally()) {
    return applyCorsSafe(usable, request, deps.getCorsState());
  }
  return finalizeWithMiddleware(deps, usable, request, context, responseContentType);
}

function finalizeError<TTypes extends VectorTypes = DefaultVectorTypes>(
  deps: RequestHandlerDeps<TTypes>,
  error: unknown,
  options: RouteOptions<TTypes>,
  context: VectorRequestContext<TTypes>
): Response | Promise<Response> {
  if (isResponse(error)) {
    return finalizeResponse(deps, error, context, options.responseContentType);
  }

  logRouteHandlerError(error);
  return finalizeResponse(
    deps,
    errorToResponse(error, {
      development: deps.getDevelopmentMode(),
      responseContentType: options.responseContentType,
    }),
    context,
    options.responseContentType
  );
}

function isThenable(value: unknown): value is PromiseLike<unknown> {
  if (value instanceof Promise) {
    return true;
  }
  return (
    value !== null &&
    (typeof value === 'object' || typeof value === 'function') &&
    typeof (value as { then?: unknown }).then === 'function'
  );
}

function convertRouteResult<TTypes extends VectorTypes = DefaultVectorTypes>(
  value: unknown,
  options: RouteOptions<TTypes>,
  isSimpleJsonResponse: boolean
): Response {
  if (isSimpleJsonResponse) {
    return value instanceof Response ? value : createResponse(200, value);
  }
  return resultToResponse(value, options);
}

function resolveParamRouteParams(
  request: Request,
  routeMatcher: RegExp,
  routing?: RequestRoutingInfo
): Record<string, string> {
  // Bun's native router sets request.params; only requests routed in JS need the regex.
  const nativeParams = readRequestObjectField(request, 'params');
  // Bun 1.5 leaves malformed `%` escapes raw in native params instead of decoding to U+FFFD;
  // re-decode via routeMatcher + decodeParam whenever any native param contains '%'.
  if (nativeParams && hasCleanNativeParams(nativeParams)) {
    return nativeParams as Record<string, string>;
  }
  if (routing?.groups) {
    // VEC-16: `handle()` already ran the matcher regex — decode its groups instead of re-matching.
    return decodeFallbackParams(routing.groups);
  }
  // Direct call without routing info: keep the per-route regex as the fallback.
  let pathname = routing?.pathname ?? '';
  if (routing?.pathname === undefined) {
    try {
      pathname = parseUrl(request.url).pathname;
    } catch {
      // Ignore malformed URLs here; router.handle() already guards route matching.
    }
  }
  return resolveFallbackParams(pathname, routeMatcher) ?? {};
}

async function resolveFastAsyncResult<TTypes extends VectorTypes = DefaultVectorTypes>(
  resultPromise: PromiseLike<unknown>,
  context: VectorRequestContext<TTypes>,
  options: RouteOptions<TTypes>,
  deps: RequestHandlerDeps<TTypes>,
  isSimpleJsonResponse: boolean
): Promise<Response> {
  try {
    const result = await resultPromise;
    return await finalizeResponse(
      deps,
      convertRouteResult(result, options, isSimpleJsonResponse),
      context,
      options.responseContentType
    );
  } catch (error) {
    return await finalizeError(deps, error, options, context);
  }
}

/**
 * Runs the checkpoint gateway (when active) and falls through to the route handler.
 * VEC-65: hoisted out of `createRequestHandler` so non-cached routes allocate zero per-request closures.
 */
async function invokeRouteHandler<TTypes extends VectorTypes = DefaultVectorTypes>(
  deps: RequestHandlerDeps<TTypes>,
  handler: RouteHandler<TTypes>,
  context: VectorRequestContext<TTypes>,
  requestForRoute: Request,
  matchedRoute: string
): Promise<unknown> {
  const checkpointGateway = deps.getCheckpointGateway();
  if (checkpointGateway) {
    const checkpointResponse = await checkpointGateway.handle(
      requestForRoute,
      buildCheckpointContextPayload(context),
      matchedRoute
    );
    if (checkpointResponse) {
      return checkpointResponse;
    }
  }

  return await handler(context);
}

/** Most bytes of a thrown `Response` body that are buffered to copy it for coalesced waiters. */
const MAX_COPIED_THROWN_BODY_BYTES = 64 * 1024;

/**
 * What the cache factory rethrows for a `Response` the handler threw: every coalesced waiter shares
 * the rejection, so it gets an envelope to rebuild its own copy from (VEC-137). A response whose
 * headers forbid sharing (`Set-Cookie`, `private`, `no-store`, `Vary`) is never copied to another
 * request, and a body over 64 KiB is not buffered whole: the request that ran the handler gets the
 * response as thrown, and each waiter runs the handler again, as for uncacheable returned responses
 * (CACHE-016). A body that stalls under 64 KiB holds every waiter, as a stalled cached 2xx body does.
 */
async function shareThrownResponse(
  thrown: Response,
  owner: symbol
): Promise<CachedResponseEnvelope | UncacheableResult> {
  if (!hasShareableHeaders(thrown)) {
    return new UncacheableResult(thrown, owner);
  }
  // Measure a copy (a tee for streams), so the original keeps its whole body. Bun lets a stream
  // body yield strings as well as bytes.
  const reader = thrown.clone().body?.getReader();
  let size = 0;
  while (reader) {
    const { done, value } = await reader.read();
    if (done) {
      break;
    }
    size += typeof value === 'string' ? Buffer.byteLength(value) : value.byteLength;
    if (size > MAX_COPIED_THROWN_BODY_BYTES) {
      // Not awaited: cancelling one branch of a tee settles only once the other branch ends.
      reader.cancel().catch(() => {});
      return new UncacheableResult(thrown, owner);
    }
  }
  return await responseToEnvelope(thrown);
}

async function executeCachedRoute<TTypes extends VectorTypes = DefaultVectorTypes>(
  deps: RequestHandlerDeps<TTypes>,
  options: RouteOptions<TTypes>,
  handler: RouteHandler<TTypes>,
  context: VectorRequestContext<TTypes>,
  requestForRoute: Request,
  routing: RequestRoutingInfo | undefined,
  cacheTtl: number,
  isSimpleJsonResponse: boolean,
  matchedRoute: string
): Promise<Response> {
  const cacheKey = buildRouteCacheKey(options, context, requestForRoute, deps.routeCacheDeps, routing);
  if (cacheKey === null) {
    return convertRouteResult(
      await invokeRouteHandler(deps, handler, context, requestForRoute, matchedRoute),
      options,
      isSimpleJsonResponse
    );
  }

  // The factory stores a serializable envelope (never a Response or raw value);
  // hits rebuild a NEW Response, and non-cacheable results signal via UncacheableResult
  // with a per-invocation token so coalesced waiters never receive another caller's response.
  // A thrown Response is rethrown as an envelope, so each waiter rebuilds its own copy (VEC-137).
  const invocationToken = Symbol('uncacheable');
  let cachedEnvelope: CachedResponseEnvelope | undefined;
  let uncacheableResponse: Response | undefined;
  try {
    const cached = await deps.cacheManager.get<CachedResponseEnvelope>(
      cacheKey,
      async () => {
        let result: unknown;
        let fromCheckpoint = false;
        try {
          const checkpointGateway = deps.getCheckpointGateway();
          const checkpointResponse = checkpointGateway
            ? await checkpointGateway.handle(requestForRoute, buildCheckpointContextPayload(context), matchedRoute)
            : null;
          fromCheckpoint = checkpointResponse !== null;
          result = fromCheckpoint ? checkpointResponse : await handler(context);
        } catch (error) {
          throw isResponse(error) ? await shareThrownResponse(error, invocationToken) : error;
        }
        const routeResponse = convertRouteResult(result, options, isSimpleJsonResponse);
        // Never store a HEAD miss that lacks a GET body (checkpoint HEAD crossed HTTP without its
        // body, or a HEAD-aware handler returned an empty 200 body such as `null`, `""`, or empty
        // bytes) under the shared GET cache key, or later GETs receive an empty body.
        const isEmptyHeadMiss =
          requestForRoute.method === 'HEAD' &&
          (fromCheckpoint || (routeResponse.body === null && !NULL_BODY_STATUSES.has(routeResponse.status)));
        if (isEmptyHeadMiss || !isCacheableResponse(routeResponse)) {
          throw new UncacheableResult(routeResponse, invocationToken);
        }
        const envelope = await responseToEnvelope(routeResponse);
        if (
          requestForRoute.method === 'HEAD' &&
          envelope.body.length === 0 &&
          !NULL_BODY_STATUSES.has(envelope.status)
        ) {
          throw new UncacheableResult(envelope, invocationToken);
        }
        return envelope;
      },
      cacheTtl
    );
    if (isCachedResponseEnvelope(cached)) {
      cachedEnvelope = cached;
    }
  } catch (error) {
    if (isInternalResponseEnvelope(error)) {
      return envelopeToResponse(error);
    }
    if (!(error instanceof UncacheableResult)) {
      throw error;
    }
    if (error.owner === invocationToken) {
      uncacheableResponse = error.response ?? (error.envelope ? envelopeToResponse(error.envelope) : undefined);
    }
  }

  if (uncacheableResponse) {
    return uncacheableResponse;
  }
  if (cachedEnvelope) {
    try {
      return envelopeToResponse(cachedEnvelope);
    } catch {
      return convertRouteResult(
        await invokeRouteHandler(deps, handler, context, requestForRoute, matchedRoute),
        options,
        isSimpleJsonResponse
      );
    }
  }
  return convertRouteResult(
    await invokeRouteHandler(deps, handler, context, requestForRoute, matchedRoute),
    options,
    isSimpleJsonResponse
  );
}

/**
 * The `wrapHandler` pipeline: expose, before, auth, body/validation (delegated), cache
 * (delegated), checkpoint gateway call, handler, response build, finalize (finally + CORS)
 * and error mapping. Stages run in exactly this order.
 * VEC-16: accepts the internal per-request routing info (`{ pathname, search, groups }`) as an
 * optional second argument (never a `WeakMap`) so URL parsing and the route regex run once;
 * handlers stored in Bun's native table still receive `(request)` alone.
 * VEC-65: resolves static route flags once at registration time and specializes simple routes
 * onto a dedicated fast path with zero per-request closures or empty-middleware awaits.
 */
export function createRequestHandler<TTypes extends VectorTypes = DefaultVectorTypes>(
  options: RouteOptions<TTypes>,
  handler: RouteHandler<TTypes>,
  deps: RequestHandlerDeps<TTypes>
): (request: Request, routing?: RequestRoutingInfo, server?: RequestIPSource) => Response | Promise<Response> {
  const routePath = options.path;
  const routeMethod = options.method.toUpperCase();
  const matchedRoute = `${routeMethod} ${routePath}`;
  const isExposed = options.expose !== false;
  const needsAuth = Boolean(options.auth);
  // What the auth handler is told about this route (VEC-104), built once per registration.
  const authRoute: AuthRouteInfo = Object.freeze({
    kind: typeof options.auth === 'string' ? options.auth : undefined,
    method: routeMethod,
    path: routePath,
  });
  const hasSchemaValidation = Boolean(options.schema?.input) && options.validate !== false;
  const canHaveBody = routeMethod !== 'GET' && routeMethod !== 'HEAD';
  const isRawRequest = options.rawRequest === true;
  const routeBodyLimit = hasBodyLimit(options.bodyLimit) ? options.bodyLimit : undefined;
  const routeHasBodyLimit = routeBodyLimit !== undefined;
  const cacheOptions = options.cache;
  const rawCacheTtl = typeof cacheOptions === 'number' ? cacheOptions : cacheOptions?.ttl;
  const validCacheTtl =
    cacheOptions && typeof rawCacheTtl === 'number' && Number.isFinite(rawCacheTtl) && rawCacheTtl > 0
      ? rawCacheTtl
      : null;
  const hasCache = validCacheTtl !== null;
  const isRawResponse = options.rawResponse === true;
  // `*` wildcards capture into `ctx.params.wildcard`, `wildcard2`, ... like `:name` params.
  const hasParams = routePath.includes(':') || routePath.includes('*');
  const routeMatcher = hasParams ? buildRouteRegex(routePath) : null;
  const hasExplicitResponseContentType =
    typeof options.responseContentType === 'string' && options.responseContentType.trim().length > 0;
  const isSimpleJsonResponse = !isRawResponse && !hasExplicitResponseContentType;
  const bodyParseOptions = {
    bodyLimit: options.bodyLimit,
    responseContentType: options.responseContentType,
  };
  const { middlewareManager } = deps;

  const runFullPipeline = async (
    request: Request,
    routing?: RequestRoutingInfo,
    server?: RequestIPSource
  ): Promise<Response> => {
    const vectorRequest = request as unknown as VectorRequest<TTypes>;
    const params = routeMatcher ? resolveParamRouteParams(request, routeMatcher, routing) : getRequestParams(request);
    const query = getRequestQuery(request);
    const cookies = getRequestCookies(request);
    const requestInputs: RequestInputs | null = hasSchemaValidation ? { params, query, cookies } : null;
    const context = createContext<TTypes>(vectorRequest, {
      metadata: options.metadata,
      params,
      query,
      cookies,
      cacheRuntime: deps.contextCacheRuntime,
      server,
      development: deps.getDevelopmentMode(),
    });

    try {
      if (!isExposed) {
        // VEC-14: short-circuit responses run `finally` too; `context.authUser` stays unset.
        return await finalizeResponse(
          deps,
          APIError.forbidden('Forbidden', options.responseContentType),
          context,
          options.responseContentType
        );
      }

      if (middlewareManager.hasBefore()) {
        const beforeResponse = await middlewareManager.executeBefore(context);
        if (beforeResponse instanceof Response) {
          // VEC-14: before short-circuits run `finally` too; `context.authUser` stays unset.
          return await finalizeResponse(deps, beforeResponse, context, options.responseContentType);
        }
      }

      if (needsAuth) {
        try {
          await deps.authManager.authenticate(context, authRoute);
        } catch (error) {
          // VEC-14: auth failures run `finally` too; `context.authUser` stays unset.
          if (error instanceof Response) {
            return await finalizeResponse(deps, error, context, options.responseContentType);
          }
          if (isVectorError(error)) {
            return await finalizeResponse(
              deps,
              errorToResponse(error, {
                development: deps.getDevelopmentMode(),
                responseContentType: options.responseContentType,
              }),
              context,
              options.responseContentType
            );
          }
          return await finalizeResponse(
            deps,
            APIError.unauthorized(
              deps.isDevelopmentMode()
                ? error instanceof Error
                  ? error.message
                  : 'Authentication failed'
                : 'Unauthorized',
              options.responseContentType
            ),
            context,
            options.responseContentType
          );
        }
      }

      const req = context.request;
      let requestForRoute = req as unknown as Request;

      if (canHaveBody || hasSchemaValidation) {
        const requestCanHaveBody = canHaveBody && req.method !== 'GET' && req.method !== 'HEAD';
        // Library-wide behavior: applies to any streaming request with input schema validation enabled,
        // regardless of whether checkpoint routing is in play.
        const shouldDeferStreamingValidation =
          requestCanHaveBody && hasSchemaValidation && isLikelyStreamingBodyRequest(requestForRoute);

        if (requestCanHaveBody && routeBodyLimit !== undefined) {
          assertContentLengthWithinLimit(requestForRoute, routeBodyLimit, options.responseContentType);
          if (isRawRequest && requestForRoute.body !== null && !requestForRoute.bodyUsed) {
            requestForRoute = createBoundedRequest(requestForRoute, routeBodyLimit, options.responseContentType);
            context.request = requestForRoute as unknown as VectorRequest<TTypes>;
          }
        }

        // Body parsing and input validation run before the cache lookup so validation failures are
        // never cached and `ctx.content` is available while building function-based cache keys.
        if (requestCanHaveBody && !isRawRequest && !shouldDeferStreamingValidation) {
          const checkpointRequested =
            getRequestedCheckpointVersion(deps.getCheckpointGateway(), requestForRoute) !== null;
          await parseRequestBodyForContext(context, requestForRoute, checkpointRequested, bodyParseOptions);
        }

        if (hasSchemaValidation && requestInputs !== null) {
          if (shouldDeferStreamingValidation) {
            const validationWithoutBody = await validateInputSchema(
              context,
              options,
              requestInputs,
              deps.isDevelopmentMode(),
              {
                includeBody: false,
                allowBodyDeferral: true,
              }
            );
            if (validationWithoutBody.response) {
              return await finalizeResponse(deps, validationWithoutBody.response, context, options.responseContentType);
            }

            if (validationWithoutBody.requiresBody) {
              if (requestCanHaveBody && !isRawRequest) {
                const checkpointRequested =
                  getRequestedCheckpointVersion(deps.getCheckpointGateway(), requestForRoute) !== null;
                await parseRequestBodyForContext(context, requestForRoute, checkpointRequested, bodyParseOptions);
              }

              const fullValidation = await validateInputSchema(
                context,
                options,
                requestInputs,
                deps.isDevelopmentMode()
              );
              if (fullValidation.response) {
                return await finalizeResponse(deps, fullValidation.response, context, options.responseContentType);
              }
            }
          } else {
            const inputValidation = await validateInputSchema(
              context,
              options,
              requestInputs,
              deps.isDevelopmentMode()
            );
            if (inputValidation.response) {
              return await finalizeResponse(deps, inputValidation.response, context, options.responseContentType);
            }
          }
        }

        if (
          requestCanHaveBody &&
          !isRawRequest &&
          routeBodyLimit !== undefined &&
          requestForRoute.body !== null &&
          !requestForRoute.bodyUsed
        ) {
          requestForRoute = createBoundedRequest(requestForRoute, routeBodyLimit, options.responseContentType);
          context.request = requestForRoute as unknown as VectorRequest<TTypes>;
        }
      }

      // Only the checkpoint gateway call and the handler stay behind the cache boundary.
      const response =
        validCacheTtl !== null
          ? await executeCachedRoute(
              deps,
              options,
              handler,
              context,
              requestForRoute,
              routing,
              validCacheTtl,
              isSimpleJsonResponse,
              matchedRoute
            )
          : convertRouteResult(
              await invokeRouteHandler(deps, handler, context, requestForRoute, matchedRoute),
              options,
              isSimpleJsonResponse
            );

      return await finalizeResponse(deps, response, context, options.responseContentType);
    } catch (error) {
      return await finalizeError(deps, error, options, context);
    }
  };

  const isFastPathEligible =
    isExposed &&
    !needsAuth &&
    !hasSchemaValidation &&
    (!canHaveBody || (isRawRequest && !routeHasBodyLimit)) &&
    !hasCache;

  if (!isFastPathEligible) {
    return runFullPipeline;
  }

  return (request: Request, routing?: RequestRoutingInfo, server?: RequestIPSource): Response | Promise<Response> => {
    if (middlewareManager.hasBefore() || middlewareManager.hasFinally() || deps.getCheckpointGateway() !== null) {
      return runFullPipeline(request, routing, server);
    }

    const vectorRequest = request as unknown as VectorRequest<TTypes>;
    const params = routeMatcher ? resolveParamRouteParams(request, routeMatcher, routing) : getRequestParams(request);
    const context = createContext<TTypes>(vectorRequest, {
      metadata: options.metadata,
      params,
      query: getRequestQuery(request),
      cookies: getRequestCookies(request),
      cacheRuntime: deps.contextCacheRuntime,
      server,
      development: deps.getDevelopmentMode(),
    });

    try {
      const result = handler(context);
      if (isThenable(result)) {
        return resolveFastAsyncResult(result, context, options, deps, isSimpleJsonResponse);
      }
      return finalizeResponse(
        deps,
        convertRouteResult(result, options, isSimpleJsonResponse),
        context,
        options.responseContentType
      );
    } catch (error) {
      return finalizeError(deps, error, options, context);
    }
  };
}

function hasCleanNativeParams(params: Record<string, unknown>): boolean {
  let hasKey = false;
  for (const key in params) {
    hasKey = true;
    const value = params[key];
    if (typeof value === 'string' && value.includes('%')) {
      return false;
    }
  }
  return hasKey;
}
