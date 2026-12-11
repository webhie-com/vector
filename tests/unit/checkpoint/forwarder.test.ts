import { describe, expect, it } from 'bun:test';
import {
  CHECKPOINT_AUTH_HEADER,
  CHECKPOINT_CONTEXT_FRAME_HEADER,
  CHECKPOINT_CONTEXT_HEADER,
  CHECKPOINT_ROUTE_HEADER,
  CheckpointConnectionError,
  CheckpointForwarder,
  LEGACY_CONTEXT_HEADER_LIMIT_BYTES,
  MAX_CONTEXT_FRAME_BYTES,
} from '../../../src/checkpoint/forwarder';

type FetchFn = typeof globalThis.fetch;

interface CapturedFetchCall {
  url: string;
  init: RequestInit & { unix?: string; decompress?: boolean; duplex?: string };
  headers: Headers;
  bodyBytes: Uint8Array | null;
}

/** Runs `fn` with `globalThis.fetch` replaced by `stub`, restoring the original afterwards. */
async function withMockFetch<T>(
  stub: (input: string | Request | URL, init?: RequestInit) => Promise<Response> | Response,
  fn: () => Promise<T>
): Promise<T> {
  const original = globalThis.fetch;
  globalThis.fetch = stub as FetchFn;
  try {
    return await fn();
  } finally {
    globalThis.fetch = original;
  }
}

async function readStream(stream: ReadableStream<Uint8Array>): Promise<Uint8Array> {
  const chunks: Uint8Array[] = [];
  let total = 0;
  for await (const chunk of stream) {
    chunks.push(chunk);
    total += chunk.byteLength;
  }
  const combined = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    combined.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return combined;
}

describe('CheckpointConnectionError', () => {
  it('sets code, name, and default or custom message', () => {
    const def = new CheckpointConnectionError('ECONNREFUSED');
    expect(def).toBeInstanceOf(Error);
    expect(def.name).toBe('CheckpointConnectionError');
    expect(def.code).toBe('ECONNREFUSED');
    expect(def.message).toBe('Checkpoint socket unreachable: ECONNREFUSED');

    const custom = new CheckpointConnectionError('ENOENT', 'socket missing');
    expect(custom.code).toBe('ENOENT');
    expect(custom.message).toBe('socket missing');
  });
});

describe('CheckpointForwarder.forward() HEAD framing (VEC-143)', () => {
  it('keeps transfer-encoding: chunked on HEAD while stripping other hop-by-hop headers, and strips it on GET', async () => {
    const forwarder = new CheckpointForwarder({ forwardTimeoutMs: 5_000 });
    const seenMethods: string[] = [];
    const seenAuth: Array<string | null> = [];

    await withMockFetch(
      (_input, init) => {
        seenMethods.push(init?.method ?? 'GET');
        seenAuth.push(new Headers(init?.headers).get(CHECKPOINT_AUTH_HEADER));
        return new Response(null, {
          status: 200,
          headers: {
            'content-type': 'text/plain; charset=utf-8',
            'transfer-encoding': 'chunked',
            connection: 'keep-alive, x-hop-secret',
            'keep-alive': 'timeout=5',
            'x-hop-secret': 'strip-me',
            'x-served-from': 'checkpoint',
          },
        });
      },
      async () => {
        const headRes = await forwarder.forward(
          new Request('http://localhost/stream', { method: 'HEAD' }),
          '/tmp/test-ckpt.sock',
          { metadata: { env: 'test' } },
          { contextProtocol: 4, secret: 'spawn-secret' }
        );
        expect(headRes.status).toBe(200);
        expect(headRes.headers.get('transfer-encoding')).toBe('chunked');
        expect(headRes.headers.get('content-length')).toBeNull();
        expect(headRes.headers.get('connection')).toBeNull();
        expect(headRes.headers.get('keep-alive')).toBeNull();
        expect(headRes.headers.get('x-hop-secret')).toBeNull();
        expect(headRes.headers.get('x-served-from')).toBe('checkpoint');

        const getRes = await forwarder.forward(
          new Request('http://localhost/stream', { method: 'GET' }),
          '/tmp/test-ckpt.sock',
          { metadata: { env: 'test' } },
          { contextProtocol: 4, secret: 'spawn-secret' }
        );
        expect(getRes.status).toBe(200);
        expect(getRes.headers.get('transfer-encoding')).toBeNull();
        expect(getRes.headers.get('connection')).toBeNull();
        expect(getRes.headers.get('x-hop-secret')).toBeNull();
        expect(getRes.headers.get('x-served-from')).toBe('checkpoint');
      }
    );

    expect(seenMethods).toEqual(['HEAD', 'GET']);
    expect(seenAuth).toEqual(['spawn-secret', 'spawn-secret']);
  });

  it('preserves Content-Length on HEAD without adding Transfer-Encoding', async () => {
    const forwarder = new CheckpointForwarder({ forwardTimeoutMs: 0 });

    await withMockFetch(
      () =>
        new Response(null, {
          status: 200,
          headers: {
            'content-type': 'application/json',
            'content-length': '42',
            'content-encoding': 'gzip',
          },
        }),
      async () => {
        const res = await forwarder.forward(
          new Request('http://localhost/data', { method: 'HEAD' }),
          '/tmp/test-ckpt.sock',
          undefined,
          { contextProtocol: 4 }
        );
        expect(res.status).toBe(200);
        expect(res.headers.get('content-length')).toBe('42');
        expect(res.headers.get('content-encoding')).toBe('gzip');
        expect(res.headers.get('transfer-encoding')).toBeNull();
      }
    );
  });
});

