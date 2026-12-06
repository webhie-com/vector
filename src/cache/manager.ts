import { DEFAULT_CONFIG } from '../constants';
import type { CacheHandler, DefaultVectorTypes, GetCacheType, MemoryCacheOptions, VectorTypes } from '../types';
import { logger } from '../utils/logger';
import { parseUrl } from '../utils/url-parse';
import { isCachedResponseEnvelope, isInternalResponseEnvelope } from './envelope';

interface CacheEntry<T = unknown> {
  value: T;
  expires: number;
  /** Estimated byte size of the cached entry (envelope body + headers, or serialized payload). */
  bytes: number;
  /** True for internal immutable values (CachedResponseEnvelope or primitives) that skip structuredClone. */
  skipClone: boolean;
}

interface InflightEntry {
  promise: Promise<unknown>;
  invalidated: boolean;
}

interface CacheHandlerWithSet extends CacheHandler {
  set?: (key: string, value: unknown, ttl: number) => Promise<void> | void;
}

function isValidTtl(ttl: number): boolean {
  return typeof ttl === 'number' && Number.isFinite(ttl) && ttl > 0;
}

function isImmutablePrimitive(value: unknown): boolean {
  return (
    value === null ||
    typeof value === 'string' ||
    typeof value === 'number' ||
    typeof value === 'boolean' ||
    typeof value === 'undefined' ||
    typeof value === 'bigint'
  );
}

function estimateEntryBytes(value: unknown, isInternalEnvelope: boolean): number {
  if (isInternalEnvelope || isCachedResponseEnvelope(value)) {
    const envelope = value as { body: string; headers: [string, string][] };
    let bytes = Buffer.byteLength(envelope.body, 'utf8');
    for (const [name, headerValue] of envelope.headers) {
      bytes += Buffer.byteLength(name, 'utf8') + Buffer.byteLength(headerValue, 'utf8');
    }
    return bytes;
  }
  if (typeof value === 'string') {
    return Buffer.byteLength(value, 'utf8');
  }
  if (value instanceof ArrayBuffer || ArrayBuffer.isView(value)) {
    return value.byteLength;
  }
  try {
    const serialized = JSON.stringify(value);
    return serialized ? Buffer.byteLength(serialized, 'utf8') : 0;
  } catch {
    return 0;
  }
}

/**
 * Derives a cache identity from an auth user payload: `id`, then `sub`, then `userId`, stringified.
 * Returns `null` when none of those claims is present, so callers can distinguish
 * "no identity" from `anonymous`.
 */
export function identifyCacheUser(authUser: unknown): string | null {
  if (!authUser || typeof authUser !== 'object') {
    return null;
  }

  const user = authUser as { id?: unknown; sub?: unknown; userId?: unknown };
  if (user.id !== null && user.id !== undefined) {
    return String(user.id);
  }
  if (user.sub !== null && user.sub !== undefined) {
    return String(user.sub);
  }
  if (user.userId !== null && user.userId !== undefined) {
    return String(user.userId);
  }
  return null;
}

export class CacheManager<TTypes extends VectorTypes = DefaultVectorTypes> {
  private cacheHandler: CacheHandler | null = null;
  private memoryCache: Map<string, CacheEntry> = new Map();
  private cleanupInterval: Timer | null = null;
  private inflight: Map<string, InflightEntry> = new Map();
  private clearGeneration = 0;
  private maxEntries: number;
  private maxBytes: number | null;
  private totalBytes = 0;
  private cloneWarned = false;

  constructor(options: MemoryCacheOptions = {}) {
    this.maxEntries =
      typeof options.maxEntries === 'number' && Number.isFinite(options.maxEntries)
        ? Math.max(1, Math.floor(options.maxEntries))
        : DEFAULT_CONFIG.CACHE_MAX_ENTRIES;
    this.maxBytes =
      typeof options.maxBytes === 'number' && Number.isFinite(options.maxBytes) && options.maxBytes > 0
        ? Math.max(1, Math.floor(options.maxBytes))
        : null;
  }

  /** Applies memory-cache limits from loaded config; evicts immediately when bounds shrink. */
  configure(options?: MemoryCacheOptions): void {
    if (!options) {
      return;
    }
    if (typeof options.maxEntries === 'number' && Number.isFinite(options.maxEntries)) {
      this.maxEntries = Math.max(1, Math.floor(options.maxEntries));
    }
    if (options.maxBytes !== undefined && typeof options.maxBytes === 'number' && Number.isFinite(options.maxBytes)) {
      this.maxBytes = options.maxBytes > 0 ? Math.max(1, Math.floor(options.maxBytes)) : null;
    }
    this.evict();
  }

