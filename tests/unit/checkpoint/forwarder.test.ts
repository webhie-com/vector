import { describe, expect, it } from 'bun:test';
import { CHECKPOINT_AUTH_HEADER, CheckpointForwarder } from '../../../src/checkpoint/forwarder';

type FetchFn = typeof globalThis.fetch;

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
