// Regression tests for VEC-129, driven through a real server started by Vector, on both routers.
// docs/routing.md said a chunked body over a route's `bodyLimit` is aborted with `413` and the handler
// never runs. That holds only where Vector reads the body before the handler. On a `rawRequest: true`
// route without `schema.input` (or with `validate: false`), and for a media type Vector leaves unread
// (`application/octet-stream`, `image/*`), the handler runs first, so a handler with side effects
// before reading the body, or one that never reads it, runs for an oversized request. Rejecting those
// before the handler would mean buffering the whole body first, which is what these routes exist to
// avoid, so the documented contract (LIMIT-006) is now: where Vector reads the body (parsing it, or
// validating it on a raw route) the handler never runs; where the handler reads it, the handler runs
// and its read rejects with the `413` as soon as the count crosses the limit. A declared
// `Content-Length` over the limit is `413` before the handler on every route that takes a body
// (LIMIT-005). Requests go over a raw socket, so the wire is exactly `Transfer-Encoding: chunked` with
// no `Content-Length`. The body path does not depend on the router once a route matched, so the
// matrix spreads over media types and route options, with one native and one JS router variant.

import { describe, expect, test } from 'bun:test';
import { once } from 'node:events';
import { connect } from 'node:net';
import { z } from 'zod';
import { route } from '../../../src/index';
import { routerMatrix, startApp } from '../../harness';

interface RawResponse {
  status: number;
  body: string;
}

/** Parses one complete response (with a `Content-Length`) off the front of `buffer`, or returns null. */
function takeResponse(buffer: Buffer): { response: RawResponse; size: number } | null {
  const end = buffer.indexOf('\r\n\r\n');
  if (end === -1) return null;
  const head = buffer.subarray(0, end).toString('latin1');
  const length = Number(/^content-length:\s*(\d+)/im.exec(head)?.[1] ?? 0);
  if (buffer.length < end + 4 + length) return null;
  const body = buffer.subarray(end + 4, end + 4 + length).toString();
  return { response: { status: Number(head.split(' ')[1]), body }, size: end + 4 + length };
}

/**
 * One keep-alive HTTP/1.1 connection. `send` writes the request as given and resolves with the next
 * complete response, so a chunked body without its last chunk stays open: a response that still
 * arrives did not wait for the end of the body.
 */
async function openConnection(url: string) {
  const { hostname, port } = new URL(url);
  const socket = connect({ host: hostname, port: Number(port) });
  await once(socket, 'connect');
  let received = Buffer.alloc(0);
  let closed = false;
  let wake = () => {};
  socket.on('data', (data) => {
    received = Buffer.concat([received, data]);
    wake();
  });
  socket.on('close', () => {
    closed = true;
    wake();
  });
  socket.on('error', () => {}); // surfaces as `close`
  return {
    async send(head: string, pieces: readonly string[]): Promise<RawResponse> {
      socket.write(head + pieces.join(''));
      while (true) {
        const taken = takeResponse(received);
        if (taken) {
          received = received.subarray(taken.size);
          return taken.response;
        }
        if (closed) throw new Error(`connection closed before a full response: ${received}`);
        await new Promise<void>((resolve) => {
          wake = resolve;
        });
      }
    },
    [Symbol.dispose]: () => socket.destroy(),
  };
}

async function send(url: string, head: string, pieces: readonly string[]): Promise<RawResponse> {
  using connection = await openConnection(url);
  return await connection.send(head, pieces);
}

const chunk = (data: string) => `${data.length.toString(16)}\r\n${data}\r\n`;
const LAST_CHUNK = '0\r\n\r\n';
const PAYLOAD = 'x'.repeat(16);
const BOUNDARY = 'vec129';

/** What a shape's `extract` needs from the handler's context. */
interface BodyContext {
  content?: unknown;
  request: Request;
}

/** A route shape: media type and route options, who reads the body, and how the handler gets the payload. */
interface Shape {
  name: string;
  contentType: string | null;
  /** Vector reads the body before the handler (true) or leaves it to the handler (false). */
  vectorReads: boolean;
  rawRequest?: boolean;
  schema?: z.ZodType;
  validate?: boolean;
  query?: string;
  /** The wire body carrying `payload`. */
  wrap(payload: string): string;
  /** The payload as the handler gets it. */
  extract(ctx: BodyContext): string | Promise<string>;
}

