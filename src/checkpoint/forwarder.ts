import { logger } from '../utils/logger';
import type { BunFetchInit } from './types';

export const CHECKPOINT_CONTEXT_HEADER = 'x-vector-checkpoint-context';
export const CHECKPOINT_CONTEXT_FRAME_HEADER = 'x-vector-checkpoint-context-frame';
export const CHECKPOINT_AUTH_HEADER = 'x-vector-checkpoint-auth';
export const CHECKPOINT_ROUTE_HEADER = 'x-vector-checkpoint-route';

/** Bundles published with `readyProtocol >= 3` receive context as a body frame, never as a header. */
export const CHECKPOINT_FRAME_CONTEXT_PROTOCOL = 3;

/** Bundles published with `readyProtocol >= 4` enforce the per-spawn `x-vector-checkpoint-auth` secret. */
export const CHECKPOINT_CONTEXT_AUTH_PROTOCOL = 4;

/**
 * Bun's HTTP parser rejects request headers above ~16 KiB with a bare `431`. Legacy bundles
 * still read context from a header, so the parent returns a JSON `413` before exceeding this
 * conservative 12 KiB budget.
 */
export const LEGACY_CONTEXT_HEADER_LIMIT_BYTES = 12 * 1024;

/** Maximum serialized byte length for the prepended IPC context frame (1 MiB, matching child headroom). */
export const MAX_CONTEXT_FRAME_BYTES = 1024 * 1024;

export type CheckpointContextPayload = Record<string, unknown>;

const DEFAULT_FORWARD_TIMEOUT_MS = 30_000;
// `fetch` error codes for a child socket that is gone or has nobody listening: Bun 1.4.5 reports
// `ECONNREFUSED` (a stale socket file) or `ENOENT` (no socket file), Bun 1.4.0 (the `engines.bun`
// floor) reports `FailedToOpenSocket` for both.
const UNREACHABLE_CODES = new Set(['ECONNREFUSED', 'ENOENT', 'FailedToOpenSocket']);
const FORWARD_FRAME_KEYS = ['metadata', 'authUser', 'validatedInput'] as const;
const STRICT_NON_NEGATIVE_INT = /^\d+$/;

export class CheckpointConnectionError extends Error {
  readonly code: string;
  constructor(code: string, message?: string) {
    super(message ?? `Checkpoint socket unreachable: ${code}`);
    this.name = 'CheckpointConnectionError';
    this.code = code;
  }
}

export interface CheckpointForwarderOptions {
  /**
   * Milliseconds allowed for the child to return response HEADERS (streams/SSE keep flowing
   * afterwards). `0` disables the timeout. Default: 30000.
   */
  forwardTimeoutMs?: number;
}

export interface CheckpointForwardOptions {
  /** Manifest `readyProtocol` of the target bundle; `>= 3` selects the body-frame transport. */
  contextProtocol?: number;
  /** Per-spawn secret sent as `x-vector-checkpoint-auth` (`readyProtocol >= 4` children enforce it). */
  secret?: string;
  /** Matched live route (`METHOD routePath`, e.g. `GET /users/:id`) sent in `x-vector-checkpoint-route` (VEC-93). */
  matchedRoute?: string;
  /** Optional callback invoked when the forward headers timeout fires (before returning 504). */
  onTimeout?: () => void;
}

export class CheckpointForwarder {
  private readonly forwardTimeoutMs: number;

  constructor(options: CheckpointForwarderOptions = {}) {
    this.forwardTimeoutMs = options.forwardTimeoutMs ?? DEFAULT_FORWARD_TIMEOUT_MS;
  }

