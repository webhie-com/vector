/**
 * Fixed-shape bounded LRU cache backed by JavaScript `Map` insertion order.
 *
 * Setting `max <= 0` (or `NaN`) cleanly disables storage without throwing.
 *
 * Entries can also carry a weight (`addWeight`), such as the size of what they keep alive, and
 * `maxWeight` caps the total: past it, the least recently used weighted entries are dropped.
 */
export class LruCache<K, V> {
  private readonly max: number;
  private readonly maxWeight: number;
  private readonly map: Map<K, V>;
  /** Entries with a weight; the others weigh nothing. */
  private readonly weights = new Map<K, number>();
  private totalWeight = 0;

  constructor(max: number, maxWeight = Number.POSITIVE_INFINITY) {
    this.max = max > 0 ? (Number.isFinite(max) ? Math.floor(max) : Number.POSITIVE_INFINITY) : 0;
    this.maxWeight = maxWeight;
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
      this.delete(key);
    } else if (this.map.size >= this.max) {
      const oldest = this.map.keys().next();
      if (!oldest.done) {
        this.delete(oldest.value);
      }
    }
    this.map.set(key, value);
  }

  /**
   * Adds `weight` to the entry for `key`, if it is cached, then drops the least recently used other
   * weighted entries until the total is at most `maxWeight`. The entry itself stays, however heavy.
   */
  addWeight(key: K, weight: number): void {
    if (!this.map.has(key)) {
      return;
    }
    this.weights.set(key, (this.weights.get(key) ?? 0) + weight);
    this.totalWeight += weight;
    // `map` is in recency order, least recent first; `weights` is not.
    for (const candidate of this.map.keys()) {
      if (this.totalWeight <= this.maxWeight) {
        break;
      }
      if (candidate !== key && this.weights.has(candidate)) {
        this.delete(candidate);
      }
    }
  }

  clear(): void {
    this.map.clear();
    this.weights.clear();
    this.totalWeight = 0;
  }

  private delete(key: K): void {
    this.map.delete(key);
    const weight = this.weights.get(key);
    if (weight !== undefined) {
      this.weights.delete(key);
      this.totalWeight -= weight;
    }
  }
}
