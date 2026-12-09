/**
 * Request-scoped typed batching loaders for `vector-framework/graphql`.
 *
 * Pure zero-dependency implementation: imports nothing from `graphql`,
 * `src/core/*`, or router internals, so it is completely safe across all
 * bundle boundaries and checkpoint child processes.
 */

export type LoaderBatchFn<K = string, V = unknown> = (keys: readonly K[]) => Promise<readonly (V | null | undefined)[]>;

export type AnyLoaderBatchFn = (keys: never[]) => Promise<readonly unknown[]>;

export type LoaderDefinitions = Record<string, AnyLoaderBatchFn>;

export type LoaderKey<F> = F extends (...args: never[]) => Promise<readonly unknown[]>
  ? Required<Parameters<F>> extends readonly [readonly (infer K)[], ...unknown[]]
    ? K
    : string
  : string;

/**
 * Drops `Error` types from a batch entry type, since an `Error` entry rejects its `load()`. A type
 * counts as an `Error` when it is assignable to `Error` and has `stack`, as `Error` and its
 * subclasses do, so a row type that merely has `name` and `message` fields is kept.
 */
type WithoutErrors<V> = V extends Error ? ('stack' extends keyof V ? never : V) : V;

export type LoaderValue<F> = F extends AnyLoaderBatchFn
  ? F extends (keys: never[]) => Promise<readonly (infer V)[]>
    ? WithoutErrors<Exclude<V, undefined | null>>
    : never
  : never;

export interface Loader<K = string, V = unknown> {
  load(key: K): Promise<Exclude<V, undefined> | null>;
  loadMany(keys: readonly K[]): Promise<(Exclude<V, undefined> | null)[]>;
}

export type Loaders<S extends { [Name in keyof S]: AnyLoaderBatchFn }> = {
  -readonly [Name in keyof S]: Loader<LoaderKey<S[Name]>, LoaderValue<S[Name]>>;
};

export interface LoaderDefinitionSet<S extends { [Name in keyof S]: AnyLoaderBatchFn }> {
  readonly defs: Readonly<S>;
  create(): Loaders<S>;
}

interface PendingEntry<K, R> {
  readonly key: K;
  readonly promise: Promise<R>;
  readonly resolve: (value: R) => void;
  readonly reject: (reason: unknown) => void;
}

/** `1 key`, `2 keys`. */
const count = (n: number, noun: string): string => `${n} ${noun}${n === 1 ? '' : 's'}`;

function createLoader<K, V>(name: string, batchFn: LoaderBatchFn<K, V>): Loader<K, V> {
  type Result = Exclude<V, undefined> | null;

  const cache = new Map<K, Promise<Result>>();
  let pendingBatch: PendingEntry<K, Result>[] = [];
  let scheduled = false;

  const failBatch = (batch: readonly PendingEntry<K, Result>[], error: unknown): void => {
    for (const entry of batch) {
      if (cache.get(entry.key) === entry.promise) {
        cache.delete(entry.key);
      }
    }
    for (const entry of batch) {
      entry.reject(error);
    }
  };

  const dispatch = (): void => {
    const batch = pendingBatch;
    pendingBatch = [];
    scheduled = false;

    const keys = batch.map((entry) => entry.key);

    let batchPromise: Promise<readonly (V | null | undefined)[]>;
    try {
      batchPromise = batchFn(keys);
    } catch (error) {
      failBatch(batch, error);
      return;
    }

    Promise.resolve(batchPromise).then(
      (results) => {
        if (!Array.isArray(results)) {
          const actualType = results === null ? 'null' : typeof results;
          failBatch(
            batch,
            new TypeError(`Loader "${name}" batch function must resolve to an array, received ${actualType}`)
          );
          return;
        }

        // Results are matched to keys by position, which is only sound with exactly one result per key.
        if (results.length !== batch.length) {
          failBatch(
            batch,
            new Error(
              `Loader "${name}" batch function returned ${count(results.length, 'result')} for ${count(batch.length, 'key')}; it must return one result per key, in key order`
            )
          );
          return;
        }

        batch.forEach((entry, index) => {
          const rawValue = results[index];
          if (rawValue instanceof Error) {
            failBatch([entry], rawValue);
          } else {
            entry.resolve((rawValue === undefined ? null : rawValue) as Result);
          }
        });
      },
      (error: unknown) => {
        failBatch(batch, error);
      }
    );
  };

  const load = (key: K): Promise<Result> => {
    const cached = cache.get(key);
    if (cached !== undefined) {
      return cached;
    }

    let resolve!: (value: Result) => void;
    let reject!: (reason: unknown) => void;
    const promise = new Promise<Result>((res, rej) => {
      resolve = res;
      reject = rej;
    });

    cache.set(key, promise);
    pendingBatch.push({ key, promise, resolve, reject });

    if (!scheduled) {
      scheduled = true;
      queueMicrotask(dispatch);
    }

    return promise;
  };

  const loadMany = (keys: readonly K[]): Promise<Result[]> => {
    if (keys.length === 0) {
      return Promise.resolve([]);
    }
    return Promise.all(keys.map((key) => load(key)));
  };

  return { load, loadMany };
}

/**
 * Defines a reusable set of typed, request-scoped batch loaders.
 *
 * Call `create()` once per request to obtain isolated loader instances with
 * fresh per-request caches and microtask batching.
 */
export function defineLoaders<S extends Record<string, LoaderBatchFn<string, unknown>>>(
  defs: S
): LoaderDefinitionSet<S>;
export function defineLoaders<S extends { [Name in keyof S]: LoaderBatchFn<string, unknown> | AnyLoaderBatchFn }>(
  defs: S
): LoaderDefinitionSet<S>;
export function defineLoaders<S extends { [Name in keyof S]: LoaderBatchFn<string, unknown> | AnyLoaderBatchFn }>(
  defs: S
): LoaderDefinitionSet<S> {
  if (!defs || typeof defs !== 'object' || Array.isArray(defs)) {
    throw new TypeError('defineLoaders expects an object mapping loader names to batch functions');
  }

  const entries: Array<readonly [string, LoaderBatchFn<unknown, unknown>]> = [];
  const frozenDefs: Record<string, AnyLoaderBatchFn> = {};

  for (const name of Object.keys(defs)) {
    const batchFn = (defs as Record<string, unknown>)[name];
    if (typeof batchFn !== 'function') {
      throw new TypeError(`Loader "${name}" must be a batch function`);
    }
    const typedFn = batchFn as LoaderBatchFn<unknown, unknown>;
    entries.push([name, typedFn]);
    Object.defineProperty(frozenDefs, name, {
      value: typedFn,
      enumerable: true,
      writable: false,
      configurable: false,
    });
  }

  Object.freeze(frozenDefs);

  const create = (): Loaders<S> => {
    const loaders: Record<string, Loader<unknown, unknown>> = {};
    for (const [name, batchFn] of entries) {
      Object.defineProperty(loaders, name, {
        value: createLoader(name, batchFn),
        enumerable: true,
        writable: true,
        configurable: true,
      });
    }
    return loaders as Loaders<S>;
  };

  return Object.freeze({
    defs: frozenDefs as Readonly<S>,
    create,
  });
}
