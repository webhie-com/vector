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
 * and serves `envelope`; cache handlers see a rejected factory promise and store nothing.
 */
export class UncacheableResult extends Error {
  constructor(public envelope: CachedResponseEnvelope) {
    super('Response is not cacheable');
    this.name = 'UncacheableResult';
  }
}

const TEXTUAL_CONTENT_TYPE =
  /^(text\/|application\/(json|xml|xhtml\+xml|javascript|ecmascript|x-www-form-urlencoded|sql|rtf)|[\w.+-]+\/[\w.+-]*\+(json|xml))/i;

const NULL_BODY_STATUSES = new Set([101, 204, 205, 304]);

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
    typeof candidate.body === 'string' &&
    Array.isArray(candidate.headers)
  );
}

/** Only 2xx responses without `Set-Cookie` and without `cache-control: no-store`/`private` may be stored. */
export function isCacheableResponse(response: Response): boolean {
  if (response.status < 200 || response.status > 299) {
    return false;
  }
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
  return true;
}

/** Reads the (already buffered) response into a JSON-serializable envelope. */
export async function responseToEnvelope(response: Response): Promise<CachedResponseEnvelope> {
  const headers: [string, string][] = [...response.headers.entries()];
  const bytes = new Uint8Array(await response.arrayBuffer());

  if (isTextualContentType(response.headers.get('content-type'))) {
    return {
      v: 1,
      status: response.status,
      statusText: response.statusText,
      headers,
      body: new TextDecoder().decode(bytes),
      bodyEncoding: 'utf8',
    };
  }

  return {
    v: 1,
    status: response.status,
    statusText: response.statusText,
    headers,
    body: Buffer.from(bytes).toString('base64'),
    bodyEncoding: 'base64',
  };
}

/** Rebuilds a NEW `Response` from an envelope; safe to call once per cache hit. */
export function envelopeToResponse(envelope: CachedResponseEnvelope): Response {
  const body: Uint8Array | string =
    envelope.bodyEncoding === 'base64' ? Uint8Array.from(Buffer.from(envelope.body, 'base64')) : envelope.body;

  return new Response(NULL_BODY_STATUSES.has(envelope.status) ? null : body, {
    status: envelope.status,
    statusText: envelope.statusText,
    headers: envelope.headers,
  });
}
