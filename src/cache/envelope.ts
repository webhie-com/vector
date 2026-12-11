/**
 * Serializable cache envelope for route responses.
 *
 * The route cache stores this plain, JSON-serializable object — never a `Response`
 * instance and never the raw handler value — so custom cache handlers can
 * `JSON.stringify`/`JSON.parse` it (e.g. Redis) and hits always rebuild a NEW
 * `Response` (no shared mutable references).
 */
export interface CachedResponseEnvelope {
  /** Envelope schema version. */
  v: 1;
  status: number;
  statusText: string;
  /** Header entries as `[name, value]` pairs (multi-value headers are combined per the Headers spec). */
  headers: [string, string][];
  /** Response body; `utf8` for textual content types, `base64` for binary payloads. */
  body: string;
  bodyEncoding: 'utf8' | 'base64';
}

/**
 * Thrown from the route-cache factory when a response must be served but never stored
 * (non-2xx, `Set-Cookie`, or `cache-control: no-store`/`private`). The router catches it
 * and serves the raw `response` (or `envelope` if constructed with one) only to the
 * invocation matching `owner`; coalesced waiters re-execute for their own request context,
 * and cache handlers see a rejected factory promise and store nothing.
 */
export class UncacheableResult extends Error {
  /** Buffered envelope when constructed with a {@link CachedResponseEnvelope}. */
  public envelope?: CachedResponseEnvelope;
  /** Raw unbuffered `Response` when constructed with a live `Response` (preserves streams). */
  public response?: Response;
  /** Per-request invocation token preventing cross-user leaks across coalesced waiters. */
  public readonly owner?: symbol;

  constructor(result: CachedResponseEnvelope | Response, owner?: symbol) {
    super('Response is not cacheable');
    this.name = 'UncacheableResult';
    this.owner = owner;
    if (result instanceof Response) {
      this.response = result;
    } else {
      this.envelope = result;
    }
  }
}

const TEXTUAL_CONTENT_TYPE =
  /^(text\/|application\/(json|xml|xhtml\+xml|javascript|ecmascript|x-www-form-urlencoded|sql|rtf)|[\w.+-]+\/[\w.+-]*\+(json|xml))/i;

export const NULL_BODY_STATUSES: ReadonlySet<number> = new Set([101, 204, 205, 304]);

const UTF8_FATAL_DECODER = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

/**
 * Private process-local brand for envelopes produced by {@link responseToEnvelope}.
 * Lets `CacheManager` skip `structuredClone()` ONLY for trusted internal route envelopes
 * without bypassing mutation isolation for user-constructed envelope-shaped objects.
 */
const INTERNAL_ENVELOPES = new WeakSet<CachedResponseEnvelope>();

function brandInternalEnvelope(envelope: CachedResponseEnvelope): CachedResponseEnvelope {
  INTERNAL_ENVELOPES.add(envelope);
  return envelope;
}

/** True only for envelopes created by {@link responseToEnvelope} in this process. */
export function isInternalResponseEnvelope(value: unknown): value is CachedResponseEnvelope {
  return typeof value === 'object' && value !== null && INTERNAL_ENVELOPES.has(value as CachedResponseEnvelope);
}

function hasNonIdentityContentEncoding(contentEncoding: string | null): boolean {
  if (!contentEncoding) {
    return false;
  }
  return contentEncoding
    .split(',')
    .map((part) => part.trim().toLowerCase())
    .some((part) => part.length > 0 && part !== 'identity');
}

function hasNonUtf8Charset(contentType: string | null): boolean {
  if (!contentType) {
    return false;
  }
  const params = contentType.split(';').slice(1);
  for (const param of params) {
    const eqIndex = param.indexOf('=');
    if (eqIndex === -1) {
      continue;
    }
    const name = param.slice(0, eqIndex).trim().toLowerCase();
    if (name !== 'charset') {
      continue;
    }
    let value = param.slice(eqIndex + 1).trim();
    if (value.length >= 2 && value.startsWith('"') && value.endsWith('"')) {
      value = value.slice(1, -1).trim();
    }
    const normalized = value.toLowerCase();
    if (normalized !== 'utf-8' && normalized !== 'utf8') {
      return true;
    }
  }
  return false;
}

