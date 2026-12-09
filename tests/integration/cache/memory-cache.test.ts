// The built-in in-memory cache (docs/routing.md "Built-in memory cache bounds") and `ctx.cache`
// (docs/graphql.md "Cross-Request Caching with `ctx.cache`"), through a real server. Eviction is
// observed from the outside: an evicted entry makes its next request run the handler again.
import { describe, expect, test } from 'bun:test';
import { type CacheHandler, route } from '../../../src/index';
import { authenticate, type StartAppOptions, startApp, type TestApp, users } from '../../harness';

/**
 * An app with one cached `GET /item?id=<id>` route answering `body(id)` as text; `get(id)` returns how
 * many times the handler has run.
 */
async function itemApp(config: StartAppOptions['config'] = {}, body = (id: string) => id) {
  let runs = 0;
  const app = await startApp({
    routes: [
      route({ method: 'GET', path: '/item', expose: true, cache: 60 }, (ctx) => {
        runs += 1;
        return new Response(body(String(ctx.query.id)), { headers: { 'content-type': 'text/plain' } });
      }),
    ],
    config,
  });
  const get = async (id: string | number) => {
    const response = await app.fetch(`/item?id=${id}`);
    expect(response.status).toBe(200);
    await response.arrayBuffer();
    return runs;
  };
  return Object.assign(app, { get, runs: () => runs });
}

/** Request `ids` in order; returns the ids whose request ran the handler (a miss). */
async function misses(app: Awaited<ReturnType<typeof itemApp>>, ids: (string | number)[]) {
  const missed: (string | number)[] = [];
  for (const id of ids) {
    const before = app.runs();
    if ((await app.get(id)) > before) missed.push(id);
  }
  return missed;
}

describe('built-in memory cache bounds', () => {
  // @behaviour MEMCACHE-001
  test('memoryCache.maxEntries keeps that many entries, evicting the oldest on insert', async () => {
    await using app = await itemApp({ memoryCache: { maxEntries: 2 } });

    expect(await misses(app, ['a', 'b', 'c'])).toEqual(['a', 'b', 'c']); // inserting c evicts a
    expect(await misses(app, ['b', 'c'])).toEqual([]);
    expect(await misses(app, ['a'])).toEqual(['a']);
  });

  // @behaviour MEMCACHE-001
  test('without memoryCache, the store keeps 1000 entries', async () => {
    await using app = await itemApp();
    const ids = Array.from({ length: 1001 }, (_, i) => i);

    for (const id of ids) await app.get(id);
    expect(app.runs()).toBe(1001); // entry 0 was evicted by entry 1000
    expect(await misses(app, [1, 1000, 0])).toEqual([0]);
  });

  // @behaviour MEMCACHE-002
  test('a hit refreshes recency, so the least recently used entry is evicted first', async () => {
    await using app = await itemApp({ memoryCache: { maxEntries: 2 } });

    expect(await misses(app, ['a', 'b', 'a', 'c'])).toEqual(['a', 'b', 'c']); // the hit on a makes b the oldest
    expect(await misses(app, ['a', 'c'])).toEqual([]);
    expect(await misses(app, ['b'])).toEqual(['b']);
  });

  // @behaviour MEMCACHE-003
  test('memoryCache.maxBytes evicts the oldest entries once the cached bodies exceed it', async () => {
    // Each body is 150 bytes, so two fit under 400 and a third does not (with room for a few header bytes).
    await using app = await itemApp({ memoryCache: { maxBytes: 400 } }, (id) => id.repeat(150));

    expect(await misses(app, ['a', 'b'])).toEqual(['a', 'b']);
    expect(await misses(app, ['a', 'b'])).toEqual([]);
    expect(await misses(app, ['c'])).toEqual(['c']); // 450 bytes: a, the oldest, goes
    expect(await misses(app, ['b', 'c'])).toEqual([]);
    expect(await misses(app, ['a'])).toEqual(['a']);
  });

  // @behaviour MEMCACHE-003
  test('a body larger than memoryCache.maxBytes on its own is never served from the cache', async () => {
    await using app = await itemApp({ memoryCache: { maxBytes: 400 } }, (id) => id.repeat(id === 'big' ? 500 : 150));

    expect(await misses(app, ['big', 'big', 'big'])).toEqual(['big', 'big', 'big']);
    expect(await misses(app, ['a', 'a'])).toEqual(['a']); // the store still works
  });
});

