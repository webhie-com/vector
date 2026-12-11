import { describe, expect, it } from 'bun:test';
import {
  type CachedResponseEnvelope,
  envelopeToResponse,
  isCacheableResponse,
  isCachedResponseEnvelope,
  isTextualContentType,
  responseToEnvelope,
  UncacheableResult,
} from '../../../src/cache/envelope';

async function roundTrip(makeResponse: () => Response): Promise<Response> {
  const envelope = await responseToEnvelope(makeResponse());
  // Simulate a JSON-serializing cache handler (e.g. Redis).
  return envelopeToResponse(JSON.parse(JSON.stringify(envelope)) as CachedResponseEnvelope);
}

describe('responseToEnvelope / envelopeToResponse', () => {
  it('round-trips a utf8 body with status, statusText and headers', async () => {
    const make = () =>
      new Response(JSON.stringify({ created: true }), {
        status: 201,
        statusText: 'Created',
        headers: { 'content-type': 'application/json', 'x-a': '1' },
      });

    const envelope = await responseToEnvelope(make());
    expect(envelope.v).toBe(1);
    expect(envelope.status).toBe(201);
    expect(envelope.bodyEncoding).toBe('utf8');

    const rebuilt = await roundTrip(make);
    expect(rebuilt.status).toBe(201);
    expect(rebuilt.statusText).toBe('Created');
    expect(rebuilt.headers.get('content-type')).toBe('application/json');
    expect(rebuilt.headers.get('x-a')).toBe('1');
    expect(await rebuilt.json()).toEqual({ created: true });
  });

  it('round-trips binary bodies via base64', async () => {
    const bytes = new Uint8Array([0, 255, 1, 2]);
    const make = () =>
      new Response(bytes, {
        status: 200,
        headers: { 'content-type': 'application/octet-stream' },
      });

    const envelope = await responseToEnvelope(make());
    expect(envelope.bodyEncoding).toBe('base64');
    expect(envelope.body).toBe(Buffer.from(bytes).toString('base64'));

    const rebuilt = await roundTrip(make);
    expect(rebuilt.status).toBe(200);
    expect(rebuilt.headers.get('content-type')).toBe('application/octet-stream');
    expect(Array.from(new Uint8Array(await rebuilt.arrayBuffer()))).toEqual([0, 255, 1, 2]);
  });

  it('preserves multi-value headers across the envelope', async () => {
    const headers = new Headers();
    headers.append('vary', 'Accept-Encoding');
    headers.append('vary', 'Origin');
    const rebuilt = await roundTrip(() => new Response('x', { status: 200, headers: new Headers(headers) }));
    expect(rebuilt.headers.get('vary')).toBe('Accept-Encoding, Origin');
    expect([...rebuilt.headers.entries()].filter(([name]) => name === 'vary')).toHaveLength(1);
  });

  it('preserves custom statusText', async () => {
    const make = () => new Response('accepted', { status: 202, statusText: 'Accepted' });

    const envelope = await responseToEnvelope(make());
    expect(envelope.statusText).toBe('Accepted');

    const rebuilt = await roundTrip(make);
    expect(rebuilt.status).toBe(202);
    expect(rebuilt.statusText).toBe('Accepted');
    expect(await rebuilt.text()).toBe('accepted');
  });

  it('produces a NEW Response per hit (no shared references)', async () => {
    const envelope = await responseToEnvelope(new Response('body', { status: 200 }));

    const first = envelopeToResponse(envelope);
    const second = envelopeToResponse(envelope);
    expect(first).not.toBe(second);
    expect(await first.text()).toBe(await second.text());
  });

  it('uses a null body for 204 responses', async () => {
    const response = new Response(null, { status: 204 });
    const envelope = await responseToEnvelope(response);

    expect(envelope.body).toBe('');
    const rebuilt = envelopeToResponse(envelope);
    expect(rebuilt.status).toBe(204);
    expect(rebuilt.body).toBeNull();
  });

  it('base64-encodes non-identity Content-Encoding responses even for JSON/text types', async () => {
    const originalJson = JSON.stringify({ message: 'compressed payload', count: 42 });
    const gzipped = Bun.gzipSync(Buffer.from(originalJson, 'utf8'));
    const make = () =>
      new Response(gzipped, {
        status: 200,
        headers: {
          'content-type': 'application/json',
          'content-encoding': 'gzip',
        },
      });

    const envelope = await responseToEnvelope(make());
    expect(envelope.bodyEncoding).toBe('base64');

    const rebuilt = await roundTrip(make);
    expect(rebuilt.headers.get('content-encoding')).toBe('gzip');
    const rebuiltBytes = new Uint8Array(await rebuilt.arrayBuffer());
    expect(Array.from(rebuiltBytes)).toEqual(Array.from(gzipped));
    expect(new TextDecoder().decode(Bun.gunzipSync(rebuiltBytes))).toBe(originalJson);
  });

  it('base64-encodes br, deflate, zstd, and multi-coding Content-Encoding but keeps identity utf8', async () => {
    const binaryBytes = new Uint8Array([0x1f, 0x8b, 0xff, 0xfe, 0x00, 0x80]);

    for (const encoding of ['br', 'deflate', 'zstd', 'identity, gzip']) {
      const make = () =>
        new Response(binaryBytes, {
          status: 200,
          headers: {
            'content-type': 'text/plain; charset=utf-8',
            'content-encoding': encoding,
          },
        });
      const envelope = await responseToEnvelope(make());
      expect(envelope.bodyEncoding).toBe('base64');
      const rebuilt = await roundTrip(make);
      expect(Array.from(new Uint8Array(await rebuilt.arrayBuffer()))).toEqual(Array.from(binaryBytes));
    }

    const identityEnvelope = await responseToEnvelope(
      new Response('plain text', {
        status: 200,
        headers: { 'content-type': 'text/plain', 'content-encoding': 'identity' },
      })
    );
    expect(identityEnvelope.bodyEncoding).toBe('utf8');
    expect(identityEnvelope.body).toBe('plain text');
  });

  it('base64-encodes binary responses that omit Content-Type without corrupting bytes', async () => {
    const pngLike = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0xff, 0xfe]);
    const make = () => new Response(pngLike, { status: 200 });

    const envelope = await responseToEnvelope(make());
    expect(envelope.bodyEncoding).toBe('base64');

    const rebuilt = await roundTrip(make);
    expect(Array.from(new Uint8Array(await rebuilt.arrayBuffer()))).toEqual(Array.from(pngLike));
  });

  it('base64-encodes textual responses with explicit non-UTF-8 charsets losslessly', async () => {
    // "café" in ISO-8859-1 (0xe9 is invalid UTF-8)
    const latin1Bytes = new Uint8Array([0x63, 0x61, 0x66, 0xe9]);
    for (const contentType of [
      'text/plain; charset=iso-8859-1',
      'text/plain; charset="ISO-8859-1"',
      'text/html; format=flowed; charset=utf-16le',
      // A parameter without `=` before the charset does not hide it.
      'text/plain; flowed; charset=iso-8859-1',
    ]) {
      const make = () =>
        new Response(latin1Bytes, {
          status: 200,
          headers: { 'content-type': contentType },
        });
      const envelope = await responseToEnvelope(make());
      expect(envelope.bodyEncoding).toBe('base64');

      const rebuilt = await roundTrip(make);
      expect(Array.from(new Uint8Array(await rebuilt.arrayBuffer()))).toEqual(Array.from(latin1Bytes));
    }

    const utf8Envelope = await responseToEnvelope(
      new Response('café', { headers: { 'content-type': 'text/plain; charset="UTF-8"' } })
    );
    expect(utf8Envelope.bodyEncoding).toBe('utf8');
    expect(utf8Envelope.body).toBe('café');

    const valuelessParam = await responseToEnvelope(
      new Response('café', { headers: { 'content-type': 'text/plain; flowed; charset=utf-8' } })
    );
    expect(valuelessParam.bodyEncoding).toBe('utf8');
    expect(valuelessParam.body).toBe('café');
  });

  it('preserves a leading UTF-8 BOM without stripping bytes', async () => {
    const withBom = new Uint8Array([0xef, 0xbb, 0xbf, 0x68, 0x69]);
    const make = () => new Response(withBom, { headers: { 'content-type': 'text/plain; charset=utf-8' } });

    const rebuilt = await roundTrip(make);
    expect(Array.from(new Uint8Array(await rebuilt.arrayBuffer()))).toEqual(Array.from(withBom));
  });

  it('round-trips a binary subarray view without corrupting offsets and keeps null body on 204', async () => {
    const backing = new Uint8Array([9, 8, 0, 255, 1, 2, 7, 6]);
    const slice = backing.subarray(2, 6);
    const envelope = await responseToEnvelope(
      new Response(slice, { status: 200, headers: { 'content-type': 'application/octet-stream' } })
    );
    expect(envelope.bodyEncoding).toBe('base64');
    const rebuilt = envelopeToResponse(envelope);
    expect(Array.from(new Uint8Array(await rebuilt.arrayBuffer()))).toEqual([0, 255, 1, 2]);

    const nullBodyRes = envelopeToResponse({
      v: 1,
      status: 204,
      statusText: 'No Content',
      headers: [],
      body: 'not-decoded',
      bodyEncoding: 'base64',
    });
    expect(nullBodyRes.status).toBe(204);
    expect(nullBodyRes.body).toBeNull();
  });
});

