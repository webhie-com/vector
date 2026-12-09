// Server options of the config (`port`, `hostname`, `reusePort`, `idleTimeout`), through the public
// `startVector()` of `vector-framework/static`. Written from docs/configuration.md (the config
// schema and reference) and README.md (Quick Start). These tests need to choose the port, so they
// start the app themselves instead of through `startApp`, which always listens on port 0. A port is
// always one the OS just handed out (bind port 0, read it, release it), never a fixed number.
import { describe, expect, test } from 'bun:test';
import { route, type StartedVectorApp, type StartVectorOptions, startVector } from '../../../src/static';
import { expectElapsedAtLeast, expectElapsedBelow } from '../../helpers/timing';

const hello = route({ method: 'GET', path: '/hello', expose: true }, () => ({ hello: 'world' }));

/** A port nothing listens on right now. */
function freePort(): number {
  const listener = Bun.listen({ hostname: '127.0.0.1', port: 0, socket: { data() {} } });
  const { port } = listener;
  listener.stop(true);
  return port;
}

/** `startVector()` on 127.0.0.1 with the given config; `await using` shuts it down. */
async function start(config: NonNullable<StartVectorOptions['config']>) {
  const app: StartedVectorApp = await startVector({ routes: [hello], config: { hostname: '127.0.0.1', ...config } });
  return Object.assign(app, { [Symbol.asyncDispose]: () => app.shutdown() });
}

async function helloAt(origin: string): Promise<unknown> {
  const res = await fetch(`${origin}/hello`);
  return res.json();
}

/** Resolves true when a TCP connection to `hostname:port` opens, false when it fails. */
async function accepts(hostname: string, port: number): Promise<boolean> {
  try {
    const socket = await Bun.connect({ hostname, port, socket: { data() {} } });
    socket.end();
    return true;
  } catch {
    return false;
  }
}

describe('port', () => {
  // @behaviour CFG-SERVER-001
  test('a numeric port makes the server listen on that port', async () => {
    const port = freePort();
    await using app = await start({ port });

    expect(app.server.port).toBe(port);
    expect(await helloAt(`http://127.0.0.1:${port}`)).toEqual({ hello: 'world' });
  });

  // @behaviour CFG-SERVER-002
  test('a string port is coerced to a number and the server listens on it', async () => {
    const port = freePort();
    await using app = await start({ port: String(port) });

    expect(app.server.port).toBe(port);
    expect(await helloAt(`http://127.0.0.1:${port}`)).toEqual({ hello: 'world' });
  });
});

describe('hostname', () => {
  // @behaviour CFG-SERVER-003
  test.each(['127.0.0.1', 'localhost'])('hostname %s is the address the server listens on', async (hostname) => {
    await using app = await start({ port: 0, hostname });

    expect(app.server.hostname).toBe(hostname);
    expect(await helloAt(`http://${hostname}:${app.server.port}`)).toEqual({ hello: 'world' });
  });

  // Every 127.0.0.0/8 address is a loopback address on Linux (macOS only configures 127.0.0.1), so a
  // server bound to all interfaces would also accept on 127.0.0.2.
  // @behaviour CFG-SERVER-003
  test.skipIf(process.platform !== 'linux')('a server bound to 127.0.0.1 does not accept on 127.0.0.2', async () => {
    await using app = await start({ port: 0, hostname: '127.0.0.1' });

    expect(await accepts('127.0.0.1', app.server.port as number)).toBe(true);
    expect(await accepts('127.0.0.2', app.server.port as number)).toBe(false);
  });
});

describe('reusePort', () => {
  // @behaviour CFG-SERVER-004
  test('without reusePort, a second server on a port in use fails with "Port N is already in use"', async () => {
    await using first = await start({ port: 0 });
    const port = first.server.port as number;

    await expect(start({ port })).rejects.toThrow(`Port ${port} is already in use`);
    // The first server keeps serving.
    expect(await helloAt(`http://127.0.0.1:${port}`)).toEqual({ hello: 'world' });
  });

  // @behaviour CFG-SERVER-004
  test('reusePort: true on only one of the two servers still fails', async () => {
    await using first = await start({ port: 0, reusePort: true });
    const port = first.server.port as number;

    await expect(start({ port })).rejects.toThrow(`Port ${port} is already in use`);
  });

  // @behaviour CFG-SERVER-005
  test('with reusePort: true on both, a second server binds the same port and serves', async () => {
    await using first = await start({ port: 0, reusePort: true });
    const port = first.server.port as number;
    await using second = await start({ port, reusePort: true });

    expect(second.server.port).toBe(port);
    expect(second.config.reusePort).toBe(true);
    await first.shutdown();
    // With the first server gone, the port is answered by the second one.
    expect(await helloAt(`http://127.0.0.1:${port}`)).toEqual({ hello: 'world' });
  });
});

describe('idleTimeout', () => {
  /** Opens a keep-alive connection, sends one request and resolves with when the reply and the close came. */
  function idleConnection(port: number) {
    let repliedAt = 0;
    let isClosed = false;
    const closed = new Promise<number>((resolve, reject) => {
      Bun.connect({
        hostname: '127.0.0.1',
        port,
        socket: {
          open(socket) {
            socket.write('GET /hello HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: keep-alive\r\n\r\n');
          },
          data(_socket, chunk) {
            if (repliedAt === 0 && chunk.toString().startsWith('HTTP/1.1 200')) repliedAt = performance.now();
          },
          close() {
            isClosed = true;
            resolve(performance.now());
          },
          connectError(_socket, error) {
            reject(error);
          },
        },
      }).catch(reject);
    });
    return { closed, repliedAt: () => repliedAt, isClosed: () => isClosed };
  }

  // Bun checks idle connections on a coarse timer (every few seconds), so a 1 s timeout closes the
  // connection somewhat later than 1 s; the bound below is generous.
  // @behaviour CFG-SERVER-006
  test('a keep-alive connection idle for longer than idleTimeout is closed, one under the default is not', async () => {
    await using short = await start({ port: 0, idleTimeout: 1 });
    await using standard = await start({ port: 0 });
    expect(standard.config.idleTimeout).toBe(60);
    const idle = idleConnection(short.server.port as number);
    const control = idleConnection(standard.server.port as number);

    const closedAt = await idle.closed;

    expect(idle.repliedAt()).toBeGreaterThan(0);
    expectElapsedAtLeast(closedAt - idle.repliedAt(), 1000);
    expectElapsedBelow(closedAt - idle.repliedAt(), 20_000);
    // The same idle time under the default 60 s timeout leaves the connection open.
    expect(control.repliedAt()).toBeGreaterThan(0);
    expect(control.isClosed()).toBe(false);
    await standard.shutdown();
    await control.closed;
  }, 30_000);
});
