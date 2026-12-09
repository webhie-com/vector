// Property tests for `defineLoaders` over random key and result shapes: keys of mixed types
// (strings, numbers including 0 / -0 / NaN, booleans, distinct but equal-looking objects), loads
// spread over several ticks through `load()` and `loadMany()`, and batch functions that return a
// value, `null` or `undefined` per key, or fail (sync throw, rejection). A model of the documented
// contract (GQL-LOADER-001..006, docs/graphql.md) predicts every batch call and every result.
// Results of the wrong length and `Error` results have their own properties at the end (GQL-LOADER-009,
// GQL-LOADER-010, docs/graphql.md:685-686). Non-array results are not documented, so they are not generated.
import { describe, expect, test } from 'bun:test';
import * as fc from 'fast-check';
import { defineLoaders } from '../../src/graphql';

const numRuns = Number(process.env.FC_NUM_RUNS ?? 100);

const objectKeyA = { id: 1 };
const objectKeyB = { id: 1 }; // equal-looking, but a different key
const KEY_POOL: readonly unknown[] = ['a', 'b', '', '0', 0, -0, 1, Number.NaN, true, false, objectKeyA, objectKeyB];

type Shape = 'value' | 'null' | 'undefined';
type Outcome = 'ok' | 'throw' | 'reject';

const tickArb = fc.record({
  loads: fc.array(fc.nat({ max: KEY_POOL.length - 1 }), { maxLength: 6 }),
  many: fc.array(fc.nat({ max: KEY_POOL.length - 1 }), { maxLength: 4 }),
});

type Settled = { ok: true; value: unknown } | { ok: false; error: unknown };
/** Map key equality: like `===`, except NaN equals NaN. */
const sameKey = (a: unknown, b: unknown): boolean => a === b || (Number.isNaN(a) && Number.isNaN(b));

const settle = (promise: Promise<unknown>): Promise<Settled> =>
  promise.then(
    (value) => ({ ok: true as const, value }),
    (error: unknown) => ({ ok: false as const, error })
  );