  async forward(
    request: Request,
    socketPath: string,
    contextPayload?: CheckpointContextPayload,
    forwardOptions: CheckpointForwardOptions = {}
  ): Promise<Response> {
    const isFrameCapable = (forwardOptions.contextProtocol ?? 1) >= CHECKPOINT_FRAME_CONTEXT_PROTOCOL;
    const useFrameContext = isFrameCapable && request.method !== 'GET' && request.method !== 'HEAD';

    // `content` and `state` never travel to frame-capable bundles: POST/PUT/etc. use the
    // body frame (filtered to `FORWARD_FRAME_KEYS`), and GET/HEAD use the header filtered
    // to the same keys so non-serializable or large `ctx.state` cannot break GET/HEAD.
    // Legacy bundles (`contextProtocol < 3`) keep the full header payload (guarded by the 12 KiB 413 below).
    const headerPayload = useFrameContext
      ? undefined
      : isFrameCapable
        ? pickForwardContextPayload(contextPayload)
        : contextPayload;
    let encodedContext: string | null;
    let frame: Uint8Array | null = null;

    try {
      encodedContext = encodeCheckpointContext(headerPayload);
      if (useFrameContext) {
        frame = encodeContextFrame(contextPayload);
      }
    } catch {
      // BigInt/cycles: never forward a half-serialized (or client-forged) context.
      return jsonError(500, 'Failed to serialize checkpoint context');
    }

    if (!useFrameContext && encodedContext && encodedContext.length > LEGACY_CONTEXT_HEADER_LIMIT_BYTES) {
      return jsonError(413, 'Checkpoint context too large');
    }

    if (useFrameContext && frame && frame.byteLength > MAX_CONTEXT_FRAME_BYTES) {
      return jsonError(413, 'Checkpoint context frame too large');
    }

    const headers = buildForwardHeaders(
      request.headers,
      encodedContext,
      forwardOptions.secret,
      forwardOptions.matchedRoute
    );
    let body: ReadableStream<Uint8Array> | null | undefined = request.body;
    let duplex: 'half' | undefined = request.body ? 'half' : undefined;

    if (useFrameContext && frame) {
      headers.set(CHECKPOINT_CONTEXT_FRAME_HEADER, String(frame.byteLength));
      setForwardedContentLength(headers, request.headers.get('content-length'), frame.byteLength);
      body = prependFrame(frame, request.body);
      duplex = 'half';
    }

    let timeoutController: AbortController | undefined;
    let timeoutTimer: ReturnType<typeof setTimeout> | undefined;
    let timedOut = false;

    if (this.forwardTimeoutMs > 0) {
      const controller = new AbortController();
      timeoutController = controller;
      timeoutTimer = setTimeout(() => {
        timedOut = true;
        controller.abort();
      }, this.forwardTimeoutMs);
      if (typeof timeoutTimer.unref === 'function') {
        timeoutTimer.unref();
      }
    }

    const signal = timeoutController ? AbortSignal.any([timeoutController.signal, request.signal]) : request.signal;
    const forwardUrl = toForwardUrl(request.url);

    try {
      const init: BunFetchInit = {
        method: request.method,
        headers,
        body,
        unix: socketPath,
        // Never follow redirects from the child: following would leak internal auth/context
        // headers (SSRF) or fail on relative Location headers over a Unix socket.
        redirect: 'manual',
        // Keep the child's `content-encoding`/`content-length` intact: auto-decompression
        // would rewrite the body but not the headers.
        decompress: false,
        signal,
        duplex,
      };
      const response = await fetch(forwardUrl, init);
      // Clear the headers timeout as soon as response headers arrive so SSE/streaming
      // bodies can flow indefinitely without being aborted mid-stream.
      if (timeoutTimer !== undefined) {
        clearTimeout(timeoutTimer);
        timeoutTimer = undefined;
      }

      // Clone the response so headers are mutable (fetch returns immutable headers).
      // This is required because the parent server applies CORS headers after forwarding.
      const responseHeaders = new Headers(response.headers);
      stripHopByHopHeaders(responseHeaders);
      // A chunked HEAD response stands for a GET whose streamed body has no known length. Keep it
      // chunked: with no framing header, the parent's server would send `content-length: 0` for the
      // empty body (VEC-143).
      if (request.method === 'HEAD' && response.headers.has('transfer-encoding')) {
        responseHeaders.set('transfer-encoding', 'chunked');
      }

      return new Response(response.body, {
        status: response.status,
        statusText: response.statusText,
        headers: responseHeaders,
      });
    } catch (error) {
      if (timedOut && !request.signal.aborted) {
        forwardOptions.onTimeout?.();
        return jsonError(504, 'Checkpoint timed out');
      }

      const code = extractErrorCode(error);
      if (code && UNREACHABLE_CODES.has(code)) {
        // Surface unreachable-child errors to the gateway (which invalidates and
        // retries/reports) instead of building a 503 here.
        throw new CheckpointConnectionError(code);
      }
      logger.error('[CheckpointForwarder] Forward failed:', error);
      return jsonError(503, 'Checkpoint unavailable');
    } finally {
      if (timeoutTimer !== undefined) {
        clearTimeout(timeoutTimer);
        timeoutTimer = undefined;
      }
    }
  }
}

function extractErrorCode(error: unknown): string | null {
  if (error && typeof error === 'object') {
    const record = error as Record<string, unknown>;
    for (const key of ['code', 'errno']) {
      const value = record[key];
      if (typeof value === 'string' && value.length > 0) {
        return value;
      }
    }
  }
  return null;
}

