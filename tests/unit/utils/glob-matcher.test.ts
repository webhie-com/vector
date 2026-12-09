import { afterEach, describe, expect, it } from 'bun:test';
import {
  compileExcludePatterns,
  DEFAULT_EXCLUDE_PATTERNS,
  isWindowsPlatform,
  normalizePattern,
  toRegExp,
} from '../../../src/utils/glob-matcher';
import { expectElapsedBelow } from '../../helpers/timing';

const originalPlatform = process.platform;

function setPlatform(platform: NodeJS.Platform): void {
  Object.defineProperty(process, 'platform', { value: platform, configurable: true });
}

afterEach(() => {
  Object.defineProperty(process, 'platform', { value: originalPlatform, configurable: true });
});

describe('DEFAULT_EXCLUDE_PATTERNS', () => {
  it('contains the new slash-free directory patterns and keeps the existing entries', () => {
    expect(DEFAULT_EXCLUDE_PATTERNS).toContain('**/__tests__');
    expect(DEFAULT_EXCLUDE_PATTERNS).toContain('**/__mocks__');
    expect(DEFAULT_EXCLUDE_PATTERNS).toContain('**/__tests__/**');
    expect(DEFAULT_EXCLUDE_PATTERNS).toContain('*.test.ts');
    expect(DEFAULT_EXCLUDE_PATTERNS).toContain('*.spec.tsx');
    expect(DEFAULT_EXCLUDE_PATTERNS).toContain('*.d.ts');
  });
});

describe('toRegExp directory patterns', () => {
  it('**/__tests__ matches top-level and nested directories but not __tests__x', () => {
    const regex = toRegExp('**/__tests__');
    expect(regex.test('__tests__')).toBe(true);
    expect(regex.test('a/__tests__')).toBe(true);
    expect(regex.test('a/b/__tests__')).toBe(true);
    expect(regex.test('__tests__x')).toBe(false);
    expect(regex.test('my__tests__')).toBe(false);
  });

  it('**/__mocks__ matches top-level and nested directories but not __mocks__x', () => {
    const regex = toRegExp('**/__mocks__');
    expect(regex.test('__mocks__')).toBe(true);
    expect(regex.test('a/__mocks__')).toBe(true);
    expect(regex.test('__mocks__x')).toBe(false);
  });

  it('**/__tests__/** still matches files inside __tests__ directories', () => {
    const regex = toRegExp('**/__tests__/**');
    expect(regex.test('__tests__/helper.ts')).toBe(true);
    expect(regex.test('a/__tests__/b/helper.ts')).toBe(true);
    expect(regex.test('__tests__x/helper.ts')).toBe(false);
  });
});

describe('toRegExp escaping', () => {
  it('*.ts does not match axts or ats', () => {
    const regex = toRegExp('*.ts');
    expect(regex.test('a.ts')).toBe(true);
    expect(regex.test('axts')).toBe(false);
    expect(regex.test('ats')).toBe(false);
  });

  it('regex special characters match literally', () => {
    const names = ['a+b.ts', 'a?b.ts', '(a).ts', 'a^b.ts', 'a$b.ts', 'a{b}.ts', 'a|b.ts'];
    for (const name of names) {
      expect(toRegExp(name).test(name)).toBe(true);
    }
  });

  it('compiles ? to [^/] so it never matches path separators', () => {
    const regex = toRegExp('a?b.ts');
    expect(regex.test('axb.ts')).toBe(true);
    expect(regex.test('a/b.ts')).toBe(false);
  });

  it('collapses repeated * and **/ to prevent ReDoS backtracking', () => {
    const starRegex = toRegExp(`${'*'.repeat(40)}x`);
    const globstarRegex = toRegExp(`${'**/'.repeat(25)}x`);
    const input = `${'a/'.repeat(30)}y`;

    const start = performance.now();
    expect(starRegex.test(input)).toBe(false);
    expect(globstarRegex.test(input)).toBe(false);
    expectElapsedBelow(performance.now() - start, 250);

    expect(toRegExp('a***b').test('a/mid/b')).toBe(true);
    expect(toRegExp('**/**/__tests__/**/**').test('a/b/__tests__/c/d.ts')).toBe(true);
  });
});

describe('normalizePattern / isWindowsPlatform', () => {
  it('reports win32 from process.platform', () => {
    setPlatform('win32');
    expect(isWindowsPlatform()).toBe(true);
    setPlatform('linux');
    expect(isWindowsPlatform()).toBe(false);
  });

  it('rewrites backslashes only on win32 and leaves POSIX paths byte-identical', () => {
    setPlatform('win32');
    expect(normalizePattern('dir\\sub\\file.ts')).toBe('dir/sub/file.ts');
    expect(normalizePattern('/dir\\sub\\file.ts')).toBe('/dir/sub/file.ts');

    setPlatform('linux');
    expect(normalizePattern('dir\\sub\\file.ts')).toBe('dir\\sub\\file.ts');
    expect(normalizePattern('/dir\\sub\\file.ts')).toBe('/dir\\sub\\file.ts');
  });
});

describe('compileExcludePatterns', () => {
  it('appends custom patterns to the built-ins instead of replacing them', () => {
    const compiled = compileExcludePatterns(['**/generated/**']);
    expect(compiled).toEqual([...DEFAULT_EXCLUDE_PATTERNS, '**/generated/**']);
    expect(compiled).toContain('**/helpers/**');
    expect(compiled).toContain('**/excluded/**');
    expect(compiled).toContain('**/__tests__/**');
    expect(compiled).toContain('**/generated/**');
  });

  it('defaults to the built-ins when no custom list is given', () => {
    expect(compileExcludePatterns()).toEqual(DEFAULT_EXCLUDE_PATTERNS);
  });
});
