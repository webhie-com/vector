import { RedisClient, type RedisOptions } from 'bun';
import type { CacheHandler } from '../types';

export type { CacheHandler };

/** Minimal typed view of the `Bun.redis` default client, accessed only lazily. */
interface BunWithRedis {
  redis: RedisClient;
}

export interface RedisCacheOptions {
  /** Reuse an existing native `RedisClient` (or `Bun.redis`) instead of creating one. */
  client?: RedisClient;
  /** Connection URL for a lazily created `new RedisClient(url, options)`. */
  url?: string;
  /** Options for the lazily created `RedisClient` (ignored with `client`). */
  options?: RedisOptions;
  /** Namespace prepended to every key (e.g. `'vector:'`). */
  keyPrefix?: string;
  /** Invoked with any Redis error when the adapter fails open; never on factory errors. */
  onError?: (error: unknown) => void;
}

export interface RedisCacheHandler extends CacheHandler {
  /** Directly writes a value to Redis with the configured `keyPrefix` and TTL (used by `CacheManager.set()`). */
  set(key: string, value: unknown, ttl: number): Promise<void>;
  /** Closes the lazily created `RedisClient` if owned by this adapter; no-op for an external `client` or `Bun.redis`. */
  close(): Promise<void>;
}

interface InflightEntry {
  promise: Promise<unknown>;
  invalidated: boolean;
}

function isValidTtl(ttl: number): boolean {
  return typeof ttl === 'number' && Number.isFinite(ttl) && ttl > 0;
}

function cloneInflightValue<T>(value: T): T {
  try {
    return structuredClone(value);
  } catch {
    return value;
  }
}

/**
 * Zero-dependency `CacheHandler` backed by Bun's native `Bun.redis` / `RedisClient`.
 *
 * Stores VEC-10 serializable envelopes (`JSON.stringify`/`JSON.parse`) with an `EX`/`PX`
 * TTL derived from the handler's `ttl` seconds. Concurrent misses for the same key are
 * coalesced into one `factory()` call, and any Redis error fails open: `factory()` is
 * invoked and the fresh value served, with the error reported to `onError`.
 *
 * No Redis connection is created at import time: the default `Bun.redis` client (or a
 * `new RedisClient(url, options)`) is instantiated on first use, so the module
 * tree-shakes cleanly when the subpath export is unused. Call `handler.close()` to
 * close a lazily created client on shutdown.
 */
export function createRedisCache(options: RedisCacheOptions = {}): RedisCacheHandler {
  const keyPrefix = options.keyPrefix ?? '';
  const onError = options.onError;
  const inflight = new Map<string, InflightEntry>();

  let client: RedisClient | null = options.client ?? null;
  let ownsClient = false;
  const getClient = (): RedisClient => {
    if (!client) {
      if (options.url !== undefined || options.options !== undefined) {
        client = new RedisClient(options.url, options.options);
        ownsClient = true;
      } else {
        client = (Bun as unknown as BunWithRedis).redis;
      }
    }
    return client;
  };

  const reportError = (error: unknown): void => {
    if (onError) {
      onError(error);
    }
  };

  const readValue = async (redisKey: string): Promise<unknown> => {
    const raw = await getClient().get(redisKey);
    return raw === null ? undefined : JSON.parse(raw);
  };

  const writeValue = async (redisKey: string, value: unknown, ttl: number): Promise<void> => {
    const expiryMs = Math.max(1, Math.round(ttl * 1000));
    if (expiryMs % 1000 === 0) {
      await getClient().set(redisKey, JSON.stringify(value), 'EX', expiryMs / 1000);
      return;
    }
    await getClient().set(redisKey, JSON.stringify(value), 'PX', expiryMs);
  };

  const lookup: CacheHandler = async (key, factory, ttl) => {
    if (!isValidTtl(ttl)) {
      return factory();
    }

    const redisKey = keyPrefix + key;

    const existing = inflight.get(redisKey);
    if (existing) {
      return cloneInflightValue(await existing.promise);
    }

    const entry: InflightEntry = {
      promise: undefined as unknown as Promise<unknown>,
      invalidated: false,
    };

    const promise = (async (): Promise<unknown> => {
      let cached: unknown;
      try {
        cached = await readValue(redisKey);
      } catch (error) {
        reportError(error);
        cached = undefined;
      }
      if (cached !== undefined) {
        return cached;
      }

      // `UncacheableResult` and other factory errors propagate untouched: nothing is stored.
      const value = await factory();

      if (!entry.invalidated) {
        try {
          await writeValue(redisKey, value, ttl);
        } catch (error) {
          reportError(error);
        }
      }
      return value;
    })();

    entry.promise = promise;
    inflight.set(redisKey, entry);
    try {
      return cloneInflightValue(await promise);
    } finally {
      if (inflight.get(redisKey) === entry) {
        inflight.delete(redisKey);
      }
    }
  };

  const handler: RedisCacheHandler = Object.assign(lookup, {
    async set(key: string, value: unknown, ttl: number): Promise<void> {
      if (!isValidTtl(ttl)) {
        return;
      }
      const redisKey = keyPrefix + key;
      const existing = inflight.get(redisKey);
      if (existing) {
        existing.invalidated = true;
        inflight.delete(redisKey);
      }
      try {
        await writeValue(redisKey, value, ttl);
      } catch (error) {
        reportError(error);
      }
    },
    async close(): Promise<void> {
      if (ownsClient && client) {
        const owned = client;
        client = null;
        ownsClient = false;
        await owned.close();
      }
    },
  });

  return handler;
}
