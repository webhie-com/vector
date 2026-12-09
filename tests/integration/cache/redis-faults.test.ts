// Redis down, slow and recovering, through a real server (VEC-92, VEC-116). docs/performance.md
// promises that the Redis adapter fails open, so Redis availability never blocks the request path,
// and docs/configuration.md that caching resumes once Redis is back, without a restart. Redis is
// played by the harness's network doubles talking to a real `RedisClient` and, when `REDIS_URL` is
// set (CI's live-Redis job), by a real Redis behind a proxy the test takes down. Nothing in Vector
// is mocked.
import { describe, expect, test } from 'bun:test';
import { RedisClient } from 'bun';
import { createRedisCache, type RedisCacheOptions } from '../../../src/cache/redis'; // vector-framework/cache/redis
import { type CachedResponseEnvelope, createResponse, route } from '../../../src/index';
import { acceptNeverReply, closeMidResponse, fakeRedis, refuseConnections, startApp, tcpProxy } from '../../harness';
import { expectElapsedBelow } from '../../helpers/timing';
import { waitFor } from '../../helpers/wait';

/**
 * Generous next to the default 250 ms command timeout. Before VEC-92 these requests waited for
 * Bun's client to give up: about 31 s for a stopped Redis.
 */
const CEILING_MS = 2_000;

/**
 * A cached route whose handler counts its runs (and calls `onRun`, if given, before it answers), on
 * a real server caching through `createRedisCache(options)`.
 */
async function startCachedApp(options: Omit<RedisCacheOptions, 'onError'>, onRun?: () => void) {
  const errors: unknown[] = [];
  const cache = createRedisCache({
    keyPrefix: `vec116:${crypto.randomUUID()}:`,
    ...options,
    onError: (error) => errors.push(error),
  });
  const counter = { runs: 0 };
  const app = await startApp({
    routes: [
      route({ method: 'GET', path: '/items/:id', expose: true, cache: 60 }, (ctx) => {
        counter.runs += 1;
        onRun?.();
        return createResponse(200, { id: ctx.params.id });
      }),
    ],
    config: { cache },
  });
  /** GET `/items/<id>`: must answer `200` with its own id within the ceiling. */
  const get = async (id: string) => {
    const started = performance.now();
    const response = await app.fetch(`/items/${id}`, { signal: AbortSignal.timeout(CEILING_MS) });
    expectElapsedBelow(performance.now() - started, CEILING_MS);
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ id });
  };
  return {
    errors,
    counter,
    get,
    async [Symbol.asyncDispose]() {
      await app.stop();
      await cache.close();
    },
  };
}

describe('a Redis that is down or hung never blocks the request path', () => {
  const outages = [
    { name: 'refuses connections (down)', start: refuseConnections },
    { name: 'accepts and never answers (hung)', start: acceptNeverReply },
    { name: 'cuts its reply short and closes', start: () => closeMidResponse('$100\r\nonly part') },
  ];

  // @behaviour REDIS-013 REDIS-007 REDIS-015
  test.each(outages)('Redis that $name: the handler serves every request; onError hears of it', async ({ start }) => {
    await using redis = start();
    // A long retry window keeps the circuit open for the whole test, however slow the machine.
    await using app = await startCachedApp({ url: `redis://${redis.address}`, retryAfterMs: 60_000 });

    for (const id of ['1', '1', '2']) {
      await app.get(id);
    }
    expect(app.counter.runs).toBe(3);
    // One failure opens the circuit; the lookups after it skip Redis instead of failing again.
    expect(app.errors).toHaveLength(1);
    expect(app.errors[0]).toBeInstanceOf(Error);
  });

  // @behaviour REDIS-013 REDIS-007
  test('a hung Redis costs a request no more than the command timeout, and is reported as a timeout', async () => {
    await using redis = acceptNeverReply();
    await using app = await startCachedApp({
      url: `redis://${redis.address}`,
      commandTimeoutMs: 50,
      retryAfterMs: 60_000,
    });

    await app.get('1');

    expect(app.counter.runs).toBe(1);
    expect(app.errors).toHaveLength(1);
    expect(String(app.errors[0])).toMatch(/timed? ?out/i);
    expect(redis.connections).toBe(1); // it did reach Redis: the timeout, not a refused connection
  });

  // The lookup missed, so the handler runs; Redis stops before the adapter writes the result.
  // @behaviour REDIS-013 REDIS-007
  test('Redis stopping between the lookup and the write: the response is served, and the failed write reaches onError', async () => {
    await using redis = fakeRedis();
    await using link = await tcpProxy(redis.address);
    await using app = await startCachedApp({ url: `redis://${link.address}`, retryAfterMs: 60_000 }, () => link.down());

    await app.get('1');

    expect(app.counter.runs).toBe(1);
    expect(redis.store.size).toBe(0);
    expect(app.errors).toHaveLength(1);
  });

  // @behaviour REDIS-011 REDIS-007
  test('`set()` against a Redis that is down resolves, and the failed write reaches onError', async () => {
    await using redis = refuseConnections();
    const errors: unknown[] = [];
    const cache = createRedisCache({
      url: `redis://${redis.address}`,
      commandTimeoutMs: 50,
      onError: (error) => errors.push(error),
    });
    const envelope: CachedResponseEnvelope = {
      v: 1,
      status: 200,
      statusText: 'OK',
      headers: [],
      body: '',
      bodyEncoding: 'utf8',
    };
    try {
      await expect(cache.set('item', envelope, 60)).resolves.toBeUndefined();
      expect(errors).toHaveLength(1);
    } finally {
      await cache.close();
    }
  });

  // @behaviour REDIS-010
  test('control: a healthy Redis serves repeated requests from the cache', async () => {
    await using redis = fakeRedis();
    await using app = await startCachedApp({ url: `redis://${redis.address}` });

    await app.get('1');
    await app.get('1');
    await app.get('2');

    expect(app.counter.runs).toBe(2);
    expect(redis.store.size).toBe(2);
    expect(app.errors).toEqual([]);
  });
});

