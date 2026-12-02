import { DEFAULT_CONFIG } from '../constants';
import type { CacheHandler, DefaultVectorTypes, GetCacheType, VectorTypes } from '../types';

interface CacheEntry<T = any> {
  value: T;
  expires: number;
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
  if (user.id != null) {
    return String(user.id);
  }
  if (user.sub != null) {
    return String(user.sub);
  }
  if (user.userId != null) {
    return String(user.userId);
  }
  return null;
}

export class CacheManager<TTypes extends VectorTypes = DefaultVectorTypes> {
  private cacheHandler: CacheHandler | null = null;
  private memoryCache: Map<string, CacheEntry> = new Map();
  private cleanupInterval: Timer | null = null;
  private inflight: Map<string, Promise<any>> = new Map();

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

  private setInMemoryCache(key: string, value: any, ttl: number): void {
    const expires = Date.now() + ttl * 1000;
    this.memoryCache.set(key, { value: this.cloneForStore(value), expires });

    this.scheduleCleanup();
  }

  private cloneForStore<T>(value: T): T {
    if (value instanceof Response) {
      return value.clone() as unknown as T;
    }
    return value;
  }

  private cloneCachedValue<T>(value: T): T {
    if (value instanceof Response) {
      return value.clone() as unknown as T;
    }
    return value;
  }

  private scheduleCleanup(): void {
    if (this.cleanupInterval) return;

    const timer = setInterval(() => {
      this.cleanupExpired();
    }, 60000); // Clean up every minute
    if (typeof (timer as any).unref === 'function') {
      (timer as any).unref();
    }
    this.cleanupInterval = timer;
  }

  private cleanupExpired(): void {
    const now = Date.now();
    for (const [key, entry] of this.memoryCache.entries()) {
      if (entry.expires <= now) {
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
    return this.memoryCache.delete(key);
  }

  has(key: string): boolean {
    const entry = this.memoryCache.get(key);
    if (!entry) return false;

    if (entry.expires <= Date.now()) {
      this.memoryCache.delete(key);
      return false;
    }

    return true;
  }

  generateKey(request: Request & { _parsedUrl?: URL }, options?: { authUser?: any }): string {
    const url = request._parsedUrl ?? new URL(request.url);
    const userId = identifyCacheUser(options?.authUser) ?? 'anonymous';
    return `${request.method}:${url.pathname}:${url.search}:${userId}`;
  }
}
