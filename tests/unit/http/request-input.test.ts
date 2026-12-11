import { describe, expect, it } from 'bun:test';
import {
  createBoundedRequest,
  getMediaType,
  isJsonMediaType,
  parseBody,
  parseCookies,
  parseQuery,
} from '../../../src/utils/request-input';

function chunkedStream(chunks: string[]): ReadableStream<Uint8Array> {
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

function streamRequest(url: string, body: ReadableStream<Uint8Array>, headers: Record<string, string>): Request {
  return new Request(url, { method: 'POST', headers, body, duplex: 'half' } as any);
}

describe('parseQuery', () => {
  it('parses key=value pairs from a search string', () => {
    expect(parseQuery('page=2&sort=asc')).toEqual({ page: '2', sort: 'asc' });
  });

  it('collects repeated keys into arrays', () => {
    expect(parseQuery('page=1&page=2&page=3')).toEqual({ page: ['1', '2', '3'] });
  });

  it('accepts URLSearchParams input', () => {
    expect(parseQuery(new URLSearchParams('a=1&a=2'))).toEqual({ a: ['1', '2'] });
  });

  it('returns an empty object for an empty search', () => {
    expect(parseQuery('')).toEqual({});
  });

  it('creates own string properties for prototype-named keys', () => {
    const query = parseQuery('constructor=a&toString=b&__proto__=c');

    expect(Object.getPrototypeOf(query)).toBe(Object.prototype);
    expect(Object.keys(query).sort()).toEqual(['__proto__', 'constructor', 'toString']);
    expect(Object.hasOwn(query, '__proto__')).toBe(true);
    expect(Object.hasOwn(query, 'constructor')).toBe(true);
    expect(Object.hasOwn(query, 'toString')).toBe(true);
    expect((query as { constructor: unknown }).constructor).toBe('a');
    expect((query as { toString: unknown }).toString).toBe('b');
    expect((query as Record<string, unknown>).__proto__).toBe('c');
  });
});

describe('parseCookies', () => {
  it('parses cookie header pairs', () => {
    expect(parseCookies('session=abc; theme=dark')).toEqual({ session: 'abc', theme: 'dark' });
  });

  it('uses the first value for duplicate names (RFC 6265 §5.4)', () => {
    expect(parseCookies('a=1; a=2; a=3')).toEqual({ a: '1' });
    expect(parseCookies('session=specific; session=tossed')).toEqual({ session: 'specific' });
  });

  it('returns an empty object for a missing header', () => {
    expect(parseCookies(null)).toEqual({});
  });

  it('creates own string properties for prototype-named cookies', () => {
    const cookies = parseCookies('constructor=a; __proto__=c; toString=b');

    expect(Object.getPrototypeOf(cookies)).toBe(Object.prototype);
    expect(Object.keys(cookies).sort()).toEqual(['__proto__', 'constructor', 'toString']);
    expect(Object.hasOwn(cookies, '__proto__')).toBe(true);
    expect((cookies as { constructor: unknown }).constructor).toBe('a');
    expect((cookies as { toString: unknown }).toString).toBe('b');
    expect((cookies as Record<string, unknown>).__proto__).toBe('c');
  });

  // VEC-41 edge cases (encoded values stay raw, whitespace, nameless pairs).
  it('keeps percent- and plus-encoded values raw and trims surrounding whitespace', () => {
    expect(parseCookies('note=hello%20world; path=%2Fapi; plus=a+b')).toEqual({
      note: 'hello%20world',
      path: '%2Fapi',
      plus: 'a+b',
    });
    expect(parseCookies('  session = abc123  ; theme=dark')).toEqual({ session: 'abc123', theme: 'dark' });
  });

  it('leaves malformed percent sequences untouched and ignores nameless pairs', () => {
    expect(parseCookies('bad=%zz; half=%41')).toEqual({ bad: '%zz', half: '%41' });
    expect(parseCookies('=novalue; ok=1')).toEqual({ ok: '1' });
    expect(parseCookies(' =val;   =val2; a=1')).toEqual({ a: '1' });
    expect(parseCookies('')).toEqual({});
  });

  it('keeps everything after the first "=" in the value', () => {
    expect(parseCookies('token=a=b=c')).toEqual({ token: 'a=b=c' });
  });
});

describe('media type detection', () => {
  it('lowercases the media type and strips parameters', () => {
    expect(getMediaType('Application/JSON; charset=utf-8')).toBe('application/json');
    expect(getMediaType(' Text/HTML ')).toBe('text/html');
    expect(getMediaType(null)).toBe('');
    expect(getMediaType(undefined)).toBe('');
  });

  it('treats application/json and +json suffixes as JSON', () => {
    expect(isJsonMediaType('application/json')).toBe(true);
    expect(isJsonMediaType('application/vnd.api+json')).toBe(true);
    expect(isJsonMediaType('application/problem+json')).toBe(true);
    expect(isJsonMediaType('application/merge-patch+json')).toBe(true);
    expect(isJsonMediaType('application/jsonx')).toBe(false);
    expect(isJsonMediaType('text/plain')).toBe(false);
    expect(isJsonMediaType('')).toBe(false);
  });
});

describe('parseBody', () => {
  it('parses application/json bodies as objects', async () => {
    const request = new Request('http://localhost/', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'alice' }),
    });
    expect(await parseBody(request, { mode: 'content' })).toEqual({ name: 'alice' });
  });

  it('parses +json and mixed-case media types with parameters', async () => {
    const vndApi = new Request('http://localhost/', {
      method: 'POST',
      headers: { 'content-type': 'application/vnd.api+json' },
      body: JSON.stringify({ data: 1 }),
    });
    expect(await parseBody(vndApi, { mode: 'content' })).toEqual({ data: 1 });

    const mixedCase = new Request('http://localhost/', {
      method: 'POST',
      headers: { 'content-type': 'Application/JSON; charset=utf-8' },
      body: JSON.stringify({ ok: true }),
    });
    expect(await parseBody(mixedCase, { mode: 'content' })).toEqual({ ok: true });
  });

  it('throws 400 for malformed JSON bodies', async () => {
    const request = new Request('http://localhost/', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{bad',
    });

    const error = await parseBody(request, { mode: 'content' }).catch((caught) => caught);
    expect(error).toBeInstanceOf(Response);
    expect((error as Response).status).toBe(400);
    expect(await (error as Response).json()).toMatchObject({ message: 'Malformed JSON body', statusCode: 400 });
  });

  it('returns undefined for an empty JSON body without failing', async () => {
    const request = new Request('http://localhost/', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '',
    });
    expect(await parseBody(request, { mode: 'content' })).toBeUndefined();
  });

  it('collects repeated urlencoded fields into arrays', async () => {
    const request = new Request('http://localhost/', {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: 'a=1&a=2&b=3',
    });
    expect(await parseBody(request, { mode: 'content' })).toEqual({ a: ['1', '2'], b: '3' });
  });

  it('parses multipart bodies as FormData', async () => {
    const formData = new FormData();
    formData.append('a', '1');
    const request = new Request('http://localhost/', { method: 'POST', body: formData });

    const parsed = await parseBody(request, { mode: 'content' });
    expect(parsed).toBeInstanceOf(FormData);
    expect((parsed as FormData).get('a')).toBe('1');
  });

  it('reads text/* and missing content types as text', async () => {
    const text = new Request('http://localhost/', {
      method: 'POST',
      headers: { 'content-type': 'text/plain; charset=utf-8' },
      body: 'hello world',
    });
    expect(await parseBody(text, { mode: 'content' })).toBe('hello world');

    const missing = new Request('http://localhost/', { method: 'POST', body: 'raw text' });
    expect(await parseBody(missing, { mode: 'content' })).toBe('raw text');
  });

  it('leaves unknown media types unread for the handler', async () => {
    const request = new Request('http://localhost/', {
      method: 'POST',
      headers: { 'content-type': 'application/octet-stream' },
      body: new Uint8Array([0, 255, 1, 2]),
    });

    expect(await parseBody(request, { mode: 'content' })).toBeUndefined();
    expect(request.bodyUsed).toBe(false);
    expect(Array.from(new Uint8Array(await request.arrayBuffer()))).toEqual([0, 255, 1, 2]);
  });

  it('reads raw mode bodies as text regardless of media type', async () => {
    const request = new Request('http://localhost/', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{bad',
    });
    expect(await parseBody(request, { mode: 'raw' })).toBe('{bad');
  });

  it('returns 413 when Content-Length exceeds bodyLimit without reading', async () => {
    const request = new Request('http://localhost/', {
      method: 'POST',
      headers: { 'content-type': 'text/plain', 'content-length': '2048' },
      body: 'x'.repeat(2048),
    });

    const error = await parseBody(request, { mode: 'content', bodyLimit: 1024 }).catch((caught) => caught);
    expect(error).toBeInstanceOf(Response);
    expect((error as Response).status).toBe(413);
    expect(request.bodyUsed).toBe(false);
  });

  it('returns 413 when a chunked body exceeds bodyLimit while reading', async () => {
    const request = streamRequest('http://localhost/', chunkedStream(['x'.repeat(600), 'y'.repeat(600)]), {
      'content-type': 'text/plain',
      'transfer-encoding': 'chunked',
    });

    const error = await parseBody(request, { mode: 'content', bodyLimit: 1024 }).catch((caught) => caught);
    expect(error).toBeInstanceOf(Response);
    expect((error as Response).status).toBe(413);
  });

  it('accepts bodies under bodyLimit', async () => {
    const request = new Request('http://localhost/', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ ok: true }),
    });
    expect(await parseBody(request, { mode: 'content', bodyLimit: 1024 })).toEqual({ ok: true });
  });

  it('enforces bodyLimit on chunked multipart/form-data bodies', async () => {
    const boundary = '----TestBoundary123';
    const part1 = `--${boundary}\r\nContent-Disposition: form-data; name="big"\r\n\r\n${'a'.repeat(120)}`;
    const part2 = `${'b'.repeat(120)}\r\n--${boundary}--\r\n`;
    const request = streamRequest('http://localhost/', chunkedStream([part1, part2]), {
      'content-type': `multipart/form-data; boundary=${boundary}`,
      'transfer-encoding': 'chunked',
    });

    const error = await parseBody(request, {
      mode: 'content',
      bodyLimit: 100,
      responseContentType: 'text/plain',
    }).catch((caught) => caught);
    expect(error).toBeInstanceOf(Response);
    expect((error as Response).status).toBe(413);
    expect((error as Response).headers.get('content-type')).toBe('text/plain');
  });

  it('parses chunked multipart/form-data within bodyLimit', async () => {
    const boundary = '----TestBoundary456';
    const part1 = `--${boundary}\r\nContent-Disposition: form-data; name="field"\r\n\r\nhello`;
    const part2 = `\r\n--${boundary}--\r\n`;
    const request = streamRequest('http://localhost/', chunkedStream([part1, part2]), {
      'content-type': `multipart/form-data; boundary=${boundary}`,
      'transfer-encoding': 'chunked',
    });

    const parsed = await parseBody(request, { mode: 'content', bodyLimit: 1024 });
    expect(parsed).toBeInstanceOf(FormData);
    expect((parsed as FormData).get('field')).toBe('hello');
  });

  it('returns 400 for malformed multipart/form-data bodies with and without bodyLimit', async () => {
    for (const bodyLimit of [undefined, 1024]) {
      const missingBoundary = new Request('http://localhost/', {
        method: 'POST',
        headers: { 'content-type': 'multipart/form-data' },
        body: 'not-multipart',
      });
      const err1 = await parseBody(missingBoundary, {
        mode: 'content',
        bodyLimit,
        responseContentType: 'text/plain',
      }).catch((caught) => caught);
      expect(err1).toBeInstanceOf(Response);
      expect((err1 as Response).status).toBe(400);
      expect((err1 as Response).headers.get('content-type')).toBe('text/plain');
      expect(await (err1 as Response).text()).toContain('Malformed multipart/form-data body');

      const truncated = new Request('http://localhost/', {
        method: 'POST',
        headers: { 'content-type': 'multipart/form-data; boundary=abc' },
        body: '--abc\r\nContent-Disposition: form-data; name="a"\r\n\r\npartial',
      });
      const err2 = await parseBody(truncated, { mode: 'content', bodyLimit }).catch((caught) => caught);
      expect(err2).toBeInstanceOf(Response);
      expect((err2 as Response).status).toBe(400);
      expect(await (err2 as Response).json()).toMatchObject({
        message: 'Malformed multipart/form-data body',
        statusCode: 400,
      });
    }
  });

  it('propagates responseContentType on 413 responses for Content-Length and chunked streams', async () => {
    const lengthReq = new Request('http://localhost/', {
      method: 'POST',
      headers: { 'content-type': 'text/plain', 'content-length': '500' },
      body: 'x'.repeat(500),
    });
    const lengthErr = await parseBody(lengthReq, {
      mode: 'content',
      bodyLimit: 100,
      responseContentType: 'text/plain',
    }).catch((caught) => caught);
    expect((lengthErr as Response).status).toBe(413);
    expect((lengthErr as Response).headers.get('content-type')).toBe('text/plain');

    const chunkedReq = streamRequest('http://localhost/', chunkedStream(['a'.repeat(80), 'b'.repeat(80)]), {
      'content-type': 'text/plain',
      'transfer-encoding': 'chunked',
    });
    const chunkedErr = await parseBody(chunkedReq, {
      mode: 'content',
      bodyLimit: 100,
      responseContentType: 'text/plain',
    }).catch((caught) => caught);
    expect((chunkedErr as Response).status).toBe(413);
    expect((chunkedErr as Response).headers.get('content-type')).toBe('text/plain');
  });

  it('returns undefined for a JSON request with a bodyLimit and no body, or a body stream with no chunks', async () => {
    const noBody = new Request('http://localhost/', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
    });
    expect(await parseBody(noBody, { mode: 'content', bodyLimit: 100 })).toBeUndefined();

    const emptyStream = streamRequest('http://localhost/', chunkedStream([]), { 'content-type': 'application/json' });
    expect(await parseBody(emptyStream, { mode: 'content', bodyLimit: 100 })).toBeUndefined();
  });

  it('skips the empty chunks a body stream can yield while counting bytes against bodyLimit', async () => {
    const encoder = new TextEncoder();
    const gappyStream = () =>
      new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(new Uint8Array(0));
          controller.enqueue(encoder.encode('{"a":'));
          controller.enqueue(new Uint8Array(0));
          controller.enqueue(encoder.encode('1}'));
          controller.close();
        },
      });
    const json = streamRequest('http://localhost/', gappyStream(), { 'content-type': 'application/json' });
    expect(await parseBody(json, { mode: 'content', bodyLimit: 7 })).toEqual({ a: 1 });

    const overLimit = streamRequest('http://localhost/', gappyStream(), { 'content-type': 'application/json' });
    const error = await parseBody(overLimit, { mode: 'content', bodyLimit: 6 }).catch((caught) => caught);
    expect((error as Response).status).toBe(413);
  });

  it('still answers 413 when cancelling an over-limit upstream body fails', async () => {
    const request = streamRequest(
      'http://localhost/',
      failingCancelStream(['x'.repeat(80), 'y'.repeat(80), 'z'.repeat(80), 'w'.repeat(80)]),
      {
        'content-type': 'text/plain',
      }
    );
    const error = await parseBody(request, { mode: 'content', bodyLimit: 100 }).catch((caught) => caught);
    expect((error as Response).status).toBe(413);
  });
});

