// Request body parsing and body size limits, through a real server (docs/routing.md "Request Body
// Parsing" and "Body size limits", CHANGELOG.md security fixes). Written from the docs and the public
// API only.
//
// "Not read" and "rejected before reading" are shown from the client side: the request body is a
// stream the test keeps open (or a raw request whose Content-Length promises more bytes than are
// sent). A server that waited for the whole body would never answer, so a response that arrives
// while the body is still unfinished proves it was not read to the end.
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { z } from 'zod';
import { createResponse, route } from '../../../src/index';
import { routerMatrix, servedBy, startApp, type TestApp } from '../../harness';

const encoder = new TextEncoder();
const TEN_MB = 10 * 1024 * 1024;

/** What a handler saw in `ctx.content`, in a JSON-friendly form. */
async function describeContent(content: unknown) {
  if (content instanceof FormData) {
    const entries: [string, string][] = [];
    for (const [name, value] of content.entries() as Iterable<[string, string | File]>) {
      entries.push([name, typeof value === 'string' ? value : `file ${value.name}: ${await value.text()}`]);
    }
    return { kind: 'FormData', entries };
  }
  return { kind: content === undefined ? 'undefined' : typeof content, content };
}

/**
 * A request body stream the test controls: chunks go out as `push`ed, and it ends on `end()`. A
 * response that arrives first can cancel it (the client stops sending), which `end()` allows for.
 */
function streamedBody() {
  let controller!: ReadableStreamDefaultController<Uint8Array>;
  let open = true;
  const stream = new ReadableStream<Uint8Array>({
    start(c) {
      controller = c;
    },
    cancel() {
      open = false;
    },
  });
  return {
    stream,
    push: (text: string) => controller.enqueue(encoder.encode(text)),
    end: () => {
      if (open) controller.close();
      open = false;
    },
  };
}

/** Issue paths of a 422 response, e.g. `[['body', 'name']]`. */
const issuePaths = async (res: Response) =>
  ((await res.json()) as { issues: { path: unknown }[] }).issues.map((issue) => issue.path);

/** `fetch` options for a chunked (`duplex: 'half'`) request with the given body stream. */
const streaming = (body: ReadableStream<Uint8Array>, contentType = 'application/json') =>
  ({ method: 'POST', body, duplex: 'half', headers: { 'content-type': contentType } }) as RequestInit;

/**
 * Write `request` (raw HTTP/1.1) to the app's port and resolve with the start of the response as
 * soon as its status line and headers have arrived. The socket is closed afterwards, so a request
 * body the server never waited for can stay incomplete.
 */
async function rawResponseHead(app: TestApp, request: string): Promise<string> {
  const { hostname, port } = new URL(app.url);
  let received = '';
  let settle!: (head: string) => void;
  let fail!: (error: Error) => void;
  const head = new Promise<string>((resolve, reject) => {
    settle = resolve;
    fail = reject;
  });
  const socket = await Bun.connect({
    hostname,
    port: Number(port),
    socket: {
      data(_socket, data) {
        received += data.toString();
        if (received.includes('\r\n\r\n')) settle(received);
      },
      close() {
        fail(new Error(`connection closed before a response head; received: ${JSON.stringify(received)}`));
      },
    },
  });
  socket.write(request);
  try {
    return await head;
  } finally {
    socket.end();
  }
}

