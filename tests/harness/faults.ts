import { createServer, type Socket as NetSocket, connect as netConnect } from 'node:net';
import type { Socket, TCPSocketListener } from 'bun';
import { track } from './live';

/** A misbehaving peer on `127.0.0.1`, for pointing Redis clients or upstream URLs at. */
export interface FaultServer extends AsyncDisposable {
  /** `127.0.0.1:<port>`; build `http://${address}` or `redis://${address}` from it. */
  readonly address: string;
  /** TCP connections accepted so far. */
  readonly connections: number;
  /** Close the listener and every accepted connection. Idempotent. */
  stop(): Promise<void>;
}

/** Response headers promising 1 KiB of body, followed by far less of it. */
const PARTIAL_HTTP_RESPONSE =
  'HTTP/1.1 200 OK\r\nContent-Type: text/plain\r\nContent-Length: 1024\r\n\r\nonly part of the body';

function listen(onData: (socket: Socket) => void): FaultServer {
  let connections = 0;
  const listener: TCPSocketListener = Bun.listen({
    hostname: '127.0.0.1',
    port: 0,
    socket: {
      open() {
        connections += 1;
      },
      data: onData,
    },
  });
  const stop = async () => {
    listener.stop(true);
  };
  track(stop);
  return {
    address: `127.0.0.1:${listener.port}`,
    get connections() {
      return connections;
    },
    stop,
    [Symbol.asyncDispose]: stop,
  };
}

/** Accepts connections and reads requests but never writes a byte or closes. */
export function acceptNeverReply(): FaultServer {
  return listen(() => {});
}

/** Answers the first bytes it receives with `partial` (default: a truncated HTTP response), then closes. */
export function closeMidResponse(partial: string = PARTIAL_HTTP_RESPONSE): FaultServer {
  return listen((socket) => {
    socket.end(partial);
  });
}

/**
 * An address nothing listens on, so connecting fails with `ECONNREFUSED`: an ephemeral port is
 * bound and released straight away. (Another process could claim that port in between; on a test
 * machine that is vanishingly rare, and the failure would show up as a connection that succeeds.)
 */
export function refuseConnections(): FaultServer {
  const listener = Bun.listen({ hostname: '127.0.0.1', port: 0, socket: { data() {} } });
  const { port } = listener;
  listener.stop(true);
  const stop = async () => {};
  return {
    address: `127.0.0.1:${port}`,
    connections: 0,
    stop,
    [Symbol.asyncDispose]: stop,
  };
}

/** An in-memory Redis on `127.0.0.1`: enough of the protocol for a real `RedisClient` to cache through. */
export interface FakeRedis extends FaultServer {
  /** Values written with `SET`, by key (expiry flags are accepted and ignored). */
  readonly store: Map<string, string>;
}

/** Splits one complete RESP command (an array of bulk strings) off the front of `buffer`, if it holds one. */
function takeCommand(buffer: string): { args: string[]; rest: string } | null {
  let at = 0;
  const line = (): string | null => {
    const end = buffer.indexOf('\r\n', at);
    if (end === -1) {
      return null;
    }
    const text = buffer.slice(at, end);
    at = end + 2;
    return text;
  };
  const header = line();
  if (header === null) {
    return null;
  }
  const count = Number(header.slice(1));
  const args: string[] = [];
  while (args.length < count) {
    const size = line();
    if (size === null) {
      return null;
    }
    const length = Number(size.slice(1));
    if (buffer.length < at + length + 2) {
      return null;
    }
    args.push(buffer.slice(at, at + length));
    at += length + 2;
  }
  return { args, rest: buffer.slice(at) };
}

/**
 * Answers `HELLO` (Bun's client sends `HELLO 3` on connect), `GET` and `SET` from an in-memory
 * store; any other command gets an error reply. Put `tcpProxy()` in front of it to take it down
 * and bring it back.
 */
export function fakeRedis(): FakeRedis {
  const store = new Map<string, string>();
  const reply = ([name = '', key = '', value = '']: string[]): string => {
    switch (name.toUpperCase()) {
      case 'HELLO':
        return '%0\r\n';
      case 'GET': {
        const stored = store.get(key);
        return stored === undefined ? '_\r\n' : `$${stored.length}\r\n${stored}\r\n`;
      }
      case 'SET':
        store.set(key, value);
        return '+OK\r\n';
      default:
        return `-ERR unknown command '${name}'\r\n`;
    }
  };

  let connections = 0;
  // Latin-1 keeps one character per byte, so RESP byte lengths can be compared with string lengths.
  const listener = Bun.listen<{ buffer: string }>({
    hostname: '127.0.0.1',
    port: 0,
    socket: {
      open(socket) {
        connections += 1;
        socket.data = { buffer: '' };
      },
      data(socket, chunk) {
        socket.data.buffer += chunk.toString('latin1');
        for (let next = takeCommand(socket.data.buffer); next; next = takeCommand(socket.data.buffer)) {
          socket.data.buffer = next.rest;
          socket.write(Buffer.from(reply(next.args), 'latin1'));
        }
      },
    },
  });
  const stop = async () => {
    listener.stop(true);
  };
  track(stop);
  return {
    address: `127.0.0.1:${listener.port}`,
    get connections() {
      return connections;
    },
    store,
    stop,
    [Symbol.asyncDispose]: stop,
  };
}

/** A TCP proxy that a test can take down and bring back, like stopping and starting the server behind it. */
export interface TcpProxy extends FaultServer {
  /** Like the target stopping: closes every proxied connection, then closes new ones as soon as they open. */
  down(): void;
  /** Like the target starting again: proxies new connections again. */
  up(): void;
}

/** Proxies `127.0.0.1:<port>` to `target` (`host:port`), e.g. a `fakeRedis()` or a live Redis. */
export async function tcpProxy(target: string): Promise<TcpProxy> {
  const separator = target.lastIndexOf(':');
  const host = target.slice(0, separator);
  const port = Number(target.slice(separator + 1));
  const open = new Set<NetSocket>();
  let isDown = false;
  let connections = 0;

  const server = createServer((client) => {
    connections += 1;
    if (isDown) {
      client.destroy();
      return;
    }
    const upstream = netConnect(port, host);
    const close = () => {
      client.destroy();
      upstream.destroy();
      open.delete(client);
      open.delete(upstream);
    };
    for (const socket of [client, upstream]) {
      open.add(socket);
      socket.on('close', close).on('error', close);
    }
    client.pipe(upstream).pipe(client);
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port: listening } = server.address() as { port: number };

  const closeAll = () => {
    for (const socket of open) {
      socket.destroy();
    }
  };
  const stop = async () => {
    closeAll();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  };
  track(stop);
  return {
    address: `127.0.0.1:${listening}`,
    get connections() {
      return connections;
    },
    down() {
      isDown = true;
      closeAll();
    },
    up() {
      isDown = false;
    },
    stop,
    [Symbol.asyncDispose]: stop,
  };
}