const field = (ctx: BodyContext) => String((ctx.content as Record<string, unknown>).a);
const requestText = (ctx: BodyContext) => ctx.request.text();
const plain = (payload: string) => payload;

const SHAPES: readonly Shape[] = [
  // Vector parses the body before the handler.
  {
    name: 'application/json',
    contentType: 'application/json',
    vectorReads: true,
    wrap: (p) => JSON.stringify({ a: p }),
    extract: field,
  },
  {
    name: 'urlencoded form',
    contentType: 'application/x-www-form-urlencoded',
    vectorReads: true,
    wrap: (p) => `a=${p}`,
    extract: field,
  },
  {
    name: 'multipart/form-data',
    contentType: `multipart/form-data; boundary=${BOUNDARY}`,
    vectorReads: true,
    wrap: (p) => `--${BOUNDARY}\r\nContent-Disposition: form-data; name="a"\r\n\r\n${p}\r\n--${BOUNDARY}--\r\n`,
    extract: (ctx) => String((ctx.content as FormData).get('a')),
  },
  { name: 'no content-type', contentType: null, vectorReads: true, wrap: plain, extract: (ctx) => String(ctx.content) },
  {
    name: 'text/plain',
    contentType: 'text/plain',
    vectorReads: true,
    wrap: plain,
    extract: (ctx) => String(ctx.content),
  },
  // Vector validates the body of a raw route against `schema.input` before the handler; a schema without
  // `body` still reads it (BODY-013).
  {
    name: 'rawRequest + schema.input with body',
    contentType: 'text/plain',
    vectorReads: true,
    rawRequest: true,
    schema: z.object({ body: z.string() }),
    wrap: plain,
    extract: requestText,
  },
  {
    name: 'rawRequest + query-only schema.input',
    contentType: 'text/plain',
    vectorReads: true,
    rawRequest: true,
    schema: z.object({ query: z.object({ token: z.string() }) }),
    query: '?token=t',
    wrap: plain,
    extract: requestText,
  },
  // The handler reads the body itself.
  {
    name: 'application/octet-stream',
    contentType: 'application/octet-stream',
    vectorReads: false,
    wrap: plain,
    extract: requestText,
  },
  { name: 'image/png', contentType: 'image/png', vectorReads: false, wrap: plain, extract: requestText },
  {
    name: 'rawRequest',
    contentType: 'text/plain',
    vectorReads: false,
    rawRequest: true,
    wrap: plain,
    extract: requestText,
  },
  {
    name: 'rawRequest + schema.input, validate: false',
    contentType: 'text/plain',
    vectorReads: false,
    rawRequest: true,
    schema: z.object({ body: z.string() }),
    validate: false,
    wrap: plain,
    extract: requestText,
  },
];

// One variant per router: the body path does not depend on which one matched the route.
const VARIANTS = routerMatrix('/upload').filter((v) => v.name === 'native :param' || v.name === 'js wildcard');
const casesFor = (shapes: readonly Shape[]) =>
  VARIANTS.flatMap((variant) => shapes.map((shape) => ({ shape, variant, label: `${variant.name}, ${shape.name}` })));
type Case = ReturnType<typeof casesFor>[number];
const ALL = casesFor(SHAPES);
const VECTOR_READS = casesFor(SHAPES.filter((shape) => shape.vectorReads));
const HANDLER_READS = casesFor(SHAPES.filter((shape) => !shape.vectorReads));
const RAW = casesFor(SHAPES.filter((shape) => shape.name === 'rawRequest'));

/** The wire body at exactly the route's `bodyLimit`. */
const atLimit = (c: Case) => c.shape.wrap(PAYLOAD);

