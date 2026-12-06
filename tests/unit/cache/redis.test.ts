import { describe, expect, it } from 'bun:test';
import type { RedisClient } from 'bun';
import { type CachedResponseEnvelope, UncacheableResult } from '../../../src/cache/envelope';
import { createRedisCache } from '../../../src/cache/redis';
import type { CacheHandler } from '../../../src/types';

interface SetCall {
  key: string;
  value: string;
  flags: Array<string | number>;
}

interface MockRedisClient {
  get: (key: string) => Promise<string | null>;
  set: (key: string, value: string, ...args: Array<string | number>) => Promise<'OK'>;
  getCalls: string[];
  setCalls: SetCall[];
}

function createMockClient(options: { value?: string; throwOnGet?: Error; throwOnSet?: Error } = {}): MockRedisClient {
  const getCalls: string[] = [];
  const setCalls: SetCall[] = [];

  return {
    getCalls,
    setCalls,
    async get(key: string): Promise<string | null> {
      getCalls.push(key);
      if (options.throwOnGet) {
        throw options.throwOnGet;
      }
      return options.value ?? null;
    },
    async set(key: string, value: string, ...args: Array<string | number>): Promise<'OK'> {
      setCalls.push({ key, value, flags: args });
      if (options.throwOnSet) {
        throw options.throwOnSet;
      }
      return 'OK';
    },
  };
}

function asClient(mock: MockRedisClient): RedisClient {
  return mock as unknown as RedisClient;
}

const envelope: CachedResponseEnvelope = {
  v: 1,
  status: 200,
  statusText: 'OK',
  headers: [['content-type', 'application/json']],
  body: '{"ok":true}',
  bodyEncoding: 'utf8',
};

