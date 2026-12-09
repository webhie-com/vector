import { afterEach, beforeEach, describe, expect, it, jest, setSystemTime } from 'bun:test';
import { responseToEnvelope, UncacheableResult } from '../../../src/cache/envelope';
import { CacheManager } from '../../../src/cache/manager';
import { setLogSink } from '../../../src/utils/logger';

describe('CacheManager', () => {
  let cacheManager: CacheManager;

  beforeEach(() => {
    cacheManager = new CacheManager();
  });

  afterEach(() => {
    setSystemTime();
  });

  describe('Memory Cache Operations', () => {
    it('should cache and retrieve values', async () => {
      const key = 'test-key';
      const value = { data: 'test' };

      await cacheManager.set(key, value, 60);

      const retrieved = await cacheManager.get(key, async () => ({ data: 'new' }), 60);

      expect(retrieved).toEqual(value);
    });

    it('should call factory function when cache misses', async () => {
      expect.hasAssertions();
      let factoryCalled = false;
      const value = { data: 'fresh' };

      const result = await cacheManager.get(
        'missing-key',
        async () => {
          factoryCalled = true;
          return value;
        },
        60
      );

      expect(factoryCalled).toBe(true);
      expect(result).toEqual(value);
    });

    it('should respect TTL', async () => {
      const key = 'ttl-test';
      const value = { data: 'expires' };

      // Deterministic clock: set with a 100 ms TTL, then move the clock past it.
      setSystemTime(new Date('2024-01-01T00:00:00.000Z'));
      await cacheManager.set(key, value, 0.1);

      // Should exist immediately
      expect(cacheManager.has(key)).toBe(true);

      // Advance past the 100 ms expiry — no wall-clock wait needed
      setSystemTime(new Date('2024-01-01T00:00:00.101Z'));
      expect(cacheManager.has(key)).toBe(false);
    });

    it('should delete cache entries', async () => {
      const key = 'delete-test';
      await cacheManager.set(key, { data: 'delete me' }, 60);

      expect(cacheManager.has(key)).toBe(true);

      const deleted = cacheManager.delete(key);
      expect(deleted).toBe(true);
      expect(cacheManager.has(key)).toBe(false);
    });

    it('should skip caching with TTL <= 0', async () => {
      const key = 'no-cache';
      const value = { data: 'not cached' };

      await cacheManager.set(key, value, 0);
      expect(cacheManager.has(key)).toBe(false);

      await cacheManager.set(key, value, -1);
      expect(cacheManager.has(key)).toBe(false);
    });
  });

  describe('Custom Cache Handler', () => {
    it('should use custom cache handler when set', async () => {
      expect.hasAssertions();
      let customHandlerCalled = false;
      const customValue = { custom: true };

      cacheManager.setCacheHandler(async (_key, _factory, _ttl) => {
        customHandlerCalled = true;
        return customValue;
      });

      const result = await cacheManager.get<unknown>('test', async () => ({ default: true }), 60);

      expect(customHandlerCalled).toBe(true);
      expect(result).toEqual(customValue);
    });
  });

  describe('Cache Stampede Prevention (Bug A1)', () => {
    it('should call factory exactly once for concurrent requests on the same key', async () => {
      expect.hasAssertions();
      let factoryCallCount = 0;
      const factory = async () => {
        factoryCallCount++;
        // Simulate async work so concurrent calls overlap
        await new Promise((resolve) => setTimeout(resolve, 20));
        return { data: 'result' };
      };

      // Fire two concurrent requests for the same uncached key
      const [result1, result2] = await Promise.all([
        cacheManager.get('concurrent-key', factory, 60),
        cacheManager.get('concurrent-key', factory, 60),
      ]);

      expect(factoryCallCount).toBe(1);
      expect(result1).toEqual({ data: 'result' });
      expect(result2).toEqual({ data: 'result' });
    });

    it('should handle three concurrent requests with factory called exactly once', async () => {
      expect.hasAssertions();
      let factoryCallCount = 0;
      const factory = async () => {
        factoryCallCount++;
        await new Promise((resolve) => setTimeout(resolve, 20));
        return 'value';
      };

      const results = await Promise.all([
        cacheManager.get('triple-concurrent', factory, 60),
        cacheManager.get('triple-concurrent', factory, 60),
        cacheManager.get('triple-concurrent', factory, 60),
      ]);

      expect(factoryCallCount).toBe(1);
      expect(results).toEqual(['value', 'value', 'value']);
    });
  });

  describe('clear() stops interval (Bug A3)', () => {
    it('should empty the cache when clear() is called', async () => {
      await cacheManager.set('key-1', 'value-1', 60);
      await cacheManager.set('key-2', 'value-2', 60);

      expect(cacheManager.has('key-1')).toBe(true);
      expect(cacheManager.has('key-2')).toBe(true);

      cacheManager.clear();

      expect(cacheManager.has('key-1')).toBe(false);
      expect(cacheManager.has('key-2')).toBe(false);
    });

    it('should stop the cleanup interval when clear() is called', async () => {
      jest.useFakeTimers();
      try {
        const manager = new CacheManager();
        await manager.set('interval-key', 'interval-value', 60);
        expect(jest.getTimerCount()).toBe(1);

        manager.clear();

        expect(jest.getTimerCount()).toBe(0);
      } finally {
        jest.useRealTimers();
      }
    });

    it('should allow re-use after clear() without issues', async () => {
      await cacheManager.set('before-clear', 'value', 60);
      cacheManager.clear();

      // Should be able to set and retrieve a new value after clear
      await cacheManager.set('after-clear', 'new-value', 60);
      const result = await cacheManager.get('after-clear', async () => 'factory', 60);
      expect(result).toBe('new-value');
    });

    it('unrefs cleanup interval so cache timers do not pin the event loop', async () => {
      const originalSetInterval = globalThis.setInterval;
      let unrefCalled = false;

      try {
        (globalThis as any).setInterval = ((
          _handler: Parameters<typeof setInterval>[0],
          _timeout?: number,
          ..._args: any[]
        ) => ({
          unref: () => {
            unrefCalled = true;
          },
        })) as any;

        const manager = new CacheManager();
        await manager.set('unref-key', 'value', 60);

        expect(unrefCalled).toBe(true);
      } finally {
        (globalThis as any).setInterval = originalSetInterval;
      }
    });
  });

  describe('Typed Cache Operations', () => {
    interface TypedCacheValue {
      version: number;
      data: string;
    }

    it('should handle typed values', async () => {
      const typedCache = new CacheManager<{ cache: TypedCacheValue }>();

      const value: TypedCacheValue = {
        version: 1,
        data: 'typed content',
      };

      await typedCache.set('typed-key', value, 60);

      const retrieved = await typedCache.get<TypedCacheValue>(
        'typed-key',
        async () => ({ version: 2, data: 'new' }),
        60
      );

      expect(retrieved.version).toBe(1);
      expect(retrieved.data).toBe('typed content');
    });
  });

  describe('Bounded LRU (maxEntries)', () => {
    it('should evict the oldest entry when maxEntries is exceeded', async () => {
      const lru = new CacheManager({ maxEntries: 2 });

      await lru.set('a', { n: 1 }, 60);
      await lru.set('b', { n: 2 }, 60);
      await lru.set('c', { n: 3 }, 60);

      expect(lru.size).toBe(2);
      expect(lru.has('a')).toBe(false);
      expect(lru.has('b')).toBe(true);
      expect(lru.has('c')).toBe(true);
    });

    it('should refresh recency on cache hits so recently-read keys survive', async () => {
      const lru = new CacheManager({ maxEntries: 2 });

      await lru.get('a', async () => ({ n: 1 }), 60);
      await lru.get('b', async () => ({ n: 2 }), 60);
      await lru.get('a', async () => ({ n: 111 }), 60);
      await lru.get('c', async () => ({ n: 3 }), 60);

      expect(lru.size).toBe(2);
      expect(lru.has('b')).toBe(false);
      expect(lru.has('a')).toBe(true);
      expect(lru.has('c')).toBe(true);

      expect(await lru.get('a', async () => ({ n: 999 }), 60)).toEqual({ n: 1 });
    });

    it('should keep size at or below maxEntries for many distinct keys', async () => {
      const lru = new CacheManager({ maxEntries: 100 });

      for (let i = 0; i < 5000; i++) {
        await lru.set(`key:${i}`, { i }, 60);
      }

      expect(lru.size).toBeLessThanOrEqual(100);
      expect(lru.has('key:4999')).toBe(true);
      expect(lru.has('key:0')).toBe(false);
    });

    it('should evict oldest entries when maxBytes is exceeded', async () => {
      const lru = new CacheManager({ maxBytes: 150 });

      await lru.set(
        'a',
        { v: 1, status: 200, statusText: '', headers: [], body: 'x'.repeat(100), bodyEncoding: 'utf8' },
        60
      );
      await lru.set(
        'b',
        { v: 1, status: 200, statusText: '', headers: [], body: 'y'.repeat(100), bodyEncoding: 'utf8' },
        60
      );

      expect(lru.has('a')).toBe(false);
      expect(lru.has('b')).toBe(true);
    });

    it('should apply configure() limits and evict immediately', async () => {
      const lru = new CacheManager();

      await lru.set('a', { n: 1 }, 60);
      await lru.set('b', { n: 2 }, 60);
      await lru.set('c', { n: 3 }, 60);

      lru.configure({ maxEntries: 1 });

      expect(lru.size).toBe(1);
      expect(lru.has('c')).toBe(true);
    });
  });

  describe('Value Isolation (structuredClone)', () => {
    it('should isolate factory values from later mutations', async () => {
      const value = { list: [1] };

      const first = await cacheManager.get('iso-key', async () => value, 60);
      first.list.push(2);

      const second = await cacheManager.get('iso-key', async () => ({ list: [999] }), 60);
      expect(second).toEqual({ list: [1] });
    });

    it('should isolate set values from caller and reader mutations', async () => {
      const value = { n: 1 };
      await cacheManager.set('iso-set', value, 60);

      value.n = 2;
      const retrieved = await cacheManager.get<{ n: number }>('iso-set', async () => ({ n: 99 }), 60);
      expect(retrieved).toEqual({ n: 1 });

      retrieved.n = 5;
      const again = await cacheManager.get<{ n: number }>('iso-set', async () => ({ n: 99 }), 60);
      expect(again).toEqual({ n: 1 });
    });

    it('should store and return by reference with a warning when cloning throws (functions)', async () => {
      const warnings: string[] = [];
      const previousLevel = process.env.VECTOR_LOG_LEVEL;
      process.env.VECTOR_LOG_LEVEL = 'warn';
      setLogSink({
        debug: () => {},
        info: () => {},
        warn: (message) => warnings.push(message),
        error: () => {},
      });

      try {
        const fn = { run() {} };
        await cacheManager.set('fn-key', fn, 60);
        const retrieved = await cacheManager.get<typeof fn>('fn-key', async () => ({ run() {} }), 60);

        expect(retrieved).toBe(fn);
        expect(warnings.filter((w) => w.includes('not structured-cloneable')).length).toBe(1);
      } finally {
        setLogSink(null);
        if (previousLevel === undefined) {
          delete process.env.VECTOR_LOG_LEVEL;
        } else {
          process.env.VECTOR_LOG_LEVEL = previousLevel;
        }
      }
    });
  });

  describe('In-Flight Rejections', () => {
    it('should not store anything when the factory rejects and retry on next get', async () => {
      expect.hasAssertions();
      let calls = 0;
      const factory = async () => {
        calls += 1;
        if (calls === 1) {
          throw new Error('boom');
        }
        return { ok: true };
      };

      await expect(cacheManager.get('reject-key', factory, 60)).rejects.toThrow('boom');
      expect(cacheManager.has('reject-key')).toBe(false);

      const retry = await cacheManager.get('reject-key', factory, 60);
      expect(retry).toEqual({ ok: true });
      expect(calls).toBe(2);
    });

    it('should reject all concurrent waiters without storing', async () => {
      expect.hasAssertions();
      let calls = 0;
      const factory = async () => {
        calls += 1;
        await new Promise((resolve) => setTimeout(resolve, 20));
        throw new UncacheableResult({
          v: 1,
          status: 302,
          statusText: 'Found',
          headers: [],
          body: '',
          bodyEncoding: 'utf8',
        });
      };

      const results = await Promise.allSettled([
        cacheManager.get('inflight-reject', factory, 60),
        cacheManager.get('inflight-reject', factory, 60),
      ]);

      expect(calls).toBe(1);
      expect(results.map((r) => r.status)).toEqual(['rejected', 'rejected']);
      expect(cacheManager.has('inflight-reject')).toBe(false);
    });
  });

  describe('Edge-case Hardening (VEC-77)', () => {
    it('skips storing an oversized entry exceeding maxBytes without wiping existing entries', async () => {
      const lru = new CacheManager({ maxBytes: 100 });
      const small = { v: 1, status: 200, statusText: '', headers: [], body: 'a'.repeat(50), bodyEncoding: 'utf8' };
      const hugeBody = { v: 1, status: 200, statusText: '', headers: [], body: 'b'.repeat(200), bodyEncoding: 'utf8' };
      const hugeHeaders = {
        v: 1,
        status: 200,
        statusText: '',
        headers: [['x-huge', 'h'.repeat(150)]],
        body: '',
        bodyEncoding: 'utf8',
      };
      const multibyteBody = {
        v: 1,
        status: 200,
        statusText: '',
        headers: [],
        body: '€'.repeat(40), // 120 UTF-8 bytes despite length 40
        bodyEncoding: 'utf8',
      };

      await lru.set('small', small, 60);
      await lru.set('huge-body', hugeBody, 60);
      await lru.set('huge-headers', hugeHeaders, 60);
      await lru.set('multibyte', multibyteBody, 60);
      await lru.set('huge-object', { payload: 'z'.repeat(150) }, 60);
      await lru.set('huge-bytes', new Uint8Array(150), 60);

      expect(lru.has('small')).toBe(true);
      expect(lru.has('huge-body')).toBe(false);
      expect(lru.has('huge-headers')).toBe(false);
      expect(lru.has('multibyte')).toBe(false);
      expect(lru.has('huge-object')).toBe(false);
      expect(lru.has('huge-bytes')).toBe(false);
      expect(lru.size).toBe(1);
    });

    it('evicts even the sole remaining entry when configure() shrinks maxBytes below its size', async () => {
      const lru = new CacheManager({ maxBytes: 200 });
      await lru.set(
        'only',
        { v: 1, status: 200, statusText: '', headers: [], body: 'a'.repeat(100), bodyEncoding: 'utf8' },
        60
      );
      expect(lru.has('only')).toBe(true);

      lru.configure({ maxBytes: 50 });
      expect(lru.has('only')).toBe(false);
      expect(lru.size).toBe(0);
    });

    it('treats non-finite and non-positive TTLs (NaN, Infinity, -Infinity, <= 0) as non-cacheable', async () => {
      let calls = 0;
      for (const badTtl of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, 0, -5]) {
        const key = `bad-ttl-${String(badTtl)}`;
        await cacheManager.set(key, { ok: true }, badTtl);
        expect(cacheManager.has(key)).toBe(false);

        const value = await cacheManager.get(
          key,
          async () => {
            calls += 1;
            return { call: calls };
          },
          badTtl
        );
        expect(value).toEqual({ call: calls });
        expect(cacheManager.has(key)).toBe(false);
      }
    });

    it('ignores non-finite maxEntries and maxBytes in constructor and configure()', async () => {
      const lru = new CacheManager({ maxEntries: Number.NaN, maxBytes: Number.POSITIVE_INFINITY });
      lru.configure({ maxEntries: 2, maxBytes: 100 });
      // Non-finite updates must not wipe valid bounds
      lru.configure({ maxEntries: Number.NaN, maxBytes: Number.NaN });
      lru.configure({ maxEntries: Number.POSITIVE_INFINITY, maxBytes: Number.POSITIVE_INFINITY });

      await lru.set('a', 'x'.repeat(40), 60);
      await lru.set('b', 'y'.repeat(40), 60);
      await lru.set('c', 'z'.repeat(40), 60);

      expect(lru.size).toBe(2);
      expect(lru.has('a')).toBe(false);
      expect(lru.has('b')).toBe(true);
      expect(lru.has('c')).toBe(true);
    });

    it('does not write stale in-flight factory results into memoryCache after clear()', async () => {
      let resolveFactory!: (value: { v: string }) => void;
      const inflightPromise = cacheManager.get(
        'race-clear',
        () =>
          new Promise<{ v: string }>((resolve) => {
            resolveFactory = resolve;
          }),
        60
      );

      cacheManager.clear();
      resolveFactory({ v: 'stale' });

      const result = await inflightPromise;
      expect(result).toEqual({ v: 'stale' });
      expect(cacheManager.has('race-clear')).toBe(false);
    });

    it('does not overwrite newer entries when an in-flight factory finishes after delete()', async () => {
      let resolveSlow!: (value: { v: string }) => void;
      const slowPromise = cacheManager.get(
        'race-delete',
        () =>
          new Promise<{ v: string }>((resolve) => {
            resolveSlow = resolve;
          }),
        60
      );

      cacheManager.delete('race-delete');

      const fastResult = await cacheManager.get('race-delete', async () => ({ v: 'fresh' }), 60);
      expect(fastResult).toEqual({ v: 'fresh' });

      resolveSlow({ v: 'stale' });
      expect(await slowPromise).toEqual({ v: 'stale' });

      const cached = await cacheManager.get('race-delete', async () => ({ v: 'recomputed' }), 60);
      expect(cached).toEqual({ v: 'fresh' });
    });

    it('isolates leader and concurrent waiter from mutating each other inflight objects', async () => {
      let release!: () => void;
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      const factory = async () => {
        await gate;
        return { items: [1] };
      };

      const p1 = cacheManager.get<{ items: number[] }>('concurrent-iso', factory, 60);
      const p2 = cacheManager.get<{ items: number[] }>('concurrent-iso', factory, 60);
      release();

      const first = await p1;
      first.items.push(99);
      const second = await p2;

      expect(second).toEqual({ items: [1] });
    });

    it('uses optional .set() on a custom cacheHandler and warns when plain handler skips write', async () => {
      const store = new Map<string, unknown>();
      const handlerWithSet = Object.assign(
        async (key: string, factory: () => Promise<unknown>) => {
          if (store.has(key)) return store.get(key);
          const v = await factory();
          store.set(key, v);
          return v;
        },
        {
          async set(key: string, value: unknown) {
            store.set(key, value);
          },
        }
      );

      cacheManager.setCacheHandler(handlerWithSet);
      await cacheManager.set('k', { v: 1 }, 60);
      await cacheManager.set('k', { v: 2 }, 60);
      expect(await cacheManager.get('k', async () => ({ v: 3 }), 60)).toEqual({ v: 2 });

      // Plain CacheHandler without .set() warns when an existing key is not overwritten
      const warnings: string[] = [];
      const previousLevel = process.env.VECTOR_LOG_LEVEL;
      process.env.VECTOR_LOG_LEVEL = 'warn';
      setLogSink({
        debug: () => {},
        info: () => {},
        warn: (message) => warnings.push(message),
        error: () => {},
      });
      try {
        cacheManager.setCacheHandler(async (key, factory) => {
          if (store.has(key)) return store.get(key);
          const v = await factory();
          store.set(key, v);
          return v;
        });
        await cacheManager.set('k', { v: 999 }, 60);
        expect(warnings.some((w) => w.includes('CacheManager.set("k") did not overwrite'))).toBe(true);
      } finally {
        setLogSink(null);
        if (previousLevel === undefined) {
          delete process.env.VECTOR_LOG_LEVEL;
        } else {
          process.env.VECTOR_LOG_LEVEL = previousLevel;
        }
      }
    });
  });

  describe('Performance Invariants (VEC-84)', () => {
    it('skips structuredClone only for internal responseToEnvelope values while still isolating user objects (even envelope-shaped)', async () => {
      const originalClone = globalThis.structuredClone;
      let cloneCalls = 0;
      (globalThis as Record<string, unknown>).structuredClone = (<T>(
        value: T,
        options?: Parameters<typeof structuredClone>[1]
      ) => {
        cloneCalls += 1;
        return originalClone(value, options);
      }) as typeof structuredClone;

      try {
        // Internal route envelope produced by responseToEnvelope() skips structuredClone.
        const internalEnvelope = await responseToEnvelope(
          new Response('{"ok":true}', {
            status: 200,
            statusText: 'OK',
            headers: { 'content-type': 'application/json' },
          })
        );

        const missResult = await cacheManager.get('env-key', async () => internalEnvelope, 60);
        const hitResult = await cacheManager.get(
          'env-key',
          async () => ({ ...internalEnvelope, body: '{"new":true}' }),
          60
        );
        expect(missResult).toBe(internalEnvelope);
        expect(hitResult).toBe(internalEnvelope);
        expect(cloneCalls).toBe(0);

        // User-constructed literal matching the CachedResponseEnvelope shape (with extra nested state)
        // MUST NOT bypass structuredClone — caller mutations must stay isolated.
        const userEnvelopeShaped = {
          v: 1 as const,
          status: 200,
          statusText: 'OK',
          headers: [['content-type', 'application/json']] as [string, string][],
          body: '{"ok":true}',
          bodyEncoding: 'utf8' as const,
          extra: { nested: [1] },
        };
        const userMiss = await cacheManager.get('user-env-shaped', async () => userEnvelopeShaped, 60);
        expect(userMiss).not.toBe(userEnvelopeShaped);
        userEnvelopeShaped.headers.push(['x-mutated', '1']);
        userEnvelopeShaped.extra.nested.push(99);
        userMiss.extra.nested.push(42);

        const userHit = await cacheManager.get(
          'user-env-shaped',
          async () => ({ ...userEnvelopeShaped, body: '{"recomputed":true}' }),
          60
        );
        expect(userHit).not.toBe(userMiss);
        expect(userHit.headers).toEqual([['content-type', 'application/json']]);
        expect(userHit.extra).toEqual({ nested: [1] });
        expect(cloneCalls).toBe(3);

        // Plain user objects must still be cloned on both store and read for mutation isolation.
        const plain = { nested: [1] };
        const plainMiss = await cacheManager.get('plain-key', async () => plain, 60);
        plainMiss.nested.push(2);
        const plainHit = await cacheManager.get('plain-key', async () => ({ nested: [9] }), 60);
        expect(plainHit).toEqual({ nested: [1] });
        expect(cloneCalls).toBe(6);
      } finally {
        (globalThis as Record<string, unknown>).structuredClone = originalClone;
      }
    });
  });
});

