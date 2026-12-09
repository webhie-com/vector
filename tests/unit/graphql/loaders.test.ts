import { describe, expect, it } from 'bun:test';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { expectTypeOf } from 'expect-type';
import {
  defineLoaders,
  type Loader,
  type LoaderBatchFn,
  type LoaderDefinitionSet,
  type LoaderDefinitions,
  type Loaders,
} from '../../../src/graphql';

interface User {
  id: string;
  name: string;
}

interface Post {
  id: number;
  title: string;
}

interface Item {
  code: 'a' | 'b';
  label: string;
}

type BrandedUserId = string & { readonly __brand: 'BrandedUserId' };

describe('vector-framework/graphql defineLoaders', () => {
  it('batches N load() calls in the same microtask tick into a single batch call in first-seen order', async () => {
    const calls: string[][] = [];
    const userStore = new Map<string, User>([
      ['u3', { id: 'u3', name: 'Cara' }],
      ['u1', { id: 'u1', name: 'Alice' }],
      ['u2', { id: 'u2', name: 'Bob' }],
    ]);

    const defs = defineLoaders({
      userById: async (keys: readonly string[]) => {
        calls.push([...keys]);
        return keys.map((id) => userStore.get(id) ?? null);
      },
    });

    const loaders = defs.create();
    const [u3, u1, u2, missing] = await Promise.all([
      loaders.userById.load('u3'),
      loaders.userById.load('u1'),
      loaders.userById.load('u2'),
      loaders.userById.load('u404'),
    ]);

    expect(calls).toEqual([['u3', 'u1', 'u2', 'u404']]);
    expect(u3).toEqual({ id: 'u3', name: 'Cara' });
    expect(u1).toEqual({ id: 'u1', name: 'Alice' });
    expect(u2).toEqual({ id: 'u2', name: 'Bob' });
    expect(missing).toBeNull();
  });

  it('deduplicates keys within the same tick and returns the exact same Promise reference', async () => {
    const calls: string[][] = [];
    const defs = defineLoaders({
      userById: async (keys: readonly string[]) => {
        calls.push([...keys]);
        return keys.map((id) => ({ id, name: `User ${id}` }));
      },
    });

    const loaders = defs.create();
    const p1 = loaders.userById.load('a');
    const p2 = loaders.userById.load('b');
    const p3 = loaders.userById.load('a');
    const p4 = loaders.userById.load('b');

    expect(p1).toBe(p3);
    expect(p2).toBe(p4);
    expect(p1).not.toBe(p2);

    const [r1, r2, r3, r4] = await Promise.all([p1, p2, p3, p4]);
    expect(calls).toEqual([['a', 'b']]);
    expect(r1).toEqual({ id: 'a', name: 'User a' });
    expect(r3).toBe(r1);
    expect(r2).toEqual({ id: 'b', name: 'User b' });
    expect(r4).toBe(r2);
  });

  it('caches resolved values across ticks with identical Promise reference and zero extra batch calls', async () => {
    let callCount = 0;
    const defs = defineLoaders({
      postById: async (keys: readonly number[]) => {
        callCount += 1;
        return keys.map((id) => ({ id, title: `Post #${id}` }));
      },
    });

    const loaders = defs.create();
    const firstPromise = loaders.postById.load(10);
    const firstValue = await firstPromise;

    await Promise.resolve();
    const secondPromise = loaders.postById.load(10);
    const secondValue = await secondPromise;

    expect(secondPromise).toBe(firstPromise);
    expect(secondValue).toBe(firstValue);
    expect(callCount).toBe(1);
  });

  it('rejects all callers and evicts failed keys on synchronous throw so subsequent load retries cleanly', async () => {
    let attempt = 0;
    const seenBatches: string[][] = [];
    const syncError = new Error('sync db failure');

    const defs = defineLoaders({
      userById: (keys: readonly string[]) => {
        attempt += 1;
        seenBatches.push([...keys]);
        if (attempt === 1) {
          throw syncError;
        }
        return Promise.resolve(keys.map((id) => ({ id, name: `Recovered ${id}` })));
      },
    });

    const loaders = defs.create();
    const pA = loaders.userById.load('a');
    const pB = loaders.userById.load('b');

    const [resA, resB] = await Promise.allSettled([pA, pB]);
    expect(resA).toEqual({ status: 'rejected', reason: syncError });
    expect(resB).toEqual({ status: 'rejected', reason: syncError });

    const retryA = loaders.userById.load('a');
    const retryB = loaders.userById.load('b');
    expect(retryA).not.toBe(pA);
    expect(retryB).not.toBe(pB);

    expect(await Promise.all([retryA, retryB])).toEqual([
      { id: 'a', name: 'Recovered a' },
      { id: 'b', name: 'Recovered b' },
    ]);
    expect(seenBatches).toEqual([
      ['a', 'b'],
      ['a', 'b'],
    ]);
  });

  it('rejects all callers and evicts failed keys on async rejection without evicting previously cached keys', async () => {
    let failNext = false;
    const asyncError = new Error('async query timeout');
    const seenBatches: string[][] = [];

    const defs = defineLoaders({
      userById: async (keys: readonly string[]) => {
        seenBatches.push([...keys]);
        if (failNext) {
          throw asyncError;
        }
        return keys.map((id) => ({ id, name: `User ${id}` }));
      },
    });

    const loaders = defs.create();
    const cachedPromise = loaders.userById.load('cached');
    expect(await cachedPromise).toEqual({ id: 'cached', name: 'User cached' });

    failNext = true;
    const failedA = loaders.userById.load('fail-a');
    const failedB = loaders.userById.load('fail-b');
    const [rA, rB] = await Promise.allSettled([failedA, failedB]);
    expect(rA).toEqual({ status: 'rejected', reason: asyncError });
    expect(rB).toEqual({ status: 'rejected', reason: asyncError });

    // Previously cached key remains intact.
    expect(loaders.userById.load('cached')).toBe(cachedPromise);

    // Failed keys retry and succeed once backend recovers.
    failNext = false;
    const recovered = await loaders.userById.loadMany(['cached', 'fail-a', 'fail-b']);
    expect(recovered).toEqual([
      { id: 'cached', name: 'User cached' },
      { id: 'fail-a', name: 'User fail-a' },
      { id: 'fail-b', name: 'User fail-b' },
    ]);
    expect(seenBatches).toEqual([['cached'], ['fail-a', 'fail-b'], ['fail-a', 'fail-b']]);
  });

  it('rejects with TypeError and evicts keys when batch function resolves to a non-array', async () => {
    let call = 0;
    const defs = defineLoaders({
      buggy: async (keys: readonly string[]) => {
        call += 1;
        if (call === 1) {
          return null as unknown as string[];
        }
        if (call === 2) {
          return { invalid: true } as unknown as string[];
        }
        return keys.map((key) => `ok:${key}`);
      },
    });

    const loaders = defs.create();

    const nullResult = loaders.buggy.load('k1');
    await expect(nullResult).rejects.toThrow(TypeError);
    await expect(nullResult).rejects.toThrow('Loader "buggy" batch function must resolve to an array, received null');
    await expect(loaders.buggy.load('k1')).rejects.toThrow(
      'Loader "buggy" batch function must resolve to an array, received object'
    );
    expect(await loaders.buggy.load('k1')).toBe('ok:k1');
  });

  // A batch function resolves to one entry per key, in key order (docs/graphql.md:685-686).
  /** Asserts that every load was rejected with an `Error` with this message. */
  const expectLengthMismatch = (settled: PromiseSettledResult<unknown>[], message: string) => {
    for (const result of settled) {
      expect(result.status).toBe('rejected');
      const reason: unknown = (result as PromiseRejectedResult).reason;
      expect(reason).toBeInstanceOf(Error);
      expect((reason as Error).message).toBe(message);
    }
  };
  const ONE_PER_KEY = 'it must return one result per key, in key order';

  // @behaviour GQL-LOADER-009
  it("rejects every load of a batch that returns fewer results than keys, so no key gets another key's record", async () => {
    // The VEC-96 repro: like `SELECT ... WHERE id IN (...)`, the batch has no row for a missing id.
    const one: User = { id: '1', name: 'One' };
    const three: User = { id: '3', name: 'Three' };
    const rows = [one, three];
    const calls: string[][] = [];
    let mapToKeyOrder = false;
    const loaders = defineLoaders({
      userById: async (ids: readonly string[]) => {
        calls.push([...ids]);
        const found = rows.filter((row) => ids.includes(row.id));
        if (!mapToKeyOrder) {
          return found;
        }
        const byId = new Map(found.map((row) => [row.id, row]));
        return ids.map((id) => byId.get(id) ?? null);
      },
    }).create();

    const settled = await Promise.allSettled(['1', '2', '3'].map((id) => loaders.userById.load(id)));
    expectLengthMismatch(settled, `Loader "userById" batch function returned 2 results for 3 keys; ${ONE_PER_KEY}`);

    // The keys were evicted: once the rows are mapped back to key order, each key gets its own row.
    mapToKeyOrder = true;
    expect(await loaders.userById.loadMany(['1', '2', '3'])).toEqual([one, null, three]);
    expect(calls).toEqual([
      ['1', '2', '3'],
      ['1', '2', '3'],
    ]);
  });

  // @behaviour GQL-LOADER-009
  it('rejects every load of a batch that returns more results than keys', async () => {
    const loaders = defineLoaders({
      userById: async (ids: readonly string[]) => [
        ...ids.map((id) => ({ id, name: `User ${id}` })),
        { id: 'extra', name: 'Extra' },
      ],
    }).create();

    const settled = await Promise.allSettled([
      loaders.userById.load('a'),
      loaders.userById.load('b'),
      loaders.userById.loadMany(['a', 'b']),
    ]);
    expectLengthMismatch(settled, `Loader "userById" batch function returned 3 results for 2 keys; ${ONE_PER_KEY}`);
  });

  // @behaviour GQL-LOADER-009
  it('writes the singular for one result or one key in the length error', async () => {
    const loaders = defineLoaders({
      byKey: async (keys: readonly string[]) => (keys.length === 1 ? [] : ['only one']),
    }).create();

    expectLengthMismatch(
      await Promise.allSettled([loaders.byKey.load('a')]),
      `Loader "byKey" batch function returned 0 results for 1 key; ${ONE_PER_KEY}`
    );
    expectLengthMismatch(
      await Promise.allSettled([loaders.byKey.loadMany(['b', 'c'])]),
      `Loader "byKey" batch function returned 1 result for 2 keys; ${ONE_PER_KEY}`
    );
  });

  // @behaviour GQL-LOADER-010
  it('rejects only the key whose result is an Error, and evicts only that key', async () => {
    const notFound = new Error('user b not found');
    const calls: string[][] = [];
    let failB = true;
    const loaders = defineLoaders({
      userById: async (ids: readonly string[]) => {
        calls.push([...ids]);
        return ids.map((id) => (id === 'b' && failB ? notFound : { id, name: `User ${id}` }));
      },
    }).create();

    const [a, b, c] = await Promise.allSettled([
      loaders.userById.load('a'),
      loaders.userById.load('b'),
      loaders.userById.load('c'),
    ]);
    expect(a).toEqual({ status: 'fulfilled', value: { id: 'a', name: 'User a' } });
    expect(c).toEqual({ status: 'fulfilled', value: { id: 'c', name: 'User c' } });
    expect(b?.status).toBe('rejected');
    expect((b as PromiseRejectedResult).reason).toBe(notFound);

    // 'a' stays cached; 'b' is loaded again, and loadMany rejects with its error.
    await expect(loaders.userById.loadMany(['a', 'b'])).rejects.toBe(notFound);
    failB = false;
    expect(await loaders.userById.load('b')).toEqual({ id: 'b', name: 'User b' });
    expect(calls).toEqual([['a', 'b', 'c'], ['b'], ['b']]);
  });

  it('supports loadMany for empty arrays, duplicate keys, missing/undefined values, and falsy values', async () => {
    const calls: string[][] = [];
    const defs = defineLoaders({
      values: async (keys: readonly string[]): Promise<(number | boolean | string | null | undefined)[]> => {
        calls.push([...keys]);
        return keys.map((key) => {
          if (key === 'zero') return 0;
          if (key === 'empty') return '';
          if (key === 'false') return false;
          if (key === 'nan') return Number.NaN;
          if (key === 'undef') return undefined;
          if (key === 'nil') return null;
          return `val:${key}`;
        });
      },
      sparse: async () => {
        const arr: string[] = [];
        arr.length = 2;
        arr[0] = 'a';
        return arr;
      },
    });

    const loaders = defs.create();

    // Empty array returns [] without invoking batchFn.
    expect(await loaders.values.loadMany([])).toEqual([]);
    expect(calls).toEqual([]);

    // Duplicates, falsy values (including NaN), undefined and null.
    const result = await loaders.values.loadMany(['zero', 'empty', 'false', 'nan', 'undef', 'nil', 'zero', 'present']);

    expect(calls).toEqual([['zero', 'empty', 'false', 'nan', 'undef', 'nil', 'present']]);
    expect(result).toHaveLength(8);
    expect(result[0]).toBe(0);
    expect(result[1]).toBe('');
    expect(result[2]).toBe(false);
    expect(Number.isNaN(result[3])).toBe(true);
    expect(result[4]).toBeNull();
    expect(result[5]).toBeNull();
    expect(result[6]).toBe(0);
    expect(result[7]).toBe('val:present');

    // Sparse array holes resolve to null.
    expect(await loaders.sparse.loadMany(['first', 'second'])).toEqual(['a', null]);
  });

  it('evicts all sibling keys before rejecting and supports loadMany rejection/retry with zero unhandled rejections', async () => {
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown): void => {
      unhandled.push(reason);
    };
    process.on('unhandledRejection', onUnhandled);

    try {
      let siblingFail = true;
      const siblingBatches: string[][] = [];
      const siblingDefs = defineLoaders({
        items: async (keys: readonly string[]) => {
          siblingBatches.push([...keys]);
          if (siblingFail) {
            siblingFail = false;
            throw new Error('batch boom');
          }
          return keys.map((k) => `ok:${k}`);
        },
      });

      const siblingLoaders = siblingDefs.create();
      const pA = siblingLoaders.items.load('a');
      const pB = siblingLoaders.items.load('b');
      // Attach handler to pB so rejecting pB does not trigger unhandledRejection,
      // while pA.catch immediately retries sibling key 'b' (locking evict-before-reject order).
      const pBSettled = pB.catch((err: unknown) => err);
      const retriedB = await pA.catch(() => siblingLoaders.items.load('b'));
      const pBError = await pBSettled;

      expect(retriedB).toBe('ok:b');
      expect(pBError).toBeInstanceOf(Error);
      expect(siblingBatches).toEqual([['a', 'b'], ['b']]);

      let manyFail = true;
      const manyBatches: string[][] = [];
      const manyDefs = defineLoaders({
        users: async (keys: readonly string[]) => {
          manyBatches.push([...keys]);
          if (manyFail) {
            manyFail = false;
            throw new Error('loadMany failure');
          }
          return keys.map((k) => `user:${k}`);
        },
      });

      const manyLoaders = manyDefs.create();
      await expect(manyLoaders.users.loadMany(['u1', 'u2'])).rejects.toThrow('loadMany failure');
      expect(await manyLoaders.users.loadMany(['u1', 'u2'])).toEqual(['user:u1', 'user:u2']);
      expect(manyBatches).toEqual([
        ['u1', 'u2'],
        ['u1', 'u2'],
      ]);

      // Flush macrotask turn to ensure no deferred unhandledRejection fires.
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(unhandled).toEqual([]);
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
  });

  it('handles reentrant load() calls inside batchFn, resolution handlers, and catch retry handlers cleanly', async () => {
    const calls: string[][] = [];
    let nestedPromise: Promise<string | null> | undefined;
    let shouldFailRetryKey = true;

    const defs = defineLoaders({
      items: async (keys: readonly string[]) => {
        calls.push([...keys]);
        if (keys.includes('trigger')) {
          // Reentrant load while batch is actively dispatching.
          nestedPromise = loaders.items.load('from-batch');
        }
        if (keys.includes('flaky') && shouldFailRetryKey) {
          shouldFailRetryKey = false;
          throw new Error('transient');
        }
        return keys.map((k) => `item:${k}`);
      },
    });

    const loaders = defs.create();

    const triggerResult = await loaders.items.load('trigger').then(async (value) => {
      // Reentrant load inside a .then() continuation.
      const followup = await loaders.items.load('from-then');
      return { value, followup };
    });

    const nestedResult = await nestedPromise;

    // Reentrant retry immediately inside a .catch() handler.
    const recoveredFromCatch = await loaders.items.load('flaky').catch(() => loaders.items.load('flaky'));

    expect(triggerResult).toEqual({
      value: 'item:trigger',
      followup: 'item:from-then',
    });
    expect(nestedResult).toBe('item:from-batch');
    expect(recoveredFromCatch).toBe('item:flaky');
    expect(calls).toEqual([['trigger'], ['from-batch'], ['from-then'], ['flaky'], ['flaky']]);
  });

  it('passes a fresh keys array copy so caller mutation inside batchFn cannot corrupt result mapping', async () => {
    const defs = defineLoaders({
      mutating: async (keys: readonly string[]) => {
        const snapshot = [...keys];
        (keys as string[]).reverse();
        (keys as string[]).push('injected');
        return snapshot.map((k) => `mapped:${k}`);
      },
    });

    const loaders = defs.create();
    const [first, second] = await Promise.all([loaders.mutating.load('first'), loaders.mutating.load('second')]);

    expect(first).toBe('mapped:first');
    expect(second).toBe('mapped:second');
  });

  it('isolates caches completely across separate create() instances', async () => {
    let invocation = 0;
    const defs = defineLoaders({
      userById: async (keys: readonly string[]) => {
        invocation += 1;
        const batchId = invocation;
        return keys.map((id) => ({ id, batchId }));
      },
    });

    const req1 = defs.create();
    const req2 = defs.create();

    const p1 = req1.userById.load('u1');
    const p2 = req2.userById.load('u1');

    expect(p1).not.toBe(p2);

    const [r1, r2] = await Promise.all([p1, p2]);
    expect(r1).toEqual({ id: 'u1', batchId: 1 });
    expect(r2).toEqual({ id: 'u1', batchId: 2 });
    expect(invocation).toBe(2);
  });

  it('preserves and freezes defs without mutating user input and handles prototype/object keys safely', async () => {
    const proto = {
      inherited: async (keys: readonly string[]) => keys.map((k) => k),
    };
    const userDefs = Object.create(proto) as Record<string, LoaderBatchFn<string, string>>;
    userDefs.own = async (keys: readonly string[]) => keys.map((k) => `own:${k}`);
    Object.defineProperty(userDefs, '__proto__', {
      value: async (keys: readonly string[]) => keys.map((k) => `proto:${k}`),
      enumerable: true,
      writable: true,
      configurable: true,
    });

    const defSet = defineLoaders(userDefs);

    // User input is neither frozen nor mutated.
    expect(Object.isFrozen(userDefs)).toBe(false);
    expect(Object.isFrozen(defSet)).toBe(true);
    expect(Object.isFrozen(defSet.defs)).toBe(true);

    // Mutating userDefs afterwards does not affect defSet.defs or create().
    userDefs.addedLater = async (keys: readonly string[]) => keys.map((k) => k);
    expect(Object.keys(defSet.defs)).toEqual(['own', '__proto__']);
    expect('inherited' in defSet.defs).toBe(false);
    expect('addedLater' in defSet.defs).toBe(false);

    const loaders = defSet.create();
    expect(Object.getPrototypeOf(loaders)).toBe(Object.prototype);
    expect(Object.keys(loaders)).toEqual(['own', '__proto__']);
    expect(await loaders.own?.load('x')).toBe('own:x');
    expect(await loaders['__proto__']?.load('y')).toBe('proto:y');

    // Object keys work safely via Map identity.
    interface CompositeKey {
      readonly tenant: string;
      readonly id: string;
    }
    const keyCalls: CompositeKey[][] = [];
    const objLoaderSet = defineLoaders({
      byObj: async (keys: readonly CompositeKey[]) => {
        keyCalls.push([...keys]);
        return keys.map((k) => `${k.tenant}:${k.id}`);
      },
    });
    const objLoaders = objLoaderSet.create();
    const k1: CompositeKey = { tenant: 't1', id: '1' };
    const k2: CompositeKey = { tenant: 't1', id: '1' };
    expect(
      await Promise.all([objLoaders.byObj.load(k1), objLoaders.byObj.load(k1), objLoaders.byObj.load(k2)])
    ).toEqual(['t1:1', 't1:1', 't1:1']);
    expect(keyCalls).toHaveLength(1);
    expect(keyCalls[0]).toEqual([k1, k2]);

    // Invalid inputs fail fast with TypeError.
    expect(() => defineLoaders(null as unknown as LoaderDefinitions)).toThrow(TypeError);
    expect(() => defineLoaders([] as unknown as LoaderDefinitions)).toThrow(TypeError);
    expect(() => defineLoaders({ bad: 'not-a-fn' } as unknown as LoaderDefinitions)).toThrow(
      'Loader "bad" must be a batch function'
    );
  });

  it('has zero runtime imports from graphql, src/core/*, or router internals', () => {
    const source = readFileSync(resolve(import.meta.dir, '../../../src/graphql/loaders.ts'), 'utf8');
    const code = source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/[^\n]*/g, '');
    expect(/\bimport\b/.test(code)).toBe(false);
    expect(/\brequire\s*\(/.test(code)).toBe(false);
    expect(code).not.toContain('graphql');
    expect(code).not.toContain('core/');
    expect(code).not.toContain('router');
  });

  // @behaviour TYPES-GQL-004
  it('infers exact key and value types across string, number, union, branded, default, and undefined-bearing loaders', async () => {
    const mixedDefs = defineLoaders({
      userById: async (keys: readonly string[]): Promise<User[]> => keys.map((id) => ({ id, name: id })),
      postById: async (keys: readonly number[]): Promise<(Post | null)[]> =>
        keys.map((id) => (id > 0 ? { id, title: `P${id}` } : null)),
      itemByCode: async (keys: readonly ('a' | 'b')[]): Promise<Item[]> =>
        keys.map((code) => ({ code, label: code.toUpperCase() })),
      brandedUser: async (keys: readonly BrandedUserId[]): Promise<(User | undefined)[]> =>
        keys.map((id) => ({ id, name: `Branded ${id}` })),
      zeroArg: async () => [{ ok: true }],
    });

    const defaultStringDefs = defineLoaders({
      byDefaultKey: async (keys) => keys.map((id) => ({ id, upper: id.toUpperCase() })),
    });

    const loaders = mixedDefs.create();
    const defaultLoaders = defaultStringDefs.create();

    expectTypeOf(mixedDefs).toMatchTypeOf<LoaderDefinitionSet<typeof mixedDefs.defs>>();
    expectTypeOf(loaders).toEqualTypeOf<Loaders<typeof mixedDefs.defs>>();

    expectTypeOf(loaders.userById).toEqualTypeOf<Loader<string, User>>();
    expectTypeOf(loaders.userById.load).parameter(0).toEqualTypeOf<string>();
    expectTypeOf(loaders.userById.load('u1')).toEqualTypeOf<Promise<User | null>>();
    expectTypeOf(loaders.userById.loadMany(['u1'])).toEqualTypeOf<Promise<(User | null)[]>>();

    expectTypeOf(loaders.postById).toEqualTypeOf<Loader<number, Post>>();
    expectTypeOf(loaders.postById).toMatchTypeOf<Loader<number, Post | null>>();
    expectTypeOf(loaders.postById.load).parameter(0).toEqualTypeOf<number>();
    expectTypeOf(loaders.postById.load(1)).toEqualTypeOf<Promise<Post | null>>();
    expectTypeOf(loaders.postById.loadMany([1, 2])).toEqualTypeOf<Promise<(Post | null)[]>>();

    expectTypeOf(loaders.itemByCode).toEqualTypeOf<Loader<'a' | 'b', Item>>();
    expectTypeOf(loaders.itemByCode.load).parameter(0).toEqualTypeOf<'a' | 'b'>();
    expectTypeOf(loaders.itemByCode.load('a')).toEqualTypeOf<Promise<Item | null>>();
    expectTypeOf(loaders.itemByCode.loadMany(['a', 'b'])).toEqualTypeOf<Promise<(Item | null)[]>>();

    // Strips `undefined` from `(User | undefined)[]` return types.
    expectTypeOf(loaders.brandedUser.load).parameter(0).toEqualTypeOf<BrandedUserId>();
    expectTypeOf(loaders.brandedUser.load('u1' as BrandedUserId)).toEqualTypeOf<Promise<User | null>>();
    expectTypeOf(loaders.brandedUser.loadMany(['u1' as BrandedUserId])).toEqualTypeOf<Promise<(User | null)[]>>();

    // Zero-arg and unannotated batch fns default K to string.
    expectTypeOf(loaders.zeroArg.load).parameter(0).toEqualTypeOf<string>();
    expectTypeOf(loaders.zeroArg.load('any')).toEqualTypeOf<Promise<{ ok: boolean } | null>>();
    expectTypeOf(defaultLoaders.byDefaultKey.load).parameter(0).toEqualTypeOf<string>();
    expectTypeOf(defaultLoaders.byDefaultKey.load('abc')).toEqualTypeOf<
      Promise<{ id: string; upper: string } | null>
    >();

    // Supports interface-typed loader maps in Loaders<S>.
    interface CustomDefs {
      users: (keys: readonly string[]) => Promise<User[]>;
      posts: (keys: readonly number[]) => Promise<(Post | undefined)[]>;
    }
    type CustomLoaders = Loaders<CustomDefs>;
    expectTypeOf<CustomLoaders['users']>().toEqualTypeOf<Loader<string, User>>();
    expectTypeOf<CustomLoaders['posts']>().toEqualTypeOf<Loader<number, Post>>();

    // Mixed-key defineLoaders must surface TS7006 for an unannotated sibling instead of silently typing `keys` as `never[]`.
    const mixedWithUnannotated = () =>
      defineLoaders({
        posts: async (keys: readonly number[]) => keys.map((id) => ({ id })),
        // @ts-expect-error TS7006: Parameter 'keys' implicitly has an 'any' type instead of silently becoming `never[]`.
        users: async (keys) => keys.map((id: string) => ({ id })),
      });
    expect(typeof mixedWithUnannotated).toBe('function');

    // Runtime verification alongside compile-time assertions.
    expect(await loaders.userById.load('u1')).toEqual({ id: 'u1', name: 'u1' });
    expect(await loaders.postById.load(0)).toBeNull();
    expect(await loaders.itemByCode.load('a')).toEqual({ code: 'a', label: 'A' });
    expect(await loaders.brandedUser.load('b1' as BrandedUserId)).toEqual({ id: 'b1', name: 'Branded b1' });
    expect(await loaders.zeroArg.load('x')).toEqual({ ok: true });
    expect(await defaultLoaders.byDefaultKey.load('abc')).toEqual({ id: 'abc', upper: 'ABC' });
  });
});