describe('defineLoaders over random key and result shapes', () => {
  // @behaviour GQL-LOADER-001 GQL-LOADER-002 GQL-LOADER-003 GQL-LOADER-004 GQL-LOADER-005 GQL-LOADER-006
  test('batches per tick, dedupes and caches by key, maps results in order and evicts failed keys', async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.array(tickArb, { minLength: 1, maxLength: 4 }),
        fc.array(fc.constantFrom<Shape>('value', 'null', 'undefined'), {
          minLength: KEY_POOL.length,
          maxLength: KEY_POOL.length,
        }),
        fc.array(fc.constantFrom<Outcome>('ok', 'ok', 'throw', 'reject'), {
          minLength: 1,
          maxLength: 5,
        }),
        async (ticks, shapes, outcomes) => {
          const shapeOf = (key: unknown): Shape => shapes[KEY_POOL.indexOf(key)] ?? 'value';
          const valueOf = (key: unknown, batch: number) => ({ key, batch });
          const calls: unknown[][] = [];
          const failure = new Error('batch failed');

          const set = defineLoaders({
            byKey: (keys: readonly unknown[]) => {
              const batch = calls.length;
              calls.push([...keys]);
              const outcome = outcomes[batch % outcomes.length];
              if (outcome === 'throw') throw failure;
              if (outcome === 'reject') return Promise.reject(failure);
              return Promise.resolve(
                keys.map((key) => {
                  const shape = shapeOf(key);
                  return shape === 'value' ? valueOf(key, batch) : shape === 'null' ? null : undefined;
                })
              );
            },
          });
          const loaders = set.create();
          // A second instance shares nothing with the first.
          const isolated = set.create();
          expect(isolated.byKey).not.toBe(loaders.byKey);

          // Model: key -> settled result, for keys whose batch succeeded (failed keys are evicted).
          const cache = new Map<unknown, Settled>();
          let expectedCalls = 0;

          for (const tick of ticks) {
            const loadKeys = tick.loads.map((i) => KEY_POOL[i]);
            const manyKeys = tick.many.map((i) => KEY_POOL[i]);
            const loadPromises = loadKeys.map((key) => loaders.byKey.load(key));
            const manyPromise = loaders.byKey.loadMany(manyKeys);

            // The same key (0 and -0 included) gives the same promise.
            loadKeys.forEach((key, i) => {
              expect(loadPromises[i]).toBe(loadPromises[loadKeys.findIndex((other) => sameKey(other, key))]);
            });

            const settledLoads = await Promise.all(loadPromises.map(settle));
            const settledMany = await settle(manyPromise);

            // Expected batch: the tick's uncached keys, once each, in first-seen order (SameValueZero).
            const batchKeys: unknown[] = [];
            for (const key of [...loadKeys, ...manyKeys]) {
              if (!cache.has(key) && !batchKeys.some((k) => sameKey(k, key))) batchKeys.push(key);
            }
            const batchResults = new Map<unknown, Settled>();
            if (batchKeys.length > 0) {
              const batch = expectedCalls;
              expectedCalls += 1;
              expect(calls.length).toBe(expectedCalls);
              // The first-seen key itself: the same object, the same sign of zero.
              expect(calls[batch]?.length).toBe(batchKeys.length);
              expect(calls[batch]?.every((key, i) => Object.is(key, batchKeys[i]))).toBe(true);
              const outcome = outcomes[batch % outcomes.length];
              for (const key of batchKeys) {
                batchResults.set(
                  key,
                  outcome === 'ok'
                    ? { ok: true, value: shapeOf(key) === 'value' ? valueOf(key, batch) : null }
                    : { ok: false, error: failure }
                );
              }
            } else {
              expect(calls.length).toBe(expectedCalls);
            }

            const expectedFor = (key: unknown): Settled => (cache.get(key) ?? batchResults.get(key)) as Settled;
            loadKeys.forEach((key, i) => {
              expect({ key, settled: settledLoads[i] }).toEqual({ key, settled: expectedFor(key) });
            });
            // loadMany resolves to each key's value in order, or rejects with a failed key's error.
            const manyExpected = manyKeys.map(expectedFor);
            const firstFailure = manyExpected.find((settled) => !settled.ok);
            expect(settledMany).toEqual(
              firstFailure ?? { ok: true, value: manyExpected.map((settled) => (settled as { value: unknown }).value) }
            );

            for (const [key, settled] of batchResults) if (settled.ok) cache.set(key, settled);
          }
        }
      ),
      { numRuns }
    );
  });

  // @behaviour GQL-LOADER-005
  test('a failed batch leaves earlier cached keys cached and a retry of a failed key batches again', async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.uniqueArray(fc.string(), { minLength: 1, maxLength: 5 }),
        fc.uniqueArray(fc.string(), { minLength: 1, maxLength: 5 }),
        fc.boolean(),
        async (cachedKeys, failingKeys, syncThrow) => {
          const fresh = failingKeys.filter((key) => !cachedKeys.includes(key));
          const calls: string[][] = [];
          let fail = false;
          const loaders = defineLoaders({
            byKey: (keys: readonly string[]) => {
              calls.push([...keys]);
              if (fail) {
                if (syncThrow) throw new Error('down');
                return Promise.reject(new Error('down'));
              }
              return Promise.resolve(keys.map((key) => `v:${key}`));
            },
          }).create();

          expect(await loaders.byKey.loadMany(cachedKeys)).toEqual(cachedKeys.map((key) => `v:${key}`));
          fail = true;
          const failed = await settle(loaders.byKey.loadMany([...cachedKeys, ...fresh]));
          expect(failed.ok).toBe(fresh.length === 0);
          // Cached keys never reach the batch function again.
          expect(await loaders.byKey.loadMany(cachedKeys)).toEqual(cachedKeys.map((key) => `v:${key}`));
          fail = false;
          expect(await loaders.byKey.loadMany(fresh)).toEqual(fresh.map((key) => `v:${key}`));
          expect(calls).toEqual([cachedKeys, ...(fresh.length > 0 ? [fresh, fresh] : [])]);
        }
      ),
      { numRuns }
    );
  });

  // @behaviour GQL-LOADER-009
  test('a batch that resolves to more or fewer results than keys rejects every load of that batch and evicts its keys', async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.uniqueArray(fc.string(), { minLength: 1, maxLength: 8 }).chain((keys) =>
          fc.tuple(
            fc.constant(keys),
            fc.nat({ max: keys.length + 4 }).filter((count) => count !== keys.length)
          )
        ),
        async ([keys, resultCount]) => {
          const calls: string[][] = [];
          let wrongLength = true;
          const loaders = defineLoaders({
            byKey: async (batch: readonly string[]) => {
              calls.push([...batch]);
              // Records of the batch's own keys: what a key could wrongly receive if positions were trusted.
              const length = wrongLength ? resultCount : batch.length;
              return Array.from({ length }, (_, i) => ({ key: batch[i % batch.length] }));
            },
          }).create();

          const settled = await Promise.all([
            ...keys.map((key) => settle(loaders.byKey.load(key))),
            settle(loaders.byKey.loadMany(keys)),
          ]);
          for (const result of settled) {
            expect(result.ok).toBe(false);
            const error = (result as { error: unknown }).error;
            expect(error).toBeInstanceOf(Error);
            // The loader's name, then the result count before the key count.
            expect((error as Error).message).toMatch(
              new RegExp(`^Loader "byKey" batch function returned ${resultCount} results? for ${keys.length} keys?;`)
            );
          }

          wrongLength = false;
          expect(await loaders.byKey.loadMany(keys)).toEqual(keys.map((key) => ({ key })));
          expect(calls).toEqual([keys, keys]);
        }
      ),
      { numRuns }
    );
  });

  // @behaviour GQL-LOADER-010
  test('with one result per key, each Error result rejects only its own key and leaves only that key uncached', async () => {
    type Entry = 'value' | 'null' | 'error' | 'typeError' | 'errorLike';
    await fc.assert(
      fc.asyncProperty(
        fc.uniqueArray(fc.string(), { minLength: 1, maxLength: 8 }).chain((keys) =>
          fc.tuple(
            fc.constant(keys),
            fc.array(fc.constantFrom<Entry>('value', 'null', 'error', 'typeError', 'errorLike'), {
              minLength: keys.length,
              maxLength: keys.length,
            })
          )
        ),
        async ([keys, entries]) => {
          const entryOf = new Map(keys.map((key, i) => [key, entries[i]]));
          const errorOf = new Map(
            keys.map((key) => [
              key,
              entryOf.get(key) === 'typeError' ? new TypeError(`bad ${key}`) : new Error(`no ${key}`),
            ])
          );
          const isError = (key: string): boolean => entryOf.get(key) === 'error' || entryOf.get(key) === 'typeError';
          const resultOf = (key: string): unknown => {
            const entry = entryOf.get(key);
            if (entry === 'value') return { key };
            if (entry === 'null') return null;
            // Shaped like an error, but not an `Error` instance: an ordinary value.
            if (entry === 'errorLike') return { name: 'Error', message: `no ${key}` };
            return errorOf.get(key);
          };

          const calls: string[][] = [];
          let failing = true;
          const loaders = defineLoaders({
            byKey: async (batch: readonly string[]) => {
              calls.push([...batch]);
              return batch.map((key) => (failing ? resultOf(key) : { key }));
            },
          }).create();

          const settled = await Promise.all(keys.map((key) => settle(loaders.byKey.load(key))));
          keys.forEach((key, i) => {
            const result = settled[i] as Settled;
            expect({ key, ok: result.ok }).toEqual({ key, ok: !isError(key) });
            if (result.ok) {
              expect(result.value).toEqual(resultOf(key));
            } else {
              expect(result.error).toBe(errorOf.get(key));
            }
          });

          // Keys that resolved stay cached; only the rejected keys reach the batch function again.
          failing = false;
          const failed = keys.filter(isError);
          expect(await loaders.byKey.loadMany(keys)).toEqual(
            keys.map((key) => (isError(key) ? { key } : resultOf(key)))
          );
          expect(calls).toEqual(failed.length > 0 ? [keys, failed] : [keys]);
        }
      ),
      { numRuns }
    );
  });
});