/** A source stream whose `cancel` records its reason and then fails, as a broken upstream might. */
function failingCancelStream(chunks: string[], cancelled: unknown[] = []): ReadableStream<Uint8Array> {
  const encoder = new TextEncoder();
  let index = 0;
  return new ReadableStream({
    pull(controller) {
      const chunk = chunks[index++];
      if (chunk === undefined) controller.close();
      else controller.enqueue(encoder.encode(chunk));
    },
    cancel(reason) {
      cancelled.push(reason);
      throw new Error('upstream cancel failed');
    },
  });
}

describe('createBoundedRequest', () => {
  it('returns a request without a body unchanged', () => {
    const request = new Request('http://localhost/', { method: 'GET' });
    expect(createBoundedRequest(request, 10)).toBe(request);
  });

  it('streams a body within the limit unchanged, keeping method, URL and headers', async () => {
    const encoder = new TextEncoder();
    const source = new ReadableStream<Uint8Array>({
      start(controller) {
        for (const chunk of ['', 'ab', '', 'cd']) controller.enqueue(encoder.encode(chunk));
        controller.close();
      },
    });
    const bounded = createBoundedRequest(streamRequest('http://localhost/upload?x=1', source, { 'x-trace': 't1' }), 4);

    expect(bounded.method).toBe('POST');
    expect(bounded.url).toBe('http://localhost/upload?x=1');
    expect(bounded.headers.get('x-trace')).toBe('t1');
    expect(await bounded.text()).toBe('abcd');
  });

  it('errors the body with a 413 Response once more than bodyLimit bytes are read, even if the upstream cancel fails', async () => {
    const cancelled: unknown[] = [];
    const bounded = createBoundedRequest(
      streamRequest('http://localhost/', failingCancelStream(['abc', 'def', 'ghi', 'jkl'], cancelled), {}),
      5,
      'text/plain'
    );

    const error = await bounded.text().catch((caught) => caught);
    expect(error).toBeInstanceOf(Response);
    expect((error as Response).status).toBe(413);
    expect((error as Response).headers.get('content-type')).toBe('text/plain');
    expect(cancelled).toHaveLength(1);
  });

  it('passes a consumer cancel to the upstream body, before or after reading starts', async () => {
    for (const readFirst of [false, true]) {
      const cancelled: unknown[] = [];
      const bounded = createBoundedRequest(
        streamRequest('http://localhost/', failingCancelStream(['abc', 'def', 'ghi'], cancelled), {}),
        100
      );
      const reader = (bounded.body as ReadableStream<Uint8Array>).getReader();
      if (readFirst) {
        expect(new TextDecoder().decode((await reader.read()).value)).toBe('abc');
      }

      // A failing upstream cancel does not surface to the consumer.
      await reader.cancel('client went away');

      expect(cancelled).toEqual(['client went away']);
    }
  });
});
