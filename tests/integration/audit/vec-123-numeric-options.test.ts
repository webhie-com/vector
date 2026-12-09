// Regression tests for VEC-123, driven through a real server started by Vector.
// Before the fix a route `bodyLimit` that was negative, `NaN` or infinite silently meant no limit at
// all, and `cors.maxAge` was sent as given, so preflights carried `Access-Control-Max-Age: NaN`, `-5`
// or `1.5`, which browsers ignore.
// Documented contract (docs/routing.md "Body size limits", docs/configuration.md "Config Schema"):
// - `bodyLimit` is a finite number of bytes, at least 0 (0 accepts only an empty body); registering a
//   route with any other value throws a `ConfigurationError` naming the route, so startup fails. A
//   route found by discovery fails to load like any route file that throws (VEC-15);
// - `cors.maxAge` is a whole number of seconds from 0 to `Number.MAX_SAFE_INTEGER`; any other value
//   fails startup with a `ConfigurationError` before the `startup` hook runs or the port is bound.
import { describe, expect, mock, test } from 'bun:test';
import { join } from 'node:path';
import * as fc from 'fast-check';
import { route, startVector } from '../../../src/index';
import { startApp, tempDir } from '../../harness';

// Default ~100 runs in PR CI; nightly sets FC_NUM_RUNS (e.g. 2000).
const numRuns = Number(process.env.FC_NUM_RUNS ?? 100);

const configError = (message: string) =>
  expect.objectContaining({
    name: 'ConfigurationError',
    code: 'CONFIG_ERROR',
    message: expect.stringContaining(message),
  });

const upload = (bodyLimit: unknown) =>
  route({ method: 'POST', path: '/upload', expose: true, bodyLimit: bodyLimit as number }, (ctx) => ({
    bytes: String(ctx.content ?? '').length,
  }));

const ORIGIN = 'https://app.example';
const preflight = { method: 'OPTIONS', headers: { origin: ORIGIN, 'access-control-request-method': 'POST' } };
const ok = route({ method: 'GET', path: '/ok', expose: true }, () => ({ ok: true }));

/** Values that are not a whole number of seconds from 0 to MAX_SAFE_INTEGER. */
const invalidMaxAge = fc.oneof(
  fc.integer({ max: -1 }),
  fc.double({ noNaN: true }).filter((value) => !Number.isInteger(value)),
  fc.double({ min: 2 ** 53, noNaN: true }),
  fc.constantFrom(Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY),
  fc.string(),
  fc.boolean(),
  fc.constant(null)
);

describe('VEC-123: a route bodyLimit must be a finite number of bytes, at least 0', () => {
  // @behaviour LIMIT-008
  test.each([
    { label: '-1', value: -1 },
    { label: '-0.5', value: -0.5 },
    { label: 'NaN', value: Number.NaN },
    { label: '-Infinity', value: Number.NEGATIVE_INFINITY },
    { label: 'Infinity', value: Number.POSITIVE_INFINITY },
    { label: "'1024'", value: '1024' },
  ])('original repro: bodyLimit $label fails startup with a ConfigurationError naming the route', async ({ value }) => {
    await expect(startApp({ routes: [upload(value)] })).rejects.toEqual(
      configError(`Invalid bodyLimit for route POST /upload: ${String(value)}`)
    );
  });

  // @behaviour LIMIT-007 LIMIT-008
  test('control: bodyLimit 0 starts and accepts only an empty body', async () => {
    await using app = await startApp({ routes: [upload(0)] });
    const post = (body: string) =>
      app.fetch('/upload', { method: 'POST', headers: { 'content-type': 'text/plain' }, body });

    const empty = await post('');
    expect(empty.status).toBe(200);
    expect(await empty.json()).toEqual({ bytes: 0 });
    expect((await post('a')).status).toBe(413);
  });

  // A route file found by discovery goes through the route-loading rules (VEC-15): outside development
  // startup fails naming the file and the route; with strictRouteLoading: false the route is not served.
  // @behaviour LIMIT-008
  test('a discovered route file with an invalid bodyLimit fails to load', async () => {
    await using dir = await tempDir('vec-123-routes-');
    const routeModule = JSON.stringify(join(import.meta.dir, '../../../src/index.ts'));
    await Bun.write(
      join(dir.path, 'upload.ts'),
      `import { route } from ${routeModule};\n` +
        `export const upload = route({ method: 'POST', path: '/upload', expose: true, bodyLimit: -1 }, () => ({ ok: true }));\n` +
        `export const ok = route({ method: 'GET', path: '/ok', expose: true }, () => ({ ok: true }));\n`
    );
    const config = { port: 0, hostname: '127.0.0.1', routesDir: dir.path, development: false };

    await expect(startVector({ config })).rejects.toThrow(
      /upload\.ts: Invalid bodyLimit for route POST \/upload: -1\. It must be a finite number of bytes, at least 0/
    );

    const app = await startVector({ config: { ...config, strictRouteLoading: false } });
    try {
      const base = `http://127.0.0.1:${app.server.port}`;
      expect((await fetch(`${base}/ok`)).status).toBe(200);
      expect((await fetch(`${base}/upload`, { method: 'POST', body: 'a'.repeat(4096) })).status).toBe(404);
    } finally {
      app.server.stop(true);
      await app.shutdown();
    }
  });
});

describe('VEC-123: cors.maxAge must be a whole number of seconds, at least 0', () => {
  // @behaviour CORS-017
  test.each([
    { label: 'NaN', value: Number.NaN },
    { label: '-5', value: -5 },
    { label: '1.5', value: 1.5 },
    { label: 'Infinity', value: Number.POSITIVE_INFINITY },
    { label: '1e21', value: 1e21 },
    { label: "'600'", value: '600' },
  ])('original repro: cors.maxAge $label fails startup before the startup hook runs', async ({ value }) => {
    const startup = mock(() => {});
    await expect(
      startApp({ routes: [ok], config: { cors: { origin: ORIGIN, maxAge: value as number }, startup } })
    ).rejects.toEqual(configError(`Invalid cors.maxAge: ${String(value)}`));
    expect(startup).not.toHaveBeenCalled();
  });

  // @behaviour CORS-017
  test('every cors.maxAge that is not a whole number of seconds from 0 fails startup', async () => {
    await fc.assert(
      fc.asyncProperty(invalidMaxAge, async (value) => {
        await expect(
          startApp({ routes: [ok], config: { cors: { origin: ORIGIN, maxAge: value as number } } })
        ).rejects.toEqual(configError('Invalid cors.maxAge'));
      }),
      { numRuns }
    );
  });

  // @behaviour CORS-015 CORS-017
  test.each([
    0,
    600,
    Number.MAX_SAFE_INTEGER,
  ])('control: cors.maxAge %p is sent as Access-Control-Max-Age in plain decimal', async (maxAge) => {
    await using app = await startApp({ routes: [ok], config: { cors: { origin: ORIGIN, maxAge } } });
    const res = await app.fetch('/ok', preflight);
    expect(res.status).toBe(204);
    expect(res.headers.get('access-control-max-age')).toBe(BigInt(maxAge).toString());
  });
});