/** True when a content type carries text that survives a UTF-8 round-trip. */
export function isTextualContentType(contentType: string | null): boolean {
  if (!contentType) {
    // A Response without an explicit content-type defaults to `text/plain;charset=UTF-8`.
    return true;
  }
  return TEXTUAL_CONTENT_TYPE.test(contentType);
}

/** True when a value has the shape of a {@link CachedResponseEnvelope}. */
export function isCachedResponseEnvelope(value: unknown): value is CachedResponseEnvelope {
  if (typeof value !== 'object' || value === null) {
    return false;
  }
  const candidate = value as Partial<CachedResponseEnvelope>;
  return (
    candidate.v === 1 &&
    typeof candidate.status === 'number' &&
    Number.isInteger(candidate.status) &&
    candidate.status >= 100 &&
    candidate.status <= 599 &&
    typeof candidate.statusText === 'string' &&
    typeof candidate.body === 'string' &&
    (candidate.bodyEncoding === 'utf8' || candidate.bodyEncoding === 'base64') &&
    Array.isArray(candidate.headers) &&
    candidate.headers.every(
      (entry) =>
        Array.isArray(entry) && entry.length === 2 && typeof entry[0] === 'string' && typeof entry[1] === 'string'
    )
  );
}

/**
 * Only 2xx responses whose headers allow sharing ({@link hasShareableHeaders}) may be stored.
 */
export function isCacheableResponse(response: Response): boolean {
  return response.status >= 200 && response.status <= 299 && hasShareableHeaders(response);
}

/**
 * True for a response without `Set-Cookie`, without `cache-control: no-store`/`private`, and whose
 * `Vary` names nothing but `Accept-Encoding` (and when it does name `Accept-Encoding`, does not
 * carry a non-identity `Content-Encoding` that would poison `Accept-Encoding: identity` clients).
 * Cache keys never include request headers, so a response that varies on one (`Vary: *`,
 * `Accept-Language`, `Cookie`, ...) is not shared.
 */
export function hasShareableHeaders(response: Response): boolean {
  if (response.headers.has('set-cookie')) {
    return false;
  }
  const cacheControl = response.headers.get('cache-control');
  if (cacheControl) {
    const normalized = cacheControl.toLowerCase();
    if (normalized.includes('no-store') || normalized.includes('private')) {
      return false;
    }
  }
  const vary = response.headers.get('vary');
  if (vary) {
    let variesOnAcceptEncoding = false;
    for (const field of vary.split(',')) {
      const name = field.trim().toLowerCase();
      if (name === 'accept-encoding') {
        variesOnAcceptEncoding = true;
      } else if (name !== '') {
        return false;
      }
    }
    if (variesOnAcceptEncoding && hasNonIdentityContentEncoding(response.headers.get('content-encoding'))) {
      return false;
    }
  }
  return true;
}

/** Reads the (already buffered) response into a JSON-serializable envelope. */
export async function responseToEnvelope(response: Response): Promise<CachedResponseEnvelope> {
  const headers: [string, string][] = [...response.headers.entries()];
  const bytes = new Uint8Array(await response.arrayBuffer());
  const contentType = response.headers.get('content-type');
  const contentEncoding = response.headers.get('content-encoding');

  if (
    !hasNonIdentityContentEncoding(contentEncoding) &&
    !hasNonUtf8Charset(contentType) &&
    isTextualContentType(contentType)
  ) {
    try {
      return brandInternalEnvelope({
        v: 1,
        status: response.status,
        statusText: response.statusText,
        headers,
        body: UTF8_FATAL_DECODER.decode(bytes),
        bodyEncoding: 'utf8',
      });
    } catch {
      // Invalid UTF-8 byte sequence (e.g. binary payload without a Content-Type header):
      // fall through to lossless base64 encoding.
    }
  }

  return brandInternalEnvelope({
    v: 1,
    status: response.status,
    statusText: response.statusText,
    headers,
    body: Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString('base64'),
    bodyEncoding: 'base64',
  });
}

/** Rebuilds a NEW `Response` from an envelope; safe to call once per cache hit. */
export function envelopeToResponse(envelope: CachedResponseEnvelope): Response {
  const body: Uint8Array | string | null = NULL_BODY_STATUSES.has(envelope.status)
    ? null
    : envelope.bodyEncoding === 'base64'
      ? Buffer.from(envelope.body, 'base64')
      : envelope.body;

  return new Response(body, {
    status: envelope.status,
    statusText: envelope.statusText,
    headers: envelope.headers,
  });
}
