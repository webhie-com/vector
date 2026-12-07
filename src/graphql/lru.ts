/**
 * Fixed-shape bounded LRU cache backed by JavaScript `Map` insertion order.
 *
 * Setting `max <= 0` (or `NaN`) cleanly disables storage without throwing.
 */
export class LruCache<K, V> {
  private readonly max: number;
  private readonly map: Map<K, V>;

  constructor(max: number) {
    this.max = max > 0 ? (Number.isFinite(max) ? Math.floor(max) : Number.POSITIVE_INFINITY) : 0;
    this.map = new Map<K, V>();
  }

  get size(): number {
    return this.map.size;
  }

  get(key: K): V | undefined {
    if (this.max === 0) {
      return undefined;
    }
    const value = this.map.get(key);
    if (value === undefined && !this.map.has(key)) {
      return undefined;
    }
    this.map.delete(key);
    this.map.set(key, value as V);
    return value;
  }

  set(key: K, value: V): void {
    if (this.max === 0) {
      return;
    }
    if (this.map.has(key)) {
      this.map.delete(key);
    } else if (this.map.size >= this.max) {
      const oldest = this.map.keys().next();
      if (!oldest.done) {
        this.map.delete(oldest.value);
      }
    }
    this.map.set(key, value);
  }

  clear(): void {
    this.map.clear();
  }
}
