/**
 * Shared glob semantics for route scanning (VEC-33).
 *
 * `toRegExp` escapes regex metacharacters in literal segments before tokenizing,
 * so patterns like `*.ts` never match `axts` and filenames such as `a+b.ts` or
 * `(a).ts` match literally.
 */

/** Built-in exclusions; user patterns are appended, never replacing these. */
export const DEFAULT_EXCLUDE_PATTERNS: string[] = [
  '*.test.ts',
  '*.test.js',
  '*.test.tsx',
  '*.test.jsx',
  '*.spec.ts',
  '*.spec.js',
  '*.spec.tsx',
  '*.spec.jsx',
  '*.tests.ts',
  '*.tests.js',
  '**/__tests__/**',
  '**/helpers/**',
  '**/excluded/**',
  '*.interface.ts',
  '*.type.ts',
  '*.d.ts',
  '**/__tests__',
  '**/__mocks__',
];

/** True on Windows, where `\` is a path separator that patterns must normalize. */
export function isWindowsPlatform(): boolean {
  return process.platform === 'win32';
}

/** Rewrite `\` to `/` only on Windows; POSIX paths stay byte-identical (`\` is a valid filename character). */
export function normalizePattern(pattern: string): string {
  return isWindowsPlatform() ? pattern.replace(/\\/g, '/') : pattern;
}

function collapseRedundantWildcards(pattern: string): string {
  let current = pattern;
  for (;;) {
    const next = current
      // Collapse 3+ consecutive stars (`***`, `****`, ...) to `**` so repeated `*` cannot create adjacent quantifiers.
      .replace(/\*{3,}/g, '**')
      // Collapse repeated `**/` (`**/**/` -> `**/`) to avoid exponential ReDoS backtracking.
      .replace(/(?:\*\*\/)+/g, '**/')
      // Collapse `**/**` (not followed by `/`) to `**` (`(?:.*/)?.*` is equivalent to `.*`).
      .replace(/\*\*\/\*\*(?!\/)/g, '**');
    if (next === current) {
      return current;
    }
    current = next;
  }
}

/** Compile a glob pattern into an anchored RegExp (`**` spans `/`, `*` and `?` do not). */
export function toRegExp(pattern: string): RegExp {
  const normalized = collapseRedundantWildcards(normalizePattern(pattern));
  // Escape regex metacharacters in literal segments (`*` and `?` stay as glob tokens).
  const escaped = normalized.replace(/[.+^${}()|[\]\\]/g, '\\$&');

  let source = '';
  for (let i = 0; i < escaped.length; i += 1) {
    const char = escaped[i];

    if (char === '\\') {
      // Already-escaped literal pair (`\.`, `\+`, `\?`, ...) passes through.
      source += char + (escaped[i + 1] ?? '');
      i += 1;
    } else if (char === '*') {
      if (escaped[i + 1] === '*') {
        i += 1;
        if (escaped[i + 1] === '/') {
          // `**/` matches zero or more leading segments: `**/__tests__` hits `__tests__` and `a/__tests__`.
          source += '(?:.*/)?';
          i += 1;
        } else {
          source += '.*';
        }
      } else {
        source += '[^/]*';
      }
    } else if (char === '?') {
      source += '[^/]';
    } else {
      source += char;
    }
  }

  return new RegExp(`^${source}$`);
}

/** Built-ins first, then user patterns (same order as `defaultPatterns.concat(custom)`). */
export function compileExcludePatterns(custom?: string[]): string[] {
  return DEFAULT_EXCLUDE_PATTERNS.concat(custom ?? []);
}
