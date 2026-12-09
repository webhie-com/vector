import { expect } from 'bun:test';
import { once } from 'node:events';
import { connect } from 'node:net';

/** A response exactly as the server wrote it to the socket. */
export interface WireResponse {
  status: number;
  /** Header fields in the order sent, names lower-cased. */
  headers: [string, string][];
  /** Every byte after the header block, until the server closed the connection. */
  body: Buffer;
}

/**
 * Sends one HTTP/1.1 request with `Connection: close` over a plain TCP socket and returns what the
 * server sent. Unlike `fetch`, nothing is decoded, added or dropped: no default `Accept-Encoding`
 * goes out, a gzip body arrives compressed, and a `HEAD` response's `Content-Length` is the one on
 * the wire.
 */
export async function wireRequest(
  url: string,
  method = 'GET',
  headers: Record<string, string> = {}
): Promise<WireResponse> {
  const { hostname, port, pathname, search } = new URL(url);
  const socket = connect({ host: hostname, port: Number(port) });
  const chunks: Buffer[] = [];
  socket.on('data', (chunk: Buffer) => chunks.push(chunk));
  await once(socket, 'connect');
  const closed = once(socket, 'close');
  const fields = Object.entries({ host: `${hostname}:${port}`, ...headers, connection: 'close' })
    .map(([name, value]) => `${name}: ${value}\r\n`)
    .join('');
  socket.write(`${method} ${pathname}${search} HTTP/1.1\r\n${fields}\r\n`);
  await closed;

  const received = Buffer.concat(chunks);
  const end = received.indexOf('\r\n\r\n');
  if (end === -1) throw new Error(`no complete response head in ${JSON.stringify(received.toString('latin1'))}`);
  const [statusLine = '', ...lines] = received.subarray(0, end).toString('latin1').split('\r\n');
  return {
    status: Number(statusLine.split(' ')[1]),
    headers: lines.map((line) => {
      const colon = line.indexOf(':');
      return [line.slice(0, colon).toLowerCase(), line.slice(colon + 1).trim()];
    }),
    body: received.subarray(end + 4),
  };
}

/** The value of header `name`, or `null` when it was not sent. */
export function wireHeader(response: WireResponse, name: string): string | null {
  return response.headers.find(([field]) => field === name)?.[1] ?? null;
}

/** Headers that frame the body on the wire; a streamed body may be framed differently on HEAD. */
const FRAMING = ['content-length', 'transfer-encoding'];

/** Header fields except `date` (it can tick between two requests) and the framing ones, sorted. */
function otherHeaders(response: WireResponse): [string, string][] {
  return response.headers.filter(([name]) => name !== 'date' && !FRAMING.includes(name)).sort();
}

/**
 * Sends `GET` and then `HEAD` for `url` with the same `headers`, and checks the `HEAD` is the `GET`
 * without its body, as RFC 9110 §9.3.2 asks: the same status and header fields, no body bytes, and
 * a `Content-Length` that is either left out or the length of the body the `GET` sent. A `GET` sent
 * with a `Content-Length` is checked against the bytes that followed.
 */
export async function expectWireHeadLikeGet(url: string, headers: Record<string, string> = {}) {
  const get = await wireRequest(url, 'GET', headers);
  const head = await wireRequest(url, 'HEAD', headers);
  const getLength = wireHeader(get, 'content-length');
  if (getLength !== null) expect(Number(getLength)).toBe(get.body.length);
  expect(head.body).toHaveLength(0);
  expect(head.status).toBe(get.status);
  expect([null, getLength]).toContain(wireHeader(head, 'content-length'));
  expect(otherHeaders(head)).toEqual(otherHeaders(get));
  return { get, head };
}
