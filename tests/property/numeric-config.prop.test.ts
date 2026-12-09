// Property suite: numeric configuration at its edges (negative, NaN, ±Infinity, 0, -0, fractions, huge).
// Each option either accepts a value with its documented meaning or rejects it. A value the docs give no
// meaning (a `maxEntries` of 0, say) must at least leave the feature working and bounded; one that would
// reach a client as an invalid header is a bug:
// - `port`: integers 0..65535, as numbers or decimal strings; anything else throws (the code's rule:
//   CFG-SERVER-002 and the docs say a string is coerced with Number(), which also accepts "0x10");
// - route `cache` TTL (CACHE-001/002/004): only a finite TTL > 0 caches, and the entry expires after it;
// - `memoryCache.maxEntries`/`maxBytes` (MEMCACHE-001/003): at most that many entries / body bytes, evicting
//   the oldest (reaching maxBytes exactly evicts nothing);
// - `createRedisCache` timeouts (REDIS-019): a number in (0, 2^31 - 1] or a RangeError naming the option;
// - cookie `maxAge` (COOKIE-010): a safe integer becomes `Max-Age=<that integer>` in plain decimal; any
//   other number throws a TypeError;
// - route `bodyLimit` (LIMIT-005/006/007): N bytes are accepted and N + 1 get `413`, 0 included, whether
//   the size comes from `Content-Length` or from counting a chunked body; a value that is not a finite
//   number >= 0 throws a ConfigurationError naming the route when the route is added (LIMIT-008);
// - `cors.maxAge` (CORS-017): a whole number of seconds from 0 to MAX_SAFE_INTEGER is sent as
//   `Access-Control-Max-Age`; any other value fails startup with a ConfigurationError.
import { describe, expect, it, jest, test } from 'bun:test';
import * as fc from 'fast-check';
import { CacheManager } from '../../src/cache/manager';
import { createRedisCache } from '../../src/cache/redis';
import { normalizeVectorConfig } from '../../src/core/config-normalizer';
import { VectorRuntime } from '../../src/core/vector-runtime';
import { ConfigurationError } from '../../src/errors';
import { createResponse } from '../../src/http';
import { makeRouter } from '../helpers/router';

const numRuns = Number(process.env.FC_NUM_RUNS ?? 100);
const params = { numRuns };

const SPECIAL = [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, 0, -0, -1, 0.5, Number.MIN_VALUE];
/** Any double, weighted toward the special values. */
const anyNumber = fc.oneof(fc.constantFrom(...SPECIAL), fc.double(), fc.integer({ min: -100_000, max: 100_000 }));

describe('port (property)', () => {
  it('accepts exactly the integers 0..65535 given as numbers, and rejects every other number', () => {
    fc.assert(
      fc.property(fc.oneof(anyNumber, fc.constantFrom(65_535, 65_536, 80, 8080.5)), (port) => {
        const valid = Number.isInteger(port) && port >= 0 && port <= 65_535;
        if (valid) {
          expect(normalizeVectorConfig({ port }).port).toBe(port);
        } else {
          expect(() => normalizeVectorConfig({ port })).toThrow(`Invalid port: ${String(port)}`);
        }
      }),
      params
    );
  });

  it('accepts a decimal-digit string (surrounding whitespace allowed) in range, and rejects every other string', () => {
    const digits = fc.integer({ min: 0, max: 99_999 }).map(String);
    const port = fc.oneof(
      fc.tuple(fc.constantFrom('', ' ', '\t'), digits, fc.constantFrom('', ' ', '\n')).map((parts) => parts.join('')),
      fc.constantFrom('', ' ', '-1', '+80', '1e3', '0x50', '80.0', '80px', 'NaN', 'Infinity', '٣٠٠٠', '8 0'),
      fc.string({ maxLength: 6 })
    );
    fc.assert(
      fc.property(port, (value) => {
        const trimmed = value.trim();
        const valid = /^[0-9]+$/.test(trimmed) && Number(trimmed) <= 65_535;
        if (valid) {
          expect(normalizeVectorConfig({ port: value }).port).toBe(Number(trimmed));
        } else {
          expect(() => normalizeVectorConfig({ port: value })).toThrow('Invalid port');
        }
      }),
      params
    );
  });
});