describe('isCacheableResponse', () => {
  it('accepts 2xx responses without Set-Cookie or restrictive cache-control', () => {
    expect(isCacheableResponse(new Response('x', { status: 200 }))).toBe(true);
    expect(isCacheableResponse(new Response('x', { status: 201 }))).toBe(true);
    expect(isCacheableResponse(new Response('x', { status: 299 }))).toBe(true);
    expect(isCacheableResponse(new Response('x', { headers: { 'cache-control': 'max-age=60' } }))).toBe(true);
  });

  it('rejects non-2xx statuses (including redirects and 4xx/5xx)', () => {
    expect(isCacheableResponse(new Response(null, { status: 301 }))).toBe(false);
    expect(isCacheableResponse(new Response(null, { status: 308 }))).toBe(false);
    expect(isCacheableResponse(new Response('x', { status: 404 }))).toBe(false);
    expect(isCacheableResponse(new Response('x', { status: 422 }))).toBe(false);
    expect(isCacheableResponse(new Response('x', { status: 500 }))).toBe(false);
    expect(isCacheableResponse(new Response('x', { status: 503 }))).toBe(false);
  });

  it('rejects Set-Cookie responses', () => {
    const response = new Response('x', { status: 200 });
    response.headers.append('set-cookie', 'sid=session-1');
    expect(isCacheableResponse(response)).toBe(false);
  });

  it('rejects no-store and private cache-control (case-insensitive)', () => {
    expect(isCacheableResponse(new Response('x', { headers: { 'cache-control': 'no-store' } }))).toBe(false);
    expect(isCacheableResponse(new Response('x', { headers: { 'cache-control': 'No-Store, max-age=10' } }))).toBe(
      false
    );
    expect(isCacheableResponse(new Response('x', { headers: { 'cache-control': 'private' } }))).toBe(false);
    expect(isCacheableResponse(new Response('x', { headers: { 'cache-control': 'PRIVATE, max-age=60' } }))).toBe(false);
  });

  it('rejects a Vary naming * or any header other than Accept-Encoding (case-insensitive)', () => {
    for (const vary of [
      '*',
      'Cookie',
      'Authorization',
      'Accept-Language',
      'accept-encoding, Origin',
      'Accept-Encoding,*',
    ]) {
      expect(isCacheableResponse(new Response('x', { headers: { vary } }))).toBe(false);
    }
  });

  it('accepts a Vary naming only Accept-Encoding on uncompressed responses, in any case or spacing', () => {
    for (const vary of [
      'Accept-Encoding',
      'accept-encoding',
      ' ACCEPT-ENCODING ',
      'Accept-Encoding,\taccept-encoding',
      'Accept-Encoding,',
    ]) {
      expect(isCacheableResponse(new Response('x', { headers: { vary } }))).toBe(true);
      expect(isCacheableResponse(new Response('x', { headers: { vary, 'content-encoding': 'identity' } }))).toBe(true);
    }
  });

  it('rejects Vary: Accept-Encoding responses with non-identity Content-Encoding to prevent cache poisoning', () => {
    for (const encoding of ['gzip', 'br', 'deflate', 'zstd', 'identity, gzip']) {
      expect(
        isCacheableResponse(
          new Response('compressed', {
            headers: { vary: 'Accept-Encoding', 'content-encoding': encoding },
          })
        )
      ).toBe(false);
    }
    // Static (non-negotiated) Content-Encoding without Vary or with blank/comma-only Vary stays cacheable.
    expect(isCacheableResponse(new Response('compressed', { headers: { 'content-encoding': 'gzip' } }))).toBe(true);
    expect(
      isCacheableResponse(new Response('compressed', { headers: { vary: ' , ', 'content-encoding': 'gzip' } }))
    ).toBe(true);
  });
});

