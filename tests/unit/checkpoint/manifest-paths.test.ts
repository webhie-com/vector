import { describe, expect, it } from 'bun:test';
import {
  assertNoAssetPathCollisions,
  isAbsolutePathPortable,
  normalizeLogicalPath,
  resolveSafeCacheExtension,
} from '../../../src/checkpoint/artifacts/manifest';

describe('checkpoint manifest path normalization', () => {
  it('normalizes Windows absolute paths without drive-letter artifacts', () => {
    const normalized = normalizeLogicalPath('C:\\tmp\\app\\config\\data.json');
    expect(normalized).toBe('tmp/app/config/data.json');
  });

  it('never returns external/.. or dot-only fallback paths', () => {
    expect(normalizeLogicalPath('..')).toBe('external/asset.bin');
    expect(normalizeLogicalPath('../..')).toBe('external/asset.bin');
    expect(normalizeLogicalPath('.')).toBe('external/asset.bin');
    expect(normalizeLogicalPath('./..')).toBe('external/asset.bin');
    expect(normalizeLogicalPath('..///')).toBe('external/asset.bin');
    expect(normalizeLogicalPath('/')).toBe('external/asset.bin');
    expect(normalizeLogicalPath('')).toBe('external/asset.bin');
    expect(normalizeLogicalPath('   ')).toBe('external/asset.bin');
  });

  it('strips both backslash and forward-slash UNC prefixes cleanly', () => {
    expect(isAbsolutePathPortable('\\\\fileserver\\share\\configs\\app.json')).toBe(true);
    expect(isAbsolutePathPortable('//fileserver/share/configs/app.json')).toBe(true);
    expect(isAbsolutePathPortable('configs/app.json')).toBe(false);

    expect(normalizeLogicalPath('\\\\fileserver\\share\\configs\\app.json')).toBe('configs/app.json');
    expect(normalizeLogicalPath('//fileserver/share/configs/app.json')).toBe('configs/app.json');
    expect(normalizeLogicalPath('\\\\fileserver\\share\\..\\..\\secret.json')).toBe('secret.json');
    expect(normalizeLogicalPath('//fileserver/share/../../secret.json')).toBe('secret.json');
  });

  it('derives safe cache extensions after normalizing logicalPath', () => {
    expect(resolveSafeCacheExtension('config/data.json')).toBe('.json');
    expect(resolveSafeCacheExtension('../dir/archive.tar.gz')).toBe('.gz');
    expect(resolveSafeCacheExtension('foo.json/../../etc/passwd')).toBe('.bin');
    expect(resolveSafeCacheExtension('dir/file..')).toBe('.bin');
    expect(resolveSafeCacheExtension('dir/noext')).toBe('.bin');
    expect(resolveSafeCacheExtension('..')).toBe('.bin');
  });

  it('rejects colliding asset logical paths after normalization and names both inputs (CKPT-10)', () => {
    expect(() => assertNoAssetPathCollisions(['config/a.json', 'config/b.json'])).not.toThrow();

    expect(() => assertNoAssetPathCollisions(['../shared/a.json', 'shared/a.json'])).toThrow(
      /Checkpoint asset logical path collision: "\.\.\/shared\/a\.json" and "shared\/a\.json" both normalize to "shared\/a\.json"/
    );
    expect(() => assertNoAssetPathCollisions(['./a.json', 'a.json'])).toThrow(
      /Checkpoint asset logical path collision: "\.\/a\.json" and "a\.json" both normalize to "a\.json"/
    );
  });
});
