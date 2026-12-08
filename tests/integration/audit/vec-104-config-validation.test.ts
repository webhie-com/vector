// Regression tests for VEC-104 (audit CORE-6 and GAP-8), driven through a real server started by Vector.
// Before the fix a negative, `NaN` or non-number `maxRequestBodySize` silently raised the body cap to
// Bun's 128 MB default, and a negative `idleTimeout` was handed to Bun, which accepts it. A string
// `routeExcludePatterns` was spread into single characters by route discovery.
// Documented contract (docs/configuration.md, "Config Loading Failures"): each of these fails startup
// with a `ConfigurationError` before the port is bound; `maxRequestBodySize: 0` or `Infinity` keeps
// meaning Bun's own default, and `idleTimeout` takes whole seconds from 0 to 255.
import { describe, expect, mock, test } from 'bun:test';
import * as fc from 'fast-check';
import { route, startVector } from '../../../src/index';
import { startApp } from '../../harness';

// Default ~100 runs in PR CI; nightly sets FC_NUM_RUNS (e.g. 2000).
const numRuns = Number(process.env.FC_NUM_RUNS ?? 100);

const echo = route({ method: 'POST', path: '/echo', expose: true, rawRequest: true }, async (ctx) => ({
  bytes: (await ctx.request.arrayBuffer()).byteLength,
}));

/** Starts an app with `config` merged in, so a test can expect it to start or to be rejected. */
const start = (config: Record<string, unknown>) => startApp({ routes: [echo], config: config as never });

const configError = (name: string) =>
  expect.objectContaining({
    name: 'ConfigurationError',
    code: 'CONFIG_ERROR',
    message: expect.stringContaining(`Invalid ${name}`),
  });

/** Values that are not a number of bytes Bun can enforce: negatives, `NaN`, and non-numbers. */
const invalidBodySize = fc.oneof(
  fc.double({ max: -Number.MIN_VALUE, noNaN: true }),
  fc.integer({ max: -1 }),
  fc.constant(Number.NaN),
  fc.string(),
  fc.boolean(),
  fc.constant(null),
  fc.constant({})
);

/** Values that are not whole seconds from 0 to 255. */
const invalidIdleTimeout = fc.oneof(
  fc.integer({ max: -1 }),
  fc.integer({ min: 256 }),
  fc.double({ noNaN: true }).filter((value) => !Number.isInteger(value)),
  fc.constantFrom(Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY),
  fc.string(),
  fc.boolean(),
  fc.constant(null)
);

describe('VEC-104: maxRequestBodySize must be a number of bytes, at least 0', () => {
  // @behaviour CFG-SERVER-007
  test.each([
    { label: '-1', value: -1 },
    { label: 'NaN', value: Number.NaN },
    { label: '-Infinity', value: Number.NEGATIVE_INFINITY },
    { label: "'10mb'", value: '10mb' },
  ])('original repro: maxRequestBodySize $label fails startup instead of raising the cap to 128 MB', async ({
    value,
  }) => {
    await expect(start({ maxRequestBodySize: value })).rejects.toEqual(configError('maxRequestBodySize'));
  });

  // @behaviour CFG-SERVER-007
  test('every negative, NaN or non-number maxRequestBodySize fails startup', async () => {
    await fc.assert(
      fc.asyncProperty(invalidBodySize, async (value) => {
        await expect(start({ maxRequestBodySize: value })).rejects.toEqual(configError('maxRequestBodySize'));
      }),
      { numRuns }
    );
  });

  // @behaviour LIMIT-002 CFG-SERVER-007
  test('control: a positive maxRequestBodySize still starts and caps the body', async () => {
    await using app = await start({ maxRequestBodySize: 1024 });

    const atCap = await app.fetch('/echo', { method: 'POST', body: 'x'.repeat(1024) });
    expect(atCap.status).toBe(200);
    expect(await atCap.json()).toEqual({ bytes: 1024 });

    const overCap = await app.fetch('/echo', { method: 'POST', body: 'x'.repeat(1025) });
    expect(overCap.status).toBe(413);
  });

  // @behaviour LIMIT-003 CFG-SERVER-007
  test.each([
    0,
    Number.POSITIVE_INFINITY,
  ])('control: maxRequestBodySize %p still means the Bun default', async (value) => {
    await using app = await start({ maxRequestBodySize: value });
    // Just over the 10 MB framework default: accepted under Bun's 128 MB default.
    const res = await app.fetch('/echo', { method: 'POST', body: new Uint8Array(10 * 1024 * 1024 + 1) });
    expect(res.status).toBe(200);
  });
});

