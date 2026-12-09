// The `vector-framework/cache/redis` adapter as an app's `cache`, on a real server (VEC-116). Written
// from docs/configuration.md#redis-cache-adapter, docs/performance.md#distributed-caching-with-bunredis
// and the adapter's public types. Redis is the harness's in-memory `fakeRedis()` (a real `RedisClient`
// talks RESP to it) and, when `REDIS_URL` is set (CI's live-Redis job), a real Redis as well.
import { describe, expect, test } from 'bun:test';
import { RedisClient } from 'bun';
import { createRedisCache, type RedisCacheHandler, type RedisCacheOptions } from '../../../src/cache/redis'; // vector-framework/cache/redis
import { type CachedResponseEnvelope, createResponse, route } from '../../../src/index';
import { fakeRedis, startApp } from '../../harness';
import { waitFor } from '../../helpers/wait';

interface Backend extends AsyncDisposable {
  /** `redis://` URL of this Redis. */
  readonly url: string;
  /** The raw string stored at `key`, or `null`. */
  read(key: string): Promise<string | null>;
  /** Every stored key that starts with `prefix`. */
  keys(prefix: string): Promise<string[]>;
  /** Remaining TTL of `key` in ms. Only a real Redis keeps expiries (the fake ignores `EX`/`PX`). */
  pttl?(key: string): Promise<number>;
  /** TCP connections accepted so far. Only the fake counts them. */
  connections?(): number;
  /** Clients connected to the server right now (`INFO clients`). Only a real Redis reports it. */
  connectedClients?(): Promise<number>;
}

const LIVE_URL = process.env.REDIS_URL;

const backends: { name: string; start(): Backend }[] = [
  {
    name: 'fake Redis',
    start() {
      const redis = fakeRedis();
      return {
        url: `redis://${redis.address}`,
        read: async (key) => redis.store.get(key) ?? null,
        keys: async (prefix) => [...redis.store.keys()].filter((key) => key.startsWith(prefix)),
        connections: () => redis.connections,
        [Symbol.asyncDispose]: () => redis.stop(),
      };
    },
  },
  ...(LIVE_URL
    ? [
        {
          name: 'live Redis',
          start(): Backend {
            const client = new RedisClient(LIVE_URL);
            return {
              url: LIVE_URL,
              read: (key) => client.get(key),
              keys: (prefix) => client.keys(`${prefix}*`),
              pttl: (key) => client.pttl(key),
              async connectedClients() {
                const info: string = await client.send('INFO', ['clients']);
                return Number(/connected_clients:(\d+)/.exec(info)?.[1]);
              },
              [Symbol.asyncDispose]: async () => client.close(),
            };
          },
        },
      ]
    : []),
];

/** Connections the Redis has accepted so far, where the backend counts them (the fake does). */
function expectConnections(redis: Backend, count: number): void {
  if (redis.connections) {
    expect(redis.connections()).toBe(count);
  }
}

/** A fresh namespace per test, so tests sharing a live Redis never see each other's entries. */
const freshPrefix = () => `vec116:${crypto.randomUUID()}:`;

/**
 * A real server whose `GET /items/:id` is cached for `ttl` seconds through `cache`. The body carries
 * the handler run that produced it, so a response replayed from Redis is recognisable.
 */
async function cachedApp(cache: RedisCacheHandler, ttl = 60) {
  const runs = { count: 0 };
  const app = await startApp({
    routes: [
      route({ method: 'GET', path: '/items/:id', expose: true, cache: ttl }, (ctx) => {
        runs.count += 1;
        return createResponse(200, { id: ctx.params.id, run: runs.count });
      }),
    ],
    config: { cache },
  });
  const get = async (path: string) => {
    const response = await app.fetch(path);
    expect(response.status).toBe(200);
    return response.json();
  };
  return Object.assign(app, { runs, get });
}

/** `createRedisCache(options)` that collects what it reports to `onError`, closed by `await using`. */
function adapter(options: RedisCacheOptions) {
  const errors: unknown[] = [];
  const cache = createRedisCache({ ...options, onError: (error) => errors.push(error) });
  return Object.assign(cache, { errors, [Symbol.asyncDispose]: () => cache.close() });
}

