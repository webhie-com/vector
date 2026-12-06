import type { AuthManager } from '../auth/protected';
import {
  type CachedResponseEnvelope,
  envelopeToResponse,
  isCacheableResponse,
  isCachedResponseEnvelope,
  responseToEnvelope,
  UncacheableResult,
} from '../cache/envelope';
import type { CacheManager } from '../cache/manager';
import type { CheckpointGateway } from '../checkpoint/gateway';
import { isVectorError } from '../errors';
import { APIError } from '../http';
import type { MiddlewareManager } from '../middleware/manager';
import {
  type DefaultVectorTypes,
  type GetMetadataType,
  type RouteHandler,
  type RouteOptions,
  type VectorRequest,
  type VectorTypes,
} from '../types';
import { logger } from '../utils/logger';
import { buildRouteRegex } from '../utils/path';
import { assertContentLengthWithinLimit, createBoundedRequest, hasBodyLimit } from '../utils/request-input';
import { parseUrl } from '../utils/url-parse';
import { buildCheckpointContextPayload, getRequestedCheckpointVersion } from './checkpoint-bridge';
import { VectorRequestContext } from './context';
import { applyCors, type CorsRuntimeState } from './cors-runtime';
import { validateInputSchema } from './input-validation';
import {
  decodeFallbackParams,
  getRequestCookies,
  getRequestParams,
  getRequestQuery,
  hasNativeParams,
  isLikelyStreamingBodyRequest,
  parseRequestBodyForContext,
  type RequestInputs,
  type RequestRoutingInfo,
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
  getCheckpointGateway: () => CheckpointGateway | null;
  /** `development ?? NODE_ENV === 'development'` at request time. */
  isDevelopmentMode: () => boolean;
  /** Raw `development` config value (`undefined` = resolve from environment) for error mapping. */
  getDevelopmentMode: () => boolean | undefined;
  routeCacheDeps: RouteCacheDeps<TTypes>;
}

/**
 * Constructs the fixed-layout `VectorRequestContext` (VEC-64): every framework field is
 * initialized once in constructor order for GET, POST, auth and validated routes alike.
 */
export function createContext<TTypes extends VectorTypes = DefaultVectorTypes>(
  request: VectorRequest<TTypes>,
  options?: {
    metadata?: GetMetadataType<TTypes>;
    params?: Record<string, string>;
    query?: Record<string, string | string[]>;
    cookies?: Record<string, string>;
  }
): VectorRequestContext<TTypes> {
  return new VectorRequestContext<TTypes>(request, options);
}

/**
 * Strips any response body for `HEAD` requests (RFC 9110 §9.3.2) while preserving
 * status, statusText, and headers so neither `finally` middleware nor `router.handle()`
 * callers receive a non-null body on `HEAD`.
 */
function stripBodyForHead(response: Response, method: string): Response {
  if (method !== 'HEAD' || response.body === null) {
    return response;
  }
  void response.body.cancel().catch(() => {});
  return new Response(null, {
    status: response.status,
    statusText: response.statusText,
    headers: response.headers,
  });
}

function applyCorsSafe(response: Response, request: Request, corsState: CorsRuntimeState): Response {
  try {
    return applyCors(response, request, corsState);
  } catch (error) {
    logger.error('CORS error:', error);
    return new Response('Internal Server Error', { status: 500 });
  }
}

/**
 * Runs the global `finally` middleware for a response with no matched route (404; VEC-15 will
 * reuse for 405), then applies CORS. Context is minimal (`createContext(request, {})`): no
 * params/query/cookies parsing, no `authUser`, no route `metadata`.
 */
export async function finalizeUnmatched<TTypes extends VectorTypes = DefaultVectorTypes>(
  middlewareManager: MiddlewareManager<TTypes>,
  response: Response,
  request: Request,
  corsState: CorsRuntimeState
): Promise<Response> {
  const context = createContext(request as unknown as VectorRequest<TTypes>, {});
  const finalized = await middlewareManager.executeFinally(stripBodyForHead(response, request.method), context);
  return applyCorsSafe(finalized, request, corsState);
}

/**
 * Runs `finally` middleware then applies CORS for a matched route's response.
 * VEC-16: hoisted out of `wrapHandler` so no per-request closure is allocated.
 */
async function finalizeResponse<TTypes extends VectorTypes = DefaultVectorTypes>(
  deps: RequestHandlerDeps<TTypes>,
  response: Response,
  context: VectorRequestContext<TTypes>
): Promise<Response> {
  const request = context.request as unknown as Request;
  const finalized = await deps.middlewareManager.executeFinally(stripBodyForHead(response, request.method), context);
  return applyCorsSafe(finalized, request, deps.getCorsState());
}

