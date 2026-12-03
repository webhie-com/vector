import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, spyOn } from 'bun:test';
import { existsSync, promises as fs, unlinkSync } from 'node:fs';
import { join } from 'node:path';
import {
  CHECKPOINT_AUTH_HEADER,
  CHECKPOINT_CONTEXT_FRAME_HEADER,
  CHECKPOINT_CONTEXT_HEADER,
  CheckpointConnectionError,
  CheckpointForwarder,
} from '../src/checkpoint/forwarder';
import { CheckpointGateway } from '../src/checkpoint/gateway';
import { CheckpointManager } from '../src/checkpoint/manager';
import { CheckpointProcessManager } from '../src/checkpoint/process-manager';
import { CheckpointResolver } from '../src/checkpoint/resolver';
import { createResponse } from '../src/http';
import { withTempDir } from './helpers/tmp';

const TEST_DIR = await withTempDir('vec-test-forwarder-');
const SOCKET_PATH = join(TEST_DIR, 'test.sock');

async function cleanup() {
  if (existsSync(TEST_DIR)) {
    await fs.rm(TEST_DIR, { recursive: true, force: true });
  }
}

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
    await cleanup();
    await fs.mkdir(TEST_DIR, { recursive: true });
    forwarder = new CheckpointForwarder();
  });

  afterEach(async () => {
    if (server) {
      server.stop();
      server = null;
    }
    await cleanup();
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
    expect(['ECONNREFUSED', 'ENOENT']).toContain((err as CheckpointConnectionError).code);
  });

  it('strips hop-by-hop headers', async () => {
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

  it('logs and returns 503 when forward fails with a non-unreachable error', async () => {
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
});

describe('CheckpointForwarder integration (published child)', async () => {
  const STORAGE_DIR = await withTempDir('vec-test-forwarder-integration-');
  const ROUTES_DIR = join(process.cwd(), 'tests/fixtures/checkpoint-forwarder');
  const VERSION = '1.0.0';

  let manager: CheckpointManager;
  let processManager: CheckpointProcessManager;
  let gateway: CheckpointGateway;
  let socketPath: string;
  let secret: string;

  beforeAll(async () => {
    await fs.rm(STORAGE_DIR, { recursive: true, force: true });
    manager = new CheckpointManager({ storageDir: STORAGE_DIR });
    const manifest = await manager.publish({ version: VERSION, routesDir: ROUTES_DIR });
    processManager = new CheckpointProcessManager({ readyTimeoutMs: 15000, idleTimeoutMs: 600_000 });
    const resolver = new CheckpointResolver(manager, processManager);
    gateway = new CheckpointGateway(resolver, new CheckpointForwarder());
    const spawned = await processManager.spawn(manifest, manager.getStorageDir());
    socketPath = spawned.socketPath;
    secret = spawned.secret;
  });

  afterAll(async () => {
    await processManager.stopAll();
    await fs.rm(STORAGE_DIR, { recursive: true, force: true });
  });

  function tagged(headers: Record<string, string> = {}): Headers {
    const merged = new Headers(headers);
    merged.set('x-vector-checkpoint-version', VERSION);
    return merged;
  }

  it('forwards a 1 MB JSON body; child ctx.content deep-equals the parsed body', async () => {
    const payload = { blob: 'x'.repeat(1024 * 1024), nested: { list: Array.from({ length: 100 }, (_, i) => i) } };

    const response = await gateway.handle(
      new Request('http://localhost/big', {
        method: 'POST',
        headers: tagged({ 'content-type': 'application/json' }),
        body: JSON.stringify(payload),
      })
    );

    expect(response).not.toBeNull();
    expect(response!.status).toBe(200);
    const body = (await response!.json()) as { received: unknown };
    expect(body.received).toEqual(payload);
  });

  it('passes gzip responses through: headers and bytes stay consistent (fetch + curl --compressed)', async () => {
    const response = await gateway.handle(new Request('http://localhost/gzip', { headers: tagged() }));

    expect(response).not.toBeNull();
    expect(response!.status).toBe(200);
    expect(response!.headers.get('content-encoding')).toBe('gzip');
    expect(response!.headers.get('content-type')).toBe('text/plain');

    const rawBytes = new Uint8Array(await response!.arrayBuffer());
    expect(response!.headers.get('content-length')).toBe(String(rawBytes.byteLength));
    // Gzip magic bytes survive (no double-decompression with stale headers).
    expect(rawBytes[0]).toBe(0x1f);
    expect(rawBytes[1]).toBe(0x8b);
    expect(new TextDecoder().decode(Bun.gunzipSync(rawBytes))).toBe('hello gzip');

    // fetch with default (auto) decompression decodes transparently.
    const decoded = await fetch('http://localhost/gzip', {
      unix: socketPath,
      headers: tagged({ [CHECKPOINT_AUTH_HEADER]: secret }),
    } as any);
    expect(await decoded.text()).toBe('hello gzip');

    // curl --compressed negotiates and decodes the same bytes (skipped where the image
    // has no curl binary; the ubuntu CI job exercises the real assertion).
    if (Bun.which('curl')) {
      const curl = Bun.spawnSync([
        'curl',
        '--silent',
        '--compressed',
        '--unix-socket',
        socketPath,
        '--header',
        `${CHECKPOINT_AUTH_HEADER}: ${secret}`,
        'http://localhost/gzip',
      ]);
      expect(curl.exitCode).toBe(0);
      expect(curl.stdout.toString()).toBe('hello gzip');
    }
  });

  it('returns 504 JSON when the child does not send response headers within forwardTimeoutMs', async () => {
    const impatient = new CheckpointForwarder({ forwardTimeoutMs: 200 });
    const started = Date.now();

    const response = await impatient.forward(
      new Request('http://localhost/hang', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: '{}',
      }),
      socketPath,
      undefined,
      { contextProtocol: 3, secret }
    );
    const elapsed = Date.now() - started;

    expect(response.status).toBe(504);
    expect(response.headers.get('content-type')).toContain('application/json');
    const body = await response.json();
    expect(body).toEqual({ error: true, message: 'Checkpoint timed out', statusCode: 504 });
    expect(elapsed).toBeLessThan(5000);
  });

  it('cancels the upstream fetch (child req.signal aborts) when the client disconnects', async () => {
    const bundlePath = join(STORAGE_DIR, VERSION, 'checkpoint.js');
    const abortSocketPath = join(STORAGE_DIR, 'abort-test.sock');
    if (existsSync(abortSocketPath)) {
      unlinkSync(abortSocketPath);
    }

    const child = Bun.spawn(['bun', 'run', bundlePath], {
      env: { ...process.env, VECTOR_CHECKPOINT_SOCKET: abortSocketPath },
      // VEC-20 children treat stdin EOF as parent death; a direct-spawn test
      // runner must hold the pipe open like CheckpointProcessManager does.
      stdin: 'pipe',
      stdout: 'pipe',
      stderr: 'ignore',
    });

    const reader = (child.stdout as ReadableStream<Uint8Array>).getReader();
    const decoder = new TextDecoder();
    let stdout = '';
    const collect = (async () => {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        stdout += decoder.decode(value, { stream: true });
        if (stdout.includes('CLIENT_ABORTED')) return;
      }
    })();

    try {
      // Wait for the legacy READY line before forwarding.
      const readyDeadline = Date.now() + 15000;
      while (!stdout.includes('READY') && Date.now() < readyDeadline) {
        await new Promise((resolve) => setTimeout(resolve, 25));
      }
      expect(stdout).toContain('READY');

      const controller = new AbortController();
      const forwarded = new CheckpointForwarder().forward(
        new Request('http://localhost/abort', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: '{}',
          signal: controller.signal,
        }),
        abortSocketPath,
        undefined,
        { contextProtocol: 3 }
      );

      await new Promise((resolve) => setTimeout(resolve, 150));
      controller.abort();

      await Promise.race([collect, new Promise((resolve) => setTimeout(resolve, 10000))]);
      expect(stdout).toContain('CLIENT_ABORTED');

      await forwarded.catch(() => undefined);
    } finally {
      try {
        child.kill('SIGKILL');
      } catch {
        // Already exited.
      }
      if (existsSync(abortSocketPath)) {
        unlinkSync(abortSocketPath);
      }
    }
  });

  it('returns 413 JSON (not bare 431) for legacy bundles when the encoded context header exceeds 12 KiB', async () => {
    const forwarder = new CheckpointForwarder();
    const hugePayload = { metadata: { blob: 'x'.repeat(20000) } };

    const legacyResponse = await forwarder.forward(new Request('http://localhost/test'), SOCKET_PATH, hugePayload);
    expect(legacyResponse.status).toBe(413);
    expect(legacyResponse.headers.get('content-type')).toContain('application/json');
    expect(await legacyResponse.json()).toEqual({
      error: true,
      message: 'Checkpoint context too large',
      statusCode: 413,
    });

    // New bundles keep GET/HEAD on the header transport, so the guard applies there too.
    const frameResponse = await forwarder.forward(new Request('http://localhost/test'), SOCKET_PATH, hugePayload, {
      contextProtocol: 3,
    });
    expect(frameResponse.status).toBe(413);
  });
});