describe.each(backends)('createRedisCache() as the app cache, $name', (backend) => {
  // @behaviour REDIS-002 REDIS-010
  test('with `url`, it connects on the first lookup, and a hit is replayed from Redis without running the handler', async () => {
    await using redis = backend.start();
    await using cache = adapter({ url: redis.url, keyPrefix: freshPrefix() });
    await using app = await cachedApp(cache);
    expectConnections(redis, 0); // creating the adapter and starting the app connect nothing

    expect(await app.get('/items/1')).toEqual({ id: '1', run: 1 });
    expectConnections(redis, 1);
    expect(await app.get('/items/1')).toEqual({ id: '1', run: 1 });
    expect(await app.get('/items/2')).toEqual({ id: '2', run: 2 });
    expect(app.runs.count).toBe(2);
    expectConnections(redis, 1); // one client, created once
    expect(cache.errors).toEqual([]);
  });

  // A whole number of seconds and a fraction of one (an `EX` and a `PX` expiry).
  // @behaviour REDIS-004 REDIS-005
  test.each([
    5, 1.5,
  ])('stores the response envelope as JSON under `keyPrefix`, expiring after the route ttl (%p s)', async (ttl) => {
    await using redis = backend.start();
    const keyPrefix = freshPrefix();
    await using cache = adapter({ url: redis.url, keyPrefix });
    await using app = await cachedApp(cache, ttl);

    await app.get('/items/1');

    const keys = await redis.keys(keyPrefix);
    expect(keys).toHaveLength(1);
    const key = keys[0] as string;
    // The rest of the key is Vector's route cache key: `JSON.stringify` of its parts.
    expect(Array.isArray(JSON.parse(key.slice(keyPrefix.length)))).toBe(true);
    const envelope = JSON.parse((await redis.read(key)) as string) as CachedResponseEnvelope;
    expect(envelope).toMatchObject({ v: 1, status: 200, bodyEncoding: 'utf8' });
    expect(JSON.parse(envelope.body)).toEqual({ id: '1', run: 1 });
    expect(new Headers(envelope.headers).get('content-type')).toContain('application/json');
    if (redis.pttl) {
      const ttlMs = await redis.pttl(key);
      expect(ttlMs).toBeGreaterThan(0);
      expect(ttlMs).toBeLessThanOrEqual(ttl * 1000);
    }
  });

  // @behaviour REDIS-001 REDIS-012
  test('a supplied `client` carries every command, and `close()` leaves it open', async () => {
    await using redis = backend.start();
    const client = new RedisClient(redis.url);
    try {
      const keyPrefix = freshPrefix();
      const cache = adapter({ client, keyPrefix });
      await using app = await cachedApp(cache);

      await app.get('/items/1');
      await app.get('/items/1');
      expect(app.runs.count).toBe(1);
      expectConnections(redis, 1); // the supplied client's connection; the adapter made none

      await cache.close();
      expect(client.connected).toBe(true);
      const [key] = await redis.keys(keyPrefix);
      expect(await client.get(key as string)).not.toBeNull();
      expect(cache.errors).toEqual([]);
    } finally {
      client.close();
    }
  });

  // @behaviour REDIS-003 REDIS-012
  test('with neither `client` nor `url`, it uses Bun.redis from the first lookup on, and `close()` leaves it open', async () => {
    await using redis = backend.start();
    const bun = Bun as unknown as { redis: RedisClient };
    const original = bun.redis;
    const shared = new RedisClient(redis.url);
    try {
      const keyPrefix = freshPrefix();
      const cache = adapter({ keyPrefix });
      // Swapped in after createRedisCache(): an adapter that took Bun.redis at creation would cache elsewhere.
      bun.redis = shared;
      await using app = await cachedApp(cache);

      await app.get('/items/1');
      await app.get('/items/1');
      expect(app.runs.count).toBe(1);
      expect(await redis.keys(keyPrefix)).toHaveLength(1);
      expectConnections(redis, 1); // Bun.redis's connection

      await cache.close();
      expect(shared.connected).toBe(true);
      expect(cache.errors).toEqual([]);
    } finally {
      bun.redis = original;
      shared.close();
    }
  });

  // @behaviour REDIS-011 REDIS-010
  test('`set(key, value, ttl)` writes under the prefix with that ttl, and the route serves what it wrote', async () => {
    await using redis = backend.start();
    const keyPrefix = freshPrefix();
    await using cache = adapter({ url: redis.url, keyPrefix });
    await using app = await cachedApp(cache);
    await app.get('/items/1');
    const [stored] = await redis.keys(keyPrefix);
    const key = (stored as string).slice(keyPrefix.length);
    const envelope = JSON.parse((await redis.read(`${keyPrefix}${key}`)) as string) as CachedResponseEnvelope;

    await cache.set(key, { ...envelope, body: JSON.stringify({ id: '1', run: 'written by set()' }) }, 30);

    expect(await app.get('/items/1')).toEqual({ id: '1', run: 'written by set()' });
    expect(app.runs.count).toBe(1);
    if (redis.pttl) {
      const ttlMs = await redis.pttl(`${keyPrefix}${key}`);
      expect(ttlMs).toBeGreaterThan(0);
      expect(ttlMs).toBeLessThanOrEqual(30_000);
    }
  });

  // UncacheableResult covers non-2xx, Set-Cookie and no-store/private responses (docs/configuration.md).
  const uncacheable: { name: string; respond: () => Response }[] = [
    { name: '404', respond: () => createResponse(404, { error: 'missing' }) },
    { name: '503', respond: () => createResponse(503, { error: 'busy' }) },
    { name: 'Set-Cookie', respond: () => createResponse(200, { ok: true }, { headers: { 'set-cookie': 'sid=1' } }) },
    {
      name: 'cache-control: no-store',
      respond: () => createResponse(200, { ok: true }, { headers: { 'cache-control': 'no-store' } }),
    },
    {
      name: 'cache-control: private',
      respond: () => createResponse(200, { ok: true }, { headers: { 'cache-control': 'private, max-age=60' } }),
    },
  ];
  for (const { name, respond } of uncacheable) {
    // @behaviour REDIS-009
    test(`a ${name} response is served but nothing is written to Redis`, async () => {
      await using redis = backend.start();
      const keyPrefix = freshPrefix();
      await using cache = adapter({ url: redis.url, keyPrefix });
      let runs = 0;
      await using app = await startApp({
        routes: [
          route({ method: 'GET', path: '/thing', expose: true, cache: 60 }, () => {
            runs += 1;
            return respond();
          }),
        ],
        config: { cache },
      });

      const first = await app.fetch('/thing');
      const second = await app.fetch('/thing');

      expect(second.status).toBe(first.status);
      expect(first.status).toBe(respond().status);
      expect(runs).toBe(2);
      expect(await redis.keys(keyPrefix)).toEqual([]);
      expect(cache.errors).toEqual([]);
    });
  }

  // @behaviour REDIS-008
  test('a handler that throws is answered 500 every time, stores nothing and never reaches `onError`', async () => {
    await using redis = backend.start();
    const keyPrefix = freshPrefix();
    await using cache = adapter({ url: redis.url, keyPrefix });
    let runs = 0;
    await using app = await startApp({
      routes: [
        route({ method: 'GET', path: '/broken', expose: true, cache: 60 }, () => {
          runs += 1;
          throw new Error('handler failed');
        }),
      ],
      config: { cache },
    });

    expect((await app.fetch('/broken')).status).toBe(500);
    expect((await app.fetch('/broken')).status).toBe(500);
    expect(runs).toBe(2);
    expect(await redis.keys(keyPrefix)).toEqual([]);
    expect(cache.errors).toEqual([]);
  });

  // @behaviour REDIS-008
  test('called directly, a factory error rejects the lookup with that error and never reaches `onError`', async () => {
    await using redis = backend.start();
    await using cache = adapter({ url: redis.url, keyPrefix: freshPrefix() });
    const failure = new Error('factory failed');

    await expect(cache('item', () => Promise.reject(failure), 60)).rejects.toBe(failure);
    expect(cache.errors).toEqual([]);
  });

  // @behaviour REDIS-006
  test('concurrent misses for one key run the factory once, and every caller gets its result', async () => {
    await using redis = backend.start();
    await using cache = adapter({ url: redis.url, keyPrefix: freshPrefix() });
    const envelope: CachedResponseEnvelope = {
      v: 1,
      status: 200,
      statusText: 'OK',
      headers: [['content-type', 'application/json']],
      body: '{"shared":true}',
      bodyEncoding: 'utf8',
    };
    let factoryCalls = 0;
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const factory = async () => {
      factoryCalls += 1;
      await gate;
      return envelope;
    };

    const lookups = Array.from({ length: 10 }, () => cache('item', factory, 60));
    await waitFor(() => factoryCalls > 0);
    // Every lookup above was sent before this one, so once it answers they have all heard back from
    // Redis: a lookup that missed the coalescing would have called the factory by now.
    await cache('another item', async () => envelope, 60);
    release();

    expect(await Promise.all(lookups)).toEqual(Array.from({ length: 10 }, () => envelope));
    expect(factoryCalls).toBe(1);
    expect(cache.errors).toEqual([]);
  });
});

describe.skipIf(!LIVE_URL)('createRedisCache() and the clients it creates (live Redis)', () => {
  const live = backends.find((backend) => backend.name === 'live Redis');

  // @behaviour REDIS-012
  test('`close()` closes the client the adapter created from `url`', async () => {
    await using redis = (live as (typeof backends)[number]).start();
    const cache = adapter({ url: redis.url, keyPrefix: freshPrefix() });
    await using app = await cachedApp(cache);
    await app.get('/items/1'); // the adapter's client is connected now
    const connected = await (redis.connectedClients as () => Promise<number>)();

    await cache.close();

    await waitFor(async () => (await (redis.connectedClients as () => Promise<number>)()) === connected - 1);
  });
});
