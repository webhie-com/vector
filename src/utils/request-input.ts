import { APIError } from '../http';

export type RequestBodyParseMode = 'content' | 'raw';

export interface ParseBodyOptions {
  mode: RequestBodyParseMode;
  bodyLimit?: number;
  responseContentType?: string;
}

/**
 * Parses a query string into a plain object. Repeated keys accumulate into arrays and
 * every key becomes an own data property (`Object.fromEntries`), so prototype-named keys
 * like `__proto__`, `constructor`, or `toString` never corrupt the result's prototype chain.
 */
export function parseQuery(search: string | URLSearchParams): Record<string, string | string[]> {
  const params = typeof search === 'string' ? new URLSearchParams(search) : search;
  return collectSearchParams(params);
}

/**
 * Parses a `cookie` request header into a plain object. Later duplicates win, and every
 * name becomes an own data property so prototype-named cookies stay data, not prototype.
 */
export function parseCookies(cookieHeader: string | null): Record<string, string> {
  const collected = new Map<string, string>();
  if (cookieHeader) {
    for (const pair of cookieHeader.split(';')) {
      const idx = pair.indexOf('=');
      if (idx > 0) {
        collected.set(pair.slice(0, idx).trim(), pair.slice(idx + 1).trim());
      }
    }
  }
  return Object.fromEntries(collected);
}

/**
 * Lowercases the media type and strips `;` parameters, so `Application/JSON; charset=utf-8`
 * and `application/json` compare identically.
 */
export function getMediaType(contentType: string | null | undefined): string {
  if (!contentType) {
    return '';
  }
  const semicolonIndex = contentType.indexOf(';');
  const mediaType = semicolonIndex === -1 ? contentType : contentType.slice(0, semicolonIndex);
  return mediaType.trim().toLowerCase();
}

/** True for `application/json` and structured suffix types like `application/vnd.api+json`. */
export function isJsonMediaType(mediaType: string): boolean {
  return mediaType === 'application/json' || mediaType.endsWith('+json');
}

/**
 * Reads and parses a request body by media type:
 * - JSON (`application/json` or `+json`): empty body → `undefined`; malformed → `400`.
 * - `application/x-www-form-urlencoded`: repeated fields accumulate into arrays.
 * - `multipart/form-data`: native `FormData`.
 * - `text/*` or missing content type: `text()`.
 * - Any other type (e.g. `application/octet-stream`, `image/*`): the stream stays UNREAD and
 *   `undefined` is returned so the handler can consume `ctx.request` itself (binary safe).
 *
 * `bodyLimit` rejects `Content-Length` up front and counts bytes while reading a chunked
 * stream; exceeding it throws `APIError.payloadTooLarge()` (413) before the handler runs.
 * `mode: 'raw'` always returns the body as text (used to validate `rawRequest` routes).
 */
export async function parseBody(request: Request, options: ParseBodyOptions): Promise<unknown> {
  const { mode, bodyLimit, responseContentType } = options;

  const contentLength = getContentLength(request);
  if (contentLength !== null && isOverBodyLimit(bodyLimit, contentLength)) {
    throw APIError.payloadTooLarge();
  }

  if (mode === 'raw') {
    return await readBodyText(request, bodyLimit);
  }

  const mediaType = getMediaType(request.headers.get('content-type'));

  if (mediaType === 'multipart/form-data') {
    return await request.formData();
  }

  if (isJsonMediaType(mediaType)) {
    const text = await readBodyText(request, bodyLimit);
    if (text.length === 0) {
      return undefined;
    }
    try {
      return JSON.parse(text);
    } catch {
      throw APIError.badRequest('Malformed JSON body', responseContentType);
    }
  }

  if (mediaType === 'application/x-www-form-urlencoded') {
    return collectSearchParams(new URLSearchParams(await readBodyText(request, bodyLimit)));
  }

  if (mediaType === '' || mediaType.startsWith('text/')) {
    return await readBodyText(request, bodyLimit);
  }

  return undefined;
}

function collectSearchParams(params: URLSearchParams): Record<string, string | string[]> {
  const collected = new Map<string, string | string[]>();
  for (const [key, value] of params) {
    const existing = collected.get(key);
    if (existing === undefined) {
      collected.set(key, value);
    } else if (Array.isArray(existing)) {
      existing.push(value);
    } else {
      collected.set(key, [existing, value]);
    }
  }
  return Object.fromEntries(collected);
}

function getContentLength(request: Request): number | null {
  const header = request.headers.get('content-length');
  if (!header) {
    return null;
  }
  const value = Number(header);
  return Number.isFinite(value) && value >= 0 ? value : null;
}

function isOverBodyLimit(bodyLimit: number | undefined, byteLength: number): boolean {
  return bodyLimit !== undefined && bodyLimit > 0 && byteLength > bodyLimit;
}

async function readBodyBytes(request: Request, bodyLimit?: number): Promise<Uint8Array> {
  const body = request.body;
  if (!body) {
    return new Uint8Array(0);
  }

  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) {
        break;
      }
      if (!value) {
        continue;
      }
      total += value.byteLength;
      if (isOverBodyLimit(bodyLimit, total)) {
        await reader.cancel().catch(() => {});
        throw APIError.payloadTooLarge();
      }
      chunks.push(value);
    }
  } finally {
    try {
      reader.releaseLock();
    } catch {
      // Reader was already released after cancellation.
    }
  }

  const merged = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return merged;
}

async function readBodyText(request: Request, bodyLimit?: number): Promise<string> {
  return new TextDecoder().decode(await readBodyBytes(request, bodyLimit));
}