  /** Number of in-memory entries (including not-yet-swept expired ones). */
  get size(): number {
    return this.memoryCache.size;
  }

  setCacheHandler(handler: CacheHandler) {
    this.cacheHandler = handler;
  }

  clearCacheHandler() {
    this.cacheHandler = null;
  }

  async get<T = GetCacheType<TTypes>>(
    key: string,
    factory: () => Promise<T>,
    ttl: number = DEFAULT_CONFIG.CACHE_TTL
  ): Promise<T> {
    if (!isValidTtl(ttl)) {
      return factory();
    }

    if (this.cacheHandler) {
      return this.cacheHandler(key, factory, ttl) as Promise<T>;
    }

    return this.getFromMemoryCache(key, factory, ttl);
  }

  private async getFromMemoryCache<T>(key: string, factory: () => Promise<T>, ttl: number): Promise<T> {
    const now = Date.now();
    const cached = this.memoryCache.get(key);

    if (this.isCacheValid(cached, now)) {
      this.touch(key, cached);
      return cached.skipClone ? (cached.value as T) : this.cloneCachedValue(cached.value as T);
    }

    // Deduplicate concurrent requests for the same key (cache stampede prevention)
    const existingInflight = this.inflight.get(key);
    if (existingInflight) {
      const inflightValue = (await existingInflight.promise) as T;
      return this.cloneCachedValue(inflightValue);
    }

    const generation = this.clearGeneration;
    const inflightEntry: InflightEntry = {
      promise: undefined as unknown as Promise<unknown>,
      invalidated: false,
    };

    const promise = (async () => {
      const value = await factory();
      if (!inflightEntry.invalidated && this.clearGeneration === generation) {
        this.setInMemoryCache(key, value, ttl);
      }
      return value;
    })();

    inflightEntry.promise = promise;
    this.inflight.set(key, inflightEntry);
    try {
      return this.cloneCachedValue(await promise);
    } finally {
      if (this.inflight.get(key) === inflightEntry) {
        this.inflight.delete(key);
      }
    }
  }

  private isCacheValid(entry: CacheEntry | undefined, now: number): entry is CacheEntry {
    return entry !== undefined && entry.expires > now;
  }

  /** Moves an existing entry to the end of the Map so insertion order tracks recency (LRU). */
  private touch(key: string, entry: CacheEntry): void {
    if (this.memoryCache.size <= 1) {
      return;
    }
    this.memoryCache.delete(key);
    this.memoryCache.set(key, entry);
  }

  private setInMemoryCache(key: string, value: unknown, ttl: number): void {
    if (!isValidTtl(ttl)) {
      return;
    }

    const isInternalEnvelope = isInternalResponseEnvelope(value);
    const bytes = estimateEntryBytes(value, isInternalEnvelope);
    const previous = this.memoryCache.get(key);
    if (previous) {
      this.totalBytes -= previous.bytes;
      this.memoryCache.delete(key);
    }

    // Skip storing an entry that by itself exceeds `maxBytes` so it never wipes existing entries.
    if (this.maxBytes !== null && bytes > this.maxBytes) {
      return;
    }

    const skipClone = isInternalEnvelope || isImmutablePrimitive(value);
    const expires = Date.now() + ttl * 1000;
    this.memoryCache.set(key, {
      value: skipClone ? value : this.cloneForStore(value),
      expires,
      bytes,
      skipClone,
    });
    this.totalBytes += bytes;

    this.evict();
    this.scheduleCleanup();
  }

  /** Bounded LRU: drop oldest (least recently used) entries when counts or bytes exceed limits. */
  private evict(): void {
    while (this.memoryCache.size > this.maxEntries) {
      const oldest = this.memoryCache.keys().next();
      if (oldest.done) {
        return;
      }
      const entry = this.memoryCache.get(oldest.value);
      if (entry) {
        this.totalBytes -= entry.bytes;
      }
      this.memoryCache.delete(oldest.value);
    }

    if (this.maxBytes !== null) {
      while (this.memoryCache.size > 0 && this.totalBytes > this.maxBytes) {
        const oldest = this.memoryCache.keys().next();
        if (oldest.done) {
          return;
        }
        const entry = this.memoryCache.get(oldest.value);
        if (entry) {
          this.totalBytes -= entry.bytes;
        }
        this.memoryCache.delete(oldest.value);
      }
    }
  }

