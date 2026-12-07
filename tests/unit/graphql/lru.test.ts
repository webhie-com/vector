import { describe, expect, it } from 'bun:test';
import { LruCache } from '../../../src/graphql/lru';

describe('LruCache', () => {
  it('stores, retrieves, and tracks size up to capacity', () => {
    const cache = new LruCache<string, number>(3);
    expect(cache.size).toBe(0);
    expect(cache.get('missing')).toBeUndefined();

    cache.set('a', 1);
    cache.set('b', 2);
    cache.set('c', 3);

    expect(cache.size).toBe(3);
    expect(cache.get('a')).toBe(1);
    expect(cache.get('b')).toBe(2);
    expect(cache.get('c')).toBe(3);
  });

  it('evicts the least recently used entry and refreshes recency on get and set', () => {
    const cache = new LruCache<string, number>(3);
    cache.set('a', 1);
    cache.set('b', 2);
    cache.set('c', 3);

    // Access 'a' so 'b' becomes least recently used.
    expect(cache.get('a')).toBe(1);

    cache.set('d', 4);
    expect(cache.size).toBe(3);
    expect(cache.get('b')).toBeUndefined();
    expect(cache.get('a')).toBe(1);
    expect(cache.get('c')).toBe(3);
    expect(cache.get('d')).toBe(4);

    // Updating an existing key refreshes its recency without evicting.
    cache.set('a', 10);
    cache.set('e', 5);
    expect(cache.size).toBe(3);
    expect(cache.get('c')).toBeUndefined();
    expect(cache.get('a')).toBe(10);
    expect(cache.get('d')).toBe(4);
    expect(cache.get('e')).toBe(5);
  });

  it('cleanly disables storage when max <= 0 or NaN', () => {
    for (const disabledMax of [0, -1, -100, Number.NaN]) {
      const cache = new LruCache<string, string>(disabledMax);
      cache.set('a', 'value');
      expect(cache.size).toBe(0);
      expect(cache.get('a')).toBeUndefined();
      cache.clear();
      expect(cache.size).toBe(0);
    }
  });

  it('handles max = 1, fractional max, Infinity, undefined values, and clear()', () => {
    const single = new LruCache<string, number | undefined>(1);
    single.set('u', undefined);
    expect(single.size).toBe(1);
    expect(single.get('u')).toBeUndefined();

    single.set('x', 42);
    expect(single.size).toBe(1);
    expect(single.get('x')).toBe(42);
    single.clear();
    expect(single.size).toBe(0);
    expect(single.get('x')).toBeUndefined();

    const fractional = new LruCache<string, number>(2.9);
    fractional.set('a', 1);
    fractional.set('b', 2);
    fractional.set('c', 3);
    expect(fractional.size).toBe(2);
    expect(fractional.get('a')).toBeUndefined();

    const unbounded = new LruCache<string, number>(Number.POSITIVE_INFINITY);
    unbounded.set('k1', 1);
    unbounded.set('k2', 2);
    expect(unbounded.size).toBe(2);
    expect(unbounded.get('k1')).toBe(1);
  });
});
