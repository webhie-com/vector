// Property suite: numeric configuration at its edges (negative, NaN, ±Infinity, 0, -0, fractions, huge).
// Each option either accepts a value with its documented meaning or rejects it; no value may silently
// turn into something else:
// - `port` (CFG-SERVER-001/002): integers 0..65535, as numbers or decimal strings; anything else throws;
// - route `cache` TTL (CACHE-001/002/004): only a finite TTL > 0 caches, and the entry expires after it;
// - `memoryCache.maxEntries`/`maxBytes` (docs/configuration.md): a finite bound is never exceeded,
//   a non-finite one falls back to the default;
// - `createRedisCache` timeouts (REDIS-019): a number in (0, 2^31 - 1] or a RangeError naming the option;
// - `shutdownTimeoutMs` (LIFE-010): an integer from 1 to 2^31 - 1, or startup fails before the startup hook;
// - cookie `maxAge` (COOKIE-003): a finite value becomes `Max-Age=<integer>`, a non-finite one is omitted.
import { describe, expect, it, jest, test } from 'bun:test';
import * as fc from 'fast-check';
import { CacheManager } from '../../src/cache/manager';
import { createRedisCache } from '../../src/cache/redis';
import { normalizeVectorConfig } from '../../src/core/config-normalizer';
import { normalizeCorsOptions } from '../../src/core/cors-runtime';
import { VectorRuntime } from '../../src/core/vector-runtime';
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
  it('a finite maxEntries is never exceeded and keeps the newest entry; a non-finite one keeps the default (1000)', async () => {
    await fc.assert(
      fc.asyncProperty(anyNumber, fc.integer({ min: 1, max: 30 }), async (maxEntries, inserts) => {
        const cache = new CacheManager({ maxEntries });
        for (let i = 0; i < inserts; i++) await cache.set(`k${i}`, i, 60);
        const bound = Number.isFinite(maxEntries) ? Math.max(1, Math.floor(maxEntries)) : 1000;
        expect(cache.size).toBe(Math.min(inserts, bound));
        expect(cache.has(`k${inserts - 1}`)).toBe(true);
      }),
      params
    );
  });

  it('a finite maxBytes > 0 bounds the stored bytes; 0, negative and non-finite values set no byte bound', async () => {
    await fc.assert(
      fc.asyncProperty(fc.oneof(anyNumber, fc.integer({ min: 10, max: 200 })), async (maxBytes) => {
        const cache = new CacheManager({ maxBytes });
        // 20 entries of exactly 10 UTF-8 bytes each.
        for (let i = 0; i < 20; i++) await cache.set(`k${i}`, `value-${String(i).padStart(4, '0')}`, 60);
        const bounded = Number.isFinite(maxBytes) && maxBytes > 0;
        expect(cache.size).toBe(bounded ? Math.min(20, Math.floor(Math.max(1, Math.floor(maxBytes)) / 10)) : 20);
      }),
      params
    );
  });
});

describe('shutdownTimeoutMs (property)', () => {
  it('starts with an integer from 1 to 2147483647 and otherwise rejects with a RangeError naming it, before startup', async () => {
    const value = fc.oneof(
      anyNumber,
      fc.constantFrom<unknown>(1, 2_147_483_647, 2_147_483_648, '5000', null, true, 10n),
      fc.integer({ min: 1, max: 2_147_483_647 })
    );
    await fc.assert(
      fc.asyncProperty(value, async (shutdownTimeoutMs) => {
        const valid =
          typeof shutdownTimeoutMs === 'number' &&
          Number.isInteger(shutdownTimeoutMs) &&
          shutdownTimeoutMs >= 1 &&
          shutdownTimeoutMs <= 2_147_483_647;
        let startupRan = false;
        const runtime = new VectorRuntime();
        const attempt = runtime.startServer({
          port: 0,
          hostname: '127.0.0.1',
          autoDiscover: false,
          shutdownTimeoutMs: shutdownTimeoutMs as number,
          startup: () => {
            startupRan = true;
          },
        });
        if (valid) {
          await attempt;
          expect(startupRan).toBe(true);
          await runtime.shutdown();
        } else {
          await expect(attempt).rejects.toThrow(RangeError);
          await expect(attempt).rejects.toThrow('shutdownTimeoutMs must be an integer from 1 to 2147483647');
          expect(startupRan).toBe(false);
          expect(runtime.getServer()).toBeNull();
        }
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

describe('cookie maxAge (property)', () => {
  const setCookie = (maxAge: number) =>
    createResponse(200, 'ok', {
      contentType: 'text/plain',
      cookies: [{ name: 'sid', value: 'v', maxAge }],
    }).headers.get('set-cookie') ?? '';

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
  test.failing('a huge finite maxAge is still sent as integer delta-seconds', () => {
    fc.assert(
      fc.property(fc.double({ min: 1e21, max: Number.MAX_VALUE, noNaN: true }), (maxAge) => {
        expect(setCookie(maxAge)).toMatch(/; Max-Age=\d+(;|$)/);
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
  test.failing('Access-Control-Max-Age is always a non-negative integer, or absent', () => {
    fc.assert(
      fc.property(anyNumber, (maxAge) => {
        const { preflight } = cors(normalizeCorsOptions({ origin: 'https://app.example', maxAge }));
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