function buildForwardHeaders(
  source: Headers,
  encodedContext: string | null,
  secret?: string,
  matchedRoute?: string
): Headers {
  const headers = new Headers(source);
  stripHopByHopHeaders(headers);

  // Client-supplied control headers never survive into the child (CKPT-10, VEC-93): delete first,
  // then set only what the parent actually produced.
  headers.delete(CHECKPOINT_CONTEXT_HEADER);
  headers.delete(CHECKPOINT_CONTEXT_FRAME_HEADER);
  headers.delete(CHECKPOINT_AUTH_HEADER);
  headers.delete(CHECKPOINT_ROUTE_HEADER);

  if (secret) {
    headers.set(CHECKPOINT_AUTH_HEADER, secret);
  }

  if (encodedContext) {
    headers.set(CHECKPOINT_CONTEXT_HEADER, encodedContext);
  }

  if (matchedRoute) {
    headers.set(CHECKPOINT_ROUTE_HEADER, matchedRoute);
  }

  return headers;
}

function stripHopByHopHeaders(headers: Headers): void {
  const connectionValue = headers.get('connection');
  if (connectionValue) {
    for (const token of connectionValue.split(',')) {
      const normalized = token.trim().toLowerCase();
      if (normalized) {
        headers.delete(normalized);
      }
    }
  }

  headers.delete('connection');
  headers.delete('keep-alive');
  headers.delete('proxy-authenticate');
  headers.delete('proxy-authorization');
  headers.delete('te');
  headers.delete('trailer');
  headers.delete('transfer-encoding');
  headers.delete('upgrade');
}

function isSerializableContextValue(value: unknown): boolean {
  return typeof value !== 'function' && typeof value !== 'symbol' && value !== undefined;
}

function encodeCheckpointContext(contextPayload?: CheckpointContextPayload): string | null {
  if (!contextPayload) {
    return null;
  }

  const keys = Object.keys(contextPayload);
  if (keys.length === 0) {
    return null;
  }

  // Throws on BigInt/cycles: `forward()` maps this to a 500 and never forwards (CKPT-10).
  return Buffer.from(JSON.stringify(contextPayload), 'utf-8').toString('base64url');
}

/**
 * Rewrites `https:` to `http:` before forwarding over the plain-HTTP Unix domain socket
 * so TLS-terminated incoming requests do not fail with `EPROTO`.
 */
function toForwardUrl(url: string): string {
  return url.replace(/^https:/i, 'http:');
}

function pickForwardContextPayload(contextPayload?: CheckpointContextPayload): Record<string, unknown> {
  const picked: Record<string, unknown> = {};
  if (!contextPayload) {
    return picked;
  }
  for (const key of FORWARD_FRAME_KEYS) {
    if (Object.prototype.hasOwnProperty.call(contextPayload, key) && isSerializableContextValue(contextPayload[key])) {
      picked[key] = contextPayload[key];
    }
  }
  return picked;
}

/**
 * Encodes the parent-side context (`metadata`/`authUser`/`validatedInput`, never `content`)
 * as the length-prefixed JSON frame placed at the start of the forwarded body.
 */
function encodeContextFrame(contextPayload?: CheckpointContextPayload): Uint8Array {
  const framePayload = pickForwardContextPayload(contextPayload);

  // Throws on BigInt/cycles: `forward()` maps this to a 500 and never forwards (CKPT-10).
  return new TextEncoder().encode(JSON.stringify(framePayload));
}

function parseStrictContentLength(raw: string | null): number | null {
  if (raw === null || !STRICT_NON_NEGATIVE_INT.test(raw)) {
    return null;
  }
  const parsed = Number(raw);
  return Number.isSafeInteger(parsed) ? parsed : null;
}

function setForwardedContentLength(headers: Headers, originalLength: string | null, frameLength: number): void {
  const declared = parseStrictContentLength(originalLength);
  if (declared !== null && Number.isSafeInteger(declared + frameLength)) {
    headers.set('content-length', String(declared + frameLength));
  } else {
    headers.delete('content-length');
  }
}

function prependFrame(frame: Uint8Array, body: ReadableStream<Uint8Array> | null): ReadableStream<Uint8Array> {
  if (!body) {
    return new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(frame);
        controller.close();
      },
    });
  }

  const reader = body.getReader();
  let frameSent = false;

  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      if (!frameSent) {
        frameSent = true;
        controller.enqueue(frame);
        return;
      }
      const { done, value } = await reader.read();
      if (done) {
        controller.close();
      } else if (value) {
        controller.enqueue(value);
      }
    },
    cancel(reason) {
      return reader.cancel(reason);
    },
  });
}

function jsonError(status: number, message: string): Response {
  return new Response(JSON.stringify({ error: true, message, statusCode: status }), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}
