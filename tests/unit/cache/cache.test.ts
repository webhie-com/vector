import { afterEach, beforeEach, describe, expect, it, setSystemTime } from 'bun:test';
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

  describe('Cache Key Generation', () => {
    it('should generate consistent keys for same request', () => {
      const request = new Request('http://localhost/api/test?page=1', {
        method: 'GET',
      });

      const key1 = cacheManager.generateKey(request);
      const key2 = cacheManager.generateKey(request);

      expect(key1).toBe(key2);
    });

    it('should include method in cache key', () => {
      const getRequest = new Request('http://localhost/api/test', {
        method: 'GET',
      });
      const postRequest = new Request('http://localhost/api/test', {
        method: 'POST',
      });

      const getKey = cacheManager.generateKey(getRequest);
      const postKey = cacheManager.generateKey(postRequest);

      expect(getKey).not.toBe(postKey);
      expect(getKey).toContain('GET');
      expect(postKey).toContain('POST');
    });

    it('should include query params in cache key', () => {
      const request1 = new Request('http://localhost/api/test?page=1');
      const request2 = new Request('http://localhost/api/test?page=2');

      const key1 = cacheManager.generateKey(request1);
      const key2 = cacheManager.generateKey(request2);

      expect(key1).not.toBe(key2);
    });

    it('should include auth user ID when provided', () => {
      const request = new Request('http://localhost/api/test');

      const keyAnonymous = cacheManager.generateKey(request);
      const keyWithUser = cacheManager.generateKey(request, {
        authUser: { id: 'user-123' },
      });

      expect(keyAnonymous).toContain('anonymous');
      expect(keyWithUser).toContain('user-123');
      expect(keyAnonymous).not.toBe(keyWithUser);
    });

    it('should derive identity from sub claim when id is absent', () => {
      const request = new Request('http://localhost/api/test');

      const key = cacheManager.generateKey(request, {
        authUser: { sub: 'subject-42' },
      });

      expect(key).toContain('subject-42');
      expect(key).not.toContain('anonymous');
    });

    it('should derive identity from userId claim when id and sub are absent', () => {
      const request = new Request('http://localhost/api/test');

      const key = cacheManager.generateKey(request, {
        authUser: { userId: 7 },
      });

      expect(key).toContain('7');
      expect(key).not.toContain('anonymous');
    });

    it('should prefer id over sub and userId', () => {
      const request = new Request('http://localhost/api/test');

      const key = cacheManager.generateKey(request, {
        authUser: { id: 'primary', sub: 'secondary', userId: 3 },
      });

      expect(key).toContain('primary');
      expect(key).not.toContain('secondary');
    });

    it('should fall back to anonymous when no identity claim is present', () => {
      const request = new Request('http://localhost/api/test');

      const key = cacheManager.generateKey(request, { authUser: { email: 'a@b.c' } });

      expect(key).toContain('anonymous');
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

  describe('Falsy User ID Cache Key Collision (Bug A2)', () => {
    it('should NOT collide when authUser.id is numeric zero', () => {
      const request = new Request('http://localhost/api/test');

      const keyAnonymous = cacheManager.generateKey(request);
      const keyWithZeroId = cacheManager.generateKey(request, {
        authUser: { id: 0 },
      });

      expect(keyAnonymous).toContain('anonymous');
      expect(keyWithZeroId).not.toContain('anonymous');
      expect(keyWithZeroId).toContain('0');
      expect(keyAnonymous).not.toBe(keyWithZeroId);
    });

    it('should NOT collide when authUser.id is empty string', () => {
      const request = new Request('http://localhost/api/test');

      const keyAnonymous = cacheManager.generateKey(request);
      const keyWithEmptyId = cacheManager.generateKey(request, {
        authUser: { id: '' },
      });

      // Empty string is a valid (if unusual) user ID — must not map to 'anonymous'
      expect(keyAnonymous).not.toBe(keyWithEmptyId);
    });

    it('should still use anonymous when authUser is not provided', () => {
      const request = new Request('http://localhost/api/test');
      const key = cacheManager.generateKey(request);
      expect(key).toContain('anonymous');
    });

    it('should still use anonymous when authUser.id is null', () => {
      const request = new Request('http://localhost/api/test');
      const key = cacheManager.generateKey(request, { authUser: { id: null } });
      expect(key).toContain('anonymous');
    });

    it('should still use anonymous when authUser.id is undefined', () => {
      const request = new Request('http://localhost/api/test');
      const key = cacheManager.generateKey(request, { authUser: { id: undefined } });
      expect(key).toContain('anonymous');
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
      // Set an item to start the interval
      await cacheManager.set('interval-key', 'interval-value', 60);

      // Access the private cleanupInterval via type cast to verify it started
      const managerAsAny = cacheManager as any;
      expect(managerAsAny.cleanupInterval).not.toBeNull();

      cacheManager.clear();

      // After clear(), the interval should be stopped and nulled out
      expect(managerAsAny.cleanupInterval).toBeNull();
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
