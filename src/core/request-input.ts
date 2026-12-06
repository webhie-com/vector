import { type DefaultVectorTypes, type VectorTypes } from '../types';
import { parseBody, parseCookies, parseQuery } from '../utils/request-input';
import type { VectorRequestContext } from './context';

export interface RequestInputs {
  params: Record<string, string>;
  query: Record<string, string | string[]>;
  cookies: Record<string, string>;
}

/**
 * Internal per-request routing info (VEC-16): `appFetch` parses the URL once and hands
 * `pathname`/`search` (and the matched regex `groups`) to `handle()` and the wrapped
 * handler as an optional second argument, so no stage re-parses. Handlers stored in
 * Bun's native table still receive `(request)` alone.
 */
export interface RequestRoutingInfo {
  pathname: string;
  search: string;
  groups?: Record<string, string>;
}

/**
 * Extras Bun's native router attaches to a `Request` it routed (`request.params`,
 * `request.query`, `request.cookies`); read through this typed interface instead of
 * casting the request to `any`.
 */
export interface BunRequestExtras {
  params?: Record<string, unknown>;
  query?: Record<string, unknown>;
  cookies?: Record<string, unknown>;
}

/**
 * Router-side request input glue: params (native + fallback decode), query/cookies
 * accessors and body parsing for the context. Shared header/query parsers live in
 * `src/utils/request-input.ts` (B5); this module is the router-side glue only.
 */

export function readRequestObjectField(
  request: Request,
  key: keyof BunRequestExtras
): Record<string, unknown> | undefined {
  const value = (request as BunRequestExtras)[key];
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return undefined;
  }
  return value as Record<string, unknown>;
}

export function hasNativeParams(request: Request): boolean {
  const params = readRequestObjectField(request, 'params');
  if (!params) {
    return false;
  }
  for (const _ in params) {
    return true;
  }
  return false;
}

/** Decodes named regex groups like Bun's native router does, so a param has the same value however it was routed. */
export function decodeFallbackParams(groups: Record<string, string | undefined>): Record<string, string> {
  // Decode like Bun's native router does, so a param has the same value however it was routed.
  const params: Record<string, string> = {};
  for (const [key, value] of Object.entries(groups)) {
    if (value === undefined) {
      continue;
    }
    try {
      params[key] = decodeURIComponent(value);
    } catch {
      params[key] = value;
    }
  }
  return params;
}

export function resolveFallbackParams(
  pathname: string,
  routeMatcher: RegExp | null
): Record<string, string> | undefined {
  if (!routeMatcher) {
    return undefined;
  }

  const matched = pathname.match(routeMatcher);
  if (!matched?.groups) {
    return undefined;
  }

  return decodeFallbackParams(matched.groups);
}

export function getRequestParams(request: Request, fallbackParams?: Record<string, string>): Record<string, string> {
  const nativeParams = readRequestObjectField(request, 'params');
  if (nativeParams) {
    for (const _ in nativeParams) {
      return nativeParams as Record<string, string>;
    }
  }
  return fallbackParams ?? {};
}

export function getRequestQuery(request: Request): Record<string, string | string[]> {
  const nativeQuery = readRequestObjectField(request, 'query');
  if (nativeQuery) {
    return nativeQuery as Record<string, string | string[]>;
  }

  // request.url never carries a fragment, so everything after the first '?' is the query.
  const url = request.url;
  const queryStart = url.indexOf('?');
  if (queryStart === -1 || queryStart === url.length - 1) {
    return {};
  }
  return parseQuery(url.slice(queryStart + 1));
}

export function getRequestCookies(request: Request): Record<string, string> {
  const nativeCookies = readRequestObjectField(request, 'cookies');
  // Bun's native router sets request.cookies to a CookieMap (values behind .get()), which decodes
  // values and keeps the first duplicate. Parse the header instead so cookies look the same
  // however the request was routed.
  if (nativeCookies && typeof (nativeCookies as { get?: unknown }).get !== 'function') {
    return nativeCookies as Record<string, string>;
  }

  return parseCookies(request.headers.get('cookie'));
}

export async function parseRequestBodyForContext<TTypes extends VectorTypes = DefaultVectorTypes>(
  context: VectorRequestContext<TTypes>,
  request: Request,
  checkpointRequested: boolean,
  options: { bodyLimit?: number; responseContentType?: string } = {}
): Promise<void> {
  // For checkpoint requests we may forward the original stream later, so parse from a clone.
  const bodyReadRequest = (checkpointRequested ? request.clone() : request) as Request;
  const parsedContent = await parseBody(bodyReadRequest, {
    mode: 'content',
    bodyLimit: options.bodyLimit,
    responseContentType: options.responseContentType,
  });

  context.setContent(parsedContent);
}

export function isLikelyStreamingBodyRequest(request: Request): boolean {
  if (request.method === 'GET' || request.method === 'HEAD') {
    return false;
  }

  if (!request.body) {
    return false;
  }

  if ((request as { duplex?: unknown }).duplex === 'half') {
    return true;
  }

  const transferEncoding = request.headers.get('transfer-encoding');
  if (transferEncoding) {
    const hasChunked = transferEncoding.split(',').some((value) => value.trim().toLowerCase() === 'chunked');
    if (hasChunked) {
      return true;
    }
  }

  return false;
}
