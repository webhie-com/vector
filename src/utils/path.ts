import { pathToFileURL } from 'node:url';

export function toFileUrl(path: string): string {
  return pathToFileURL(path).href;
}

export function normalizePath(path: string): string {
  return path.replace(/\\/g, '/').replace(/\/+/g, '/');
}

/**
 * Escapes every RegExp metacharacter so `value` matches as a literal string.
 *
 * The replacer is a function: a `'$'`-containing match (e.g. `'\$&'`) would
 * otherwise expand as a `String.replace` pattern (`$$`, `$&`, `$1`, …) and
 * corrupt the escaped output.
 */
export function escapeRegex(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, (match) => `\\${match}`);
}

/**
 * Builds the matcher for a route path.
 *
 * The path is tokenized by `/`: static segments are regex-escaped (so `/a+b` and
 * `/v1/(legacy)` match literally), `:name` captures one segment (`.:ext` keeps its
 * literal dot), `:name+` captures greedily across segments, and `*` stays optional
 * (`(/.*)?`). A trailing slash is always accepted (`\/*$`).
 */
export function buildRouteRegex(path: string): RegExp {
  const segments = path.replace(/\/+(\/|$)/g, '$1').split('/');
  let source = '';
  const usedNames = new Set<string>();

  for (let i = 0; i < segments.length; i++) {
    const part = segmentToRegexSource(segments[i] ?? '', usedNames);
    // `*` keeps the legacy `(\/?)\*` semantics: the separator belongs to its optional group.
    if (i > 0 && part !== '(/.*)?') {
      source += '/';
    }
    source += part;
  }

  return new RegExp(`^${source}\\/*$`);
}

function segmentToRegexSource(segment: string, usedNames: Set<string>): string {
  let source = '';
  let i = 0;

  while (i < segment.length) {
    const char = segment[i];

    // Bare `*` segment keeps the legacy `(\/?)\*` semantics: the separator belongs to its optional group.
    // A `*` followed by a suffix in the same segment (e.g. `/*.js`) matches across paths with the suffix required.
    if (char === '*' && i === 0) {
      source += segment.length === 1 ? '(/.*)?' : '.*';
      i += 1;
      continue;
    }

    // Params start at a segment boundary or after a dot (the legacy `(\/?\.?):name` separator).
    const param = i === 0 || char === '.' ? /^\.?:(\w+)(\+?)/.exec(segment.slice(i)) : null;
    if (param) {
      if (param[0].startsWith('.')) {
        // `escapeRegex('.')` (not the legacy raw `\.` literal) so every
        // emitted metacharacter is produced through one escaper (VEC-41).
        source += escapeRegex('.');
      }
      // `(?<name>)` requires a unique JS identifier: degenerate names like
      // `:1` and duplicates like `:a/:a` fall back to a positional group so
      // the regex always compiles (same defect family as VEC-15's escaping
      // work; VEC-41 "never throws" criterion).
      const capture = param[2] ? '[\\s\\S]+' : '[^/]+?';
      const name = param[1] ?? '';
      const isValidName = /^[\p{ID_Start}$_][\p{ID_Continue}$]*$/u.test(name);
      if (isValidName && !usedNames.has(name)) {
        usedNames.add(name);
        source += `(?<${name}>${capture})`;
      } else {
        source += `(${capture})`;
      }
      i += param[0].length;
      continue;
    }

    source += escapeRegex(char ?? '');
    i += 1;
  }

  return source;
}

export default {
  toFileUrl,
  normalizePath,
  escapeRegex,
  buildRouteRegex,
};