describe('CacheManager memory cache contract', () => {
  /** Captures `logger.warn` output (the test preload silences logs). */
  async function withWarnings(run: (warnings: string[]) => Promise<void>): Promise<void> {
    const warnings: string[] = [];
    const previousLevel = process.env.VECTOR_LOG_LEVEL;
    process.env.VECTOR_LOG_LEVEL = 'warn';
    setLogSink({ debug: () => {}, info: () => {}, warn: (message) => warnings.push(message), error: () => {} });
    try {
      await run(warnings);
    } finally {
      setLogSink(null);
      if (previousLevel === undefined) delete process.env.VECTOR_LOG_LEVEL;
      else process.env.VECTOR_LOG_LEVEL = previousLevel;
    }
  }

  it('caches values JSON cannot serialize (BigInt, cycles) and still returns isolated copies', async () => {
    const cache = new CacheManager({ maxBytes: 1_000 });
    const cyclic: Record<string, unknown> = { name: 'loop' };
    cyclic.self = cyclic;

    await cache.set('bigint', { n: 10n }, 60);
    await cache.set('cyclic', cyclic, 60);

    expect(await cache.get('bigint', async () => ({ n: 0n }), 60)).toEqual({ n: 10n });
    const hit = (await cache.get('cyclic', async () => ({}), 60)) as Record<string, unknown>;
    expect(hit).not.toBe(cyclic);
    expect(hit.name).toBe('loop');
    expect(hit.self).toBe(hit);
  });

  it('set() on an existing key replaces the value and counts only the new entry toward maxBytes', async () => {
    const cache = new CacheManager({ maxBytes: 100 });

    await cache.set('a', 'x'.repeat(80), 60);
    await cache.set('a', 'y'.repeat(10), 60);
    // 10 + 80 bytes fit in 100 only if the replaced 80-byte value was released.
    await cache.set('b', 'z'.repeat(80), 60);

    expect(cache.size).toBe(2);
    expect(await cache.get('a', async () => 'factory', 60)).toBe('y'.repeat(10));
    expect(await cache.get('b', async () => 'factory', 60)).toBe('z'.repeat(80));
  });

  it('sweeps expired entries every minute without a read, and stops sweeping once empty', async () => {
    jest.useFakeTimers();
    try {
      const cache = new CacheManager();
      await cache.set('short', 1, 30);
      await cache.set('long', 2, 90);
      expect(cache.size).toBe(2);
      expect(jest.getTimerCount()).toBe(1);

      jest.advanceTimersByTime(60_000);
      expect(cache.size).toBe(1);
      expect(cache.has('long')).toBe(true);

      jest.advanceTimersByTime(60_000);
      expect(cache.size).toBe(0);
      // An empty cache holds no timer; the next write starts sweeping again.
      expect(jest.getTimerCount()).toBe(0);

      await cache.set('again', 3, 30);
      expect(jest.getTimerCount()).toBe(1);
      jest.advanceTimersByTime(60_000);
      expect(cache.size).toBe(0);
      expect(jest.getTimerCount()).toBe(0);
    } finally {
      jest.useRealTimers();
    }
  });

  it('set() through a plain cacheHandler writes an absent key with its TTL and does not warn', async () => {
    await withWarnings(async (warnings) => {
      const cache = new CacheManager();
      const store = new Map<string, { value: unknown; ttl: number }>();
      cache.setCacheHandler(async (key, factory, ttl) => {
        const existing = store.get(key);
        if (existing) return existing.value;
        const value = await factory();
        store.set(key, { value, ttl });
        return value;
      });

      await cache.set('fresh', { v: 1 }, 30);

      expect(store.get('fresh')).toEqual({ value: { v: 1 }, ttl: 30 });
      expect(warnings).toEqual([]);
    });
  });

  it('set() during an in-flight get() wins: the late factory result does not overwrite it', async () => {
    const cache = new CacheManager();
    let resolveFactory!: (value: string) => void;
    const pending = cache.get('k', () => new Promise<string>((resolve) => (resolveFactory = resolve)), 60);

    await cache.set('k', 'from-set', 60);
    resolveFactory('from-factory');

    expect(await pending).toBe('from-factory');
    expect(await cache.get('k', async () => 'from-later-factory', 60)).toBe('from-set');
  });

  describe('stop() and start() lifecycle (VEC-151)', () => {
    it('stop() clears the sweep interval immediately, empties entries, and is idempotent', async () => {
      jest.useFakeTimers();
      try {
        const cache = new CacheManager();
        // Stopping before any write is a safe no-op.
        cache.stop();
        expect(jest.getTimerCount()).toBe(0);

        cache.start();
        await cache.set('a', { n: 1 }, 60);
        expect(cache.size).toBe(1);
        expect(jest.getTimerCount()).toBe(1);

        cache.stop();
        expect(cache.size).toBe(0);
        expect(jest.getTimerCount()).toBe(0);

        // Calling stop() a second time is safe.
        cache.stop();
        expect(jest.getTimerCount()).toBe(0);
      } finally {
        jest.useRealTimers();
      }
    });

    it('stop() ignores late set(), get(), and in-flight writes so no sweep interval restarts until start()', async () => {
      jest.useFakeTimers();
      try {
        const cache = new CacheManager();
        let resolveInflight!: (value: string) => void;
        const inflight = cache.get('inflight', () => new Promise<string>((resolve) => (resolveInflight = resolve)), 60);
        await cache.set('existing', 'val', 60);
        expect(jest.getTimerCount()).toBe(1);

        cache.stop();
        expect(jest.getTimerCount()).toBe(0);

        // In-flight factory resolving after stop() must not store or restart the timer.
        resolveInflight('late-inflight');
        expect(await inflight).toBe('late-inflight');
        expect(cache.size).toBe(0);
        expect(jest.getTimerCount()).toBe(0);

        // Late set() and get() after stop() must not store or start a timer, while get() still returns factory().
        await cache.set('late-set', 'v', 60);
        const lateValue = await cache.get('late-get', async () => ({ fresh: true }), 60);
        expect(lateValue).toEqual({ fresh: true });
        expect(cache.size).toBe(0);
        expect(jest.getTimerCount()).toBe(0);

        // Re-enabling with start() restores caching and sweep scheduling cleanly.
        cache.start();
        await cache.set('restarted', 'ok', 60);
        expect(cache.size).toBe(1);
        expect(jest.getTimerCount()).toBe(1);

        cache.stop();
        expect(jest.getTimerCount()).toBe(0);
      } finally {
        jest.useRealTimers();
      }
    });

    it('a pending late get() started while stopped does not coalesce with or pollute a post-start() get()', async () => {
      jest.useFakeTimers();
      try {
        const cache = new CacheManager();
        cache.stop();

        let resolveStale!: (value: { version: string }) => void;
        const stalePending = cache.get(
          'shared-key',
          () => new Promise<{ version: string }>((resolve) => (resolveStale = resolve)),
          60
        );

        // Restart while the stopped-era factory is still pending.
        cache.start();

        // A post-restart get() must run its own factory rather than coalescing onto the stale call.
        const fresh = await cache.get('shared-key', async () => ({ version: 'fresh' }), 60);
        expect(fresh).toEqual({ version: 'fresh' });
        expect(cache.size).toBe(1);
        expect(jest.getTimerCount()).toBe(1);

        // Resolving the stale stopped-era factory returns its value to its caller without overwriting the cache.
        resolveStale({ version: 'stale' });
        expect(await stalePending).toEqual({ version: 'stale' });
        expect(await cache.get('shared-key', async () => ({ version: 'recomputed' }), 60)).toEqual({
          version: 'fresh',
        });

        cache.stop();
        expect(jest.getTimerCount()).toBe(0);
      } finally {
        jest.useRealTimers();
      }
    });

    it('stop() preserves a configured custom cacheHandler and creates no sweep interval', async () => {
      jest.useFakeTimers();
      try {
        const cache = new CacheManager();
        let calls = 0;
        cache.setCacheHandler(async (_key, factory) => {
          calls += 1;
          return factory();
        });

        expect(await cache.get('k', async () => 'v', 60)).toBe('v');
        expect(jest.getTimerCount()).toBe(0);

        cache.stop();
        expect(jest.getTimerCount()).toBe(0);

        cache.start();
        expect(await cache.get('k', async () => 'v2', 60)).toBe('v2');
        expect(calls).toBe(2);
        expect(jest.getTimerCount()).toBe(0);
      } finally {
        jest.useRealTimers();
      }
    });
  });
});
