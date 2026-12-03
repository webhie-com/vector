import { describe, expect, it } from 'bun:test';
import { createCheckpointRouteHandler } from '../src/checkpoint/child-runtime';
import { CHECKPOINT_CONTEXT_FRAME_HEADER } from '../src/checkpoint/forwarder';

const echoHandler = createCheckpointRouteHandler({ method: 'POST', path: '/echo' }, async (ctx: any) =>
  Response.json({
    content: ctx.content,
    metadata: ctx.metadata,
    authUser: ctx.authUser ?? null,
  })
);

function frameStream(frame: Uint8Array, body: Uint8Array, chunkSize: number): ReadableStream<Uint8Array> {
  const payload = new Uint8Array(frame.byteLength + body.byteLength);
  payload.set(frame, 0);
  payload.set(body, frame.byteLength);
  let offset = 0;
  return new ReadableStream<Uint8Array>({
    pull(controller) {
      if (offset >= payload.byteLength) {
        controller.close();
        return;
      }
      controller.enqueue(payload.subarray(offset, Math.min(offset + chunkSize, payload.byteLength)));
      offset += chunkSize;
    },
  });
}

function framedRequest(frame: Uint8Array, body: Uint8Array, chunkSize = Number.POSITIVE_INFINITY): Request {
  return new Request('http://localhost/echo', {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'content-length': String(frame.byteLength + body.byteLength),
      [CHECKPOINT_CONTEXT_FRAME_HEADER]: String(frame.byteLength),
    },
    body: frameStream(frame, body, chunkSize) as any,
    duplex: 'half',
  } as any);
}

describe('checkpoint child runtime frame split', () => {
  const frame = new TextEncoder().encode(JSON.stringify({ metadata: { src: 'probe' }, authUser: { id: 7 } }));
  const body = new TextEncoder().encode(JSON.stringify({ n: 42 }));

  it('delivers frame context when the frame ends exactly at a chunk boundary', async () => {
    const response = await echoHandler(framedRequest(frame, body, frame.byteLength));
    expect(response.status).toBe(200);
    const json = (await response.json()) as any;
    expect(json.content).toEqual({ n: 42 });
    expect(json.metadata).toEqual({ src: 'probe' });
    expect(json.authUser).toEqual({ id: 7 });
  });

  it('accumulates frame bytes across many small reads (byte-at-a-time)', async () => {
    const response = await echoHandler(framedRequest(frame, body, 1));
    expect(response.status).toBe(200);
    const json = (await response.json()) as any;
    expect(json.content).toEqual({ n: 42 });
    expect(json.metadata).toEqual({ src: 'probe' });
    expect(json.authUser).toEqual({ id: 7 });
  });

  it('delivers frame context when frame and body share the first chunk', async () => {
    const response = await echoHandler(framedRequest(frame, body, frame.byteLength + body.byteLength));
    expect(response.status).toBe(200);
    const json = (await response.json()) as any;
    expect(json.content).toEqual({ n: 42 });
    expect(json.metadata).toEqual({ src: 'probe' });
  });

  it('streams the original bytes unmodified after the frame (binary-safe leftover)', async () => {
    const binary = new Uint8Array([0x00, 0xff, 0x1f, 0x8b, 0x0d, 0x0a, 0x2d, 0x2d]);
    const jsonFrame = new TextEncoder().encode('{}');
    const request = new Request('http://localhost/echo', {
      method: 'POST',
      headers: {
        'content-type': 'application/octet-stream',
        'content-length': String(jsonFrame.byteLength + binary.byteLength),
        [CHECKPOINT_CONTEXT_FRAME_HEADER]: String(jsonFrame.byteLength),
      },
      body: frameStream(jsonFrame, binary, 3) as any,
      duplex: 'half',
    } as any);

    const handler = createCheckpointRouteHandler(
      { method: 'POST', path: '/echo', rawRequest: false },
      async (ctx: any) => {
        const bytes = new Uint8Array(await ctx.request.clone().arrayBuffer());
        return Response.json({
          hex: Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join(','),
          declaredLength: ctx.request.headers.get('content-length'),
        });
      }
    );

    const json = (await handler(request).then((r) => r.json())) as any;
    expect(json.hex).toBe('00,ff,1f,8b,0d,0a,2d,2d');
    expect(json.declaredLength).toBe('8');
  });
});
