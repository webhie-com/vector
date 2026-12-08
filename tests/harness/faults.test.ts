import { describe, expect, test } from 'bun:test';
import { waitFor } from '../helpers/wait';
import { acceptNeverReply, closeMidResponse, refuseConnections } from './faults';

/** Connect raw TCP, send `request`, and resolve everything received once the peer closes. */
function exchange(address: string, request: string): Promise<string> {
  const [hostname = '', port = ''] = address.split(':');
  return new Promise((resolve, reject) => {
    let received = '';
    Bun.connect({
      hostname,
      port: Number(port),
      socket: {
        open(socket) {
          socket.write(request);
        },
        data(_socket, data) {
          received += data.toString();
        },
        close() {
          resolve(received);
        },
        error(_socket, error) {
          reject(error);
        },
      },
    }).catch(reject);
  });
}

describe('acceptNeverReply', () => {
  test('accepts the connection but never answers', async () => {
    await using server = acceptNeverReply();

    const attempt = fetch(`http://${server.address}/`, { signal: AbortSignal.timeout(200) });

    await expect(attempt).rejects.toMatchObject({ name: 'TimeoutError' });
    expect(server.connections).toBe(1);
  });

  test('stop() closes accepted connections and the listener', async () => {
    const server = acceptNeverReply();
    const pending = exchange(server.address, 'GET / HTTP/1.1\r\nHost: x\r\n\r\n');
    await waitFor(() => server.connections === 1);
    await server.stop();

    await expect(pending).resolves.toBe('');
    await expect(fetch(`http://${server.address}/`)).rejects.toMatchObject({ code: 'ECONNREFUSED' });
  });
});

describe('refuseConnections', () => {
  test('connections are refused', async () => {
    await using server = refuseConnections();

    await expect(fetch(`http://${server.address}/`)).rejects.toMatchObject({ code: 'ECONNREFUSED' });
    await expect(exchange(server.address, 'PING\r\n')).rejects.toMatchObject({ code: 'ECONNREFUSED' });
    expect(server.connections).toBe(0);
  });
});

describe('closeMidResponse', () => {
  test('sends HTTP headers and part of the body, then closes', async () => {
    await using server = closeMidResponse();

    const res = await fetch(`http://${server.address}/`);

    expect(res.status).toBe(200);
    expect(res.headers.get('content-length')).toBe('1024');
    await expect(res.text()).rejects.toThrow();
    expect(server.connections).toBe(1);
  });

  test('sends custom bytes (e.g. a truncated Redis reply) after the first request, then closes', async () => {
    await using server = closeMidResponse('$100\r\nonly part');

    await expect(exchange(server.address, '*1\r\n$4\r\nPING\r\n')).resolves.toBe('$100\r\nonly part');
  });
});
