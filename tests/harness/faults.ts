import type { Socket, TCPSocketListener } from 'bun';

/** A misbehaving peer on `127.0.0.1`, for pointing Redis clients or upstream URLs at. */
export interface FaultServer extends AsyncDisposable {
  /** `127.0.0.1:<port>`; build `http://${address}` or `redis://${address}` from it. */
  readonly address: string;
  readonly port: number;
  /** TCP connections accepted so far. */
  readonly connections: number;
  /** Close the listener and every accepted connection. Idempotent. */
  stop(): Promise<void>;
}

/** Response headers promising 1 KiB of body, followed by far less of it. */
export const PARTIAL_HTTP_RESPONSE =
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
  return {
    address: `127.0.0.1:${listener.port}`,
    port: listener.port,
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
    port,
    connections: 0,
    stop,
    [Symbol.asyncDispose]: stop,
  };
}
