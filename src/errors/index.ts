import { APIError } from '../http';
import { resolveDevelopmentMode } from '../utils/environment';
import { formatMessageOf, formatThrownMessage } from '../utils/thrown-value';

// Cross-bundle brand: `vector-framework` and `vector-framework/errors` are separate bundles, so
// `instanceof VectorError` fails across module copies. The registered symbol is shared instead.
const VECTOR_ERROR = Symbol.for('vector-framework.error');

export interface ErrorResponseBodyOptions {
  development?: boolean;
  contentType?: string;
}

export class VectorError extends Error {
  constructor(
    message: string,
    public readonly code: string,
    public readonly statusCode?: number
  ) {
    super(message);
    this.name = 'VectorError';
    (this as unknown as Record<symbol, boolean>)[VECTOR_ERROR] = true;
  }
}

export class AuthenticationError extends VectorError {
  constructor(message = 'Authentication failed') {
    super(message, 'AUTH_ERROR', 401);
    this.name = 'AuthenticationError';
  }
}

export class ValidationError extends VectorError {
  constructor(
    message: string,
    public readonly field?: string
  ) {
    super(message, 'VALIDATION_ERROR', 400);
    this.name = 'ValidationError';
  }
}

export class RouteNotFoundError extends VectorError {
  constructor(path: string) {
    super(`Route not found: ${path}`, 'ROUTE_NOT_FOUND', 404);
    this.name = 'RouteNotFoundError';
  }
}

export class ConfigurationError extends VectorError {
  constructor(message: string) {
    super(message, 'CONFIG_ERROR');
    this.name = 'ConfigurationError';
  }
}

export class ServerError extends VectorError {
  constructor(message = 'Internal server error') {
    super(message, 'SERVER_ERROR', 500);
    this.name = 'ServerError';
  }
}

export function isVectorError(error: unknown): error is VectorError {
  // A thrown value can be a Proxy that throws on `instanceof` or on property reads: not a VectorError.
  try {
    if (error instanceof VectorError) {
      return true;
    }
    return !!error && typeof error === 'object' && (error as Record<symbol, unknown>)[VECTOR_ERROR] === true;
  } catch {
    return false;
  }
}

/**
 * Maps any thrown value to the standard `APIError` response body
 * (`{ error: true, message, statusCode, timestamp }`).
 *
 * - `VectorError` classes keep their `statusCode` (missing `statusCode` maps to 500).
 * - 4xx messages are always public; 5xx messages are redacted to `'Internal Server Error'`
 *   outside development.
 */
export function mapErrorToResponse(error: unknown, options?: ErrorResponseBodyOptions): Response {
  const development = resolveDevelopmentMode(options?.development);

  if (isVectorError(error)) {
    const rawStatus = error.statusCode;
    const statusCode =
      typeof rawStatus === 'number' && Number.isInteger(rawStatus) && rawStatus >= 200 && rawStatus <= 599
        ? rawStatus
        : 500;
    const isPublicMessage = statusCode >= 400 && statusCode < 500;
    return APIError.custom(
      statusCode,
      isPublicMessage || development ? formatMessageOf(error) : 'Internal Server Error',
      options?.contentType
    );
  }

  return APIError.internalServerError(
    development ? formatThrownMessage(error) : 'Internal Server Error',
    options?.contentType
  );
}

/**
 * @deprecated Use route error semantics instead (the router already maps thrown errors to
 * `APIError` responses via the same shared mapping). Retained for exports compatibility.
 */
export function handleError(error: unknown, options?: ErrorResponseBodyOptions): Response {
  return mapErrorToResponse(error, options);
}
