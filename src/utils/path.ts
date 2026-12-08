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
 * (`(?:/(?<wildcard>.*))?`). A trailing slash is always accepted (`\/*$`).
 * `*` captures are named like the OpenAPI path parameters: `wildcard`, `wildcard2`, ...
 */
export function buildRouteRegex(path: string): RegExp {
  const segments = path.replace(/\/+(\/|$)/g, '$1').split('/');
  let source = '';
  const names = { used: new Set<string>(), wildcards: 0 };

  for (let i = 0; i < segments.length; i++) {
    const segment = segments[i] ?? '';
    // `*` keeps the legacy `(\/?)\*` semantics: the separator belongs to its optional group.
    if (i > 0 && segment !== '*') {
      source += '/';
    }
    source += segmentToRegexSource(segment, names);
  }

  return new RegExp(`^${source}\\/*$`);
}

/**
 * The `:param` in `path` whose name is reserved for a `*` capture (`wildcard`, `wildcard2`, ...),
 * or `null`. Only paths with a `*` segment reserve those names.
 */
export function findReservedWildcardParam(path: string): string | null {
  if (!/(?:^|\/)\*/.test(path)) {
    return null;
  }
  return /(?:^|\/|\.):(wildcard\d*)(?!\w)/.exec(path)?.[1] ?? null;
}

interface CaptureNames {
  used: Set<string>;
  wildcards: number;
}

/**
 * `(?<name>)` requires a unique JS identifier: degenerate names like `:1` and duplicates
 * like `:a/:a` fall back to a positional group so the regex always compiles (same defect
 * family as VEC-15's escaping work; VEC-41 "never throws" criterion).
 */
function captureGroup(name: string, pattern: string, names: CaptureNames): string {
  const isValidName = /^[\p{ID_Start}$_][\p{ID_Continue}$]*$/u.test(name);
  if (isValidName && !names.used.has(name)) {
    names.used.add(name);
    return `(?<${name}>${pattern})`;
  }
  return `(${pattern})`;
}

function segmentToRegexSource(segment: string, names: CaptureNames): string {
  let source = '';
  let i = 0;

  while (i < segment.length) {
    const char = segment[i];

    // Bare `*` segment keeps the legacy `(\/?)\*` semantics: the separator belongs to its optional group.
    // A `*` followed by a suffix in the same segment (e.g. `/*.js`) matches across paths with the suffix required.
    if (char === '*' && i === 0) {
      names.wildcards += 1;
      const wildcard = captureGroup(names.wildcards === 1 ? 'wildcard' : `wildcard${names.wildcards}`, '.*', names);
      source += segment.length === 1 ? `(?:/${wildcard})?` : wildcard;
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
      source += captureGroup(param[1] ?? '', param[2] ? '[\\s\\S]+' : '[^/]+?', names);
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
