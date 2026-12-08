import { afterEach, beforeEach, describe, expect, it, jest, spyOn } from 'bun:test';
import { RedisClient } from 'bun';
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
    // The failed read opened the circuit, so the write is skipped rather than sent to a failing Redis.
    expect(client.setCalls).toHaveLength(0);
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

  it('still serves concurrent waiters a factory value that cannot be cloned (functions), by reference', async () => {
    let releaseGet!: (value: string | null) => void;
    const client: MockRedisClient = {
      ...createMockClient(),
      get: () =>
        new Promise<string | null>((resolve) => {
          releaseGet = resolve;
        }),
    };
    const handler = createRedisCache({ client: asClient(client) });
    const value = { compute: () => 42 };

    const p1 = handler('fn-key', async () => value, 60);
    const p2 = handler('fn-key', async () => ({ compute: () => 0 }), 60);
    releaseGet(null);

    expect(await p1).toBe(value);
    expect(await p2).toBe(value);
  });

  it('handler.set() fails open: a Redis write error resolves and goes to onError', async () => {
    const failure = new Error('READONLY');
    const errors: unknown[] = [];
    const client = createMockClient({ throwOnSet: failure });
    const handler = createRedisCache({ client: asClient(client), onError: (error) => errors.push(error) });

    await expect(handler.set('k', envelope, 30)).resolves.toBeUndefined();

    expect(client.setCalls).toHaveLength(1);
    expect(errors).toEqual([failure]);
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

  // @behaviour PKG-BUNDLE-004
  it('makes no Redis connection or command until the handler is first used', async () => {
    let connections = 0;
    const listener = Bun.listen({
      hostname: '127.0.0.1',
      port: 0,
      socket: {
        open(socket) {
          connections++;
          socket.end();
        },
        data() {},
      },
    });
    try {
      const supplied = createMockClient();
      createRedisCache({ client: asClient(supplied) });
      const owned = createRedisCache({
        url: `redis://127.0.0.1:${listener.port}`,
        options: { connectionTimeout: 500, autoReconnect: false, maxRetries: 0 },
        onError: () => {},
      });
      await Bun.sleep(50);
      expect(supplied.getCalls).toEqual([]);
      expect(supplied.setCalls).toEqual([]);
      expect(connections).toBe(0);

      // First use connects (and fails open: the listener hangs up).
      expect(await owned('first-use', async () => envelope, 60)).toEqual(envelope);
      expect(connections).toBeGreaterThan(0);
      await owned.close();
    } finally {
      listener.stop(true);
    }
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

// Time is faked here (jest.useFakeTimers() covers setTimeout and performance.now()), so the
// timeout and circuit windows are asserted to the millisecond without real waiting.
describe('createRedisCache: command timeout and circuit breaker', () => {
  type Reply = () => Promise<unknown>;
  /** Redis hangs: the command never settles. */
  const hang: Reply = () => new Promise(() => {});
  /** Redis is gone: the command fails the way Bun's client does once the connection is lost. */
  const connectionClosed: Reply = async () => {
    throw Object.assign(new Error('Connection closed'), { code: 'ERR_REDIS_CONNECTION_CLOSED' });
  };
  /** Redis is healthy: every GET is a miss and every SET succeeds. */
  const healthy: Reply = async () => null;

  /** A supplied client that records each command (`GET k`, `SET k`) and answers with `reply`. */
  function scriptedClient(reply: Reply) {
    const fake = {
      reply,
      commands: [] as string[],
      closes: 0,
      get(key: string) {
        fake.commands.push(`GET ${key}`);
        return fake.reply();
      },
      set(key: string) {
        fake.commands.push(`SET ${key}`);
        return fake.reply();
      },
      close() {
        fake.closes += 1;
      },
      /** This fake, typed as the `client` option. */
      asRedis: () => fake as unknown as RedisClient,
    };
    return fake;
  }

  /** Runs every callback already queued on resolved promises (setImmediate is not faked). */
  const settle = () => new Promise<void>((resolve) => setImmediate(resolve));

  beforeEach(() => {
    jest.useFakeTimers();
  });

  afterEach(() => {
    jest.useRealTimers();
  });

  // @behaviour REDIS-014
  it.each([
    { label: 'the default 250 ms', options: {}, timeoutMs: 250 },
    { label: 'commandTimeoutMs: 40', options: { commandTimeoutMs: 40 }, timeoutMs: 40 },
  ])('a command that hangs past $label fails open at the timeout and calls onError once', async ({
    options,
    timeoutMs,
  }) => {
    const client = scriptedClient(hang);
    const errors: unknown[] = [];
    const handler = createRedisCache({ client: client.asRedis(), onError: (error) => errors.push(error), ...options });

    let served: unknown = 'pending';
    const lookup = handler('k', async () => envelope, 60).then((value) => {
      served = value;
    });

    jest.advanceTimersByTime(timeoutMs - 1);
    await settle();
    expect(served).toBe('pending');
    expect(errors).toEqual([]);

    jest.advanceTimersByTime(1);
    await lookup;
    expect(served).toEqual(envelope);
    expect(errors).toHaveLength(1);
    expect(String(errors[0])).toContain(`timed out after ${timeoutMs} ms`);
    // The write after the factory is skipped: the timeout opened the circuit.
    expect(client.commands).toEqual(['GET k']);
  });

  // @behaviour REDIS-015
  it('skips Redis entirely while the circuit is open, then makes a single probe after retryAfterMs', async () => {
    const client = scriptedClient(connectionClosed);
    const errors: unknown[] = [];
    let factoryRuns = 0;
    const factory = async () => {
      factoryRuns += 1;
      return envelope;
    };
    const handler = createRedisCache({
      client: client.asRedis(),
      retryAfterMs: 500,
      onError: (error) => errors.push(error),
    });

    expect(await handler('a', factory, 60)).toEqual(envelope);
    expect(client.commands).toEqual(['GET a']);
    expect(errors).toHaveLength(1);

    // Open: lookups (and their writes) and direct sets never reach the client, and report nothing.
    jest.advanceTimersByTime(499);
    const whileOpen = await Promise.all(['a', 'b', 'c'].map((key) => handler(key, factory, 60)));
    await handler.set('d', envelope, 60);
    expect(whileOpen).toEqual([envelope, envelope, envelope]);
    expect(client.commands).toEqual(['GET a']);
    expect(factoryRuns).toBe(4);
    expect(errors).toHaveLength(1);

    // Half-open: of five concurrent lookups, only the first reaches Redis.
    jest.advanceTimersByTime(1);
    const halfOpen = await Promise.all(['b', 'c', 'd', 'e', 'f'].map((key) => handler(key, factory, 60)));
    expect(halfOpen).toEqual([envelope, envelope, envelope, envelope, envelope]);
    expect(client.commands).toEqual(['GET a', 'GET b']);
    expect(factoryRuns).toBe(9);
    expect(errors).toHaveLength(2);
  });

  // @behaviour REDIS-015
  it('doubles the wait after each failed probe up to 30 s; a successful probe closes the circuit and resets it', async () => {
    const client = scriptedClient(connectionClosed);
    const handler = createRedisCache({ client: client.asRedis(), onError: () => {} });
    const lookup = () => handler('k', async () => envelope, 60);
    const expectCommandsAfter = async (waitMs: number, commands: number) => {
      jest.advanceTimersByTime(waitMs);
      await lookup();
      expect(client.commands).toHaveLength(commands);
    };

    await lookup(); // the first failure opens the circuit for the default retryAfterMs (1000 ms)
    let sent = 1;
    for (const waitMs of [1000, 2000, 4000, 8000, 16000, 30000, 30000]) {
      await expectCommandsAfter(waitMs - 1, sent); // still open
      sent += 1;
      await expectCommandsAfter(1, sent); // the probe, which fails again
    }

    client.reply = healthy;
    await expectCommandsAfter(30000, sent + 2); // the probe succeeds: GET, then the write
    await expectCommandsAfter(0, sent + 4); // closed: every lookup uses Redis again
    expect(client.commands.slice(-4)).toEqual(['GET k', 'SET k', 'GET k', 'SET k']);
    sent += 4;

    client.reply = connectionClosed;
    await expectCommandsAfter(0, sent + 1); // a new failure opens it for retryAfterMs again, not 30 s
    await expectCommandsAfter(999, sent + 1);
    await expectCommandsAfter(1, sent + 2);
  });

  // @behaviour REDIS-015
  it('keeps a retryAfterMs above 30 s for every wait: it neither doubles nor drops to 30 s', async () => {
    const client = scriptedClient(connectionClosed);
    const handler = createRedisCache({ client: client.asRedis(), retryAfterMs: 45_000, onError: () => {} });
    const lookup = () => handler('k', async () => envelope, 60);

    await lookup();
    for (let probes = 1; probes <= 3; probes += 1) {
      jest.advanceTimersByTime(44_999);
      await lookup();
      expect(client.commands).toHaveLength(probes); // still open
      jest.advanceTimersByTime(1);
      await lookup();
      expect(client.commands).toHaveLength(probes + 1); // the probe, which fails again
    }
  });

  // @behaviour REDIS-014
  it.each([
    { label: 'answers', reply: healthy },
    { label: 'fails', reply: connectionClosed },
  ])('clears its timeout as soon as a command $label: no timer is left behind', async ({ reply }) => {
    const client = scriptedClient(reply);
    const handler = createRedisCache({ client: client.asRedis(), onError: () => {} });
    const timersBefore = jest.getTimerCount();

    expect(await handler('k', async () => envelope, 60)).toEqual(envelope);
    expect(client.commands.length).toBeGreaterThan(0);
    expect(jest.getTimerCount()).toBe(timersBefore);
  });

  // @behaviour REDIS-015
  it('a successful probe closes the circuit: concurrent lookups all reach Redis again', async () => {
    const client = scriptedClient(connectionClosed);
    const handler = createRedisCache({ client: client.asRedis(), retryAfterMs: 100, onError: () => {} });
    const lookup = (key: string) => handler(key, async () => envelope, 60);

    await lookup('a'); // fails and opens the circuit
    client.reply = healthy;
    jest.advanceTimersByTime(100);
    await lookup('probe'); // succeeds
    client.commands.length = 0;

    await Promise.all(['b', 'c', 'd', 'e', 'f'].map(lookup));
    expect(client.commands.filter((command) => command.startsWith('GET'))).toEqual([
      'GET b',
      'GET c',
      'GET d',
      'GET e',
      'GET f',
    ]);
  });

  // @behaviour REDIS-015
  it('concurrent failures in one outage open the circuit once: the probe comes after retryAfterMs, not a doubled wait', async () => {
    const client = scriptedClient(hang);
    const errors: unknown[] = [];
    const handler = createRedisCache({ client: client.asRedis(), onError: (error) => errors.push(error) });
    const lookup = (key: string) => handler(key, async () => envelope, 60);

    const inFlight = ['a', 'b', 'c', 'd', 'e'].map(lookup);
    jest.advanceTimersByTime(250); // all five time out together
    await Promise.all(inFlight);
    expect(errors).toHaveLength(5);
    expect(client.commands).toHaveLength(5);

    client.reply = healthy;
    jest.advanceTimersByTime(999); // the default retryAfterMs is 1000 ms
    await lookup('k');
    expect(client.commands).toHaveLength(5);
    jest.advanceTimersByTime(1);
    await lookup('k');
    expect(client.commands.slice(5)).toEqual(['GET k', 'SET k']);
  });

  // @behaviour REDIS-016
  it('closes the client it created when it replaces it for the probe', async () => {
    const lost = () =>
      Promise.reject(Object.assign(new Error('Connection closed'), { code: 'ERR_REDIS_CONNECTION_CLOSED' }));
    const get = spyOn(RedisClient.prototype, 'get').mockImplementation(lost);
    const close = spyOn(RedisClient.prototype, 'close');
    const handler = createRedisCache({ url: 'redis://127.0.0.1:1', retryAfterMs: 100, onError: () => {} });
    try {
      await handler('k', async () => envelope, 60);
      expect(get).toHaveBeenCalledTimes(1);
      expect(close).toHaveBeenCalledTimes(0);

      jest.advanceTimersByTime(100);
      await handler('k', async () => envelope, 60); // the probe
      expect(get).toHaveBeenCalledTimes(2);
      expect(close).toHaveBeenCalledTimes(1);
      const [failed, replacement] = get.mock.contexts;
      expect(close.mock.contexts[0]).toBe(failed); // the client that failed was closed...
      expect(replacement).not.toBe(failed); // ...and the probe went to a new one
    } finally {
      await handler.close();
      get.mockRestore();
      close.mockRestore();
    }
  });

  // @behaviour REDIS-019
  it.each([
    'commandTimeoutMs',
    'retryAfterMs',
  ] as const)('throws a RangeError for a %s that is not a usable number of milliseconds', (name) => {
    const client = scriptedClient(healthy).asRedis();
    const invalid: unknown[] = [
      0,
      -1,
      Number.NaN,
      Number.POSITIVE_INFINITY,
      Number.NEGATIVE_INFINITY,
      2 ** 31,
      '250',
      null,
    ];
    for (const value of invalid) {
      expect(() => createRedisCache({ client, [name]: value as number })).toThrow(RangeError);
      expect(() => createRedisCache({ client, [name]: value as number })).toThrow(`createRedisCache: ${name} must be`);
    }
    for (const value of [undefined, 1, 0.5, 2 ** 31 - 1]) {
      expect(() => createRedisCache({ client, [name]: value })).not.toThrow();
    }
  });

  // @behaviour REDIS-017
  it('never closes or replaces a supplied client: the probe goes to the same client, and caching resumes on it', async () => {
    const client = scriptedClient(connectionClosed);
    const errors: unknown[] = [];
    const handler = createRedisCache({
      client: client.asRedis(),
      retryAfterMs: 100,
      onError: (error) => errors.push(error),
    });

    await handler('k', async () => envelope, 60);
    expect(errors).toHaveLength(1);

    client.reply = healthy;
    jest.advanceTimersByTime(100);
    expect(await handler('k', async () => envelope, 60)).toEqual(envelope);
    expect(client.commands).toEqual(['GET k', 'GET k', 'SET k']);
    expect(client.closes).toBe(0);

    await handler.close();
    expect(client.closes).toBe(0);
  });

  // @behaviour REDIS-018
  it('without client, url or options: starts on Bun.redis, probes through its own client, and never closes Bun.redis', async () => {
    const shared = scriptedClient(connectionClosed);
    const bun = Bun as unknown as { redis: RedisClient };
    const original = bun.redis;
    bun.redis = shared.asRedis();
    const errors: unknown[] = [];
    const handler = createRedisCache({ retryAfterMs: 100, onError: (error) => errors.push(error) });
    try {
      await handler('k', async () => envelope, 60);
      expect(shared.commands).toEqual(['GET k']);

      // The probe goes to a client the adapter created (where it connects doesn't matter here): it
      // is a command, since it reports its own error, but Bun.redis never sees it.
      jest.advanceTimersByTime(100);
      const probe = handler('k', async () => envelope, 60);
      jest.advanceTimersByTime(250);
      expect(await probe).toEqual(envelope);
      expect(errors).toHaveLength(2);
      expect(String(errors[1])).toContain('timed out after 250 ms');
      expect(shared.commands).toEqual(['GET k']);
      expect(shared.closes).toBe(0);
    } finally {
      await handler.close(); // closes the adapter's own client
      bun.redis = original;
    }
    expect(shared.closes).toBe(0);
  });
});