describe('ctx.cache', () => {
  // @behaviour CTX-015 MEMCACHE-004
  test('caches factory() results across requests in the built-in store, cloning values on store and read', async () => {
    let factoryRuns = 0;
    await using app = await startApp({
      routes: [
        route({ method: 'GET', path: '/tags', expose: true }, async (ctx) => {
          const tags = await ctx.cache!(
            'tags',
            async () => {
              factoryRuns += 1;
              return { list: ['a'] };
            },
            60
          );
          tags.list.push('mutated'); // must not reach the stored value or the next read
          return tags;
        }),
      ],
    });

    for (let i = 0; i < 3; i += 1) {
      expect(await (await app.fetch('/tags')).json()).toEqual({ list: ['a', 'mutated'] });
    }
    expect(factoryRuns).toBe(1);
  });

  // @behaviour MEMCACHE-004
  test('values JSON cannot represent (BigInt, typed arrays, Map, Date) come back as they went in', async () => {
    const original = { big: 2n ** 70n, bytes: Uint8Array.from([0, 255, 7]), map: new Map([['k', 1]]), at: new Date(0) };
    const reads: unknown[] = [];
    await using app = await startApp({
      routes: [
        route({ method: 'GET', path: '/rich/:key', expose: true }, async (ctx) => {
          reads.push(await ctx.cache!(ctx.params.key!, async () => original, 60));
          reads.push(await ctx.cache!(`${ctx.params.key}-bytes`, async () => original.bytes, 60));
          return { ok: true };
        }),
      ],
    });

    await app.fetch('/rich/one');
    await app.fetch('/rich/one'); // reads from the store
    expect(reads).toEqual([original, original.bytes, original, original.bytes]);
    expect(reads[2]).not.toBe(original); // a clone, not the stored object
  });

  for (const ttl of [0, -1, Number.NaN]) {
    // @behaviour CTX-015
    test(`ctx.cache with a ttl of ${ttl} keeps nothing: the factory runs on every call`, async () => {
      let factoryRuns = 0;
      await using app = await startApp({
        routes: [
          route({ method: 'GET', path: '/n', expose: true }, async (ctx) => ({
            n: await ctx.cache!('n', async () => ++factoryRuns, ttl),
          })),
        ],
      });

      expect(await (await app.fetch('/n')).json()).toEqual({ n: 1 });
      expect(await (await app.fetch('/n')).json()).toEqual({ n: 2 });
    });
  }

  // @behaviour MEMCACHE-005
  test('a value that cannot be cloned is stored by reference, with a single warning', async () => {
    const greet = () => 'hello';
    const seen: unknown[] = [];
    await using app = await startApp({
      routes: [
        route({ method: 'GET', path: '/fn/:key', expose: true }, async (ctx) => {
          const value = await ctx.cache!(ctx.params.key!, async () => ({ greet }), 60);
          seen.push(value.greet);
          return { same: value.greet === greet };
        }),
      ],
    });

    for (const key of ['one', 'one', 'two']) {
      expect(await (await app.fetch(`/fn/${key}`)).json()).toEqual({ same: true });
    }
    expect(seen).toEqual([greet, greet, greet]);
    expect(app.logs.filter((entry) => entry.level === 'warn')).toHaveLength(1);
  });

  // @behaviour CTX-015 CTX-016
  test('goes through a configured cache handler, keyed JSON.stringify(["ctx", key]) with the given ttl', async () => {
    const calls: { key: string; ttl: number }[] = [];
    const store = new Map<string, unknown>();
    const handler: CacheHandler = async (key, factory, ttl) => {
      calls.push({ key, ttl });
      if (!store.has(key)) store.set(key, await factory());
      return store.get(key);
    };
    let factoryRuns = 0;
    await using app = await startApp({
      routes: [
        route({ method: 'GET', path: '/answer', expose: true }, async (ctx) => ({
          answer: await ctx.cache!('answer', async () => 40 + ++factoryRuns, 30),
        })),
      ],
      config: { cache: handler },
    });

    for (let i = 0; i < 2; i += 1) {
      expect(await (await app.fetch('/answer')).json()).toEqual({ answer: 41 });
    }
    expect(factoryRuns).toBe(1);
    expect(calls).toEqual([
      { key: JSON.stringify(['ctx', 'answer']), ttl: 30 },
      { key: JSON.stringify(['ctx', 'answer']), ttl: 30 },
    ]);
  });

  /** An auth route that caches the caller's id under one fixed `ctx.cache` key. */
  async function profileApp(config: { cache?: CacheHandler } = {}): Promise<TestApp> {
    return startApp({
      routes: [
        route({ method: 'GET', path: '/me', expose: true, auth: true }, async (ctx) => ({
          cached: await ctx.cache!('profile', async () => (ctx.authUser as { id: string }).id, 60),
        })),
      ],
      config: { auth: authenticate, ...config },
    });
  }

  // @behaviour CTX-016
  test('adds no user identity to the key: two users calling it with one key share the entry', async () => {
    await using app = await profileApp();

    expect(await (await app.fetch('/me', { headers: users.alice.headers })).json()).toEqual({ cached: 'alice' });
    // The docs' warning: scope ctx.cache keys yourself, or users share entries.
    expect(await (await app.fetch('/me', { headers: users.bob.headers })).json()).toEqual({ cached: 'alice' });

    const keys: string[] = [];
    await using custom = await profileApp({
      cache: async (key, factory) => {
        keys.push(key);
        return factory();
      },
    });
    await custom.fetch('/me', { headers: users.alice.headers });
    await custom.fetch('/me', { headers: users.bob.headers });
    expect(keys).toEqual([JSON.stringify(['ctx', 'profile']), JSON.stringify(['ctx', 'profile'])]);
  });
});