describe('CheckpointForwarder context transport, framing, headers, and errors', () => {
  it('prepends filtered JSON context frame for frame-capable POST with body and adjusts content-length', async () => {
    const forwarder = new CheckpointForwarder();
    let captured: CapturedFetchCall | undefined;

    await withMockFetch(
      async (input, init) => {
        const headers = new Headers(init?.headers);
        const bodyBytes =
          init?.body instanceof ReadableStream ? await readStream(init.body as ReadableStream<Uint8Array>) : null;
        captured = {
          url: String(input),
          init: init as CapturedFetchCall['init'],
          headers,
          bodyBytes,
        };
        return new Response('created', { status: 201 });
      },
      async () => {
        const payload = 'hello-body';
        const req = new Request('https://api.example.com/items?a=1', {
          method: 'POST',
          headers: {
            'content-length': String(payload.length),
            'content-type': 'text/plain',
            connection: 'x-strip-me, ',
            'x-strip-me': 'gone',
            [CHECKPOINT_CONTEXT_HEADER]: 'forged-context',
            [CHECKPOINT_CONTEXT_FRAME_HEADER]: '999',
            [CHECKPOINT_AUTH_HEADER]: 'forged-secret',
            'X-Vector-Checkpoint-Route': 'GET /users/admin',
          },
          body: payload,
        });
        const res = await forwarder.forward(
          req,
          '/tmp/ckpt.sock',
          {
            metadata: { traceId: 't1' },
            authUser: { id: 'u1' },
            validatedInput: { body: { ok: true } },
            content: 'must-not-forward',
            state: { fn: () => {} },
            ignoredFn: () => {},
          },
          { contextProtocol: 4, secret: 'real-secret', matchedRoute: 'POST /items' }
        );
        expect(res.status).toBe(201);
        expect(await res.text()).toBe('created');
      }
    );

    expect(captured).toBeDefined();
    // https: is rewritten to http: for plain Unix domain socket transport
    expect(captured!.url).toBe('http://api.example.com/items?a=1');
    expect(captured!.init.unix).toBe('/tmp/ckpt.sock');
    expect(captured!.init.redirect).toBe('manual');
    expect(captured!.init.decompress).toBe(false);
    expect(captured!.init.duplex).toBe('half');
    expect(captured!.headers.get(CHECKPOINT_AUTH_HEADER)).toBe('real-secret');
    expect(captured!.headers.get(CHECKPOINT_ROUTE_HEADER)).toBe('POST /items');
    expect(captured!.headers.get(CHECKPOINT_CONTEXT_HEADER)).toBeNull();
    expect(captured!.headers.get('x-strip-me')).toBeNull();

    const frameLen = Number(captured!.headers.get(CHECKPOINT_CONTEXT_FRAME_HEADER));
    expect(frameLen).toBeGreaterThan(0);
    expect(captured!.headers.get('content-length')).toBe(String(frameLen + 'hello-body'.length));

    const decoder = new TextDecoder();
    const frameJson = JSON.parse(decoder.decode(captured!.bodyBytes!.slice(0, frameLen)));
    const restBody = decoder.decode(captured!.bodyBytes!.slice(frameLen));
    expect(frameJson).toEqual({
      metadata: { traceId: 't1' },
      authUser: { id: 'u1' },
      validatedInput: { body: { ok: true } },
    });
    expect(restBody).toBe('hello-body');
  });

  it('prepends context frame when POST has no body and deletes invalid/unsafe content-length', async () => {
    const forwarder = new CheckpointForwarder({ forwardTimeoutMs: 0 });
    const capturedLengths: Array<string | null> = [];
    const capturedBodies: string[] = [];

    await withMockFetch(
      async (_input, init) => {
        const headers = new Headers(init?.headers);
        capturedLengths.push(headers.get('content-length'));
        const bytes = await readStream(init?.body as ReadableStream<Uint8Array>);
        capturedBodies.push(new TextDecoder().decode(bytes));
        return new Response('ok');
      },
      async () => {
        // Missing content-length + null body
        await forwarder.forward(
          new Request('http://localhost/empty', { method: 'POST' }),
          '/tmp/ckpt.sock',
          undefined,
          { contextProtocol: 3 }
        );
        // Non-numeric content-length
        await forwarder.forward(
          new Request('http://localhost/bad-cl', { method: 'PUT', headers: { 'content-length': 'abc' } }),
          '/tmp/ckpt.sock',
          { metadata: { k: 1 } },
          { contextProtocol: 3 }
        );
        // Unsafe integer content-length (overflows MAX_SAFE_INTEGER)
        await forwarder.forward(
          new Request('http://localhost/huge-cl', {
            method: 'PATCH',
            headers: { 'content-length': '999999999999999999999999' },
          }),
          '/tmp/ckpt.sock',
          { metadata: { k: 2 } },
          { contextProtocol: 3 }
        );
      }
    );

    expect(capturedLengths).toEqual([null, null, null]);
    expect(capturedBodies).toEqual(['{}', '{"metadata":{"k":1}}', '{"metadata":{"k":2}}']);
  });

  it('cancelling the framed request stream cancels the underlying body reader', async () => {
    const forwarder = new CheckpointForwarder({ forwardTimeoutMs: 0 });
    let cancelReason: unknown;
    const sourceBody = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode('chunk-1'));
      },
      cancel(reason) {
        cancelReason = reason;
      },
    });

    await withMockFetch(
      async (_input, init) => {
        const stream = init?.body as ReadableStream<Uint8Array>;
        const reader = stream.getReader();
        // Read just the prepended frame, then cancel before consuming sourceBody.
        await reader.read();
        await reader.cancel('downstream-abort');
        return new Response('aborted', { status: 499 });
      },
      async () => {
        const req = new Request('http://localhost/stream-cancel', {
          method: 'POST',
          body: sourceBody,
        });
        const res = await forwarder.forward(req, '/tmp/ckpt.sock', { metadata: { a: 1 } }, { contextProtocol: 4 });
        expect(res.status).toBe(499);
      }
    );

    expect(cancelReason).toBe('downstream-abort');
  });

  it('sends filtered header context for frame-capable GET and full header context for legacy protocol', async () => {
    const forwarder = new CheckpointForwarder({ forwardTimeoutMs: 0 });
    const seenContextHeaders: Array<string | null> = [];

    await withMockFetch(
      (_input, init) => {
        seenContextHeaders.push(new Headers(init?.headers).get(CHECKPOINT_CONTEXT_HEADER));
        return new Response('ok');
      },
      async () => {
        // Frame-capable GET with non-serializable state/content + symbol/function in metadata-siblings
        await forwarder.forward(
          new Request('http://localhost/get-framed', { method: 'GET' }),
          '/tmp/ckpt.sock',
          {
            metadata: { role: 'reader' },
            authUser: undefined,
            content: BigInt(1),
            state: { circular: true },
          },
          { contextProtocol: 4 }
        );
        // Frame-capable GET with empty picked context omits header
        await forwarder.forward(
          new Request('http://localhost/get-empty', { method: 'GET' }),
          '/tmp/ckpt.sock',
          { state: { onlyState: true } },
          { contextProtocol: 4 }
        );
        // Legacy protocol (< 3) sends full context in header
        await forwarder.forward(
          new Request('http://localhost/legacy', { method: 'POST', body: 'hi' }),
          '/tmp/ckpt.sock',
          { customLegacy: 'yes', metadata: { v: 1 } },
          { contextProtocol: 1 }
        );
      }
    );

    expect(JSON.parse(Buffer.from(seenContextHeaders[0]!, 'base64url').toString('utf8'))).toEqual({
      metadata: { role: 'reader' },
    });
    expect(seenContextHeaders[1]).toBeNull();
    expect(JSON.parse(Buffer.from(seenContextHeaders[2]!, 'base64url').toString('utf8'))).toEqual({
      customLegacy: 'yes',
      metadata: { v: 1 },
    });
  });

  it('returns 500 JSON without calling fetch when context serialization throws (legacy and frame paths)', async () => {
    const forwarder = new CheckpointForwarder({ forwardTimeoutMs: 0 });
    let fetchCalled = false;

    await withMockFetch(
      () => {
        fetchCalled = true;
        return new Response('should-not-run');
      },
      async () => {
        const legacyRes = await forwarder.forward(
          new Request('http://localhost/legacy-bigint', { method: 'GET' }),
          '/tmp/ckpt.sock',
          { bad: BigInt(42) },
          { contextProtocol: 1 }
        );
        expect(legacyRes.status).toBe(500);
        expect(await legacyRes.json()).toEqual({
          error: true,
          message: 'Failed to serialize checkpoint context',
          statusCode: 500,
        });

        const circular: Record<string, unknown> = {};
        circular.self = circular;
        const frameRes = await forwarder.forward(
          new Request('http://localhost/frame-cycle', { method: 'POST', body: '{}' }),
          '/tmp/ckpt.sock',
          { metadata: circular },
          { contextProtocol: 4 }
        );
        expect(frameRes.status).toBe(500);
        expect(await frameRes.json()).toEqual({
          error: true,
          message: 'Failed to serialize checkpoint context',
          statusCode: 500,
        });
      }
    );

    expect(fetchCalled).toBe(false);
  });

  it('returns 413 JSON without calling fetch when header-encoded context exceeds the 12 KiB budget', async () => {
    const forwarder = new CheckpointForwarder({ forwardTimeoutMs: 0 });
    let fetchCalled = false;

    await withMockFetch(
      () => {
        fetchCalled = true;
        return new Response('should-not-run');
      },
      async () => {
        const huge = 'x'.repeat(LEGACY_CONTEXT_HEADER_LIMIT_BYTES);
        const res = await forwarder.forward(
          new Request('http://localhost/too-large', { method: 'GET' }),
          '/tmp/ckpt.sock',
          { metadata: { huge } },
          { contextProtocol: 4 }
        );
        expect(res.status).toBe(413);
        expect(await res.json()).toEqual({
          error: true,
          message: 'Checkpoint context too large',
          statusCode: 413,
        });
      }
    );

    expect(fetchCalled).toBe(false);
  });

  it('returns 413 JSON without calling fetch when body-framed context exceeds MAX_CONTEXT_FRAME_BYTES', async () => {
    const forwarder = new CheckpointForwarder({ forwardTimeoutMs: 0 });
    let fetchCalled = false;

    await withMockFetch(
      () => {
        fetchCalled = true;
        return new Response('should-not-run');
      },
      async () => {
        const huge = 'x'.repeat(MAX_CONTEXT_FRAME_BYTES + 1);
        const res = await forwarder.forward(
          new Request('http://localhost/too-large-frame', { method: 'POST', body: 'ok' }),
          '/tmp/ckpt.sock',
          { metadata: { huge } },
          { contextProtocol: 4 }
        );
        expect(res.status).toBe(413);
        expect(await res.json()).toEqual({
          error: true,
          message: 'Checkpoint context frame too large',
          statusCode: 413,
        });
      }
    );

    expect(fetchCalled).toBe(false);
  });

  it('returns 504 JSON and invokes onTimeout when the headers timeout fires before the child responds', async () => {
    const forwarder = new CheckpointForwarder({ forwardTimeoutMs: 15 });
    let timeoutNotified = 0;

    await withMockFetch(
      (_input, init) =>
        new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => {
            reject(new DOMException('Aborted', 'AbortError'));
          });
        }),
      async () => {
        const res = await forwarder.forward(
          new Request('http://localhost/slow', { method: 'GET' }),
          '/tmp/ckpt.sock',
          undefined,
          {
            onTimeout: () => {
              timeoutNotified += 1;
            },
          }
        );
        expect(res.status).toBe(504);
        expect(timeoutNotified).toBe(1);
        expect(await res.json()).toEqual({
          error: true,
          message: 'Checkpoint timed out',
          statusCode: 504,
        });
      }
    );
  });

  it('throws CheckpointConnectionError for unreachable socket codes (code and errno)', async () => {
    const forwarder = new CheckpointForwarder({ forwardTimeoutMs: 5_000 });

    for (const errObj of [
      Object.assign(new Error('refused'), { code: 'ECONNREFUSED' }),
      Object.assign(new Error('missing'), { code: 'ENOENT' }),
      { errno: 'FailedToOpenSocket' },
    ]) {
      await withMockFetch(
        () => Promise.reject(errObj),
        async () => {
          await expect(
            forwarder.forward(new Request('http://localhost/down', { method: 'GET' }), '/tmp/ckpt.sock')
          ).rejects.toThrow(CheckpointConnectionError);
        }
      );
    }
  });

  it('returns 503 JSON for unexpected fetch errors, non-object errors, and client-aborted requests', async () => {
    const forwarder = new CheckpointForwarder({ forwardTimeoutMs: 5_000 });

    await withMockFetch(
      () => Promise.reject(new Error('boom')),
      async () => {
        const res = await forwarder.forward(new Request('http://localhost/err'), '/tmp/ckpt.sock');
        expect(res.status).toBe(503);
        expect(await res.json()).toEqual({
          error: true,
          message: 'Checkpoint unavailable',
          statusCode: 503,
        });
      }
    );

    await withMockFetch(
      () => Promise.reject('raw-string-error'),
      async () => {
        const res = await forwarder.forward(new Request('http://localhost/str-err'), '/tmp/ckpt.sock');
        expect(res.status).toBe(503);
      }
    );

    const clientController = new AbortController();
    clientController.abort();
    await withMockFetch(
      () => Promise.reject(new DOMException('Client aborted', 'AbortError')),
      async () => {
        const res = await forwarder.forward(
          new Request('http://localhost/aborted', { signal: clientController.signal }),
          '/tmp/ckpt.sock'
        );
        expect(res.status).toBe(503);
      }
    );
  });

  it('strips client-supplied x-vector-checkpoint-route when matchedRoute is omitted and overwrites it when provided', async () => {
    const forwarder = new CheckpointForwarder({ forwardTimeoutMs: 0 });
    const seenRoutes: Array<string | null> = [];

    await withMockFetch(
      (_input, init) => {
        seenRoutes.push(new Headers(init?.headers).get(CHECKPOINT_ROUTE_HEADER));
        return new Response('ok');
      },
      async () => {
        await forwarder.forward(
          new Request('http://localhost/users/admin', {
            method: 'GET',
            headers: { 'X-Vector-Checkpoint-Route': 'GET /users/admin' },
          }),
          '/tmp/ckpt.sock',
          undefined,
          { contextProtocol: 4 }
        );
        await forwarder.forward(
          new Request('http://localhost/users/admin', {
            method: 'HEAD',
            headers: { 'x-vector-checkpoint-route': 'GET /users/admin' },
          }),
          '/tmp/ckpt.sock',
          undefined,
          { contextProtocol: 4, matchedRoute: 'GET /users/:id' }
        );
      }
    );

    expect(seenRoutes).toEqual([null, 'GET /users/:id']);
  });

  it('allows a context frame whose byte length equals MAX_CONTEXT_FRAME_BYTES exactly', async () => {
    const forwarder = new CheckpointForwarder({ forwardTimeoutMs: 0 });
    const wrapper = '{"metadata":{"pad":""}}';
    const exactPad = 'a'.repeat(MAX_CONTEXT_FRAME_BYTES - Buffer.byteLength(wrapper, 'utf8'));
    const seenFrameHeaders: Array<string | null> = [];

    await withMockFetch(
      (_input, init) => {
        seenFrameHeaders.push(new Headers(init?.headers).get(CHECKPOINT_CONTEXT_FRAME_HEADER));
        return new Response('ok', { status: 200 });
      },
      async () => {
        const res = await forwarder.forward(
          new Request('http://localhost/exact-frame', { method: 'POST', body: 'hi' }),
          '/tmp/ckpt.sock',
          { metadata: { pad: exactPad } },
          { contextProtocol: 4 }
        );
        expect(res.status).toBe(200);
      }
    );

    expect(seenFrameHeaders).toEqual([String(MAX_CONTEXT_FRAME_BYTES)]);
  });
});
