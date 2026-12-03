export function toFileUrl(path: string): string {
  return process.platform === 'win32' ? `file:///${path.replace(/\\/g, '/')}` : path;
}

export function normalizePath(path: string): string {
  return path.replace(/\\/g, '/').replace(/\/+/g, '/');
}

/** Escapes every RegExp metacharacter so `value` matches as a literal string. */
export function escapeRegex(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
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

  for (let i = 0; i < segments.length; i++) {
    const part = segmentToRegexSource(segments[i] ?? '');
    // `*` keeps the legacy `(\/?)\*` semantics: the separator belongs to its optional group.
    if (i > 0 && part !== '(/.*)?') {
      source += '/';
    }
    source += part;
  }

  return new RegExp(`^${source}\\/*$`);
}

function segmentToRegexSource(segment: string): string {
  let source = '';
  let i = 0;

  while (i < segment.length) {
    // Params start at a segment boundary or after a dot (the legacy `(\/?\.?):name` separator).
    const char = segment[i];
    const param = i === 0 || char === '.' ? /^\.?:(\w+)(\+?)/.exec(segment.slice(i)) : null;
    if (param) {
      if (param[0].startsWith('.')) {
        source += '\\.';
      }
      source += param[2] ? `(?<${param[1]}>[\\s\\S]+)` : `(?<${param[1]}>[^/]+?)`;
      i += param[0].length;
      continue;
    }

    if (char === '*' && i === 0) {
      source += '(/.*)?';
      i += 1;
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