/** Request head for `c`; `framing` is the `Content-Length` or `Transfer-Encoding` header. */
function head(c: Case, framing: string): string {
  const contentType = c.shape.contentType === null ? '' : `Content-Type: ${c.shape.contentType}\r\n`;
  return `POST ${c.variant.path('x')}${c.shape.query ?? ''} HTTP/1.1\r\nHost: localhost\r\n${contentType}${framing}\r\n\r\n`;
}
const chunkedHead = (c: Case) => head(c, 'Transfer-Encoding: chunked');
const sizedHead = (c: Case, length: number) => head(c, `Content-Length: ${length}`);

/**
 * What the handler does and did. `runs` counts before it touches the body and `finished` after it got
 * the payload; `mode` says whether it reads the body, ignores it, or reads it and catches a failure.
 */
interface Probe {
  runs: number;
  finished: number;
  mode: 'read' | 'ignore' | 'catch';
}

/** One `POST` route of shape `c.shape` with `bodyLimit` set to the length of `atLimit(c)`. */
async function uploadApp(c: Case) {
  const probe: Probe = { runs: 0, finished: 0, mode: 'read' };
  const { shape } = c;
  const app = await startApp({
    routes: [
      route(
        {
          method: 'POST',
          path: c.variant.route,
          expose: true,
          rawRequest: shape.rawRequest ?? false,
          bodyLimit: atLimit(c).length,
          ...(shape.schema ? { schema: { input: shape.schema } } : {}),
          ...(shape.validate === false ? { validate: false } : {}),
        },
        async (ctx) => {
          probe.runs++;
          if (probe.mode === 'ignore') return { payload: null };
          if (probe.mode === 'catch') {
            try {
              await shape.extract(ctx);
            } catch (error) {
              if (error instanceof Response) return { caught: error.status };
              throw error;
            }
            return { caught: null };
          }
          const payload = await shape.extract(ctx);
          probe.finished++;
          return { payload };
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
    const body = `${atLimit(c)}x`;
    const res = await send(app.url, sizedHead(c, body.length), [body]);
    expect({ status: res.status, runs: probe.runs }).toEqual({ status: 413, runs: 0 });
  });

  // @behaviour LIMIT-006 LIMIT-007
  test.each(ALL)('$label: a chunked body of exactly the limit reaches the handler whole', async (c) => {
    const { app, probe } = await uploadApp(c);
    await using _ = app;
    const body = atLimit(c);
    const half = Math.floor(body.length / 2);
    const res = await send(app.url, chunkedHead(c), [chunk(body.slice(0, half)), chunk(body.slice(half)), LAST_CHUNK]);
    expect({ status: res.status, body: JSON.parse(res.body), runs: probe.runs }).toEqual({
      status: 200,
      body: { payload: PAYLOAD },
      runs: 1,
    });
  });

  // @behaviour LIMIT-006
  test.each(VECTOR_READS)('$label: a chunked body over the limit is 413 and the handler never runs', async (c) => {
    const { app, probe } = await uploadApp(c);
    await using _ = app;
    // One byte over the limit, and the body never ends.
    const res = await send(app.url, chunkedHead(c), [chunk(atLimit(c)), chunk('x')]);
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
    const res = await send(app.url, chunkedHead(c), [chunk(atLimit(c)), chunk('x')]);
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
    probe.mode = 'ignore';
    const res = await send(app.url, chunkedHead(c), [chunk(atLimit(c)), chunk('x'), LAST_CHUNK]);
    expect({ status: res.status, body: JSON.parse(res.body), runs: probe.runs }).toEqual({
      status: 200,
      body: { payload: null },
      runs: 1,
    });
  });

  // @behaviour LIMIT-006
  test.each(
    RAW
  )('$label: a handler that catches the 413 answers itself, and the connection serves the next request', async (c) => {
    const { app, probe } = await uploadApp(c);
    await using _ = app;
    using connection = await openConnection(app.url);
    probe.mode = 'catch';
    const caught = await connection.send(chunkedHead(c), [chunk(atLimit(c)), chunk('x'), LAST_CHUNK]);
    probe.mode = 'read';
    const next = await connection.send(sizedHead(c, atLimit(c).length), [atLimit(c)]);
    expect([caught, next].map((res) => ({ status: res.status, body: JSON.parse(res.body) }))).toEqual([
      { status: 200, body: { caught: 413 } },
      { status: 200, body: { payload: PAYLOAD } },
    ]);
  });
});