describe('route cache TTL (property)', () => {
  // @behaviour CACHE-001 CACHE-002 CACHE-004
  it('caches only for a finite TTL > 0, and runs the handler again once the TTL has elapsed', async () => {
    const ttl = fc.oneof(anyNumber, fc.double({ min: 0.001, max: 86_400, noNaN: true }));
    await fc.assert(
      fc.asyncProperty(ttl, fc.boolean(), async (seconds, asObject) => {
        jest.useFakeTimers();
        try {
          const { router } = makeRouter();
          let runs = 0;
          router.route(
            { method: 'GET', path: '/ttl', expose: true, cache: asObject ? { ttl: seconds } : seconds },
            () => ({ run: ++runs })
          );
          const get = async () => (await router.handle(new Request('http://localhost/ttl'))).json();

          await get();
          const second = await get();
          const ms = seconds * 1000;
          if (!(Number.isFinite(seconds) && seconds > 0)) {
            expect(second).toEqual({ run: 2 });
          } else if (ms >= 1) {
            // (A TTL under 1 ms may already have elapsed by the second request; it is not asserted.)
            expect(second).toEqual({ run: 1 });
            if (ms <= 4_000_000_000) {
              jest.advanceTimersByTime(Math.ceil(ms));
              expect(await get()).toEqual({ run: 2 });
            }
          }
        } finally {
          jest.useRealTimers();
        }
      }),
      params
    );
  });

  // @behaviour CACHE-001
  it('CacheManager.get/set store nothing for a TTL that is not a finite number > 0', async () => {
    await fc.assert(
      fc.asyncProperty(anyNumber, async (seconds) => {
        const cache = new CacheManager();
        let runs = 0;
        const factory = async (): Promise<number | string> => ++runs;
        await cache.set('k', 'set', seconds);
        await cache.get('k', factory, seconds);
        if (!(Number.isFinite(seconds) && seconds > 0)) {
          expect(cache.has('k')).toBe(false);
          expect(await cache.get('k', factory, seconds)).toBe(2);
        } else if (seconds >= 1) {
          expect(await cache.get('k', factory, seconds)).toBe('set');
        }
      }),
      params
    );
  });
});

