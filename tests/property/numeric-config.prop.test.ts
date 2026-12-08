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
// - cookie `maxAge` (COOKIE-003): a finite value becomes `Max-Age=<integer>`, a non-finite one is omitted;
// - route `bodyLimit` (LIMIT-005/006/007): N bytes are accepted and N + 1 get `413`, 0 included, whether
//   the size comes from `Content-Length` or from counting a chunked body.
import { describe, expect, it, jest, test } from 'bun:test';
import * as fc from 'fast-check';
import { CacheManager } from '../../src/cache/manager';
import { createRedisCache } from '../../src/cache/redis';
import { normalizeVectorConfig } from '../../src/core/config-normalizer';
import { normalizeCorsOptions } from '../../src/core/cors-runtime';
import { VectorRuntime } from '../../src/core/vector-runtime';
import { ConfigurationError } from '../../src/errors';
import { createResponse } from '../../src/http';
import { cors } from '../../src/utils/cors';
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

  // New bug (to be ticketed): a negative or NaN `bodyLimit` silently means no limit at all; nothing
  // documents that. Like the server options VEC-104 validates (`maxRequestBodySize`, `idleTimeout`),
  // it should fail startup with a ConfigurationError. Rejecting it when the route is added also flips
  // these tests.
  for (const bodyLimit of [-1, -0.5, -1024, Number.NaN, Number.NEGATIVE_INFINITY]) {
    test.failing(`bodyLimit ${bodyLimit} fails startup with a ConfigurationError`, async () => {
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
    });
  }
});

describe('cookie maxAge (property)', () => {
  const setCookie = (maxAge: number) =>
    createResponse(200, 'ok', {
      contentType: 'text/plain',
      cookies: [{ name: 'sid', value: 'v', maxAge }],
    }).headers.get('set-cookie') ?? '';

  // @behaviour COOKIE-003
  it('a finite maxAge becomes Max-Age=<integer seconds>; NaN and ±Infinity add no Max-Age', () => {
    fc.assert(
      fc.property(fc.oneof(fc.constantFrom(...SPECIAL), fc.double({ min: -1e15, max: 1e15 })), (maxAge) => {
        const header = setCookie(maxAge);
        if (Number.isFinite(maxAge)) {
          expect(header).toMatch(/; Max-Age=-?\d+(;|$)/);
          expect(Number(/Max-Age=(-?\d+)/.exec(header)?.[1])).toBe(Math.trunc(maxAge) || 0);
        } else {
          expect(header).not.toContain('Max-Age');
        }
      }),
      params
    );
  });

  // New bug (found by this suite, to be ticketed): `${Math.trunc(maxAge)}` switches to exponent notation
  // at 1e21, so `maxAge: 1e21` sends `Max-Age=1e+21`. That is not RFC 6265 delta-seconds; browsers drop the
  // attribute and the cookie silently becomes a session cookie.
  // A fix may clamp the value or reject it with a TypeError (as invalid names and values are); either
  // flips this test.
  // @behaviour COOKIE-003
  test.failing('a huge finite maxAge is sent as integer delta-seconds, or rejected', () => {
    fc.assert(
      fc.property(fc.double({ min: 1e21, max: Number.MAX_VALUE, noNaN: true }), (maxAge) => {
        let header: string;
        try {
          header = setCookie(maxAge);
        } catch (error) {
          expect(error).toBeInstanceOf(TypeError);
          return;
        }
        expect(header).toMatch(/; Max-Age=\d+(;|$)/);
      }),
      params
    );
  });
});

describe('cors maxAge (property)', () => {
  // New bug (found by this suite, to be ticketed): `cors.maxAge` is not validated, so NaN, ±Infinity,
  // negative and fractional values are sent verbatim (`Access-Control-Max-Age: NaN`, `-5`, `1.5`). The
  // Fetch standard defines the header as delta-seconds (a non-negative integer); browsers ignore any
  // other value and fall back to their 5-second default, so the configured preflight caching is lost.
  // A fix may drop, round or reject the value at config time; each flips this test.
  test.failing('Access-Control-Max-Age is always a non-negative integer or absent, or the config is rejected', () => {
    fc.assert(
      fc.property(anyNumber, (maxAge) => {
        let corsConfig: ReturnType<typeof normalizeCorsOptions>;
        try {
          corsConfig = normalizeCorsOptions({ origin: 'https://app.example', maxAge });
        } catch (error) {
          expect(error).toBeInstanceOf(Error);
          return;
        }
        const { preflight } = cors(corsConfig);
        const value = preflight(
          new Request('http://localhost/x', {
            method: 'OPTIONS',
            headers: { origin: 'https://app.example', 'access-control-request-method': 'GET' },
          })
        ).headers.get('access-control-max-age');
        if (value !== null) expect(value).toMatch(/^\d+$/);
      }),
      params
    );
  });
});
