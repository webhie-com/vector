import type { CorsOptions } from '../types';
import { type CorsConfig } from '../utils/cors';

/**
 * Shared CORS application state: either pre-computed static header entries (fixed string
 * origin) or a per-request handler (reflection for array/predicate origins). Both the
 * router and the server delegate to the single {@link applyCors} implementation here.
 */
export interface CorsRuntimeState {
  entries: [string, string][] | null;
  handler: ((response: Response, request: Request) => Response) | null;
}

export function normalizeCorsOptions(options: CorsOptions): CorsConfig {
  const origin = options.origin || '*';
  const credentials = options.credentials === true;

  if (origin === '*' && credentials) {
    throw new Error(
      '[vector] cors: origin "*" cannot be combined with credentials: true. Use an explicit origin list or an origin predicate function.'
    );
  }

  return {
    origin,
    credentials,
    allowHeaders: Array.isArray(options.allowHeaders)
      ? options.allowHeaders.join(', ')
      : options.allowHeaders || 'Content-Type, Authorization',
    allowMethods: Array.isArray(options.allowMethods)
      ? options.allowMethods.join(', ')
      : options.allowMethods || 'GET, POST, PUT, PATCH, DELETE, OPTIONS',
    exposeHeaders: Array.isArray(options.exposeHeaders)
      ? options.exposeHeaders.join(', ')
      : options.exposeHeaders || 'Authorization',
    maxAge: options.maxAge || 86400,
  };
}

/**
 * Pre-build static CORS headers when origin does not require per-request reflection.
 * `origin: "*"` + `credentials: true` throws in normalizeCorsOptions, so any
 * string origin (including "*") is safe to emit as a static header.
 */
export function buildStaticCorsEntries(opts: CorsConfig): [string, string][] | null {
  if (typeof opts.origin !== 'string') {
    return null;
  }

  const corsHeaders: Record<string, string> = {
    'access-control-allow-origin': opts.origin,
    'access-control-allow-methods': opts.allowMethods,
    'access-control-allow-headers': opts.allowHeaders,
    'access-control-expose-headers': opts.exposeHeaders,
    'access-control-max-age': String(opts.maxAge),
  };
  if (opts.credentials) {
    corsHeaders['access-control-allow-credentials'] = 'true';
  }

  return Object.entries(corsHeaders);
}

export function applyCors(response: Response, request: Request | undefined, state: CorsRuntimeState): Response {
  const entries = state.entries;
  if (entries) {
    for (const [k, v] of entries) {
      response.headers.set(k, v);
    }
    return response;
  }

  const dynamicCors = state.handler;
  if (dynamicCors && request) {
    return dynamicCors(response, request);
  }

  return response;
}