describe('memory cache bounds (property)', () => {
  const fill = async (cache: CacheManager, count: number) => {
    // Entries of exactly 10 UTF-8 bytes each.
    for (let i = 0; i < count; i++) await cache.set(`k${i}`, `value-${String(i).padStart(4, '0')}`, 60);
  };

  // @behaviour MEMCACHE-001
  it('keeps at most maxEntries entries (finite, >= 1), evicting the oldest', async () => {
    const maxEntries = fc.oneof(fc.integer({ min: 1, max: 40 }), fc.double({ min: 1, max: 40, noNaN: true }));
    await fc.assert(
      fc.asyncProperty(maxEntries, fc.integer({ min: 1, max: 30 }), async (max, inserts) => {
        const cache = new CacheManager({ maxEntries: max });
        await fill(cache, inserts);
        const kept = Math.min(inserts, Math.floor(max));
        expect(cache.size).toBe(kept);
        for (let i = 0; i < inserts; i++) expect(cache.has(`k${i}`)).toBe(i >= inserts - kept);
      }),
      params
    );
  });

  // @behaviour MEMCACHE-003
  it('keeps at most maxBytes body bytes (finite, > 0), evicting the oldest', async () => {
    const maxBytes = fc.oneof(
      fc.integer({ min: 1, max: 250 }),
      fc.double({ min: Number.MIN_VALUE, max: 250, noNaN: true })
    );
    await fc.assert(
      fc.asyncProperty(maxBytes, async (max) => {
        const cache = new CacheManager({ maxBytes: max });
        await fill(cache, 20);
        const kept = Math.min(20, Math.floor(max / 10));
        expect(cache.size).toBe(kept);
        for (let i = 0; i < 20; i++) expect(cache.has(`k${i}`)).toBe(i >= 20 - kept);
      }),
      params
    );
  });

  // MEMCACHE-003 evicts once the total "exceeds" maxBytes: reaching it exactly evicts nothing.
  // @behaviour MEMCACHE-003
  it('keeps entries whose bytes add up to exactly maxBytes, a single entry of maxBytes included', async () => {
    const sizes = fc.array(fc.integer({ min: 1, max: 64 }), { minLength: 1, maxLength: 6 });
    // ASCII and two-byte characters, so the byte count differs from the string length.
    const valueOf = (bytes: number) => 'é'.repeat(Math.floor(bytes / 2)) + 'a'.repeat(bytes % 2);
    await fc.assert(
      fc.asyncProperty(sizes, async (entryBytes) => {
        const max = entryBytes.reduce((a, b) => a + b, 0);
        const cache = new CacheManager({ maxBytes: max });
        for (const [i, bytes] of entryBytes.entries()) await cache.set(`k${i}`, valueOf(bytes), 60);
        expect({ entryBytes, size: cache.size }).toEqual({ entryBytes, size: entryBytes.length });
        // One byte more evicts the oldest.
        await cache.set('extra', 'a', 60);
        expect({ entryBytes, oldest: cache.has('k0'), extra: cache.has('extra') }).toEqual({
          entryBytes,
          oldest: false,
          extra: true,
        });
      }),
      // A single entry of exactly maxBytes (odd and even sizes) runs on every seed.
      { ...params, examples: [[[1]], [[64]], [[5, 8]]] }
    );
  });

  // The docs give these values no meaning (MEMCACHE-001/003 describe a positive bound); whatever the
  // runtime makes of them, caching must keep working and stay bounded by the 1000-entry default.
  // @behaviour MEMCACHE-001 MEMCACHE-003
  it('a maxEntries below 1, a maxBytes of 0 or less, NaN or infinite still caches the newest entry, within the default bound', async () => {
    const nonFinite = fc.constantFrom(Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY);
    const odd = fc.oneof(
      fc.tuple(
        fc.constant('maxEntries'),
        fc.oneof(nonFinite, fc.constantFrom(0, -0, 0.5), fc.double({ max: 0.999, noNaN: true }))
      ),
      fc.tuple(fc.constant('maxBytes'), fc.oneof(nonFinite, fc.constantFrom(0, -0), fc.double({ max: 0, noNaN: true })))
    );
    await fc.assert(
      fc.asyncProperty(odd, async ([option, value]) => {
        const cache = new CacheManager({ [option]: value });
        await fill(cache, 30);
        expect(cache.size).toBeGreaterThan(0);
        expect(cache.size).toBeLessThanOrEqual(1000);
        expect(cache.has('k29')).toBe(true);
      }),
      params
    );
  });
});

describe('createRedisCache timeouts (property)', () => {
  // @behaviour REDIS-019
  it('accepts commandTimeoutMs and retryAfterMs in (0, 2147483647] and throws a RangeError naming the option otherwise', () => {
    const value = fc.oneof(
      anyNumber,
      fc.constantFrom<unknown>(2_147_483_647, 2_147_483_648, '250', null, true, {}, 250n)
    );
    fc.assert(
      fc.property(fc.constantFrom('commandTimeoutMs', 'retryAfterMs'), value, (option, ms) => {
        const valid = typeof ms === 'number' && ms > 0 && ms <= 2_147_483_647;
        const create = () => createRedisCache({ client: {} as never, [option]: ms });
        if (valid) {
          expect(create).not.toThrow();
        } else {
          expect(create).toThrow(RangeError);
          expect(create).toThrow(option);
        }
      }),
      params
    );
  });
});