describe('helpers', () => {
  it('classifies textual and binary content types', () => {
    expect(isTextualContentType(null)).toBe(true);
    expect(isTextualContentType('text/plain')).toBe(true);
    expect(isTextualContentType('text/html; charset=utf-8')).toBe(true);
    expect(isTextualContentType('application/json')).toBe(true);
    expect(isTextualContentType('application/vnd.api+json')).toBe(true);
    expect(isTextualContentType('image/png')).toBe(false);
    expect(isTextualContentType('application/octet-stream')).toBe(false);
  });

  it('detects envelopes and rejects malformed shapes', () => {
    expect(
      isCachedResponseEnvelope({ v: 1, status: 200, statusText: '', headers: [], body: '', bodyEncoding: 'utf8' })
    ).toBe(true);
    expect(isCachedResponseEnvelope({ v: 2, status: 200, headers: [], body: '' })).toBe(false);
    expect(
      isCachedResponseEnvelope({ v: 1, status: 999, statusText: '', headers: [], body: '', bodyEncoding: 'utf8' })
    ).toBe(false);
    expect(
      isCachedResponseEnvelope({ v: 1, status: 200, statusText: '', headers: [], body: '', bodyEncoding: 'latin1' })
    ).toBe(false);
    expect(
      isCachedResponseEnvelope({ v: 1, status: 200, statusText: '', headers: ['bad'], body: '', bodyEncoding: 'utf8' })
    ).toBe(false);
    expect(isCachedResponseEnvelope({ list: [1] })).toBe(false);
    expect(isCachedResponseEnvelope(null)).toBe(false);
  });

  it('carries the envelope on UncacheableResult errors', () => {
    const envelope: CachedResponseEnvelope = {
      v: 1,
      status: 422,
      statusText: 'Unprocessable Entity',
      headers: [['content-type', 'application/json']],
      body: '{"error":true}',
      bodyEncoding: 'utf8',
    };
    const error = new UncacheableResult(envelope);

    expect(error).toBeInstanceOf(Error);
    expect(error.name).toBe('UncacheableResult');
    expect(error.envelope).toBe(envelope);
    expect(error.response).toBeUndefined();
    expect(error.owner).toBeUndefined();
  });

  it('carries a raw Response and owner token on UncacheableResult without buffering', () => {
    const response = new Response('private', { status: 200, headers: { 'cache-control': 'no-store' } });
    const owner = Symbol('req-1');
    const error = new UncacheableResult(response, owner);

    expect(error).toBeInstanceOf(Error);
    expect(error.name).toBe('UncacheableResult');
    expect(error.response).toBe(response);
    expect(error.envelope).toBeUndefined();
    expect(error.owner).toBe(owner);
  });
});