describe('body parsing by media type', () => {
  let app: TestApp;
  const runs = { echo: 0, raw: 0, size: 0 };

  beforeAll(async () => {
    app = await startApp({
      routes: [
        route({ method: 'POST', path: '/echo', expose: true }, async (ctx) => {
          runs.echo += 1;
          return describeContent(ctx.content);
        }),
        // Reads the original bytes itself when Vector left the body unread.
        route({ method: 'POST', path: '/bytes', expose: true }, async (ctx) => ({
          contentIsUndefined: ctx.content === undefined,
          bytes: Array.from(new Uint8Array(await ctx.request.arrayBuffer())),
        })),
        route({ method: 'POST', path: '/raw', expose: true, rawRequest: true }, async (ctx) => {
          runs.raw += 1;
          return { contentIsUndefined: ctx.content === undefined, text: await ctx.request.text() };
        }),
        route({ method: 'POST', path: '/size', expose: true, rawRequest: true }, async (ctx) => {
          runs.size += 1;
          return { bytes: (await ctx.request.arrayBuffer()).byteLength };
        }),
        // A schema that would reject the request: a malformed body must be answered before it runs.
        route(
          {
            method: 'POST',
            path: '/validated',
            expose: true,
            schema: { input: z.object({ body: z.object({ name: z.string() }) }) },
          },
          () => {
            runs.echo += 1;
            return { ok: true };
          }
        ),
      ],
    });
  });
  afterAll(() => app.stop());

  const post = (path: string, body: RequestInit['body'], contentType?: string) =>
    app.fetch(path, {
      method: 'POST',
      body,
      headers: contentType === undefined ? undefined : { 'content-type': contentType },
    });

  // @behaviour BODY-001
  test('an application/json body is parsed into ctx.content', async () => {
    const res = await post('/echo', JSON.stringify({ name: 'Ada', tags: ['a', 'b'], n: 1 }), 'application/json');
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ kind: 'object', content: { name: 'Ada', tags: ['a', 'b'], n: 1 } });
  });

  // @behaviour BODY-002
  test.each([
    'application/vnd.api+json',
    'application/problem+json',
    'application/merge-patch+json',
  ])('a %s body (structured +json suffix) is parsed as JSON', async (contentType) => {
    const res = await post('/echo', '{"data":{"id":"1"}}', contentType);
    expect(await res.json()).toEqual({ kind: 'object', content: { data: { id: '1' } } });
  });

  // @behaviour BODY-003
  test.each([
    'Application/JSON; charset=utf-8',
    'APPLICATION/JSON',
    'application/json;charset=UTF-8',
    'Application/Vnd.Api+JSON; charset=utf-8',
  ])('media-type matching ignores case and parameters: %s is parsed as JSON', async (contentType) => {
    const res = await post('/echo', '{"a":1}', contentType);
    expect(await res.json()).toEqual({ kind: 'object', content: { a: 1 } });
  });

  // @behaviour BODY-004
  test('an empty JSON body gives ctx.content undefined, not a 400', async () => {
    const res = await post('/echo', '', 'application/json');
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ kind: 'undefined' });
  });

  // @behaviour BODY-005
  test.each([
    ['/echo', 'a route without a schema'],
    ['/validated', 'a route whose schema.input would reject the request'],
  ])('a malformed JSON body on %s (%s) is a 400 "Malformed JSON body" before validation and the handler', async (path) => {
    const before = runs.echo;
    const res = await post(path, '{bad', 'application/json');

    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({ error: true, message: 'Malformed JSON body', statusCode: 400 });
    expect(runs.echo).toBe(before);
  });

  // @behaviour BODY-006
  test('an x-www-form-urlencoded body becomes an object whose repeated fields are arrays', async () => {
    const res = await post('/echo', 'a=1&a=2&b=3&c=x%20y', 'application/x-www-form-urlencoded');
    expect(await res.json()).toEqual({ kind: 'object', content: { a: ['1', '2'], b: '3', c: 'x y' } });
  });

  // @behaviour BODY-007
  test('a multipart/form-data body becomes a native FormData, files included', async () => {
    const form = new FormData();
    form.append('title', 'report');
    form.append('title', 'draft');
    form.append('upload', new File(['file body'], 'notes.txt', { type: 'text/plain' }));

    const res = await app.fetch('/echo', { method: 'POST', body: form }); // fetch sets the boundary

    expect(await res.json()).toEqual({
      kind: 'FormData',
      entries: [
        ['title', 'report'],
        ['title', 'draft'],
        ['upload', 'file notes.txt: file body'],
      ],
    });
  });

  // @behaviour BODY-007
  test('a malformed multipart/form-data body is a 400 and the handler never runs', async () => {
    const before = runs.echo;
    const res = await post('/echo', 'not a multipart body', 'multipart/form-data; boundary=missing');
    expect(res.status).toBe(400);
    expect(runs.echo).toBe(before);
  });

  // @behaviour BODY-008
  test.each([
    'text/plain',
    'text/csv',
    'text/html; charset=utf-8',
  ])('a %s body becomes the raw text string', async (contentType) => {
    // JSON-looking text stays a string: only the media type decides.
    const res = await post('/echo', '{"a":1}\nline 2', contentType);
    expect(await res.json()).toEqual({ kind: 'string', content: '{"a":1}\nline 2' });
  });

  // @behaviour BODY-009
  test('a body sent without a content-type becomes the raw text string', async () => {
    // fetch adds no content-type for a byte body (it would add text/plain for a string).
    const res = await post('/echo', encoder.encode('{"plain":true}'));
    expect(await res.json()).toEqual({ kind: 'string', content: '{"plain":true}' });
  });

  // @behaviour BODY-010
  test.each([
    'application/octet-stream',
    'image/png',
    'application/pdf',
  ])('a %s body is not read: ctx.content is undefined and ctx.request still has the exact bytes', async (contentType) => {
    // Not valid UTF-8 (0xff, a lone continuation byte) and a NUL: any text decoding would change them.
    const bytes = [0x89, 0x50, 0x4e, 0x47, 0x00, 0xff, 0xfe, 0x80, 0x7b, 0x0d, 0x0a];
    const res = await post('/bytes', new Uint8Array(bytes), contentType);
    expect(await res.json()).toEqual({ contentIsUndefined: true, bytes });
  });

  // @behaviour BODY-010
  test('a body of another type is not read before the handler: the response can come while it is still streaming', async () => {
    const body = streamedBody();
    body.push('first chunk of an upload that has not finished');
    // The handler answers without touching ctx.request, so nothing waits for the end of the body.
    const res = await app.fetch('/echo', streaming(body.stream, 'application/octet-stream'));
    expect(await res.json()).toEqual({ kind: 'undefined' });
    body.end();
  });

  // @behaviour BODY-011
  test('rawRequest: true skips body parsing: ctx.content is undefined and ctx.request holds the unread body', async () => {
    const res = await post('/raw', '{"not":"parsed"}', 'application/json');
    expect(await res.json()).toEqual({ contentIsUndefined: true, text: '{"not":"parsed"}' });

    // Even a malformed JSON body reaches a raw route untouched.
    const malformed = await post('/raw', '{bad', 'application/json');
    expect(malformed.status).toBe(200);
    expect(await malformed.json()).toEqual({ contentIsUndefined: true, text: '{bad' });
  });

  // @behaviour LIMIT-001
  test('with maxRequestBodySize unset, a body over 10 MB is a 413 before any route runs; 10 MB exactly is accepted', async () => {
    const before = runs.size;
    const over = await post('/size', new Uint8Array(TEN_MB + 1), 'application/octet-stream');
    expect(over.status).toBe(413);
    expect(runs.size).toBe(before);

    const atLimit = await post('/size', new Uint8Array(TEN_MB), 'application/octet-stream');
    expect(atLimit.status).toBe(200);
    expect(await atLimit.json()).toEqual({ bytes: TEN_MB });
  });
});

