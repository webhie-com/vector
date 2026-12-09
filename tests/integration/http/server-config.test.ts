// Server options of the config (`port`, `hostname`, `reusePort`, `idleTimeout`), through the public
// `startVector()` of `vector-framework/static`. Written from docs/configuration.md (the config
// schema and reference) and README.md (Quick Start). These tests need to choose the port, so they
// start the app themselves instead of through `startApp`, which always listens on port 0. A port is
// always one the OS just handed out (`onFreePort`, which retries if another process takes it first),
// never a fixed number.
import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { route, type StartedVectorApp, type StartVectorOptions, startVector } from '../../../src/static';
import { onFreePort } from '../../harness';
import { expectElapsedAtLeast, expectElapsedBelow } from '../../helpers/timing';

const hello = route({ method: 'GET', path: '/hello', expose: true }, () => ({ hello: 'world' }));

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
    await onFreePort(async (port) => {
      await using app = await start({ port });

      expect(app.server.port).toBe(port);
      expect(await helloAt(`http://127.0.0.1:${port}`)).toEqual({ hello: 'world' });
    });
  });

  // @behaviour CFG-SERVER-002
  test('a string port is coerced to a number and the server listens on it', async () => {
    await onFreePort(async (port) => {
      await using app = await start({ port: String(port) });

      expect(app.server.port).toBe(port);
      expect(await helloAt(`http://127.0.0.1:${port}`)).toEqual({ hello: 'world' });
    });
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

// A port or hostname the server cannot listen on fails startup with an error naming it. Untagged: the
// messages are not a documented behaviour yet (only CFG-SERVER-004's "Port N is already in use" is;
// VEC-133 records the question). Linux only, where the errors are known.
describe('a port or hostname the server cannot listen on', () => {
  /**
   * Whether this process may bind port 1: as root, or where `ip_unprivileged_port_start` lets anyone
   * (Docker sets it to 0 in containers). macOS lets unprivileged processes bind low ports too.
   */
  function canBindPortOne(): boolean {
    if (process.platform !== 'linux') return true;
    if (typeof process.getuid === 'function' && process.getuid() === 0) return true;
    try {
      return Number(readFileSync('/proc/sys/net/ipv4/ip_unprivileged_port_start', 'utf8').trim()) <= 1;
    } catch {
      return false; // no such setting: ports below 1024 are privileged
    }
  }

  test.skipIf(canBindPortOne())(
    'a privileged port fails startup with "Permission denied to bind to port N"',
    async () => {
      const outcome = await start({ port: 1 }).then(
        async (app) => {
          await app.shutdown(); // it should not have started; free port 1 anyway
          return 'started';
        },
        (error: Error) => error.message
      );
      expect(outcome).toContain('Permission denied to bind to port 1');
    }
  );

  // 192.0.2.1 is TEST-NET-1 (RFC 5737): never assigned to a local interface.
  test.skipIf(process.platform !== 'linux')(
    'an address no local interface has fails startup with "Cannot bind to hostname <hostname>"',
    async () => {
      await expect(start({ port: 0, hostname: '192.0.2.1' })).rejects.toThrow('Cannot bind to hostname 192.0.2.1');
    }
  );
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
  test('a keep-alive connection idle for longer than idleTimeout is closed; under the default or idleTimeout: 0 it is not', async () => {
    await using short = await start({ port: 0, idleTimeout: 1 });
    await using standard = await start({ port: 0 });
    await using unlimited = await start({ port: 0, idleTimeout: 0 });
    expect(standard.config.idleTimeout).toBe(60);
    expect(unlimited.config.idleTimeout).toBe(0);
    const idle = idleConnection(short.server.port as number);
    const controls = [idleConnection(standard.server.port as number), idleConnection(unlimited.server.port as number)];

    const closedAt = await idle.closed;

    expect(idle.repliedAt()).toBeGreaterThan(0);
    expectElapsedAtLeast(closedAt - idle.repliedAt(), 1000);
    expectElapsedBelow(closedAt - idle.repliedAt(), 20_000);
    // The same idle time under the default 60 s timeout, or with no idle timeout (0), leaves the
    // connection open.
    for (const control of controls) {
      expect(control.repliedAt()).toBeGreaterThan(0);
      expect(control.isClosed()).toBe(false);
    }
    await standard.shutdown();
    await unlimited.shutdown();
    await Promise.all(controls.map((control) => control.closed));
  }, 30_000);
});
