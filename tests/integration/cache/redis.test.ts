import { describe, expect, it } from 'bun:test';
import type { CachedResponseEnvelope } from '../../../src/cache/envelope';
import { createRedisCache } from '../../../src/cache/redis';

const envelope: CachedResponseEnvelope = {
  v: 1,
  status: 200,
  statusText: 'OK',
  headers: [['content-type', 'application/json']],
  body: '{"live":true}',
  bodyEncoding: 'utf8',
};

describe.skipIf(!process.env.REDIS_URL)('createRedisCache (live Redis)', () => {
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
});