describe('route bodyLimit (property)', () => {
  /** A body of `bytes` ASCII bytes, with its Content-Length or as a stream of `chunk`-byte pieces. */
  function upload(bytes: number, chunk: number | null): Request {
    const text = 'a'.repeat(bytes);
    if (chunk === null) {
      return new Request('http://localhost/upload', {
        method: 'POST',
        headers: { 'content-type': 'text/plain', 'content-length': String(bytes) },
        body: text,
      });
    }
    const encoded = new TextEncoder().encode(text);
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        for (let at = 0; at < encoded.length; at += chunk) controller.enqueue(encoded.slice(at, at + chunk));
        controller.close();
      },
    });
    return new Request('http://localhost/upload', {
      method: 'POST',
      headers: { 'content-type': 'text/plain' },
      body,
      duplex: 'half',
    } as RequestInit);
  }

  // @behaviour LIMIT-005 LIMIT-006 LIMIT-007
  it('accepts a body of exactly bodyLimit bytes and answers 413 to one byte more, 0 included, sized or chunked', async () => {
    const limit = fc.oneof(fc.constantFrom(0, 1, 2, 1023, 1024, 1025, 65_536), fc.integer({ min: 0, max: 4096 }));
    const chunk = fc.option(fc.integer({ min: 1, max: 1500 }), { nil: null });
    await fc.assert(
      fc.asyncProperty(limit, chunk, async (bodyLimit, chunkSize) => {
        const { router } = makeRouter();
        const seen: number[] = [];
        router.route({ method: 'POST', path: '/upload', expose: true, bodyLimit }, (ctx) => {
          seen.push(String(ctx.content ?? '').length);
          return { ok: true };
        });
        const label = { bodyLimit, chunkSize };
        const atLimit = await router.handle(upload(bodyLimit, chunkSize));
        expect({ ...label, status: atLimit.status, seen }).toEqual({ ...label, status: 200, seen: [bodyLimit] });
        const over = await router.handle(upload(bodyLimit + 1, chunkSize));
        expect({ ...label, status: over.status, seen }).toEqual({ ...label, status: 413, seen: [bodyLimit] });
      }),
      {
        ...params,
        // The edges run on every seed, sized and chunked; the generators add the rest.
        examples: [0, 1, 1024].flatMap((bodyLimit) => [null, 1].map((chunkSize) => [bodyLimit, chunkSize])) as [
          number,
          number | null,
        ][],
      }
    );
  });

  // VEC-123: a negative, NaN or infinite `bodyLimit` used to mean no limit at all. Like the server
  // options VEC-104 validates (`maxRequestBodySize`, `idleTimeout`), it now fails startup with a
  // ConfigurationError: adding the route throws.
  // @behaviour LIMIT-008
  test.each([
    -1,
    -0.5,
    -1024,
    Number.NaN,
    Number.NEGATIVE_INFINITY,
    Number.POSITIVE_INFINITY,
  ])('original repro: bodyLimit %p fails startup with a ConfigurationError', async (bodyLimit) => {
    const runtime = new VectorRuntime();
    let error: unknown;
    try {
      runtime.addRoute({ method: 'POST', path: '/upload', expose: true, bodyLimit }, () => ({ ok: true }));
      await runtime.startServer({ port: 0, hostname: '127.0.0.1', autoDiscover: false });
    } catch (caught) {
      error = caught;
    } finally {
      runtime.stop();
    }
    expect(error).toBeInstanceOf(ConfigurationError);
    expect(String(error)).toContain(`Invalid bodyLimit for route POST /upload: ${bodyLimit}`);
  });

  // @behaviour LIMIT-008
  it('accepts every finite bodyLimit >= 0 and rejects, naming the route, every other value when the route is added', () => {
    const bodyLimit = fc.oneof(
      anyNumber,
      fc.constantFrom<unknown>(Number.MAX_VALUE, -Number.MIN_VALUE, '1024', null, true, {})
    );
    fc.assert(
      fc.property(bodyLimit, fc.constantFrom('POST', 'put'), (value, method) => {
        const { router } = makeRouter();
        const add = () => router.route({ method, path: '/upload', expose: true, bodyLimit: value as number }, () => 1);
        if (typeof value === 'number' && Number.isFinite(value) && value >= 0) {
          expect(add).not.toThrow();
        } else {
          expect(add).toThrow(ConfigurationError);
          expect(add).toThrow(`Invalid bodyLimit for route ${method.toUpperCase()} /upload`);
        }
      }),
      // 0 and -0 are limits (an empty body only); the rest are the original repro values.
      {
        ...params,
        examples: [0, -0, -1, Number.NaN, Number.POSITIVE_INFINITY].map((v): [unknown, string] => [v, 'POST']),
      }
    );
  });
});

