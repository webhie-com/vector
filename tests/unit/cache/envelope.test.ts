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

  it('detects envelopes', () => {
    expect(
      isCachedResponseEnvelope({ v: 1, status: 200, statusText: '', headers: [], body: '', bodyEncoding: 'utf8' })
    ).toBe(true);
    expect(isCachedResponseEnvelope({ v: 2, status: 200, headers: [], body: '' })).toBe(false);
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
  });
});
