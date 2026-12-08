import { RedisClient, type RedisOptions } from 'bun';
import type { CacheHandler } from '../types';

export type { CacheHandler };

/** Minimal typed view of the `Bun.redis` default client, accessed only lazily. */
interface BunWithRedis {
  redis: RedisClient;
}

export interface RedisCacheOptions {
  /**
   * Reuse an existing native `RedisClient` (or `Bun.redis`) instead of creating one. The adapter
   * never closes or replaces it; it only applies `commandTimeoutMs` and the circuit breaker.
   */
  client?: RedisClient;
  /** Connection URL for a lazily created `new RedisClient(url, options)`. */
  url?: string;
  /** Options for the lazily created `RedisClient` (ignored with `client`). */
  options?: RedisOptions;
  /** Namespace prepended to every key (e.g. `'vector:'`). */
  keyPrefix?: string;
  /** Invoked with any Redis error when the adapter fails open; never on factory errors. */
  onError?: (error: unknown) => void;
  /**
   * Cap on each Redis command, in milliseconds (default `250`). A command that takes longer counts
   * as a failure: the request is served by `factory()`, the timeout error goes to `onError`, and
   * the circuit opens. A cache miss can send two commands (`GET`, then `SET`), each capped.
   * Must be greater than 0 and at most 2 147 483 647; otherwise `createRedisCache()` throws a
   * `RangeError`.
   */
  commandTimeoutMs?: number;
  /**
   * Milliseconds Redis is skipped after a failure (default `1000`). Any Redis error opens the
   * circuit: a timeout, a lost connection, or an error reply such as `WRONGTYPE` or `OOM`. While it
   * is open, lookups go straight to `factory()` and writes are dropped. Then a single command
   * probes Redis: success closes the circuit, and each failed probe doubles the wait, capped at
   * 30 000 ms (a `retryAfterMs` above 30 000 is used for every wait and never doubles). Before each
   * probe, a client the adapter created is closed and replaced with a new one; without `client`,
   * `url` or `options`, the adapter moves from `Bun.redis` (left open) to its own
   * `new RedisClient()`. Must be greater than 0 and at most 2 147 483 647; otherwise
   * `createRedisCache()` throws a `RangeError`.
   */
  retryAfterMs?: number;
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

const DEFAULT_COMMAND_TIMEOUT_MS = 250;
const DEFAULT_RETRY_AFTER_MS = 1000;
const MAX_RETRY_AFTER_MS = 30_000;
/** The largest delay `setTimeout` honours; Bun turns anything else (0, NaN, Infinity, ...) into 1 ms. */
const MAX_TIMER_MS = 2_147_483_647;

/** Returns `value` (or `fallback` when unset) after checking it is a usable number of milliseconds. */
function milliseconds(name: string, value: number | undefined, fallback: number): number {
  if (value === undefined) {
    return fallback;
  }
  if (typeof value !== 'number' || !(value > 0 && value <= MAX_TIMER_MS)) {
    throw new RangeError(
      `createRedisCache: ${name} must be a number of milliseconds greater than 0 and at most ${MAX_TIMER_MS} (got ${String(value)})`
    );
  }
  return value;
}

/** What a command resolves to, instead of calling Redis, while the circuit is open. */
const SKIPPED = Symbol('skipped');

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
 * Each Redis command is capped at `commandTimeoutMs`: a slower command counts as a failure, and
 * after any failure a circuit breaker skips Redis for `retryAfterMs` before probing it again
 * (see `RedisCacheOptions`).
 *
 * No Redis connection is created at import time: the default `Bun.redis` client (or a
 * `new RedisClient(url, options)`) is instantiated on first use, so the module
 * tree-shakes cleanly when the subpath export is unused. Call `handler.close()` to
 * close a lazily created client on shutdown.
 */
export function createRedisCache(options: RedisCacheOptions = {}): RedisCacheHandler {
  const keyPrefix = options.keyPrefix ?? '';
  const onError = options.onError;
  const commandTimeoutMs = milliseconds('commandTimeoutMs', options.commandTimeoutMs, DEFAULT_COMMAND_TIMEOUT_MS);
  const retryAfterMs = milliseconds('retryAfterMs', options.retryAfterMs, DEFAULT_RETRY_AFTER_MS);
  const maxRetryAfterMs = Math.max(retryAfterMs, MAX_RETRY_AFTER_MS);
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

  // Before a probe, swap a client the adapter chose for a fresh one: Bun's client stays failed
  // once it gives up reconnecting. `Bun.redis` is shared with the rest of the app, so it is
  // left open. A supplied `client` is never touched.
  const replaceClient = (): void => {
    if (options.client) {
      return;
    }
    const stale = ownsClient ? client : null;
    client = new RedisClient(options.url, options.options);
    ownsClient = true;
    stale?.close();
  };

  const withTimeout = <T>(command: Promise<T>): Promise<T> => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(
        () => reject(new Error(`Redis command timed out after ${commandTimeoutMs} ms`)),
        commandTimeoutMs
      );
    });
    return Promise.race([command, timeout]).finally(() => clearTimeout(timer));
  };

  // Circuit breaker: a failure opens the circuit until `retryAt`; the first command after that is
  // the only probe, and its outcome closes the circuit or reopens it for twice as long.
  let circuitOpen = false;
  let probing = false;
  let retryAt = 0;
  let retryDelayMs = retryAfterMs;

  const command = async <T>(send: (redis: RedisClient) => Promise<T>): Promise<T | typeof SKIPPED> => {
    const probe = circuitOpen;
    if (probe) {
      if (probing || performance.now() < retryAt) {
        return SKIPPED;
      }
      probing = true;
    }
    try {
      if (probe) {
        replaceClient();
      }
      const result = await withTimeout(send(getClient()));
      if (probe) {
        circuitOpen = false;
        retryDelayMs = retryAfterMs;
      }
      return result;
    } catch (error) {
      // A concurrent command failing while the circuit is already open is the same outage.
      if (probe || !circuitOpen) {
        circuitOpen = true;
        retryAt = performance.now() + retryDelayMs;
        retryDelayMs = Math.min(retryDelayMs * 2, maxRetryAfterMs);
      }
      throw error;
    } finally {
      if (probe) {
        probing = false;
      }
    }
  };

  const reportError = (error: unknown): void => {
    if (onError) {
      onError(error);
    }
  };

  const readValue = async (redisKey: string): Promise<unknown> => {
    const raw = await command((redis) => redis.get(redisKey));
    return raw === null || raw === SKIPPED ? undefined : JSON.parse(raw);
  };

  const writeValue = async (redisKey: string, value: unknown, ttl: number): Promise<void> => {
    const expiryMs = Math.max(1, Math.round(ttl * 1000));
    const payload = JSON.stringify(value);
    await command((redis) =>
      expiryMs % 1000 === 0
        ? redis.set(redisKey, payload, 'EX', expiryMs / 1000)
        : redis.set(redisKey, payload, 'PX', expiryMs)
    );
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
