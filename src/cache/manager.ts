import { DEFAULT_CONFIG } from '../constants';
import type { CacheHandler, DefaultVectorTypes, GetCacheType, MemoryCacheOptions, VectorTypes } from '../types';
import { logger } from '../utils/logger';
import { parseUrl } from '../utils/url-parse';
import { isCachedResponseEnvelope } from './envelope';

interface CacheEntry<T = unknown> {
  value: T;
  expires: number;
  /** Approximate body bytes for envelope values; 0 for everything else. */
  bytes: number;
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
  private inflight: Map<string, Promise<unknown>> = new Map();
  private maxEntries: number;
  private maxBytes: number | null;
  private totalBytes = 0;
  private cloneWarned = false;

  constructor(options: MemoryCacheOptions = {}) {
    this.maxEntries = Math.max(1, Math.floor(options.maxEntries ?? DEFAULT_CONFIG.CACHE_MAX_ENTRIES));
    this.maxBytes = options.maxBytes !== undefined && options.maxBytes > 0 ? Math.floor(options.maxBytes) : null;
  }

  /** Applies memory-cache limits from loaded config; evicts immediately when bounds shrink. */
  configure(options?: MemoryCacheOptions): void {
    if (!options) {
      return;
    }
    if (options.maxEntries !== undefined) {
      this.maxEntries = Math.max(1, Math.floor(options.maxEntries));
    }
    if (options.maxBytes !== undefined) {
      this.maxBytes = options.maxBytes > 0 ? Math.floor(options.maxBytes) : null;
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
    if (ttl <= 0) {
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
      this.touch(key);
      return this.cloneCachedValue(cached!.value as T);
    }

    // Deduplicate concurrent requests for the same key (cache stampede prevention)
    if (this.inflight.has(key)) {
      const inflightValue = (await this.inflight.get(key)!) as T;
      return this.cloneCachedValue(inflightValue);
    }

    const promise = (async () => {
      const value = await factory();
      this.setInMemoryCache(key, value, ttl);
      return value;
    })();

    this.inflight.set(key, promise);
    try {
      return await promise;
    } finally {
      this.inflight.delete(key);
    }
  }

  private isCacheValid(entry: CacheEntry | undefined, now: number): boolean {
    return entry !== undefined && entry.expires > now;
  }

  /** Moves an existing entry to the end of the Map so insertion order tracks recency (LRU). */
  private touch(key: string): void {
    const entry = this.memoryCache.get(key);
    if (!entry) {
      return;
    }
    this.memoryCache.delete(key);
    this.memoryCache.set(key, entry);
  }

  private setInMemoryCache(key: string, value: unknown, ttl: number): void {
    const previous = this.memoryCache.get(key);
    if (previous) {
      this.totalBytes -= previous.bytes;
      this.memoryCache.delete(key);
    }

    const expires = Date.now() + ttl * 1000;
    const bytes = isCachedResponseEnvelope(value) ? value.body.length : 0;
    this.memoryCache.set(key, { value: this.cloneForStore(value), expires, bytes });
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
      while (this.memoryCache.size > 1 && this.totalBytes > this.maxBytes) {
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
    this.memoryCache.clear();
    this.totalBytes = 0;
    if (this.cleanupInterval) {
      clearInterval(this.cleanupInterval);
      this.cleanupInterval = null;
    }
  }

  async set<T = GetCacheType<TTypes>>(key: string, value: T, ttl: number = DEFAULT_CONFIG.CACHE_TTL): Promise<void> {
    if (ttl <= 0) {
      return;
    }

    if (this.cacheHandler) {
      // Custom cache handler can implement its own set logic
      await this.cacheHandler(key, async () => value, ttl);
      return;
    }

    this.setInMemoryCache(key, value, ttl);
  }

  delete(key: string): boolean {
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
