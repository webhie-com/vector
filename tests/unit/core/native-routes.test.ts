// Which route paths Vector hands to Bun's native router (`Bun.serve({ routes })`). Moved from
// tests/integration/server/native-routes.test.ts (VEC-116): these are pure functions, so they are
// unit tests; the HTTP behaviour on both routers is covered in tests/integration/http/.
import { describe, expect, it } from 'bun:test';
import { isNativeCompatiblePath, selectNativePaths } from '../../../src/core/native-routes';

describe('isNativeCompatiblePath', () => {
  it('accepts plain segments and whole-segment params', () => {
    for (const path of ['/', '/health', '/users/:id', '/orders/:orderId/items/:itemId', '/v1.2/a-b_c~d']) {
      expect(isNativeCompatiblePath(path)).toBe(true);
    }
  });

  it('rejects syntax Bun matches differently', () => {
    for (const path of ['*', '/files/*', '/files/:path+', '/files/:name.json', '/users/', '/a/:x/:x', '/a%20b']) {
      expect(isNativeCompatiblePath(path)).toBe(false);
    }
  });
});

describe('selectNativePaths', () => {
  it('keeps routes where a static segment always wins', () => {
    const selected = selectNativePaths(['/hangars/rent', '/hangars/:hangarId', '/hangars/:hangarId/design']);
    expect([...selected].sort()).toEqual(['/hangars/:hangarId', '/hangars/:hangarId/design', '/hangars/rent']);
  });

  it('leaves crossing patterns and everything overlapping them on the JS router', () => {
    const selected = selectNativePaths(['/a/:x/c', '/a/b/:y', '/a/:x/:z', '/other/:id']);
    expect([...selected]).toEqual(['/other/:id']);
  });

  it('leaves shapes that differ only in param names on the JS router', () => {
    const selected = selectNativePaths(['/u/:id', '/u/:userId', '/u/me']);
    expect(selected.size).toBe(0);
  });

  it('excludes native routes a JS-only route could outrank', () => {
    const selected = selectNativePaths(['/static/*', '/:a/:b', '/health']);
    expect([...selected]).toEqual(['/health']);
  });

  it('ignores a bare catch-all, which ranks below every route', () => {
    const selected = selectNativePaths(['*', '/users/:id', '/health']);
    expect([...selected].sort()).toEqual(['/health', '/users/:id']);
  });

  it('excludes native routes overlapped and outranked by forced JS-only paths', () => {
    const selected = selectNativePaths(['/users/:id', '/health'], ['/users/me']);
    expect([...selected]).toEqual(['/health']);
  });
});