describe('VEC-104: idleTimeout must be whole seconds from 0 to 255', () => {
  // @behaviour CFG-SERVER-008
  test('original repro: idleTimeout -1 fails startup instead of reaching Bun', async () => {
    await expect(start({ idleTimeout: -1 })).rejects.toEqual(configError('idleTimeout'));
  });

  // @behaviour CFG-SERVER-008
  test('every idleTimeout outside whole seconds 0..255 fails startup', async () => {
    await fc.assert(
      fc.asyncProperty(invalidIdleTimeout, async (value) => {
        await expect(start({ idleTimeout: value })).rejects.toEqual(configError('idleTimeout'));
      }),
      { numRuns }
    );
  });

  // @behaviour CFG-SERVER-008
  test('control: every idleTimeout from 0 to 255 starts', async () => {
    await fc.assert(
      fc.asyncProperty(fc.integer({ min: 0, max: 255 }), async (value) => {
        await using app = await start({ idleTimeout: value });
        expect((await app.fetch('/echo', { method: 'POST', body: 'ok' })).status).toBe(200);
      }),
      { numRuns: Math.min(numRuns, 25), examples: [[0], [255]] }
    );
  });
});

describe('VEC-104: routeExcludePatterns must be an array of strings', () => {
  // @behaviour CFG-SERVER-009
  test.each([
    { label: "a string ('*.spec.ts')", value: '*.spec.ts' },
    { label: 'an array holding a non-string', value: ['*.spec.ts', 42] },
    { label: 'an object', value: { pattern: '*.spec.ts' } },
    { label: 'null', value: null },
  ])('routeExcludePatterns as $label fails startup', async ({ value }) => {
    await expect(start({ routeExcludePatterns: value })).rejects.toEqual(configError('routeExcludePatterns'));
  });

  // @behaviour CFG-SERVER-009
  test('control: an array of strings (empty included) starts', async () => {
    for (const value of [[], ['*.spec.ts', '**/__tests__/**']]) {
      await using app = await start({ routeExcludePatterns: value });
      expect((await app.fetch('/echo', { method: 'POST', body: 'ok' })).status).toBe(200);
    }
  });
});

describe('VEC-104: a rejected server option changes nothing', () => {
  // @behaviour CFG-SERVER-007 CFG-SERVER-008 CFG-SERVER-009
  test.each([
    ['maxRequestBodySize', -1],
    ['idleTimeout', -1],
    ['routeExcludePatterns', '*.test.ts'],
  ] as const)('%s %p: no startup hook runs and the running app keeps serving', async (name, value) => {
    const ok = route({ method: 'GET', path: '/ok', expose: true }, () => ({ ok: true }));
    const config = { port: 0, hostname: '127.0.0.1' };
    const running = await startVector({ routes: [ok], config });
    try {
      const startup = mock(() => {});
      await expect(
        startVector({ routes: [ok], config: { ...config, [name]: value, startup } as never })
      ).rejects.toEqual(configError(name));
      expect(startup).not.toHaveBeenCalled();
      expect((await fetch(`http://127.0.0.1:${running.server.port}/ok`)).status).toBe(200);
    } finally {
      running.server.stop(true);
      await running.shutdown();
    }
  });
});
