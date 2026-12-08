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

const HEX_PAIR = /^[0-9A-Fa-f]{2}$/;

/** The byte a `%XX` escape at `value[at]` encodes, or `-1` when there is no valid escape there. */
function escapedByteAt(value: string, at: number): number {
  const hex = value.slice(at + 1, at + 3);
  return value[at] === '%' && HEX_PAIR.test(hex) ? Number.parseInt(hex, 16) : -1;
}

/** How many bytes a UTF-8 sequence starting with `lead` has; `0` for a byte that cannot start one. */
function utf8SequenceLength(lead: number): number {
  if (lead < 0x80) return 1;
  if (lead >= 0xc0 && lead < 0xe0) return 2;
  if (lead >= 0xe0 && lead < 0xf0) return 3;
  if (lead >= 0xf0 && lead < 0xf8) return 4;
  return 0;
}

/**
 * Percent-decodes a param the way Bun's native router does (VEC-104), so a param has the same value
 * however it was routed. Malformed input becomes U+FFFD instead of throwing: a `%` without two hex
 * digits after it (with the two characters after it, when there are two), and each invalid UTF-8
 * sequence (a byte that cannot start one, a truncated one, or an overlong, surrogate or out-of-range one).
 */
export function decodeParam(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    // Malformed: decode piece by piece below.
  }
  let decoded = '';
  let i = 0;
  while (i < value.length) {
    if (value[i] !== '%') {
      decoded += value[i];
      i += 1;
      continue;
    }
    const lead = escapedByteAt(value, i);
    if (lead === -1) {
      decoded += '\uFFFD';
      i += i + 2 < value.length ? 3 : 1;
      continue;
    }
    // Take the escaped continuation bytes the lead byte asks for, then decode the sequence as a whole.
    const length = utf8SequenceLength(lead);
    let end = i + 3;
    for (let count = 1; count < length && (escapedByteAt(value, end) & 0xc0) === 0x80; count += 1) {
      end += 3;
    }
    try {
      decoded += length > 0 && end - i === length * 3 ? decodeURIComponent(value.slice(i, end)) : '\uFFFD';
    } catch {
      decoded += '\uFFFD';
    }
    i = end;
  }
  return decoded;
}

/** Decodes named regex groups like Bun's native router does, so a param has the same value however it was routed. */
export function decodeFallbackParams(groups: Record<string, string | undefined>): Record<string, string> {
  const params: Record<string, string> = {};
  for (const [key, value] of Object.entries(groups)) {
    if (value !== undefined) {
      params[key] = decodeParam(value);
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