describe('cookie maxAge (property)', () => {
  const setCookie = (maxAge: number) =>
    createResponse(200, 'ok', {
      contentType: 'text/plain',
      cookies: [{ name: 'sid', value: 'v', maxAge }],
    }).headers.get('set-cookie') ?? '';

  // VEC-123: Max-Age takes delta-seconds. A fraction used to be truncated, NaN and ±Infinity were left
  // out (a session cookie), and from 1e21 up the value was sent as `Max-Age=1e+21`, which browsers drop.
  // @behaviour COOKIE-003 COOKIE-010
  it('a safe-integer maxAge becomes Max-Age=<that integer> in plain decimal, 0 and negatives included; any other number throws a TypeError', () => {
    const maxAge = fc.oneof(
      fc.constantFrom(...SPECIAL, Number.MAX_SAFE_INTEGER, -Number.MAX_SAFE_INTEGER, 2 ** 53, -(2 ** 53), 1e21),
      fc.double(),
      fc.maxSafeInteger(),
      fc.integer()
    );
    fc.assert(
      fc.property(maxAge, (value) => {
        if (Number.isSafeInteger(value)) {
          const header = setCookie(value);
          expect(header).toMatch(/^sid=v; Max-Age=-?\d+$/);
          expect(header).toBe(`sid=v; Max-Age=${BigInt(value)}`);
        } else {
          expect(() => setCookie(value)).toThrow(TypeError);
          expect(() => setCookie(value)).toThrow('Invalid cookie maxAge for "sid"');
        }
      }),
      params
    );
  });

  // VEC-123: `${Math.trunc(maxAge)}` switched to exponent notation at 1e21, so `maxAge: 1e21` sent
  // `Max-Age=1e+21`. That is not RFC 6265 delta-seconds; browsers dropped the attribute and the cookie
  // silently became a session cookie. A value outside the safe-integer range now throws.
  // @behaviour COOKIE-010
  test('original repro: a huge finite maxAge is rejected with a TypeError, never sent with an exponent', () => {
    fc.assert(
      fc.property(fc.double({ min: 1e21, max: Number.MAX_VALUE, noNaN: true }), fc.boolean(), (huge, negative) => {
        expect(() => setCookie(negative ? -huge : huge)).toThrow(TypeError);
      }),
      { ...params, examples: [[1e21, false]] }
    );
  });
});

describe('cors maxAge (property)', () => {
  /** Starts a server with `cors.maxAge` and returns the preflight's `Access-Control-Max-Age`. */
  async function preflightMaxAge(maxAge: unknown): Promise<string | null> {
    const runtime = new VectorRuntime();
    try {
      const server = await runtime.startServer({
        port: 0,
        hostname: '127.0.0.1',
        autoDiscover: false,
        cors: { origin: 'https://app.example', maxAge: maxAge as number },
      });
      const response = await fetch(`http://127.0.0.1:${server.port}/x`, {
        method: 'OPTIONS',
        headers: { origin: 'https://app.example', 'access-control-request-method': 'GET' },
      });
      await response.arrayBuffer();
      return response.headers.get('access-control-max-age');
    } finally {
      runtime.stop();
    }
  }

  // VEC-123: `cors.maxAge` was not validated, so NaN, ±Infinity, negative and fractional values were
  // sent verbatim (`Access-Control-Max-Age: NaN`, `-5`, `1.5`). The Fetch standard defines the header
  // as delta-seconds (a non-negative integer); browsers ignore any other value and fall back to their
  // 5-second default, so the configured preflight caching was lost.
  // @behaviour CORS-017
  it('a whole number of seconds from 0 to MAX_SAFE_INTEGER is sent as Access-Control-Max-Age; anything else fails startup', async () => {
    const maxAge = fc.oneof(
      anyNumber,
      fc.nat(),
      fc.constantFrom<unknown>(Number.MAX_SAFE_INTEGER, 2 ** 53, 1e21, '600', null)
    );
    await fc.assert(
      fc.asyncProperty(maxAge, async (value) => {
        if (Number.isSafeInteger(value) && (value as number) >= 0) {
          expect(await preflightMaxAge(value)).toBe(String(BigInt(value as number)));
        } else {
          const error = await preflightMaxAge(value).catch((caught: unknown) => caught);
          expect(error).toBeInstanceOf(ConfigurationError);
          expect(String(error)).toContain('Invalid cors.maxAge');
        }
      }),
      { ...params, examples: [[0], [-0], [-5], [1.5], [Number.NaN], [Number.POSITIVE_INFINITY]] }
    );
  });
});