describe('JSON body parsing on both routers', () => {
  // POST variants of the router matrix (HEAD carries no body).
  for (const variant of routerMatrix('/items').filter((v) => v.method === 'GET')) {
    // @behaviour BODY-001
    test(`${variant.name}: an application/json body is parsed into ctx.content`, async () => {
      await using app = await startApp({
        routes: [
          route({ method: 'POST', path: variant.route, expose: true }, (ctx) =>
            createResponse(200, { content: ctx.content }, { headers: { 'x-served-by': servedBy(ctx.request) } })
          ),
        ],
      });

      const res = await app.fetch(variant.path('42'), {
        method: 'POST',
        body: JSON.stringify({ id: 42, nested: { ok: true } }),
        headers: { 'content-type': 'application/json' },
      });

      expect(res.headers.get('x-served-by')).toBe(variant.router);
      expect(await res.json()).toEqual({ content: { id: 42, nested: { ok: true } } });
    });
  }
});

describe('streaming requests with schema.input', () => {
  let app: TestApp;
  const runs = { strict: 0, tokenOptionalBody: 0 };

  beforeAll(async () => {
    app = await startApp({
      routes: [
        route(
          {
            method: 'POST',
            path: '/token-optional-body',
            expose: true,
            schema: {
              input: z.object({
                query: z.object({ token: z.string() }),
                body: z.object({ name: z.string() }).optional(),
              }),
            },
          },
          (ctx) => {
            runs.tokenOptionalBody += 1;
            return { body: ctx.validatedInput.body };
          }
        ),
        route(
          {
            method: 'POST',
            path: '/strict',
            expose: true,
            schema: {
              input: z.object({ query: z.object({ token: z.string() }), body: z.object({ name: z.string() }) }),
            },
          },
          (ctx) => {
            runs.strict += 1;
            return { body: ctx.validatedInput.body, content: ctx.content };
          }
        ),
        route(
          {
            method: 'POST',
            path: '/optional-body',
            expose: true,
            schema: { input: z.object({ body: z.object({ name: z.string() }).optional() }) },
          },
          (ctx) => ({ body: ctx.validatedInput.body ?? null, content: ctx.content ?? null })
        ),
        route(
          {
            method: 'POST',
            path: '/thrown-body-issue',
            expose: true,
            // Throws its issues (as some validators do) instead of returning them.
            schema: {
              input: {
                '~standard': {
                  version: 1,
                  vendor: 'test',
                  validate: (value: unknown) => {
                    if ((value as { body?: { ready?: boolean } }).body?.ready === true) return { value };
                    throw Object.assign(new Error('invalid'), { issues: [{ message: 'not ready', path: ['body'] }] });
                  },
                },
              },
            },
          },
          (ctx) => ({ content: ctx.content })
        ),
        route(
          {
            method: 'POST',
            path: '/pathless',
            expose: true,
            // Until the body says `ready`, one issue of the shape `?issue=` names: no path or an empty
            // one (neither is an explicit non-body path), or a `body` path given as a path segment.
            schema: {
              input: {
                '~standard': {
                  version: 1,
                  vendor: 'test',
                  validate: (value: unknown) => {
                    const { body, query } = value as { body?: { ready?: boolean }; query: { issue?: string } };
                    if (body?.ready === true) return { value };
                    const paths: Record<string, { path?: (PropertyKey | { key: PropertyKey })[] }> = {
                      none: {},
                      empty: { path: [] },
                      segment: { path: [{ key: 'body' }, { key: 'ready' }] },
                    };
                    return { issues: [{ message: 'not ready', ...paths[query.issue ?? 'none'] }] };
                  },
                },
              },
            },
          },
          (ctx) => ({ content: ctx.content })
        ),
      ],
    });
  });
  afterAll(() => app.stop());

  // @behaviour BODY-012
  test('a failure without the body whose issues all have non-body paths is a 422 without reading the body', async () => {
    const before = runs.tokenOptionalBody;
    const body = streamedBody();
    body.push('{"name":"Ada"'); // valid so far, and never finished before the response

    // `body` is optional, so the only issue without the body is `query.token`.
    const res = await app.fetch('/token-optional-body', streaming(body.stream));

    expect(res.status).toBe(422);
    expect(await issuePaths(res)).toEqual([['query', 'token']]);
    expect(runs.tokenOptionalBody).toBe(before);
    body.end();
  });

  // @behaviour BODY-012 BODY-013
  test('control: with the token, the same route reads the streamed body and validates it', async () => {
    const body = streamedBody();
    body.push('{"name":"Ada"}');
    body.end();

    const res = await app.fetch('/token-optional-body?token=t', streaming(body.stream));

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ body: { name: 'Ada' } });
  });

  // @behaviour BODY-013
  test('a failure without the body that also names the body is not an early reject: the body is read first', async () => {
    const before = runs.strict;
    const body = streamedBody();
    body.push('{"name":42}'); // the body is required here, so its issue appears only once it is read
    body.end();

    const res = await app.fetch('/strict', streaming(body.stream));

    expect(res.status).toBe(422);
    const paths = await issuePaths(res);
    expect(paths).toContainEqual(['query', 'token']);
    expect(paths).toContainEqual(['body', 'name']);
    expect(runs.strict).toBe(before);
  });

  // @behaviour BODY-013
  test('a success without the body still reads and validates the body: ctx.validatedInput.body and ctx.content are set', async () => {
    const body = streamedBody();
    body.push('{"name":');
    body.push('"Ada"}');
    body.end();

    const res = await app.fetch('/optional-body', streaming(body.stream));

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ body: { name: 'Ada' }, content: { name: 'Ada' } });
  });

  // @behaviour BODY-013
  test('an invalid streamed body is still rejected after an early success without it', async () => {
    const body = streamedBody();
    body.push('{"name":42}');
    body.end();

    const res = await app.fetch('/optional-body', streaming(body.stream));

    expect(res.status).toBe(422);
    expect(await issuePaths(res)).toEqual([['body', 'name']]);
  });

  // @behaviour BODY-013
  test('when an issue names the body, the body is read and the request validated with it', async () => {
    const body = streamedBody();
    body.push('{"name":"Ada"}');
    body.end();

    const res = await app.fetch('/strict?token=t', streaming(body.stream));

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ body: { name: 'Ada' }, content: { name: 'Ada' } });
  });

  // @behaviour BODY-013
  test('thrown body issues without the body are not an early reject: the body is read and the request validated with it', async () => {
    const body = streamedBody();
    body.push('{"ready":true}');
    body.end();

    const res = await app.fetch('/thrown-body-issue', streaming(body.stream));

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ content: { ready: true } });
  });

  // @behaviour BODY-013
  test.each([
    ['none', 'an issue without a path'],
    ['empty', 'an issue with an empty path'],
    ['segment', 'an issue whose path segment names the body'],
  ])('%s: %s is not an early reject: the body is read and the request validated with it', async (issue) => {
    const body = streamedBody();
    body.push('{"ready":true}');
    body.end();

    const res = await app.fetch(`/pathless?issue=${issue}`, streaming(body.stream));

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ content: { ready: true } });
  });
});

