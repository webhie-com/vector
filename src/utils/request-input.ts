import { ConfigurationError } from '../errors';
import { APIError } from '../http';

const UTF8_DECODER = new TextDecoder();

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
 * Parses a `cookie` request header into a plain object. The first value wins for duplicate names
 * (RFC 6265 §5.4, matching Bun's native `CookieMap` and preventing cookie-tossing overrides), and
 * every name becomes an own data property so prototype-named cookies stay data, not prototype.
 */
export function parseCookies(cookieHeader: string | null): Record<string, string> {
  if (!cookieHeader) {
    return {};
  }
  const collected = new Map<string, string>();
  for (const pair of cookieHeader.split(';')) {
    const idx = pair.indexOf('=');
    if (idx > 0) {
      const name = pair.slice(0, idx).trim();
      if (name.length > 0 && !collected.has(name)) {
        collected.set(name, pair.slice(idx + 1).trim());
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

export function hasBodyLimit(bodyLimit: number | undefined): bodyLimit is number {
  return typeof bodyLimit === 'number' && Number.isFinite(bodyLimit) && bodyLimit >= 0;
}

/**
 * Throws a `ConfigurationError` naming the route unless `bodyLimit` is unset or a finite number of bytes,
 * at least 0. Called wherever a route is registered (live router, checkpoint child): a negative, NaN or
 * infinite limit used to mean no limit at all (VEC-123).
 */
export function assertValidBodyLimit(method: string, path: string, bodyLimit: number | undefined): void {
  if (bodyLimit !== undefined && !hasBodyLimit(bodyLimit)) {
    throw new ConfigurationError(
      `Invalid bodyLimit for route ${method} ${path}: ${String(bodyLimit)}. It must be a finite number of bytes, at least 0 (0 accepts only an empty body).`
    );
  }
}

export function assertContentLengthWithinLimit(
  request: Request,
  bodyLimit?: number,
  responseContentType?: string
): void {
  const contentLength = getContentLength(request);
  if (contentLength !== null && isOverBodyLimit(bodyLimit, contentLength)) {
    throw APIError.payloadTooLarge(undefined, responseContentType);
  }
}

/**
 * Wraps a request's body stream so reading more than `bodyLimit` bytes cancels the
 * upstream reader and errors the stream with a 413 `APIError.payloadTooLarge` Response.
 * Preserves streaming without upfront buffering.
 */
export function createBoundedRequest(request: Request, bodyLimit: number, responseContentType?: string): Request {
  const sourceBody = request.body;
  if (!sourceBody) {
    return request;
  }

  let reader: {
    read(): Promise<{ done: boolean; value?: Uint8Array }>;
    cancel(reason?: unknown): Promise<void>;
    releaseLock(): void;
  } | null = null;
  let total = 0;

  const boundedBody = new ReadableStream<Uint8Array>({
    async pull(controller) {
      const activeReader = reader ?? (reader = sourceBody.getReader());
      while (true) {
        const { done, value } = await activeReader.read();
        if (done) {
          activeReader.releaseLock();
          reader = null;
          controller.close();
          return;
        }
        if (!value || value.byteLength === 0) {
          continue;
        }
        total += value.byteLength;
        if (total > bodyLimit) {
          await activeReader.cancel().catch(() => {});
          try {
            activeReader.releaseLock();
          } catch {
            // Reader was already released after cancellation.
          }
          reader = null;
          controller.error(APIError.payloadTooLarge(undefined, responseContentType));
          return;
        }
        controller.enqueue(value);
        return;
      }
    },
    async cancel(reason) {
      if (reader) {
        const activeReader = reader;
        reader = null;
        await activeReader.cancel(reason).catch(() => {});
        try {
          activeReader.releaseLock();
        } catch {
          // Reader was already released after cancellation.
        }
      } else {
        await sourceBody.cancel(reason).catch(() => {});
      }
    },
  });

  const init: RequestInit & { duplex?: 'half' } = {
    method: request.method,
    headers: request.headers,
    body: boundedBody,
    duplex: 'half',
    signal: request.signal,
  };
  return new Request(request.url, init);
}

/**
 * Reads and parses a request body by media type:
 * - JSON (`application/json` or `+json`): empty body → `undefined`; malformed → `400`.
 * - `application/x-www-form-urlencoded`: repeated fields accumulate into arrays.
 * - `multipart/form-data`: native `FormData` (bounded by `bodyLimit`; malformed → `400`).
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

  assertContentLengthWithinLimit(request, bodyLimit, responseContentType);

  if (mode === 'raw') {
    return await readBodyText(request, bodyLimit, responseContentType);
  }

  const rawContentType = request.headers.get('content-type');
  const mediaType = getMediaType(rawContentType);

  if (mediaType === 'multipart/form-data') {
    if (hasBodyLimit(bodyLimit)) {
      const bytes = await readBodyBytes(request, bodyLimit, responseContentType);
      try {
        return await new Response(bytes, {
          headers: rawContentType ? { 'content-type': rawContentType } : request.headers,
        }).formData();
      } catch {
        throw APIError.badRequest('Malformed multipart/form-data body', responseContentType);
      }
    }

    try {
      return await request.formData();
    } catch {
      throw APIError.badRequest('Malformed multipart/form-data body', responseContentType);
    }
  }

  if (isJsonMediaType(mediaType)) {
    const text = await readBodyText(request, bodyLimit, responseContentType);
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
    return collectSearchParams(new URLSearchParams(await readBodyText(request, bodyLimit, responseContentType)));
  }

  if (mediaType === '' || mediaType.startsWith('text/')) {
    return await readBodyText(request, bodyLimit, responseContentType);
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
  return hasBodyLimit(bodyLimit) && byteLength > bodyLimit;
}

async function readBodyBytes(request: Request, bodyLimit?: number, responseContentType?: string): Promise<Uint8Array> {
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
        throw APIError.payloadTooLarge(undefined, responseContentType);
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

  if (chunks.length === 0) {
    return new Uint8Array(0);
  }
  const singleChunk = chunks[0];
  if (chunks.length === 1 && singleChunk !== undefined) {
    return singleChunk;
  }

  const merged = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return merged;
}

async function readBodyText(request: Request, bodyLimit?: number, responseContentType?: string): Promise<string> {
  if (!hasBodyLimit(bodyLimit)) {
    return await request.text();
  }
  return UTF8_DECODER.decode(await readBodyBytes(request, bodyLimit, responseContentType));
}
