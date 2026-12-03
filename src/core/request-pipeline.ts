import type { AuthManager } from '../auth/protected';
import {
  type CachedResponseEnvelope,
  envelopeToResponse,
  isCacheableResponse,
  responseToEnvelope,
  UncacheableResult,
} from '../cache/envelope';
import type { CacheManager } from '../cache/manager';
import type { CheckpointGateway } from '../checkpoint/gateway';
import { APIError } from '../http';
import type { MiddlewareManager } from '../middleware/manager';
import {
  type DefaultVectorTypes,
  type GetMetadataType,
  type RouteHandler,
  type RouteOptions,
  type VectorContext,
  type VectorRequest,
  type VectorTypes,
} from '../types';
import { logger } from '../utils/logger';
import { buildRouteRegex } from '../utils/path';
import { buildCheckpointContextPayload, getRequestedCheckpointVersion } from './checkpoint-bridge';
import { applyCors, type CorsRuntimeState } from './cors-runtime';
import { validateInputSchema } from './input-validation';
import {
  getRequestCookies,
  getRequestParams,
  getRequestQuery,
  hasNativeParams,
  isLikelyStreamingBodyRequest,
  parseRequestBodyForContext,
  type RequestInputs,
  resolveFallbackParams,
  setContextField,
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

function cloneMetadata<T>(value: T): T {
  if (Array.isArray(value)) {
    return [...value] as unknown as T;
  }

  if (value && typeof value === 'object') {
    return { ...(value as Record<string, unknown>) } as unknown as T;
  }

  return value;
}

export function createContext<TTypes extends VectorTypes = DefaultVectorTypes>(
  request: VectorRequest<TTypes>,
  options?: {
    metadata?: GetMetadataType<TTypes>;
    params?: Record<string, string>;
    query?: Record<string, string | string[]>;
    cookies?: Record<string, string>;
  }
): VectorContext<TTypes> {
  const context = {
    request,
  } as VectorContext<TTypes>;

  setContextField(context, 'metadata', options?.metadata !== undefined ? cloneMetadata(options.metadata) : {});
  setContextField(context, 'state', {});
  setContextField(context, 'params', options?.params ?? {});
  setContextField(context, 'query', options?.query ?? {});
  setContextField(context, 'cookies', options?.cookies ?? {});

  return context;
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
  const finalized = await middlewareManager.executeFinally(response, context);
  return applyCors(finalized, request, corsState);
}

/**
 * The `wrapHandler` pipeline: expose, before, auth, body/validation (delegated), cache
 * (delegated), checkpoint gateway call, handler, response build, finalize (finally + CORS)
 * and error mapping. Stages run in exactly this order.
 */
export function createRequestHandler<TTypes extends VectorTypes = DefaultVectorTypes>(
  options: RouteOptions<TTypes>,
  handler: RouteHandler<TTypes>,
  deps: RequestHandlerDeps<TTypes>
): (request: Request) => Promise<Response> {
  const routePath = options.path;
  const routeMatcher = routePath.includes(':') ? buildRouteRegex(routePath) : null;

  return async (request: Request) => {
    const vectorRequest = request as unknown as VectorRequest<TTypes>;
    // Bun's native router sets request.params; only requests routed in JS need the regex.
    let fallbackParams: Record<string, string> | undefined;
    if (routeMatcher && !hasNativeParams(request)) {
      let pathname = '';
      try {
        pathname = new URL(request.url).pathname;
      } catch {
        // Ignore malformed URLs here; router.handle() already guards route matching.
      }
      fallbackParams = resolveFallbackParams(pathname, routeMatcher);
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
    const finalizeResponse = async (response: Response): Promise<Response> => {
      const finalized = await deps.middlewareManager.executeFinally(response, context);
      return applyCors(finalized, context.request as unknown as Request, deps.getCorsState());
    };

    try {
      if (options.expose === false) {
        // VEC-14: short-circuit responses run `finally` too; `context.authUser` stays unset.
        return await finalizeResponse(APIError.forbidden('Forbidden'));
      }

      const beforeResponse = await deps.middlewareManager.executeBefore(context);
      if (beforeResponse instanceof Response) {
        // VEC-14: before short-circuits run `finally` too; `context.authUser` stays unset.
        return await finalizeResponse(beforeResponse);
      }

      if (options.auth) {
        try {
          await deps.authManager.authenticate(context);
        } catch (error) {
          // VEC-14: auth failures run `finally` too; `context.authUser` stays unset.
          return await finalizeResponse(
            APIError.unauthorized(
              deps.isDevelopmentMode()
                ? error instanceof Error
                  ? error.message
                  : 'Authentication failed'
                : 'Unauthorized',
              options.responseContentType
            )
          );
        }
      }

      const req = context.request;
      const requestForRoute = req as unknown as Request;
      const checkpointRequested = getRequestedCheckpointVersion(deps.getCheckpointGateway(), requestForRoute) !== null;
      // Library-wide behavior: applies to any streaming request with input schema validation enabled,
      // regardless of whether checkpoint routing is in play.
      const shouldDeferStreamingValidation =
        isLikelyStreamingBodyRequest(requestForRoute) &&
        options.schema?.input !== undefined &&
        options.validate !== false;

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
          return await finalizeResponse(validationWithoutBody.response);
        }

        if (validationWithoutBody.requiresBody) {
          if (!options.rawRequest && req.method !== 'GET' && req.method !== 'HEAD') {
            await parseRequestBodyForContext(context, requestForRoute, checkpointRequested, bodyParseOptions);
          }

          const fullValidation = await validateInputSchema(context, options, requestInputs, deps.isDevelopmentMode());
          if (fullValidation.response) {
            return await finalizeResponse(fullValidation.response);
          }
        }
      } else {
        const inputValidation = await validateInputSchema(context, options, requestInputs, deps.isDevelopmentMode());
        if (inputValidation.response) {
          return await finalizeResponse(inputValidation.response);
        }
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

      if (cacheOptions && cacheTtl) {
        const cacheKey = buildRouteCacheKey(options, context, requestForRoute, deps.routeCacheDeps);
        if (cacheKey === null) {
          response = toResponse(await executeRoute());
        } else {
          // The factory stores a serializable envelope (never a Response or raw value);
          // hits rebuild a NEW Response, and non-cacheable results signal via UncacheableResult.
          let envelope: CachedResponseEnvelope;
          try {
            envelope = await deps.cacheManager.get<CachedResponseEnvelope>(
              cacheKey,
              async () => {
                const routeResponse = toResponse(await executeRoute());
                if (!isCacheableResponse(routeResponse)) {
                  throw new UncacheableResult(await responseToEnvelope(routeResponse));
                }
                return await responseToEnvelope(routeResponse);
              },
              cacheTtl
            );
          } catch (error) {
            if (!(error instanceof UncacheableResult)) {
              throw error;
            }
            envelope = error.envelope;
          }
          response = envelopeToResponse(envelope);
        }
      } else {
        response = toResponse(await executeRoute());
      }

      return await finalizeResponse(response);
    } catch (error) {
      if (error instanceof Response) {
        return await finalizeResponse(error);
      }

      logger.error('Route handler error:', error);
      return await finalizeResponse(
        errorToResponse(error, {
          development: deps.getDevelopmentMode(),
          responseContentType: options.responseContentType,
        })
      );
    }
  };
}