describe('per-route bodyLimit', () => {
  const LIMIT = 16;
  const FORM_LIMIT = 1024;
  let app: TestApp;
  const runs = { limited: 0, limitedForm: 0, limitedBytes: 0 };

  beforeAll(async () => {
    app = await startApp({
      routes: [
        route({ method: 'POST', path: '/limited', expose: true, bodyLimit: LIMIT }, (ctx) => {
          runs.limited += 1;
          return { content: ctx.content ?? null };
        }),
        route({ method: 'POST', path: '/limited-form', expose: true, bodyLimit: FORM_LIMIT }, async (ctx) => {
          runs.limitedForm += 1;
          return describeContent(ctx.content);
        }),
        // Vector leaves an octet-stream body unread, so the handler reads it through the limit.
        route({ method: 'POST', path: '/limited-bytes', expose: true, bodyLimit: LIMIT }, async (ctx) => {
          runs.limitedBytes += 1;
          return { bytes: (await ctx.request.arrayBuffer()).byteLength };
        }),
        // Raw routes whose handler stops reading: before the first chunk, or after it.
        route(
          { method: 'POST', path: '/limited-raw-cancel', expose: true, rawRequest: true, bodyLimit: LIMIT },
          async (ctx) => {
            await ctx.request.body?.cancel();
            return { cancelled: true };
          }
        ),
        route(
          { method: 'POST', path: '/limited-raw-first-chunk', expose: true, rawRequest: true, bodyLimit: LIMIT },
          async (ctx) => {
            const reader = (ctx.request.body as ReadableStream<Uint8Array>).getReader();
            const { value } = await reader.read();
            await reader.cancel();
            return { first: new TextDecoder().decode(value) };
          }
        ),
      ],
    });
  });
  afterAll(() => app.stop());

  /** A JSON string of exactly `bytes` bytes. */
  const jsonOfLength = (bytes: number) => JSON.stringify('x'.repeat(bytes - 2));

  // @behaviour LIMIT-005
  test('a Content-Length over the limit is a 413 and the handler never runs', async () => {
    const before = runs.limited;
    const res = await app.fetch('/limited', {
      method: 'POST',
      body: jsonOfLength(LIMIT + 1),
      headers: { 'content-type': 'application/json' },
    });
    expect(res.status).toBe(413);
    expect(runs.limited).toBe(before);
  });

  // @behaviour LIMIT-005
  test('the Content-Length is checked before the body is read: the 413 comes although the body never arrives', async () => {
    const before = runs.limited;
    const head = await rawResponseHead(
      app,
      'POST /limited HTTP/1.1\r\nHost: localhost\r\nContent-Type: application/json\r\n' +
        `Content-Length: ${LIMIT * 100}\r\n\r\n{"partial":`
    );
    expect(head).toStartWith('HTTP/1.1 413');
    expect(runs.limited).toBe(before);
  });

  // @behaviour LIMIT-006
  test('a chunked body is counted while streaming: a 413 as soon as it crosses the limit, before it ends', async () => {
    const before = runs.limited;
    const body = streamedBody();
    body.push('x'.repeat(LIMIT + 1)); // over the limit, and the stream stays open

    const res = await app.fetch('/limited', streaming(body.stream));

    expect(res.status).toBe(413);
    expect(runs.limited).toBe(before);
    body.end();
  });

  // @behaviour LIMIT-007
  test('a body of exactly bodyLimit bytes is accepted, with a Content-Length or chunked', async () => {
    const exact = jsonOfLength(LIMIT);
    expect(encoder.encode(exact).byteLength).toBe(LIMIT);

    const withLength = await app.fetch('/limited', {
      method: 'POST',
      body: exact,
      headers: { 'content-type': 'application/json' },
    });
    expect(withLength.status).toBe(200);
    expect(await withLength.json()).toEqual({ content: JSON.parse(exact) });

    const body = streamedBody();
    body.push(exact.slice(0, 5));
    body.push(exact.slice(5));
    body.end();
    const chunked = await app.fetch('/limited', streaming(body.stream));
    expect(chunked.status).toBe(200);
    expect(await chunked.json()).toEqual({ content: JSON.parse(exact) });
  });

  // @behaviour BODY-004 LIMIT-007
  test('an empty body under a bodyLimit gives ctx.content undefined, with no body or an empty chunked one', async () => {
    const none = await app.fetch('/limited', { method: 'POST', headers: { 'content-type': 'application/json' } });
    expect(await none.json()).toEqual({ content: null });

    const body = streamedBody();
    body.end();
    const emptyChunked = await app.fetch('/limited', streaming(body.stream));
    expect(emptyChunked.status).toBe(200);
    expect(await emptyChunked.json()).toEqual({ content: null });
  });

  // @behaviour BODY-007 LIMIT-007
  test('a multipart body within the bodyLimit becomes a FormData', async () => {
    const form = new FormData();
    form.append('field', 'value');
    const res = await app.fetch('/limited-form', { method: 'POST', body: form });
    expect(await res.json()).toEqual({ kind: 'FormData', entries: [['field', 'value']] });
  });

  // @behaviour LIMIT-006
  test('a chunked multipart body over the bodyLimit is a 413 and the handler never runs', async () => {
    const boundary = 'vector-test-boundary';
    const part = `--${boundary}\r\nContent-Disposition: form-data; name="big"\r\n\r\n${'x'.repeat(FORM_LIMIT)}\r\n--${boundary}--\r\n`;
    const body = streamedBody();
    body.push(part);
    body.end();
    const before = runs.limitedForm;

    const res = await app.fetch('/limited-form', streaming(body.stream, `multipart/form-data; boundary=${boundary}`));

    expect(res.status).toBe(413);
    expect(runs.limitedForm).toBe(before);
  });

  // @behaviour BODY-007
  test('a malformed multipart body under a bodyLimit is a 400 and the handler never runs', async () => {
    const before = runs.limitedForm;
    const res = await app.fetch('/limited-form', {
      method: 'POST',
      body: 'not a multipart body',
      headers: { 'content-type': 'multipart/form-data; boundary=missing' },
    });
    expect(res.status).toBe(400);
    expect(runs.limitedForm).toBe(before);
  });

  // Vector leaves this body unread, so the handler runs and its own read rejects with the 413. Every
  // route shape of this rule, raw routes included, is covered by audit/vec-129-raw-body-limit.test.ts.
  // @behaviour LIMIT-006
  test('a chunked octet-stream body over the bodyLimit is a 413 when the handler reads it', async () => {
    const body = streamedBody();
    body.push('x'.repeat(LIMIT * 4));
    body.end();

    const res = await app.fetch('/limited-bytes', streaming(body.stream, 'application/octet-stream'));

    expect(res.status).toBe(413);
  });

  // @behaviour LIMIT-005 LIMIT-007
  test('control: an octet-stream body within the bodyLimit reaches the handler, and one with a Content-Length over it does not', async () => {
    const within = await app.fetch('/limited-bytes', {
      method: 'POST',
      body: new Uint8Array(LIMIT),
      headers: { 'content-type': 'application/octet-stream' },
    });
    expect(await within.json()).toEqual({ bytes: LIMIT });

    const before = runs.limitedBytes;
    const over = await app.fetch('/limited-bytes', {
      method: 'POST',
      body: new Uint8Array(LIMIT + 1),
      headers: { 'content-type': 'application/octet-stream' },
    });
    expect(over.status).toBe(413);
    expect(runs.limitedBytes).toBe(before);
  });

  // The client never finishes these bodies: the handler stopped reading, so the response must not
  // wait for the rest, and bytes the handler never read do not count toward the limit.
  // @behaviour LIMIT-006 BODY-011
  test('a rawRequest handler under a bodyLimit can cancel the body before reading it, and answers as usual', async () => {
    const body = streamedBody();
    body.push('x'.repeat(LIMIT - 1));

    const res = await app.fetch('/limited-raw-cancel', streaming(body.stream, 'application/octet-stream'));

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ cancelled: true });
    body.end();
  });

  // @behaviour LIMIT-006 BODY-011
  test('a rawRequest handler under a bodyLimit can read a chunk and then cancel, and answers as usual', async () => {
    const body = streamedBody();
    body.push('first');

    const res = await app.fetch('/limited-raw-first-chunk', streaming(body.stream, 'application/octet-stream'));

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ first: 'first' });
    body.end();
  });
});