/**
 * The `wrapHandler` pipeline: expose, before, auth, body/validation (delegated), cache
 * (delegated), checkpoint gateway call, handler, response build, finalize (finally + CORS)
 * and error mapping. Stages run in exactly this order.
 * VEC-16: accepts the internal per-request routing info (`{ pathname, search, groups }`) as an
 * optional second argument (never a `WeakMap`) so URL parsing and the route regex run once;
 * handlers stored in Bun's native table still receive `(request)` alone.
 */
export function createRequestHandler<TTypes extends VectorTypes = DefaultVectorTypes>(
  options: RouteOptions<TTypes>,
  handler: RouteHandler<TTypes>,
  deps: RequestHandlerDeps<TTypes>
): (request: Request, routing?: RequestRoutingInfo) => Promise<Response> {
  const routePath = options.path;
  const routeMatcher = routePath.includes(':') ? buildRouteRegex(routePath) : null;

  return async (request: Request, routing?: RequestRoutingInfo) => {
    const vectorRequest = request as unknown as VectorRequest<TTypes>;
    // Bun's native router sets request.params; only requests routed in JS need the regex.
    let fallbackParams: Record<string, string> | undefined;
    if (routeMatcher && !hasNativeParams(request)) {
      if (routing?.groups) {
        // VEC-16: `handle()` already ran the matcher regex — decode its groups instead of re-matching.
        fallbackParams = decodeFallbackParams(routing.groups);
      } else {
        // Direct call without routing info: keep the per-route regex as the fallback.
        let pathname = routing?.pathname ?? '';
        if (routing?.pathname === undefined) {
          try {
            pathname = parseUrl(request.url).pathname;
          } catch {
            // Ignore malformed URLs here; router.handle() already guards route matching.
          }
        }
        fallbackParams = resolveFallbackParams(pathname, routeMatcher);
      }
    }
    // Parsed once per request and shared by the context and input validation.
    const requestInputs: RequestInputs = {
      params: getRequestParams(request, fallbackParams),
      query: getRequestQuery(request),
      cookies: getRequestCookies(request),
    };
    const context = createContext(vectorRequest, {
      metadata: options.metadata,
      params: requestInputs.params,
      query: requestInputs.query,
      cookies: requestInputs.cookies,
    });

    try {
      if (options.expose === false) {
        // VEC-14: short-circuit responses run `finally` too; `context.authUser` stays unset.
        return await finalizeResponse(deps, APIError.forbidden('Forbidden', options.responseContentType), context);
      }

      const beforeResponse = await deps.middlewareManager.executeBefore(context);
      if (beforeResponse instanceof Response) {
        // VEC-14: before short-circuits run `finally` too; `context.authUser` stays unset.
        return await finalizeResponse(deps, beforeResponse, context);
      }

      if (options.auth) {
        try {
          await deps.authManager.authenticate(context);
        } catch (error) {
          // VEC-14: auth failures run `finally` too; `context.authUser` stays unset.
          if (error instanceof Response) {
            return await finalizeResponse(deps, error, context);
          }
          if (isVectorError(error)) {
            return await finalizeResponse(
              deps,
              errorToResponse(error, {
                development: deps.getDevelopmentMode(),
                responseContentType: options.responseContentType,
              }),
              context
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
            context
          );
        }
      }

      const req = context.request;
      let requestForRoute = req as unknown as Request;
      const checkpointRequested = getRequestedCheckpointVersion(deps.getCheckpointGateway(), requestForRoute) !== null;
      // Library-wide behavior: applies to any streaming request with input schema validation enabled,
      // regardless of whether checkpoint routing is in play.
      const shouldDeferStreamingValidation =
        isLikelyStreamingBodyRequest(requestForRoute) &&
        options.schema?.input !== undefined &&
        options.validate !== false;

      if (req.method !== 'GET' && req.method !== 'HEAD' && hasBodyLimit(options.bodyLimit)) {
        assertContentLengthWithinLimit(requestForRoute, options.bodyLimit, options.responseContentType);
        if (options.rawRequest && requestForRoute.body !== null && !requestForRoute.bodyUsed) {
          requestForRoute = createBoundedRequest(requestForRoute, options.bodyLimit, options.responseContentType);
          context.request = requestForRoute as unknown as VectorRequest<TTypes>;
        }
      }

      // Body parsing and input validation run before the cache lookup so validation failures are
      // never cached and `ctx.content` is available while building function-based cache keys.
      const bodyParseOptions = {
        bodyLimit: options.bodyLimit,
        responseContentType: options.responseContentType,
      };
      if (!options.rawRequest && req.method !== 'GET' && req.method !== 'HEAD' && !shouldDeferStreamingValidation) {
        await parseRequestBodyForContext(context, requestForRoute, checkpointRequested, bodyParseOptions);
      }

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
          return await finalizeResponse(deps, validationWithoutBody.response, context);
        }

        if (validationWithoutBody.requiresBody) {
          if (!options.rawRequest && req.method !== 'GET' && req.method !== 'HEAD') {
            await parseRequestBodyForContext(context, requestForRoute, checkpointRequested, bodyParseOptions);
          }

          const fullValidation = await validateInputSchema(context, options, requestInputs, deps.isDevelopmentMode());
          if (fullValidation.response) {
            return await finalizeResponse(deps, fullValidation.response, context);
          }
        }
      } else {
        const inputValidation = await validateInputSchema(context, options, requestInputs, deps.isDevelopmentMode());
        if (inputValidation.response) {
          return await finalizeResponse(deps, inputValidation.response, context);
        }
      }

      if (
        !options.rawRequest &&
        req.method !== 'GET' &&
        req.method !== 'HEAD' &&
        hasBodyLimit(options.bodyLimit) &&
        requestForRoute.body !== null &&
        !requestForRoute.bodyUsed
      ) {
        requestForRoute = createBoundedRequest(requestForRoute, options.bodyLimit, options.responseContentType);
        context.request = requestForRoute as unknown as VectorRequest<TTypes>;
      }

      // Only the checkpoint gateway call and the handler stay behind the cache boundary.
      const executeRoute = async (): Promise<unknown> => {
        const checkpointGateway = deps.getCheckpointGateway();
        if (checkpointGateway) {
          const checkpointResponse = await checkpointGateway.handle(
            requestForRoute,
            buildCheckpointContextPayload(context)
          );
          if (checkpointResponse) {
            return checkpointResponse;
          }
        }

        return await handler(context);
      };

      const toResponse = (value: unknown): Response => resultToResponse(value, options);

      let response: Response;
      const cacheOptions = options.cache;
      const cacheTtl = typeof cacheOptions === 'number' ? cacheOptions : cacheOptions?.ttl;

      if (cacheOptions && typeof cacheTtl === 'number' && Number.isFinite(cacheTtl) && cacheTtl > 0) {
        const cacheKey = buildRouteCacheKey(options, context, requestForRoute, deps.routeCacheDeps, routing);
        if (cacheKey === null) {
          response = toResponse(await executeRoute());
        } else {
          // The factory stores a serializable envelope (never a Response or raw value);
          // hits rebuild a NEW Response, and non-cacheable results signal via UncacheableResult
          // with a per-invocation token so coalesced waiters never receive another caller's response.
          const invocationToken = Symbol('uncacheable');
          let cachedEnvelope: CachedResponseEnvelope | undefined;
          let uncacheableResponse: Response | undefined;
          try {
            const cached = await deps.cacheManager.get<CachedResponseEnvelope>(
              cacheKey,
              async () => {
                const routeResponse = toResponse(await executeRoute());
                if (!isCacheableResponse(routeResponse)) {
                  throw new UncacheableResult(routeResponse, invocationToken);
                }
                return await responseToEnvelope(routeResponse);
              },
              cacheTtl
            );
            if (isCachedResponseEnvelope(cached)) {
              cachedEnvelope = cached;
            }
          } catch (error) {
            if (!(error instanceof UncacheableResult)) {
              throw error;
            }
            if (error.owner === invocationToken) {
              uncacheableResponse = error.response ?? (error.envelope ? envelopeToResponse(error.envelope) : undefined);
            }
          }

          if (uncacheableResponse) {
            response = uncacheableResponse;
          } else if (cachedEnvelope) {
            try {
              response = envelopeToResponse(cachedEnvelope);
            } catch {
              response = toResponse(await executeRoute());
            }
          } else {
            response = toResponse(await executeRoute());
          }
        }
      } else {
        response = toResponse(await executeRoute());
      }

      return await finalizeResponse(deps, response, context);
    } catch (error) {
      if (error instanceof Response) {
        return await finalizeResponse(deps, error, context);
      }

      logger.error('Route handler error:', error);
      return await finalizeResponse(
        deps,
        errorToResponse(error, {
          development: deps.getDevelopmentMode(),
          responseContentType: options.responseContentType,
        }),
        context
      );
    }
  };
}
