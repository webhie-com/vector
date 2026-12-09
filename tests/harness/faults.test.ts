import { describe, expect, test } from 'bun:test';
import { RedisClient } from 'bun';
import { waitFor } from '../helpers/wait';
import { acceptNeverReply, closeMidResponse, fakeRedis, refuseConnections, tcpProxy } from './faults';

/**
 * What a refused connection reports. A raw connect says `ECONNREFUSED` on every supported Bun, so
 * refusals are checked with `exchange`; `fetch` names the same failure `ConnectionRefused` on Bun
 * 1.4.0 (the `engines.bun` floor) and `ECONNREFUSED` on 1.4.5, so for `fetch` only the failure is.
 */
const REFUSED = 'ECONNREFUSED';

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
    await expect(exchange(server.address, 'PING\r\n')).rejects.toMatchObject({ code: REFUSED });
    await expect(fetch(`http://${server.address}/`)).rejects.toThrow();
  });
});

describe('refuseConnections', () => {
  test('connections are refused', async () => {
    await using server = refuseConnections();

    await expect(exchange(server.address, 'PING\r\n')).rejects.toMatchObject({ code: REFUSED });
    await expect(fetch(`http://${server.address}/`)).rejects.toThrow();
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

describe('fakeRedis', () => {
  test('a real RedisClient can SET and GET through it', async () => {
    await using redis = fakeRedis();
    const client = new RedisClient(`redis://${redis.address}`);
    try {
      expect(await client.get('missing')).toBeNull();
      expect(await client.set('k', 'v é', 'EX', 60)).toBe('OK');
      expect(await client.get('k')).toBe('v é');
      expect(redis.store.get('k')).toBe(Buffer.from('v é').toString('latin1'));
      expect(redis.connections).toBe(1);
    } finally {
      client.close();
    }
  });
});

describe('tcpProxy', () => {
  test('proxies to its target, drops every connection while down, and proxies again once up', async () => {
    await using redis = fakeRedis();
    await using link = await tcpProxy(redis.address);
    const url = `redis://${link.address}`;
    const options = { autoReconnect: false, connectionTimeout: 1000 };

    const before = new RedisClient(url, options);
    const during = new RedisClient(url, options);
    const after = new RedisClient(url, options);
    try {
      expect(await before.set('k', 'v')).toBe('OK');

      link.down();
      await expect(before.get('k')).rejects.toMatchObject({ code: 'ERR_REDIS_CONNECTION_CLOSED' });
      await expect(during.get('k')).rejects.toMatchObject({ code: 'ERR_REDIS_CONNECTION_CLOSED' });

      link.up();
      expect(await after.get('k')).toBe('v');
      expect(link.connections).toBe(3);
    } finally {
      for (const client of [before, during, after]) {
        client.close();
      }
    }
  });
});
