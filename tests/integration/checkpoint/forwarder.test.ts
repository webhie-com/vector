import { afterEach, beforeEach, describe, expect, it, spyOn } from 'bun:test';
import { existsSync, promises as fs, unlinkSync } from 'node:fs';
import { join } from 'node:path';
import {
  CHECKPOINT_AUTH_HEADER,
  CHECKPOINT_CONTEXT_FRAME_HEADER,
  CHECKPOINT_CONTEXT_HEADER,
  CheckpointConnectionError,
  CheckpointForwarder,
} from '../../../src/checkpoint/forwarder';
import { CheckpointGateway } from '../../../src/checkpoint/gateway';
import { createResponse } from '../../../src/http';
import { cleanupDir } from '../../helpers/checkpoint';
import { withTempDir } from '../../helpers/tmp';

const TEST_DIR = await withTempDir('vec-test-forwarder-');
const SOCKET_PATH = join(TEST_DIR, 'test.sock');

function createChunkedTextBody(chunks: string[]): ReadableStream<Uint8Array> {
  const encoder = new TextEncoder();
  return new ReadableStream({
    start(controller) {
      for (const chunk of chunks) {
        controller.enqueue(encoder.encode(chunk));
      }
      controller.close();
    },
  });
}

describe('CheckpointForwarder', () => {
  let forwarder: CheckpointForwarder;
  let server: ReturnType<typeof Bun.serve> | null = null;

  beforeEach(async () => {
    await cleanupDir(TEST_DIR);
    await fs.mkdir(TEST_DIR, { recursive: true });
    forwarder = new CheckpointForwarder();
  });

  afterEach(async () => {
    if (server) {
      server.stop();
      server = null;
    }
    await cleanupDir(TEST_DIR);
  });

  function startSocketServer() {
    if (existsSync(SOCKET_PATH)) {
      unlinkSync(SOCKET_PATH);
    }

    server = Bun.serve({
      unix: SOCKET_PATH,
      routes: {
        '/test': {
          GET: () => Response.json({ message: 'hello from checkpoint' }),
        },
        '/echo-headers': {
          GET: (req: Request) => {
            const headers: Record<string, string> = {};
            req.headers.forEach((value, key) => {
              headers[key] = value;
            });
            return Response.json({ headers });
          },
        },
      },
      fetch() {
        return Response.json({ error: 'not found' }, { status: 404 });
      },
    });
  }

  it('forwards GET request and returns response', async () => {
    startSocketServer();

    const request = new Request('http://localhost/test');
    const response = await forwarder.forward(request, SOCKET_PATH);

    expect(response.status).toBe(200);
    const body = (await response.json()) as { message: string };
    expect(body.message).toBe('hello from checkpoint');
  });

  it('throws CheckpointConnectionError when socket is unreachable', async () => {
    const request = new Request('http://localhost/test');
    const err = await forwarder.forward(request, '/nonexistent/socket.sock').catch((e) => e);
    expect(err).toBeInstanceOf(CheckpointConnectionError);
    // `fetch`'s own code: `FailedToOpenSocket` on Bun 1.4.0 (the engines floor), `ENOENT` later.
    expect(['ECONNREFUSED', 'ENOENT', 'FailedToOpenSocket']).toContain((err as CheckpointConnectionError).code);
  });

  it('strips hop-by-hop headers', async () => {
    expect.hasAssertions();
    const originalFetch = globalThis.fetch;
    let seenHeaders: Headers | null = null;
    (globalThis as any).fetch = async (_url: string, init?: RequestInit) => {
      seenHeaders = new Headers(init?.headers);
      return new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    };

    try {
      const request = new Request('http://localhost/echo-headers', {
        headers: {
          'content-type': 'application/json',
          connection: 'keep-alive, transfer-encoding',
          'keep-alive': 'timeout=5',
          'transfer-encoding': 'chunked',
          'x-custom': 'preserved',
        },
      });

      const response = await forwarder.forward(request, SOCKET_PATH);
      expect(response.status).toBe(200);
      expect(seenHeaders).not.toBeNull();

      // Custom and standard headers are preserved
      expect(seenHeaders!.get('x-custom')).toBe('preserved');
      expect(seenHeaders!.get('content-type')).toBe('application/json');

      // Hop-by-hop headers must be stripped before forwarding
      expect(seenHeaders!.get('connection')).toBeNull();
      expect(seenHeaders!.get('keep-alive')).toBeNull();
      expect(seenHeaders!.get('transfer-encoding')).toBeNull();
    } finally {
      (globalThis as any).fetch = originalFetch;
    }
  });

  it('preserves request method', async () => {
    if (existsSync(SOCKET_PATH)) unlinkSync(SOCKET_PATH);

    server = Bun.serve({
      unix: SOCKET_PATH,
      routes: {
        '/test': {
          POST: async (req: Request) => {
            const body = await req.json();
            return Response.json({ method: 'POST', received: body });
          },
        },
      },
      fetch() {
        return Response.json({ error: 'not found' }, { status: 404 });
      },
    });

    const request = new Request('http://localhost/test', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ data: 'test' }),
    });

    const response = await forwarder.forward(request, SOCKET_PATH);
    const body = (await response.json()) as { method: string; received: unknown };
    expect(body.method).toBe('POST');
    expect(body.received).toEqual({ data: 'test' });
  });

  it('returns response with mutable headers (CORS-safe)', async () => {
    startSocketServer();

    const request = new Request('http://localhost/test');
    const response = await forwarder.forward(request, SOCKET_PATH);

    // Headers must be mutable so applyCors can set CORS headers
    expect(() => response.headers.set('x-test', 'value')).not.toThrow();
    expect(response.headers.get('x-test')).toBe('value');
  });

  it('connection error carries statusCode-style code instead of building a 503', async () => {
    const request = new Request('http://localhost/test');
    const err = await forwarder.forward(request, '/nonexistent/socket.sock').catch((e) => e);
    expect(err).toBeInstanceOf(CheckpointConnectionError);
    expect((err as CheckpointConnectionError).message).toContain('Checkpoint socket unreachable');
  });

  // VEC-131: each code a Bun release on or above the engines floor gives a `fetch` to a gone or
  // stale unix socket. Bun 1.4.0 says `FailedToOpenSocket`, which used to become a 503 instead of
  // reaching the gateway's invalidate-and-respawn path. This checks only that mapping; the
  // respawn and retry itself (CKPT-PROC-002) is covered with real children in gateway.test.ts,
  // which the engines-floor CI leg runs on Bun 1.4.0.
  it.each([
    'ECONNREFUSED',
    'ENOENT',
    'FailedToOpenSocket',
  ])('treats a fetch rejected with code %s as an unreachable socket', async (code) => {
    const fetchSpy = spyOn(globalThis, 'fetch').mockImplementation(
      ((..._args: Parameters<typeof fetch>): Promise<Response> =>
        Promise.reject(Object.assign(new TypeError('Was there a typo in the url or port?'), { code }))) as typeof fetch
    );
    try {
      const err = await forwarder.forward(new Request('http://localhost/test'), '/gone/socket.sock').catch((e) => e);
      expect(err).toBeInstanceOf(CheckpointConnectionError);
      expect((err as CheckpointConnectionError).code).toBe(code);
    } finally {
      fetchSpy.mockRestore();
    }
  });

  it('logs and returns 503 when forward fails with a non-unreachable error', async () => {
    expect.hasAssertions();
    const previousLevel = process.env.VECTOR_LOG_LEVEL;
    process.env.VECTOR_LOG_LEVEL = 'error';
    const errorSpy = spyOn(console, 'error').mockImplementation(() => {});
    const fetchSpy = spyOn(globalThis, 'fetch').mockImplementation(((
      ..._args: Parameters<typeof fetch>
    ): Promise<Response> => {
      throw Object.assign(new Error('permission denied'), { code: 'EACCES' });
    }) as typeof fetch);

    try {
      const request = new Request('http://localhost/test');
      const response = await forwarder.forward(request, '/some/socket.sock');
      expect(response.status).toBe(503);
      const body = await response.json();
      expect(body).toEqual({ error: true, message: 'Checkpoint unavailable', statusCode: 503 });
      expect(errorSpy).toHaveBeenCalledWith('[CheckpointForwarder] Forward failed:', expect.any(Error));
    } finally {
      fetchSpy.mockRestore();
      errorSpy.mockRestore();
      if (previousLevel === undefined) {
        delete process.env.VECTOR_LOG_LEVEL;
      } else {
        process.env.VECTOR_LOG_LEVEL = previousLevel;
      }
    }
  });

  it('forwards DELETE request', async () => {
    if (existsSync(SOCKET_PATH)) unlinkSync(SOCKET_PATH);

    server = Bun.serve({
      unix: SOCKET_PATH,
      routes: {
        '/resource': {
          DELETE: () => new Response(null, { status: 204 }),
        },
      },
      fetch() {
        return Response.json({ error: 'not found' }, { status: 404 });
      },
    });

    const request = new Request('http://localhost/resource', { method: 'DELETE' });
    const response = await forwarder.forward(request, SOCKET_PATH);
    expect(response.status).toBe(204);
  });

  it('preserves response status code from checkpoint', async () => {
    if (existsSync(SOCKET_PATH)) unlinkSync(SOCKET_PATH);

    server = Bun.serve({
      unix: SOCKET_PATH,
      routes: {
        '/created': {
          POST: () => Response.json({ id: 1 }, { status: 201 }),
        },
      },
      fetch() {
        return Response.json({ error: 'not found' }, { status: 404 });
      },
    });

    const request = new Request('http://localhost/created', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'test' }),
    });
    const response = await forwarder.forward(request, SOCKET_PATH);
    expect(response.status).toBe(201);
    const body = (await response.json()) as { id: number };
    expect(body.id).toBe(1);
  });

  it('preserves checkpoint streaming body, statusText, and set-cookie headers', async () => {
    if (existsSync(SOCKET_PATH)) unlinkSync(SOCKET_PATH);

    server = Bun.serve({
      unix: SOCKET_PATH,
      routes: {
        '/stream-options': {
          GET: () =>
            createResponse(206, createChunkedTextBody(['cp-', 'stream']), {
              contentType: 'text/plain; charset=utf-8',
              statusText: 'Partial Content',
              headers: { 'x-checkpoint-stream': '1' },
              cookies: [
                {
                  name: 'checkpoint_session',
                  value: 'abc',
                  path: '/',
                  httpOnly: true,
                  sameSite: 'Lax',
                },
                'theme=dark; Path=/; Max-Age=60',
              ],
            }),
        },
      },
      fetch() {
        return Response.json({ error: 'not found' }, { status: 404 });
      },
    });

    const response = await forwarder.forward(new Request('http://localhost/stream-options'), SOCKET_PATH);

    expect(response.status).toBe(206);
    expect(response.statusText).toBe('Partial Content');
    expect(response.headers.get('content-type')).toBe('text/plain; charset=utf-8');
    expect(response.headers.get('x-checkpoint-stream')).toBe('1');
    expect(await response.text()).toBe('cp-stream');

    const cookies = response.headers.getSetCookie();
    expect(cookies).toHaveLength(2);
    expect(cookies[0]).toContain('checkpoint_session=abc');
    expect(cookies[0]).toContain('Path=/');
    expect(cookies[0]).toContain('HttpOnly');
    expect(cookies[0]).toContain('SameSite=Lax');
    expect(cookies[1]).toBe('theme=dark; Path=/; Max-Age=60');
  });

  it('adds serialized checkpoint context header when payload is provided', async () => {
    expect.hasAssertions();
    const originalFetch = globalThis.fetch;
    let capturedHeader: string | null = null;

    (globalThis as any).fetch = async (_url: string, init?: RequestInit) => {
      capturedHeader = new Headers(init?.headers).get(CHECKPOINT_CONTEXT_HEADER);
      return new Response('ok', { status: 200 });
    };

    try {
      const request = new Request('http://localhost/test');
      const response = await forwarder.forward(request, SOCKET_PATH, {
        traceId: 'trace-123',
        metadata: { fromBefore: true },
      });

      expect(response.status).toBe(200);
      expect(capturedHeader).not.toBeNull();

      const decoded = JSON.parse(Buffer.from(capturedHeader!, 'base64url').toString('utf-8'));
      expect(decoded).toEqual({
        traceId: 'trace-123',
        metadata: { fromBefore: true },
      });
    } finally {
      (globalThis as any).fetch = originalFetch;
    }
  });

  it('does not add checkpoint context header when payload is empty', async () => {
    expect.hasAssertions();
    const originalFetch = globalThis.fetch;
    let capturedHeader: string | null = null;

    (globalThis as any).fetch = async (_url: string, init?: RequestInit) => {
      capturedHeader = new Headers(init?.headers).get(CHECKPOINT_CONTEXT_HEADER);
      return new Response('ok', { status: 200 });
    };

    try {
      const request = new Request('http://localhost/test');
      const response = await forwarder.forward(request, SOCKET_PATH, {});

      expect(response.status).toBe(200);
      expect(capturedHeader).toBeNull();
    } finally {
      (globalThis as any).fetch = originalFetch;
    }
  });

  it('always strips client-supplied context, frame, and auth control headers (CKPT-10)', async () => {
    expect.hasAssertions();
    const originalFetch = globalThis.fetch;
    let seenHeaders: Headers | null = null;

    (globalThis as any).fetch = async (_url: string, init?: RequestInit) => {
      seenHeaders = new Headers(init?.headers);
      return new Response('ok', { status: 200 });
    };

    try {
      const request = new Request('http://localhost/test', {
        headers: {
          [CHECKPOINT_CONTEXT_HEADER]: Buffer.from(JSON.stringify({ authUser: { id: 'admin' } })).toString('base64url'),
          [CHECKPOINT_CONTEXT_FRAME_HEADER]: '999',
          [CHECKPOINT_AUTH_HEADER]: 'forged-secret',
        },
      });

      const response = await forwarder.forward(request, SOCKET_PATH);
      expect(response.status).toBe(200);
      expect(seenHeaders!.get(CHECKPOINT_CONTEXT_HEADER)).toBeNull();
      expect(seenHeaders!.get(CHECKPOINT_CONTEXT_FRAME_HEADER)).toBeNull();
      expect(seenHeaders!.get(CHECKPOINT_AUTH_HEADER)).toBeNull();

      const withSecret = await forwarder.forward(request, SOCKET_PATH, undefined, { secret: 'real-secret' });
      expect(withSecret.status).toBe(200);
      expect(seenHeaders!.get(CHECKPOINT_CONTEXT_HEADER)).toBeNull();
      expect(seenHeaders!.get(CHECKPOINT_CONTEXT_FRAME_HEADER)).toBeNull();
      expect(seenHeaders!.get(CHECKPOINT_AUTH_HEADER)).toBe('real-secret');
    } finally {
      (globalThis as any).fetch = originalFetch;
    }
  });

  it('returns 500 without forwarding when legacy context encoding fails (BigInt)', async () => {
    expect.hasAssertions();
    const fetchSpy = spyOn(globalThis, 'fetch').mockImplementation(((
      ..._args: Parameters<typeof fetch>
    ): Promise<Response> => {
      throw new Error('must not be called');
    }) as typeof fetch);

    try {
      const response = await forwarder.forward(new Request('http://localhost/test'), SOCKET_PATH, {
        authUser: { id: 10n },
      });

      expect(response.status).toBe(500);
      expect(response.headers.get('content-type')).toContain('application/json');
      expect(await response.json()).toEqual({
        error: true,
        message: 'Failed to serialize checkpoint context',
        statusCode: 500,
      });
      expect(fetchSpy).not.toHaveBeenCalled();
    } finally {
      fetchSpy.mockRestore();
    }
  });

  it('returns 500 without forwarding when frame context encoding fails (BigInt, readyProtocol 3)', async () => {
    expect.hasAssertions();
    const fetchSpy = spyOn(globalThis, 'fetch').mockImplementation(((
      ..._args: Parameters<typeof fetch>
    ): Promise<Response> => {
      throw new Error('must not be called');
    }) as typeof fetch);

    try {
      const response = await forwarder.forward(
        new Request('http://localhost/test', { method: 'POST', body: '{}', duplex: 'half' } as any),
        SOCKET_PATH,
        { metadata: { amount: 42n } },
        { contextProtocol: 3 }
      );

      expect(response.status).toBe(500);
      expect(await response.json()).toEqual({
        error: true,
        message: 'Failed to serialize checkpoint context',
        statusCode: 500,
      });
      expect(fetchSpy).not.toHaveBeenCalled();
    } finally {
      fetchSpy.mockRestore();
    }
  });

  it('does not follow external 302 redirects (no SSRF or auth/context leak)', async () => {
    expect.hasAssertions();
    let externalHits = 0;
    const externalServer = Bun.serve({
      port: 0,
      hostname: '127.0.0.1',
      fetch() {
        externalHits += 1;
        return new Response('external-secret-sink', { status: 200 });
      },
    });

    try {
      const externalUrl = `http://127.0.0.1:${externalServer.port}/leak`;
      if (existsSync(SOCKET_PATH)) unlinkSync(SOCKET_PATH);
      server = Bun.serve({
        unix: SOCKET_PATH,
        routes: {
          '/redirect-external': {
            GET: () => new Response(null, { status: 302, headers: { location: externalUrl } }),
          },
        },
        fetch() {
          return new Response('not found', { status: 404 });
        },
      });

      const response = await forwarder.forward(
        new Request('http://localhost/redirect-external'),
        SOCKET_PATH,
        { authUser: { id: 'u1' }, metadata: { token: 'sensitive' } },
        { contextProtocol: 4, secret: 'per-spawn-secret' }
      );

      expect(response.status).toBe(302);
      expect(response.headers.get('location')).toBe(externalUrl);
      expect(externalHits).toBe(0);
    } finally {
      externalServer.stop(true);
    }
  });

  it('returns relative 302 Location: /dest directly without invalidating the child', async () => {
    expect.hasAssertions();
    if (existsSync(SOCKET_PATH)) unlinkSync(SOCKET_PATH);
    server = Bun.serve({
      unix: SOCKET_PATH,
      routes: {
        '/redirect-relative': {
          GET: () => new Response(null, { status: 302, headers: { location: '/dest' } }),
        },
      },
      fetch() {
        return new Response('not found', { status: 404 });
      },
    });

    const invalidated: Array<{ version: string; pid: number }> = [];
    const resolver = {
      getRequestedVersion: () => '1.0.0',
      getCacheKeyOverrideValue: () => null,
      resolve: async () => ({
        version: '1.0.0',
        socketPath: SOCKET_PATH,
        secret: 's',
        pid: 1234,
        contextProtocol: 4,
      }),
      invalidate: (version: string, pid: number) => invalidated.push({ version, pid }),
      getContextProtocol: () => 4,
    };
    const gateway = new CheckpointGateway(resolver as any, forwarder);

    const response = await gateway.handle(
      new Request('http://localhost/redirect-relative', {
        headers: { 'x-vector-checkpoint-version': '1.0.0' },
      })
    );

    expect(response).not.toBeNull();
    expect(response!.status).toBe(302);
    expect(response!.headers.get('location')).toBe('/dest');
    expect(invalidated).toEqual([]);
  });

  it('rewrites https: scheme to http: before forwarding over the Unix socket', async () => {
    if (existsSync(SOCKET_PATH)) unlinkSync(SOCKET_PATH);
    server = Bun.serve({
      unix: SOCKET_PATH,
      routes: {
        '/path': {
          GET: (req: Request) =>
            Response.json({
              url: req.url,
              host: req.headers.get('host'),
            }),
        },
      },
      fetch() {
        return new Response('not found', { status: 404 });
      },
    });

    const response = await forwarder.forward(new Request('https://example.com/path?x=1'), SOCKET_PATH);
    expect(response.status).toBe(200);
    const body = (await response.json()) as { url: string; host: string | null };
    expect(body.url).toContain('/path?x=1');
    expect(body.host).toBe('example.com');
  });

  it('rejects blank and fractional content-length in frame forwarding while keeping valid integer lengths', async () => {
    expect.hasAssertions();
    const seenLengths: Array<string | null> = [];
    const fetchSpy = spyOn(globalThis, 'fetch').mockImplementation((async (
      _url: Parameters<typeof fetch>[0],
      init?: Parameters<typeof fetch>[1]
    ) => {
      seenLengths.push(new Headers(init?.headers).get('content-length'));
      return new Response('ok', { status: 200 });
    }) as typeof fetch);

    try {
      for (const bad of ['', '1.5', '1e2', '-3']) {
        const res = await forwarder.forward(
          new Request('http://localhost/test', {
            method: 'POST',
            headers: { 'content-length': bad },
            body: 'abc',
          }),
          SOCKET_PATH,
          { metadata: { ok: true } },
          { contextProtocol: 3 }
        );
        expect(res.status).toBe(200);
      }

      const validRes = await forwarder.forward(
        new Request('http://localhost/test', {
          method: 'POST',
          headers: { 'content-length': '3' },
          body: 'abc',
        }),
        SOCKET_PATH,
        { metadata: { ok: true } },
        { contextProtocol: 3 }
      );
      expect(validRes.status).toBe(200);

      const expectedFrameBytes = new TextEncoder().encode(JSON.stringify({ metadata: { ok: true } })).byteLength;
      expect(seenLengths).toEqual([null, null, null, null, String(3 + expectedFrameBytes)]);
    } finally {
      fetchSpy.mockRestore();
    }
  });

  it('keeps SSE/streaming responses alive past forwardTimeoutMs while still timing out stalled headers', async () => {
    if (existsSync(SOCKET_PATH)) unlinkSync(SOCKET_PATH);
    server = Bun.serve({
      unix: SOCKET_PATH,
      routes: {
        '/sse': {
          GET: () =>
            new Response(
              new ReadableStream<Uint8Array>({
                async start(controller) {
                  const enc = new TextEncoder();
                  await Bun.sleep(10);
                  controller.enqueue(enc.encode('data: first\n\n'));
                  await Bun.sleep(150);
                  controller.enqueue(enc.encode('data: second\n\n'));
                  await Bun.sleep(60);
                  controller.enqueue(enc.encode('data: third\n\n'));
                  controller.close();
                },
              }),
              {
                status: 200,
                headers: { 'content-type': 'text/event-stream' },
              }
            ),
        },
        '/slow-headers': {
          GET: async () => {
            await Bun.sleep(250);
            return new Response('too late', { status: 200 });
          },
        },
      },
      fetch() {
        return new Response('not found', { status: 404 });
      },
    });

    const shortTimeoutForwarder = new CheckpointForwarder({ forwardTimeoutMs: 80 });

    const sseResponse = await shortTimeoutForwarder.forward(new Request('http://localhost/sse'), SOCKET_PATH);
    expect(sseResponse.status).toBe(200);
    const sseText = await sseResponse.text();
    expect(sseText).toBe('data: first\n\ndata: second\n\ndata: third\n\n');

    const stalledResponse = await shortTimeoutForwarder.forward(
      new Request('http://localhost/slow-headers'),
      SOCKET_PATH
    );
    expect(stalledResponse.status).toBe(504);
    expect(await stalledResponse.json()).toEqual({
      error: true,
      message: 'Checkpoint timed out',
      statusCode: 504,
    });
  });

  it('filters GET/HEAD header context to FORWARD_FRAME_KEYS on readyProtocol >= 3 (ignores circular/BigInt/huge state)', async () => {
    expect.hasAssertions();
    const capturedHeaders: Array<string | null> = [];
    const fetchSpy = spyOn(globalThis, 'fetch').mockImplementation((async (
      _url: Parameters<typeof fetch>[0],
      init?: Parameters<typeof fetch>[1]
    ) => {
      capturedHeaders.push(new Headers(init?.headers).get(CHECKPOINT_CONTEXT_HEADER));
      return new Response('ok', { status: 200 });
    }) as typeof fetch);

    try {
      const circular: Record<string, unknown> = { big: 99n, huge: 'x'.repeat(30_000) };
      circular.self = circular;

      for (const method of ['GET', 'HEAD'] as const) {
        const res = await forwarder.forward(
          new Request('http://localhost/test', { method }),
          SOCKET_PATH,
          {
            state: circular,
            content: { ignored: 123n },
            metadata: { tenant: 'acme' },
            authUser: { id: 'u7' },
          },
          { contextProtocol: 4 }
        );
        expect(res.status).toBe(200);
      }

      expect(capturedHeaders).toHaveLength(2);
      for (const raw of capturedHeaders) {
        expect(raw).not.toBeNull();
        const decoded = JSON.parse(Buffer.from(raw!, 'base64url').toString('utf-8'));
        expect(decoded).toEqual({ metadata: { tenant: 'acme' }, authUser: { id: 'u7' } });
      }

      // Only non-forwarded keys (`state`) -> no header sent and no 500/413.
      const stateOnlyRes = await forwarder.forward(
        new Request('http://localhost/test', { method: 'GET' }),
        SOCKET_PATH,
        { state: circular },
        { contextProtocol: 3 }
      );
      expect(stateOnlyRes.status).toBe(200);
      expect(capturedHeaders[2]).toBeNull();
    } finally {
      fetchSpy.mockRestore();
    }
  });
});
