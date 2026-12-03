import { mapErrorToResponse } from '../errors';
import { createResponse } from '../http';

export interface RouteResponseOptions {
  rawResponse?: boolean;
  responseContentType?: string;
  development?: boolean;
}

/**
 * Converts a handler return value to a `Response`, with the same semantics as the live
 * router: a returned `Response` passes through, `rawResponse` wraps the raw value, and
 * any other value becomes `createResponse(200, value, responseContentType)`.
 */
export function resultToResponse(result: unknown, options: RouteResponseOptions = {}): Response {
  if (options.rawResponse || result instanceof Response) {
    return result instanceof Response ? result : new Response(result as any);
  }
  return createResponse(200, result, options.responseContentType);
}

/**
 * Converts a thrown value to a `Response`, with the same semantics as the live router:
 * a thrown `Response` is returned as-is, and any other error goes through the shared
 * `mapErrorToResponse` mapping (public 4xx messages; 5xx redacted outside development).
 */
export function errorToResponse(error: unknown, options: RouteResponseOptions = {}): Response {
  if (error instanceof Response) {
    return error;
  }
  return mapErrorToResponse(error, {
    development: options.development,
    contentType: options.responseContentType,
  });
}
