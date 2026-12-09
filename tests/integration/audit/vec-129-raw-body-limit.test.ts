// Regression tests for VEC-129, driven through a real server started by Vector, on both routers.
// docs/routing.md said a chunked body over a route's `bodyLimit` is aborted with `413` and the handler
// never runs. That holds only where Vector reads the body before the handler. On a `rawRequest: true`
// route, and for a media type Vector leaves unread (`application/octet-stream`), the handler runs
// first, so a handler with side effects before reading the body, or one that never reads it, runs for
// an oversized request. Rejecting those before the handler would mean buffering the whole body first,
// which is what these routes exist to avoid, so the documented contract (LIMIT-006) is now: where
// Vector reads the body (parsing it, or validating it on a raw route) the handler never runs; where
// the handler reads it, the handler runs and its read rejects with the `413` as soon as the count
// crosses the limit. A declared `Content-Length` over the limit is `413` before the handler everywhere
// (LIMIT-005). Requests go over a raw socket, so the wire is exactly `Transfer-Encoding: chunked` with
// no `Content-Length`.

import { describe, expect, test } from 'bun:test';
import { connect } from 'node:net';
import { z } from 'zod';
import { route } from '../../../src/index';
import { routerMatrix, startApp } from '../../harness';

const LIMIT = 16;

interface RawResponse {
  status: number;
  body: string;
}

/**
 * Sends one HTTP/1.1 request over a fresh socket and resolves with the response as soon as it is
 * complete. The body pieces are written as given, so a chunked body without its last chunk stays
 * open: a response that still arrives did not wait for the end of the body.
 */
function send(url: string, head: string, body: readonly string[]): Promise<RawResponse> {
  const { hostname, port } = new URL(url);
  return new Promise((resolve, reject) => {
    let received = Buffer.alloc(0);
    const socket = connect({ host: hostname, port: Number(port) });
    socket.on('error', reject);
    socket.on('close', () => reject(new Error(`connection closed before a full response: ${received}`)));
    socket.on('data', (data) => {
      received = Buffer.concat([received, data]);
      const end = received.indexOf('\r\n\r\n');
      if (end === -1) return;
      const responseHead = received.subarray(0, end).toString('latin1');
      const length = Number(/^content-length:\s*(\d+)/im.exec(responseHead)?.[1] ?? 0);
      const rest = received.subarray(end + 4);
      if (rest.length < length) return;
      socket.removeAllListeners('close');
      socket.destroy();
      resolve({ status: Number(responseHead.split(' ')[1]), body: rest.subarray(0, length).toString() });
    });
    socket.write(head + body.join(''));
  });
}

const chunk = (data: string) => `${data.length.toString(16)}\r\n${data}\r\n`;
const LAST_CHUNK = '0\r\n\r\n';

const sendChunked = (url: string, path: string, contentType: string, pieces: readonly string[]) =>
  send(
    url,
    `POST ${path} HTTP/1.1\r\nHost: localhost\r\nContent-Type: ${contentType}\r\nTransfer-Encoding: chunked\r\n\r\n`,
    pieces
  );
const sendSized = (url: string, path: string, contentType: string, body: string) =>
  send(
    url,
    `POST ${path} HTTP/1.1\r\nHost: localhost\r\nContent-Type: ${contentType}\r\nContent-Length: ${body.length}\r\n\r\n`,
    [body]
  );

/** Route shapes by who reads the body: Vector before the handler (`vectorReads`), or the handler. */
const KINDS = [
  { kind: 'parsed text/plain', contentType: 'text/plain', rawRequest: false, validated: false, vectorReads: true },
  {
    kind: 'rawRequest + schema.input',
    contentType: 'text/plain',
    rawRequest: true,
    validated: true,
    vectorReads: true,
  },
  { kind: 'rawRequest', contentType: 'text/plain', rawRequest: true, validated: false, vectorReads: false },
  {
    kind: 'unread octet-stream',
    contentType: 'application/octet-stream',
    rawRequest: false,
    validated: false,
    vectorReads: false,
  },
] as const;

type Kind = (typeof KINDS)[number];

// POST to every non-HEAD variant: native `:param` and percent-encoded, and the JS router's trailing
// slash, `:param+` and wildcard.
const VARIANTS = routerMatrix('/upload').filter((variant) => variant.method === 'GET');
const casesFor = (kinds: readonly Kind[]) =>
  VARIANTS.flatMap((variant) => kinds.map((kind) => ({ ...kind, ...variant, label: `${variant.name}, ${kind.kind}` })));