describe('maxRequestBodySize on chunked bodies', () => {
  const MAX = 1024;
  let app: TestApp;
  const runs = { echo: 0 };

  beforeAll(async () => {
    app = await startApp({
      routes: [
        route({ method: 'POST', path: '/echo', expose: true }, (ctx) => {
          runs.echo += 1;
          return { length: (ctx.content as string).length };
        }),
      ],
      config: { maxRequestBodySize: MAX },
    });
  });
  afterAll(() => app.stop());

  /** A finished chunked JSON string body of exactly `bytes` bytes, sent in 256-byte chunks. */
  function chunkedJsonOf(bytes: number) {
    const json = JSON.stringify('x'.repeat(bytes - 2));
    const body = streamedBody();
    for (let sent = 0; sent < bytes; sent += 256) body.push(json.slice(sent, sent + 256));
    body.end();
    return streaming(body.stream);
  }

  // @behaviour LIMIT-004
  test('a chunked body over maxRequestBodySize is a 413 and the route never runs', async () => {
    const before = runs.echo;
    const res = await app.fetch('/echo', chunkedJsonOf(MAX * 4));
    expect(res.status).toBe(413);
    expect(runs.echo).toBe(before);
  });

  // @behaviour LIMIT-004
  test('control: a chunked body at maxRequestBodySize is accepted', async () => {
    const res = await app.fetch('/echo', chunkedJsonOf(MAX));
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ length: MAX - 2 });
  });
});