  private cloneForStore<T>(value: T): T {
    return this.cloneValue(value);
  }

  private cloneCachedValue<T>(value: T): T {
    return this.cloneValue(value);
  }

  /**
   * Deep-copies plain values on store AND read so callers never share mutable references
   * to a cached object. Values structuredClone cannot handle (functions, symbols) are
   * passed through by reference with a one-time warning.
   */
  private cloneValue<T>(value: T): T {
    if (isImmutablePrimitive(value) || isInternalResponseEnvelope(value)) {
      return value;
    }
    try {
      return structuredClone(value);
    } catch {
      if (!this.cloneWarned) {
        this.cloneWarned = true;
        logger.warn(
          '[vector] cache value is not structured-cloneable (e.g. contains functions); it is stored and returned by reference'
        );
      }
      return value;
    }
  }

  private scheduleCleanup(): void {
    if (this.cleanupInterval) return;

    const timer = setInterval(() => {
      this.cleanupExpired();
    }, 60000); // Clean up every minute
    if (typeof timer.unref === 'function') {
      timer.unref();
    }
    this.cleanupInterval = timer;
  }

  private cleanupExpired(): void {
    const now = Date.now();
    for (const [key, entry] of this.memoryCache.entries()) {
      if (entry.expires <= now) {
        this.totalBytes -= entry.bytes;
        this.memoryCache.delete(key);
      }
    }

    if (this.memoryCache.size === 0 && this.cleanupInterval) {
      clearInterval(this.cleanupInterval);
      this.cleanupInterval = null;
    }
  }

  clear(): void {
    this.clearGeneration += 1;
    for (const entry of this.inflight.values()) {
      entry.invalidated = true;
    }
    this.inflight.clear();
    this.memoryCache.clear();
    this.totalBytes = 0;
    if (this.cleanupInterval) {
      clearInterval(this.cleanupInterval);
      this.cleanupInterval = null;
    }
  }

  async set<T = GetCacheType<TTypes>>(key: string, value: T, ttl: number = DEFAULT_CONFIG.CACHE_TTL): Promise<void> {
    if (!isValidTtl(ttl)) {
      return;
    }

    if (this.cacheHandler) {
      const handlerWithSet = this.cacheHandler as CacheHandlerWithSet;
      if (typeof handlerWithSet.set === 'function') {
        await handlerWithSet.set(key, value, ttl);
        return;
      }

      // A plain CacheHandler only exposes get-or-compute semantics: if `key` is already
      // cached externally, the handler returns the existing entry without calling `factory`.
      let factoryInvoked = false;
      await this.cacheHandler(
        key,
        async () => {
          factoryInvoked = true;
          return value;
        },
        ttl
      );
      if (!factoryInvoked) {
        logger.warn(
          `[vector] CacheManager.set("${key}") did not overwrite an existing entry because the custom cacheHandler only implements get-or-compute; attach a .set(key, value, ttl) method to support direct writes`
        );
      }
      return;
    }

    const inflightEntry = this.inflight.get(key);
    if (inflightEntry) {
      inflightEntry.invalidated = true;
      this.inflight.delete(key);
    }

    this.setInMemoryCache(key, value, ttl);
  }

  delete(key: string): boolean {
    const inflightEntry = this.inflight.get(key);
    if (inflightEntry) {
      inflightEntry.invalidated = true;
      this.inflight.delete(key);
    }

    const entry = this.memoryCache.get(key);
    if (!entry) {
      return false;
    }
    this.totalBytes -= entry.bytes;
    return this.memoryCache.delete(key);
  }

  has(key: string): boolean {
    const entry = this.memoryCache.get(key);
    if (!entry) return false;

    if (entry.expires <= Date.now()) {
      this.totalBytes -= entry.bytes;
      this.memoryCache.delete(key);
      return false;
    }

    return true;
  }

  generateKey(
    request: Request & { _parsedUrl?: URL },
    options?: { authUser?: unknown; routing?: { pathname: string; search: string } }
  ): string {
    // VEC-16: honor `_parsedUrl` or pre-parsed routing info before reaching for `new URL`.
    let pathname: string;
    let search: string;
    if (options?.routing) {
      pathname = options.routing.pathname;
      search = options.routing.search;
    } else {
      const url = request._parsedUrl ?? parseUrl(request.url);
      pathname = url.pathname;
      search = url.search;
    }
    const userId = identifyCacheUser(options?.authUser) ?? 'anonymous';
    return `${request.method}:${pathname}:${search}:${userId}`;
  }
}