const ALL = casesFor(KINDS);
const VECTOR_READS = casesFor(KINDS.filter((kind) => kind.vectorReads));
const HANDLER_READS = casesFor(KINDS.filter((kind) => !kind.vectorReads));

/** What the handler did: `runs` counts before it touches the body, `finished` after it read the body. */
interface Probe {
  runs: number;
  finished: number;
  read: boolean;
}

/** One `POST` route with `bodyLimit: LIMIT`; its handler reads the body as text unless `probe.read` is off. */
async function uploadApp(c: (typeof ALL)[number]) {
  const probe: Probe = { runs: 0, finished: 0, read: true };
  const app = await startApp({
    routes: [
      route(
        {
          method: 'POST',
          path: c.route,
          expose: true,
          rawRequest: c.rawRequest,
          bodyLimit: LIMIT,
          ...(c.validated ? { schema: { input: z.object({ body: z.string() }) } } : {}),
        },
        async (ctx) => {
          probe.runs++;
          if (!probe.read) return { read: null };
          const text = c.kind === 'parsed text/plain' ? String(ctx.content) : await ctx.request.text();
          probe.finished++;
          return { read: text.length, contentLength: ctx.request.headers.get('content-length') };
        }
      ),
    ],
  });
  return { app, probe };
}

describe('bodyLimit by who reads the body (VEC-129)', () => {
  // @behaviour LIMIT-005
  test.each(ALL)('$label: a Content-Length over the limit is 413 before the handler runs', async (c) => {
    const { app, probe } = await uploadApp(c);
    await using _ = app;
    const res = await sendSized(app.url, c.path('x'), c.contentType, 'a'.repeat(LIMIT + 1));
    expect({ status: res.status, runs: probe.runs }).toEqual({ status: 413, runs: 0 });
  });

  // @behaviour LIMIT-006 LIMIT-007
  test.each(ALL)('$label: a chunked body of exactly the limit reaches the handler whole', async (c) => {
    const { app, probe } = await uploadApp(c);
    await using _ = app;
    const res = await sendChunked(app.url, c.path('x'), c.contentType, [
      chunk('a'.repeat(LIMIT - 1)),
      chunk('b'),
      LAST_CHUNK,
    ]);
    expect({ status: res.status, body: JSON.parse(res.body), runs: probe.runs }).toEqual({
      status: 200,
      body: { read: LIMIT, contentLength: null },
      runs: 1,
    });
  });

  // @behaviour LIMIT-006
  test.each(VECTOR_READS)('$label: a chunked body over the limit is 413 and the handler never runs', async (c) => {
    const { app, probe } = await uploadApp(c);
    await using _ = app;
    // One byte over the limit, and the body never ends.
    const res = await sendChunked(app.url, c.path('x'), c.contentType, [chunk('a'.repeat(LIMIT)), chunk('b')]);
    expect({ status: res.status, statusCode: JSON.parse(res.body).statusCode, runs: probe.runs }).toEqual({
      status: 413,
      statusCode: 413,
      runs: 0,
    });
  });

  // @behaviour LIMIT-006
  test.each(
    HANDLER_READS
  )('$label: the handler runs, and its read of a chunked body over the limit is 413', async (c) => {
    const { app, probe } = await uploadApp(c);
    await using _ = app;
    // One byte over the limit, and the body never ends: the 413 comes when the count crosses the limit.
    const res = await sendChunked(app.url, c.path('x'), c.contentType, [chunk('a'.repeat(LIMIT)), chunk('b')]);
    expect({
      status: res.status,
      statusCode: JSON.parse(res.body).statusCode,
      runs: probe.runs,
      finished: probe.finished,
    }).toEqual({ status: 413, statusCode: 413, runs: 1, finished: 0 });
  });

  // @behaviour LIMIT-006
  test.each(
    HANDLER_READS
  )('$label: a handler that never reads a chunked body over the limit answers as usual', async (c) => {
    const { app, probe } = await uploadApp(c);
    await using _ = app;
    probe.read = false;
    const res = await sendChunked(app.url, c.path('x'), c.contentType, [
      chunk('a'.repeat(LIMIT)),
      chunk('b'),
      LAST_CHUNK,
    ]);
    expect({ status: res.status, body: JSON.parse(res.body), runs: probe.runs }).toEqual({
      status: 200,
      body: { read: null },
      runs: 1,
    });
  });
});