/** A Redis to put a proxy in front of: the fake always, a live one when `REDIS_URL` is set. */
const backends: { name: string; start(): { address: string; url(address: string): string } & AsyncDisposable }[] = [
  {
    name: 'fake Redis',
    start() {
      const redis = fakeRedis();
      return {
        address: redis.address,
        url: (address) => `redis://${address}`,
        [Symbol.asyncDispose]: () => redis.stop(),
      };
    },
  },
  ...(process.env.REDIS_URL
    ? [
        {
          name: 'live Redis',
          start() {
            const live = new URL(process.env.REDIS_URL as string);
            return {
              address: `${live.hostname}:${live.port || '6379'}`,
              url(address: string) {
                const viaProxy = new URL(live);
                viaProxy.host = address; // keeps the credentials and database of REDIS_URL
                return viaProxy.href;
              },
              [Symbol.asyncDispose]: async () => {},
            };
          },
        },
      ]
    : []),
];

describe.each(backends)('caching resumes after an outage without a restart, $name', (backend) => {
  const outages = [
    { outage: 'Redis stops after entries were cached', cachedBefore: true },
    { outage: 'Redis is down from the first request', cachedBefore: false },
  ];
  // The adapter replaces a client it created before probing Redis again; a supplied client is never
  // replaced or closed, and reconnects by itself (Bun's `autoReconnect`, on by default).
  const clients = [
    { client: 'a client the adapter creates from `url`', supplied: false },
    { client: 'a supplied `client`', supplied: true },
  ];
  const cases = outages.flatMap((outage) => clients.map((client) => ({ ...outage, ...client })));

  // @behaviour REDIS-016 REDIS-017 REDIS-013 REDIS-007 REDIS-010 REDIS-015
  test.each(cases)('$outage, $client: served throughout, cached again once Redis is back', async ({
    cachedBefore,
    supplied,
  }) => {
    await using redis = backend.start();
    // Redis is reached through a proxy: `down()` is Redis stopping (every connection drops and new
    // ones fail), `up()` is Redis starting again.
    await using link = await tcpProxy(redis.address);
    const url = redis.url(link.address);
    const client = supplied ? new RedisClient(url) : undefined;
    try {
      await using app = await startCachedApp(
        client
          ? { client, retryAfterMs: 20 }
          : // Bun's client never reconnects by itself, as after it has used up its reconnect attempts.
            { url, options: { autoReconnect: false }, retryAfterMs: 20 }
      );

      if (cachedBefore) {
        await app.get('1');
        await app.get('1');
        expect(app.counter.runs).toBe(1); // cached in Redis
      }

      link.down();
      const runs = app.counter.runs;
      await app.get('1');
      await app.get('1');
      expect(app.counter.runs).toBe(runs + 2); // both served by the handler
      expect(app.errors.length).toBeGreaterThan(0);

      link.up();
      const connectionsBefore = link.connections;
      await waitFor(
        async () => {
          const before = app.counter.runs;
          await app.get('1');
          return app.counter.runs === before; // a hit: read from Redis again
        },
        { timeoutMs: 5_000 }
      );
      expect(link.connections).toBeGreaterThan(connectionsBefore); // through a new connection

      // The successful probe closed the circuit: a burst of concurrent requests is all hits, read
      // over the connection already open, with no new error.
      const [runsBeforeBurst, connectionsBeforeBurst, errorsBeforeBurst] = [
        app.counter.runs,
        link.connections,
        app.errors.length,
      ];
      await Promise.all(Array.from({ length: 10 }, () => app.get('1')));
      expect(app.counter.runs).toBe(runsBeforeBurst);
      expect(link.connections).toBe(connectionsBeforeBurst);
      expect(app.errors).toHaveLength(errorsBeforeBurst);

      const afterRecovery = app.counter.runs;
      await app.get('2');
      await app.get('2');
      expect(app.counter.runs).toBe(afterRecovery + 1); // and writes resumed
      if (client) {
        expect(client.connected).toBe(true); // the adapter neither closed nor replaced it
      }
    } finally {
      client?.close();
    }
  });
});
