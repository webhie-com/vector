// VEC-102: `shutdownTimeoutMs` through the public API (`vector-framework/static`'s `startVector`, the
// runtime `vector start` and built binaries share). Written from docs/configuration.md (the config
// reference and Runtime Note) and README.md (`app.shutdown()`). The signal handling around it
// (exit codes, the timeout as a process deadline) is covered end to end in
// tests/e2e/graceful-shutdown.e2e.test.ts.
import { describe, expect, test } from 'bun:test';
import * as fc from 'fast-check';
import { route, startVector } from '../../../src/static';
import { startApp } from '../../harness';

// Default ~100 runs in PR CI; nightly sets FC_NUM_RUNS (e.g. 2000).
const numRuns = Number(process.env.FC_NUM_RUNS ?? 100);
const MAX_TIMEOUT_MS = 2_147_483_647;

/** Starts an app with `shutdownTimeoutMs: value`, then stops it; resolves with what happened. */
async function tryStart(value: unknown): Promise<{ started: boolean; error?: string; startupRan: boolean }> {
  let startupRan = false;
  const config = {
    shutdownTimeoutMs: value as number,
    startup: () => {
      startupRan = true;
    },
  };
  try {
    const app = await startApp({ config });
    await app.stop();
    return { started: true, startupRan };
  } catch (error) {
    return { started: false, error: (error as Error).message, startupRan };
  }
}

describe('shutdownTimeoutMs validation', () => {
  // @behaviour LIFE-010
  test('property: an integer from 1 to 2147483647 is accepted', async () => {
    const valid = fc.oneof(
      fc.constantFrom(1, 2, 10_000, MAX_TIMEOUT_MS - 1, MAX_TIMEOUT_MS),
      fc.integer({ min: 1, max: MAX_TIMEOUT_MS })
    );

    await fc.assert(
      fc.asyncProperty(valid, async (value) => {
        expect(await tryStart(value)).toEqual({ started: true, startupRan: true });
      }),
      { numRuns }
    );
  });

  // @behaviour LIFE-010
  test('property: any other value fails startup with an error naming the option, before the startup hook runs', async () => {
    const invalid = fc.oneof(
      // 0, -0, negatives, -Infinity and NaN
      fc.constantFrom(0, -0, -1, Number.NaN, Number.NEGATIVE_INFINITY),
      fc.double({ max: 0 }),
      // Past what a timer can wait for, Infinity included
      fc.constantFrom(MAX_TIMEOUT_MS + 1, Number.POSITIVE_INFINITY),
      fc.double({ min: MAX_TIMEOUT_MS, minExcluded: true }),
      // Fractions inside the range, the smallest positive number included
      fc.constantFrom(Number.MIN_VALUE, 0.5, 1.5, 999.999, MAX_TIMEOUT_MS - 0.5),
      fc
        .double({ min: Number.MIN_VALUE, max: MAX_TIMEOUT_MS, noNaN: true })
        .filter((value) => !Number.isInteger(value)),
      // Not a number at all (`undefined` means "use the default" and is not part of this class)
      fc.constantFrom('5000', '', null, true, false, 5000n, [5000], { ms: 5000 }, Object.create(null), () => 5000),
      fc.anything({ withBigInt: true }).filter((value) => value !== undefined && typeof value !== 'number')
    );

    await fc.assert(
      fc.asyncProperty(invalid, async (value) => {
        const outcome = await tryStart(value);
        expect(outcome.started).toBe(false);
        expect(outcome.error).toContain('shutdownTimeoutMs must be an integer from 1 to 2147483647 (milliseconds)');
        expect(outcome.startupRan).toBe(false);
      }),
      { numRuns }
    );
  });

  // @behaviour LIFE-010
  test('leaving it out (or undefined) uses the 10 s default', async () => {
    expect(await tryStart(undefined)).toEqual({ started: true, startupRan: true });

    const app = await startVector({ config: { port: 0, hostname: '127.0.0.1' } });
    try {
      expect(app.config.shutdownTimeoutMs).toBe(10_000);
    } finally {
      await app.shutdown();
    }
  });
});

describe('app.shutdown() and shutdownTimeoutMs', () => {
  const encoder = new TextEncoder();

  /** An app with an SSE route that never ends and a `/slow` route that waits for `release()`. */
  async function appWith(shutdownTimeoutMs: number) {
    const hookCalls: number[] = [];
    let release: () => void = () => {};
    const released = new Promise<void>((resolve) => {
      release = resolve;
    });
    let slowStarted: () => void = () => {};
    const slowRunning = new Promise<void>((resolve) => {
      slowStarted = resolve;
    });

    const app = await startVector({
      routes: [
        route({ method: 'GET', path: '/sse', expose: true }, () => {
          const stream = new ReadableStream({
            start(controller) {
              controller.enqueue(encoder.encode('data: open\n\n'));
            },
          });
          return new Response(stream, { headers: { 'content-type': 'text/event-stream' } });
        }),
        route({ method: 'GET', path: '/slow', expose: true }, async () => {
          slowStarted();
          await released;
          return { finished: true };
        }),
      ],
      config: {
        port: 0,
        hostname: '127.0.0.1',
        shutdownTimeoutMs,
        shutdown: () => {
          hookCalls.push(performance.now());
        },
      },
    });
    const url = `http://127.0.0.1:${app.server.port}`;
    return { app, url, hookCalls, release, slowRunning };
  }

  // @behaviour LIFE-009 LIFE-006
  test('an open stream is closed once half of shutdownTimeoutMs has passed, then the shutdown hook runs', async () => {
    const timeoutMs = 1000;
    const { app, url, hookCalls } = await appWith(timeoutMs);
    const res = await fetch(`${url}/sse`);
    const reader = (res.body as ReadableStream<Uint8Array>).getReader();
    expect(new TextDecoder().decode((await reader.read()).value)).toContain('data: open');
    const ended = (async () => {
      try {
        while (!(await reader.read()).done) {
          // Drain anything else the server sends.
        }
      } catch {
        // The connection was closed under the stream.
      }
      return performance.now();
    })();

    const started = performance.now();
    await app.shutdown();
    const elapsed = performance.now() - started;

    const endedAt = await ended;
    expect(hookCalls).toHaveLength(1);
    expect(elapsed).toBeGreaterThanOrEqual(timeoutMs / 2);
    // The hook ran after the stream was cut, not instead of waiting for it.
    expect(hookCalls[0] as number).toBeGreaterThanOrEqual(started + timeoutMs / 2);
    expect(endedAt).toBeGreaterThanOrEqual(started + timeoutMs / 2);
  });

  // @behaviour LIFE-009 LIFE-006
  test('a request that finishes within half of shutdownTimeoutMs completes before the shutdown hook runs', async () => {
    const { app, url, hookCalls, release, slowRunning } = await appWith(60_000);
    const pending = fetch(`${url}/slow`);
    await slowRunning;

    const shutdown = app.shutdown();
    // Once new connections are refused the shutdown is under way, but the request is still being
    // handled, so the hook must not have run yet.
    await expect(fetch(`${url}/sse`)).rejects.toThrow();
    expect(hookCalls).toEqual([]);
    const releasedAt = performance.now();
    release();
    const res = await pending;
    await shutdown;

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ finished: true });
    expect(hookCalls).toHaveLength(1);
    expect(hookCalls[0] as number).toBeGreaterThanOrEqual(releasedAt);
  });
});
