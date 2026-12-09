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

  it('drops the least recently used weighted entries once the total weight passes maxWeight', () => {
    const cache = new LruCache<string, number>(10, 10);
    cache.set('a', 1);
    cache.addWeight('a', 4);
    cache.set('b', 2);
    cache.addWeight('b', 4);
    cache.set('plain', 0);
    cache.set('c', 3);
    // 'a' is now more recent than 'b'.
    expect(cache.get('a')).toBe(1);

    // 12 > 10: 'b' goes, the least recently used entry with a weight; 'plain' weighs nothing.
    cache.addWeight('c', 4);
    expect(cache.get('b')).toBeUndefined();
    expect([cache.get('a'), cache.get('plain'), cache.get('c')]).toEqual([1, 0, 3]);

    // An entry heavier than maxWeight on its own stays; every other weighted entry goes.
    cache.addWeight('c', 20);
    expect(cache.get('a')).toBeUndefined();
    expect([cache.get('plain'), cache.get('c')]).toEqual([0, 3]);

    // A new value for a key starts with no weight, and a key that is not cached gets none.
    cache.set('c', 30);
    cache.set('d', 4);
    cache.addWeight('d', 10);
    cache.addWeight('missing', 100);
    expect([cache.get('plain'), cache.get('c'), cache.get('d'), cache.size]).toEqual([0, 30, 4, 3]);
  });

  it('forgets the weight of entries evicted for space and of a cleared cache', () => {
    const cache = new LruCache<string, number>(2, 10);
    cache.set('a', 1);
    cache.addWeight('a', 8);
    cache.set('b', 2);
    cache.addWeight('b', 2);
    // 'a' is evicted for space, and its 8 with it: 2 + 8 fits, so 'b' stays.
    cache.set('c', 3);
    cache.addWeight('c', 8);
    expect([cache.get('a'), cache.get('b'), cache.get('c')]).toEqual([undefined, 2, 3]);

    cache.clear();
    cache.set('e', 5);
    cache.addWeight('e', 6);
    cache.set('f', 6);
    cache.addWeight('f', 4);
    expect([cache.get('e'), cache.get('f')]).toEqual([5, 6]);
  });
});
