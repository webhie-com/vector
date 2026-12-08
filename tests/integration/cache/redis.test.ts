import { describe, expect, it } from 'bun:test';
import type { CachedResponseEnvelope } from '../../../src/cache/envelope';
import { createRedisCache } from '../../../src/cache/redis';
import { tcpProxy } from '../../harness';
import { waitFor } from '../../helpers/wait';

const envelope: CachedResponseEnvelope = {
  v: 1,
  status: 200,
  statusText: 'OK',
  headers: [['content-type', 'application/json']],
  body: '{"live":true}',
  bodyEncoding: 'utf8',
};

describe.skipIf(!process.env.REDIS_URL)('createRedisCache (live Redis)', () => {
  // @behaviour REDIS-010
  it('round-trips an envelope with TTL against a real server', async () => {
    const key = `vector-test:${crypto.randomUUID()}`;
    const handler = createRedisCache({ url: process.env.REDIS_URL, keyPrefix: 'vec72:' });

    let factoryCalls = 0;
    const factory = async (): Promise<CachedResponseEnvelope> => {
      factoryCalls += 1;
      return envelope;
    };

    const fresh = await handler(key, factory, 60);
    expect(fresh).toEqual(envelope);
    expect(factoryCalls).toBe(1);

    const hit = await handler(key, factory, 60);
    expect(hit).toEqual(envelope);
    expect(factoryCalls).toBe(1);
  });

  // Redis is reached through a proxy the test takes down and brings back: to the client this is
  // Redis stopping (every connection drops, new ones fail) and starting again.
  // @behaviour REDIS-016
  it('resumes caching after Redis stops and starts again, without a restart', async () => {
    const redisUrl = new URL(process.env.REDIS_URL ?? '');
    await using link = await tcpProxy(`${redisUrl.hostname}:${redisUrl.port || '6379'}`);
    const viaProxy = new URL(redisUrl);
    viaProxy.host = link.address;

    const errors: unknown[] = [];
    const handler = createRedisCache({
      url: viaProxy.href,
      // Bun's client never reconnects by itself, as after it has used up its reconnect attempts.
      options: { autoReconnect: false },
      keyPrefix: `vec92:${crypto.randomUUID()}:`,
      retryAfterMs: 20,
      onError: (error) => errors.push(error),
    });
    let factoryCalls = 0;
    const lookup = () =>
      handler(
        'item',
        async () => {
          factoryCalls += 1;
          return envelope;
        },
        60
      );

    try {
      await lookup();
      await lookup();
      expect(factoryCalls).toBe(1);

      link.down();
      const started = performance.now();
      expect(await lookup()).toEqual(envelope);
      expect(performance.now() - started).toBeLessThan(2_000);
      expect(factoryCalls).toBe(2);
      expect(errors.length).toBeGreaterThan(0);

      link.up();
      await waitFor(
        async () => {
          const calls = factoryCalls;
          await lookup();
          return factoryCalls === calls; // served from Redis again
        },
        { timeoutMs: 3_000 }
      );
    } finally {
      await handler.close();
    }
  });
});
