// Unit tests for `shutdownTimeoutMs` in the runtime (VEC-102): config normalization, the startup
// check, and `VectorServer.stop(forceAfterMs)` / `VectorRuntime.shutdown()` closing what is still
// open after half the timeout. The public behaviour is covered in
// tests/integration/server/shutdown-timeout.test.ts and tests/e2e/graceful-shutdown.e2e.test.ts.
import { describe, expect, it } from 'bun:test';
import { normalizeVectorConfig } from '../../../src/core/config-normalizer';
import { VectorRuntime } from '../../../src/core/vector-runtime';

const encoder = new TextEncoder();

/** A runtime serving `/sse`, a stream that sends one event and never ends. */
async function startRuntime(config: { shutdownTimeoutMs?: number; shutdown?: () => void } = {}) {
  const runtime = new VectorRuntime();
  runtime.addRoute({ method: 'GET', path: '/sse', expose: true }, () => {
    const stream = new ReadableStream({
      start(controller) {
        controller.enqueue(encoder.encode('data: open\n\n'));
      },
    });
    return new Response(stream, { headers: { 'content-type': 'text/event-stream' } });
  });
  const server = await runtime.startServer({ port: 0, hostname: '127.0.0.1', autoDiscover: false, ...config });
  return { runtime, url: `http://127.0.0.1:${server.port}` };
}

/** Opens `/sse`, reads its first event, and resolves `ended` once the server ends the stream. */
async function openStream(url: string): Promise<{ ended: Promise<void> }> {
  const res = await fetch(`${url}/sse`);
  const reader = (res.body as ReadableStream<Uint8Array>).getReader();
  await reader.read();
  const ended = (async () => {
    try {
      while (!(await reader.read()).done) {
        // Drain.
      }
    } catch {
      // Connection closed under the stream.
    }
  })();
  return { ended };
}

describe('shutdownTimeoutMs config', () => {
  it('normalizeVectorConfig keeps shutdownTimeoutMs and leaves it out when unset', () => {
    expect(normalizeVectorConfig({ shutdownTimeoutMs: 2500 }).shutdownTimeoutMs).toBe(2500);
    expect('shutdownTimeoutMs' in normalizeVectorConfig({})).toBe(false);
  });

  it('startServer rejects an invalid value with a RangeError naming it, before the startup hook', async () => {
    const cases: Array<[unknown, string]> = [
      [0, 'got 0'],
      [-5, 'got -5'],
      [Number.NaN, 'got NaN'],
      [Number.MIN_VALUE, 'got 5e-324'],
      [0.5, 'got 0.5'],
      [1500.5, 'got 1500.5'],
      [2_147_483_648, 'got 2147483648'],
      ['5000', 'got "5000"'],
      [null, 'got null'],
      [Object.create(null), 'got a value of type object'],
    ];
    for (const [value, shown] of cases) {
      let startupRan = false;
      const runtime = new VectorRuntime();
      const attempt = runtime.startServer({
        port: 0,
        hostname: '127.0.0.1',
        shutdownTimeoutMs: value as number,
        startup: () => {
          startupRan = true;
        },
      });

      await expect(attempt).rejects.toThrow(RangeError);
      await expect(attempt).rejects.toThrow(
        `shutdownTimeoutMs must be an integer from 1 to 2147483647 (milliseconds); ${shown}`
      );
      expect(startupRan).toBe(false);
      expect(runtime.getServer()).toBeNull();
    }
  });
});

describe('closing open connections at half of shutdownTimeoutMs', () => {
  it('shutdown() closes an open stream after half the timeout, then runs the shutdown hook', async () => {
    const hook: number[] = [];
    const { runtime, url } = await startRuntime({
      shutdownTimeoutMs: 400,
      shutdown: () => hook.push(performance.now()),
    });
    const stream = await openStream(url);

    const started = performance.now();
    await runtime.shutdown();

    await stream.ended;
    expect(hook).toHaveLength(1);
    expect((hook[0] as number) - started).toBeGreaterThanOrEqual(200);
  });

  it('stop(forceAfterMs) resolves as soon as nothing is in flight, without waiting forceAfterMs', async () => {
    const { runtime } = await startRuntime();
    const server = runtime.getServer();
    expect(server).not.toBeNull();

    const started = performance.now();
    await server?.stop(60_000);

    expect(performance.now() - started).toBeLessThan(1000);
    expect(server?.getServer()).toBeNull();
  });
});
