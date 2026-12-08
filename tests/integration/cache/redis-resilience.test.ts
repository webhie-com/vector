// Redis outages through a real server (VEC-92). docs/performance.md promises that the Redis adapter
// fails open so that Redis availability never blocks the request path, and docs/configuration.md that
// caching resumes once Redis is back. Redis is played by the harness's network doubles and a real
// `RedisClient`; nothing in Vector is mocked.
import { describe, expect, test } from 'bun:test';
import { createRedisCache, type RedisCacheOptions } from '../../../src/cache/redis'; // vector-framework/cache/redis
import { createResponse, route } from '../../../src/index';
import { acceptNeverReply, closeMidResponse, fakeRedis, refuseConnections, startApp, tcpProxy } from '../../harness';
import { waitFor } from '../../helpers/wait';

/**
 * Generous next to the default 250 ms command timeout. Before VEC-92 these requests waited for
 * Bun's client to give up: about 31 s for a stopped Redis.
 */
const CEILING_MS = 2_000;

/** A cached route whose handler counts its runs, on a real server using `options` for Redis. */
async function startCachedApp(options: RedisCacheOptions) {
  const errors: unknown[] = [];
  const cache = createRedisCache({ ...options, onError: (error) => errors.push(error) });
  const counter = { runs: 0 };
  const app = await startApp({
    routes: [
      // An explicit key per id: the default key of a natively routed route is a known bug (VEC-88).
      route(
        { method: 'GET', path: '/items/:id', expose: true, cache: { ttl: 60, key: (ctx) => `item:${ctx.params.id}` } },
        (ctx) => {
          counter.runs += 1;
          return createResponse(200, { id: ctx.params.id });
        }
      ),
    ],
    config: { cache },
  });
  return {
    errors,
    counter,
    get: (path: string) => app.fetch(path, { signal: AbortSignal.timeout(CEILING_MS) }),
    async [Symbol.asyncDispose]() {
      await app.stop();
      await cache.close();
    },
  };
}

describe('REDIS-013: an unreachable Redis never blocks the request path', () => {
  const unreachable = [
    { name: 'accepts and never answers', start: acceptNeverReply },
    { name: 'refuses connections', start: refuseConnections },
    { name: 'closes mid-reply', start: () => closeMidResponse('$100\r\nonly part') },
  ];

  // @behaviour REDIS-013 REDIS-007
  test.each(unreachable)('Redis that $name: every request is served by the handler within the ceiling', async ({
    start,
  }) => {
    await using redis = start();
    await using app = await startCachedApp({ url: `redis://${redis.address}` });

    for (const id of ['1', '1', '2']) {
      const response = await app.get(`/items/${id}`);
      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({ id });
    }
    expect(app.counter.runs).toBe(3);
    expect(app.errors.length).toBeGreaterThan(0);
  });
});

describe('REDIS-016: caching resumes after an outage without a restart', () => {
  // @behaviour REDIS-016 REDIS-010
  test('an adapter-created client that lost its connection is replaced, and cached entries are served again', async () => {
    await using redis = fakeRedis();
    await using link = await tcpProxy(redis.address);
    await using app = await startCachedApp({
      url: `redis://${link.address}`,
      // Bun's client never reconnects by itself, as after it has used up its reconnect attempts.
      options: { autoReconnect: false },
      retryAfterMs: 20,
    });

    await app.get('/items/1');
    await app.get('/items/1');
    expect(app.counter.runs).toBe(1); // cached in Redis
    expect(redis.store.size).toBe(1);

    link.down();
    const duringOutage = await app.get('/items/1');
    expect(duringOutage.status).toBe(200);
    expect(app.counter.runs).toBe(2);
    expect(app.errors).toContainEqual(expect.objectContaining({ code: 'ERR_REDIS_CONNECTION_CLOSED' }));

    link.up();
    const connectionsBefore = link.connections;
    await waitFor(
      async () => {
        const runs = app.counter.runs;
        await app.get('/items/1');
        return app.counter.runs === runs; // a hit: the entry cached before the outage
      },
      { timeoutMs: 3_000 }
    );
    expect(link.connections).toBeGreaterThan(connectionsBefore); // through a new connection

    const runs = app.counter.runs;
    await app.get('/items/2');
    await app.get('/items/2');
    expect(app.counter.runs).toBe(runs + 1); // writes resumed too
  });
});
