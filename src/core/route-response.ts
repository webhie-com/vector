import { mapErrorToResponse } from '../errors';
import { assertSerializableBody, createResponse } from '../http';
import { isResponse } from '../utils/thrown-value';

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
    if (result instanceof Response) {
      return result;
    }
    // Explicitly set Bun.serve's own wire default for string bodies, so in-process
    // responses and checkpoint-child responses carry the identical `content-type`.
    if (typeof result === 'string') {
      return new Response(result, { headers: { 'content-type': 'text/plain;charset=utf-8' } });
    }
    assertSerializableBody(result, 'A route result with rawResponse: true');
    return new Response(result as Bun.BodyInit | null);
  }
  const effectiveContentType =
    options.responseContentType && options.responseContentType.trim().length > 0
      ? options.responseContentType
      : 'application/json';
  assertSerializableBody(
    result,
    `A route result with responseContentType "${effectiveContentType}"`,
    effectiveContentType
  );
  return createResponse(200, result, options.responseContentType);
}

/**
 * Converts a thrown value to a `Response`, with the same semantics as the live router:
 * a thrown `Response` is returned as-is, and any other error goes through the shared
 * `mapErrorToResponse` mapping (public 4xx messages; 5xx redacted outside development).
 */
export function errorToResponse(error: unknown, options: RouteResponseOptions = {}): Response {
  if (isResponse(error)) {
    return error;
  }
  return mapErrorToResponse(error, {
    development: options.development,
    contentType: options.responseContentType,
  });
}