describe('createRedisCache', () => {
  it('returns a CacheHandler-compatible adapter', () => {
    const handler: CacheHandler = createRedisCache({ client: asClient(createMockClient()) });
    expect(typeof handler).toBe('function');
  });

  it('serves a cache hit without invoking the factory', async () => {
    const client = createMockClient({ value: JSON.stringify(envelope) });
    const handler = createRedisCache({ client: asClient(client) });

    const factory = async (): Promise<CachedResponseEnvelope> => {
      throw new Error('factory must not run on hit');
    };

    expect(await handler('route-key', factory, 60)).toEqual(envelope);
    expect(client.getCalls).toEqual(['route-key']);
    expect(client.setCalls).toEqual([]);
  });

  it('stores the envelope with an EX TTL on miss', async () => {
    const client = createMockClient();
    const handler = createRedisCache({ client: asClient(client) });

    const value = await handler('route-key', async () => envelope, 60);

    expect(value).toEqual(envelope);
    expect(client.setCalls).toEqual([{ key: 'route-key', value: JSON.stringify(envelope), flags: ['EX', 60] }]);
  });

  it('uses PX for sub-second TTLs', async () => {
    const client = createMockClient();
    const handler = createRedisCache({ client: asClient(client) });

    await handler('route-key', async () => envelope, 0.5);

    expect(client.setCalls[0]?.flags).toEqual(['PX', 500]);
  });

  it('coalesces concurrent misses into a single factory call', async () => {
    let factoryCalls = 0;
    const pendingGets: Array<(value: string | null) => void> = [];

    const client: MockRedisClient = {
      getCalls: [],
      setCalls: [],
      get: (key: string) => {
        client.getCalls.push(key);
        return new Promise<string | null>((resolve) => {
          pendingGets.push(resolve);
        });
      },
      set: async (key: string, value: string, ...args: Array<string | number>) => {
        client.setCalls.push({ key, value, flags: args });
        return 'OK';
      },
    };

    const handler = createRedisCache({ client: asClient(client) });
    const factory = async (): Promise<CachedResponseEnvelope> => {
      factoryCalls += 1;
      return envelope;
    };

    const calls = Array.from({ length: 5 }, () => handler('same-key', factory, 60));
    for (const resolve of pendingGets) {
      resolve(null);
    }
    const results = await Promise.all(calls);

    expect(factoryCalls).toBe(1);
    expect(client.setCalls).toHaveLength(1);
    expect(results).toEqual([envelope, envelope, envelope, envelope, envelope]);
  });

  it('namespaces keys with keyPrefix', async () => {
    const client = createMockClient();
    const handler = createRedisCache({ client: asClient(client), keyPrefix: 'vector:' });

    await handler('user:1', async () => envelope, 60);

    expect(client.getCalls).toEqual(['vector:user:1']);
    expect(client.setCalls[0]?.key).toBe('vector:user:1');
  });

  it('propagates UncacheableResult without storing and without onError', async () => {
    const client = createMockClient();
    const errors: unknown[] = [];
    const handler = createRedisCache({ client: asClient(client), onError: (error) => errors.push(error) });

    const factory = async (): Promise<CachedResponseEnvelope> => {
      throw new UncacheableResult(envelope);
    };

    await expect(handler('route-key', factory, 60)).rejects.toBeInstanceOf(UncacheableResult);
    expect(client.setCalls).toEqual([]);
    expect(errors).toEqual([]);
  });

  it('fails open on Redis get errors: calls factory and reports onError', async () => {
    const failure = new Error('connection refused');
    const client = createMockClient({ throwOnGet: failure });
    const errors: unknown[] = [];
    const handler = createRedisCache({ client: asClient(client), onError: (error) => errors.push(error) });

    const value = await handler('route-key', async () => envelope, 60);

    expect(value).toEqual(envelope);
    expect(errors).toEqual([failure]);
    expect(client.setCalls).toHaveLength(1);
  });

  it('fails open on Redis set errors: serves the fresh value and reports onError', async () => {
    const failure = new Error('READONLY');
    const client = createMockClient({ throwOnSet: failure });
    const errors: unknown[] = [];
    const handler = createRedisCache({ client: asClient(client), onError: (error) => errors.push(error) });

    const value = await handler('route-key', async () => envelope, 60);

    expect(value).toEqual(envelope);
    expect(errors).toEqual([failure]);
  });

  it('bypasses Redis entirely for non-positive and non-finite TTLs', async () => {
    const client = createMockClient();
    const handler = createRedisCache({ client: asClient(client) });

    for (const badTtl of [0, -1, Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]) {
      const value = await handler('route-key', async () => envelope, badTtl);
      expect(value).toEqual(envelope);
    }

    expect(client.getCalls).toEqual([]);
    expect(client.setCalls).toEqual([]);
  });

  it('clones inflight results so concurrent waiters do not share mutable references', async () => {
    let releaseGet!: (value: string | null) => void;
    const client: MockRedisClient = {
      getCalls: [],
      setCalls: [],
      get: (key: string) => {
        client.getCalls.push(key);
        return new Promise<string | null>((resolve) => {
          releaseGet = resolve;
        });
      },
      set: async (key: string, value: string, ...args: Array<string | number>) => {
        client.setCalls.push({ key, value, flags: args });
        return 'OK';
      },
    };

    const handler = createRedisCache({ client: asClient(client) });
    const factory = async () => ({ items: [1, 2] });

    const p1 = handler('mutable-key', factory, 60);
    const p2 = handler('mutable-key', factory, 60);
    releaseGet(null);

    const first = (await p1) as { items: number[] };
    first.items.push(99);
    const second = (await p2) as { items: number[] };

    expect(second).toEqual({ items: [1, 2] });
  });

  it('exposes set() for direct writes and close() as a safe no-op for caller-owned clients', async () => {
    let closeCalled = false;
    const client = {
      ...createMockClient(),
      close() {
        closeCalled = true;
      },
    };
    const handler = createRedisCache({ client: asClient(client), keyPrefix: 'app:' });

    await handler.set('k1', envelope, 30);
    expect(client.setCalls).toEqual([{ key: 'app:k1', value: JSON.stringify(envelope), flags: ['EX', 30] }]);

    // Invalid TTLs are ignored by set()
    await handler.set('k2', envelope, Number.NaN);
    await handler.set('k3', envelope, Number.POSITIVE_INFINITY);
    await handler.set('k4', envelope, 0);
    expect(client.setCalls).toHaveLength(1);

    // Externally provided client is not closed by handler.close()
    await handler.close();
    expect(closeCalled).toBe(false);
  });

  it('closes a lazily created owned RedisClient via handler.close()', async () => {
    const errors: unknown[] = [];
    const handler = createRedisCache({
      url: 'redis://127.0.0.1:1',
      options: { connectionTimeout: 50, autoReconnect: false, maxRetries: 0 },
      onError: (err) => errors.push(err),
    });

    // Trigger lazy construction of the owned RedisClient (fails open when unreachable)
    const value = await handler('lazy-close-key', async () => envelope, 60);
    expect(value).toEqual(envelope);
    expect(errors.length).toBeGreaterThan(0);

    // Calling close() cleans up the owned client and is safely idempotent
    await handler.close();
    await handler.close();
  });

  it('does not let a stale in-flight factory overwrite a concurrent handler.set() write', async () => {
    const store = new Map<string, string>();
    const client: MockRedisClient = {
      getCalls: [],
      setCalls: [],
      async get(key: string): Promise<string | null> {
        client.getCalls.push(key);
        return store.get(key) ?? null;
      },
      async set(key: string, value: string, ...args: Array<string | number>): Promise<'OK'> {
        client.setCalls.push({ key, value, flags: args });
        store.set(key, value);
        return 'OK';
      },
    };

    const handler = createRedisCache({ client: asClient(client), keyPrefix: 'race:' });

    let notifyFactoryStarted!: () => void;
    const factoryStarted = new Promise<void>((resolve) => {
      notifyFactoryStarted = resolve;
    });
    let resolveSlowFactory!: (value: { version: string }) => void;

    const staleLookup = handler(
      'item',
      () => {
        notifyFactoryStarted();
        return new Promise<{ version: string }>((resolve) => {
          resolveSlowFactory = resolve;
        });
      },
      60
    );

    await factoryStarted;

    // Concurrent direct write while factory is in flight
    await handler.set('item', { version: 'fresh' }, 60);

    // Slow factory finishes afterwards — must NOT overwrite 'fresh' in Redis
    resolveSlowFactory({ version: 'stale' });
    expect(await staleLookup).toEqual({ version: 'stale' });

    // Stored value remains 'fresh' and subsequent lookups serve it
    expect(store.get('race:item')).toBe(JSON.stringify({ version: 'fresh' }));
    expect(client.setCalls).toHaveLength(1);
    expect(await handler('item', async () => ({ version: 'recomputed' }), 60)).toEqual({ version: 'fresh' });
  });
});
