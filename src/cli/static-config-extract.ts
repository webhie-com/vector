import { existsSync, readFileSync } from 'node:fs';
import { isAbsolute, resolve } from 'node:path';

type StaticConfigToken =
  | { kind: 'ident'; value: string }
  | { kind: 'string'; value: string; interpolated: boolean }
  | { kind: 'punct'; value: string };

export interface StaticConfigExtractionResult {
  routesDir?: string;
  routesDirDynamic: boolean;
  routeExcludePatterns?: string[];
  routeExcludePatternsDynamic: boolean;
}

export interface StaticConfigFileMetadata extends StaticConfigExtractionResult {
  exists: boolean;
  resolvedPath: string;
}

function decodeStringEscape(char: string): string {
  switch (char) {
    case 'n':
      return '\n';
    case 'r':
      return '\r';
    case 't':
      return '\t';
    case 'b':
      return '\b';
    case 'f':
      return '\f';
    case 'v':
      return '\v';
    case '0':
      return '\0';
    default:
      return char;
  }
}

function tokenizeConfigSource(source: string): StaticConfigToken[] {
  const tokens: StaticConfigToken[] = [];
  let i = 0;

  while (i < source.length) {
    const ch = source[i] ?? '';

    if (ch === ' ' || ch === '\t' || ch === '\n' || ch === '\r' || ch === '\f' || ch === '\v') {
      i += 1;
      continue;
    }

    // Skip `//` line comments.
    if (ch === '/' && source[i + 1] === '/') {
      i += 2;
      while (i < source.length && source[i] !== '\n') {
        i += 1;
      }
      continue;
    }

    // Skip `/* ... */` block comments.
    if (ch === '/' && source[i + 1] === '*') {
      i += 2;
      while (i < source.length && !(source[i] === '*' && source[i + 1] === '/')) {
        i += 1;
      }
      i += 2;
      continue;
    }

    // String and template literals.
    if (ch === "'" || ch === '"' || ch === '`') {
      const quote = ch;
      i += 1;
      let value = '';
      let interpolated = false;
      while (i < source.length) {
        const current = source[i] ?? '';
        if (current === '\\') {
          if (i + 1 < source.length) {
            value += decodeStringEscape(source[i + 1] ?? '');
            i += 2;
          } else {
            i += 1;
          }
          continue;
        }
        if (quote === '`' && current === '$' && source[i + 1] === '{') {
          interpolated = true;
          i += 2;
          let depth = 1;
          while (i < source.length && depth > 0) {
            const inner = source[i] ?? '';
            if (inner === '\\') {
              i += 2;
              continue;
            }
            if (inner === "'" || inner === '"' || inner === '`') {
              const innerQuote = inner;
              i += 1;
              while (i < source.length && source[i] !== innerQuote) {
                i += source[i] === '\\' ? 2 : 1;
              }
              i += 1;
              continue;
            }
            if (inner === '{') {
              depth += 1;
            } else if (inner === '}') {
              depth -= 1;
            }
            i += 1;
          }
          continue;
        }
        if (current === quote) {
          i += 1;
          break;
        }
        value += current;
        i += 1;
      }
      tokens.push({ kind: 'string', value, interpolated });
      continue;
    }

    if (/[A-Za-z_$]/.test(ch)) {
      let end = i + 1;
      while (end < source.length && /[A-Za-z0-9_$]/.test(source[end] ?? '')) {
        end += 1;
      }
      tokens.push({ kind: 'ident', value: source.slice(i, end) });
      i = end;
      continue;
    }

    if (ch === '=') {
      if (source[i + 1] === '=' || source[i + 1] === '>') {
        const len = source[i + 1] === '=' && source[i + 2] === '=' ? 3 : 2;
        tokens.push({ kind: 'punct', value: source.slice(i, i + len) });
        i += len;
      } else {
        tokens.push({ kind: 'punct', value: '=' });
        i += 1;
      }
      continue;
    }

    tokens.push({ kind: 'punct', value: ch });
    i += 1;
  }

  return tokens;
}

function isPropertyKey(token: StaticConfigToken, name: string): boolean {
  return (
    (token.kind === 'ident' && token.value === name) ||
    (token.kind === 'string' && !token.interpolated && token.value === name)
  );
}

function parseStaticStringArray(
  tokens: readonly StaticConfigToken[],
  openBracketIndex: number
): { ok: true; values: string[] } | { ok: false } {
  const values: string[] = [];
  let i = openBracketIndex + 1;
  let expectValueOrEnd = true;

  while (i < tokens.length) {
    const token = tokens[i];
    if (!token) {
      return { ok: false };
    }
    if (token.kind === 'punct' && token.value === ']') {
      return { ok: true, values };
    }
    if (expectValueOrEnd) {
      if (token.kind === 'string' && !token.interpolated) {
        values.push(token.value);
        expectValueOrEnd = false;
        i += 1;
        continue;
      }
      return { ok: false };
    }
    if (token.kind === 'punct' && token.value === ',') {
      expectValueOrEnd = true;
      i += 1;
      continue;
    }
    return { ok: false };
  }

  return { ok: false };
}

/**
 * Extracts static `routesDir` and `routeExcludePatterns` literals from a config
 * file's source without executing user code, while recording whether either
 * property was present with a non-static/dynamic expression.
 */
export function extractStaticConfigMetadata(source: string): StaticConfigExtractionResult {
  const tokens = tokenizeConfigSource(source);
  let routesDir: string | undefined;
  let routesDirDynamic = false;
  let routeExcludePatterns: string[] | undefined;
  let routeExcludePatternsDynamic = false;

  for (let i = 0; i + 2 < tokens.length; i += 1) {
    const key = tokens[i];
    const op = tokens[i + 1];
    const val = tokens[i + 2];
    if (!key || !op || !val) {
      continue;
    }
    if (op.kind !== 'punct' || (op.value !== ':' && op.value !== '=')) {
      continue;
    }

    if (routesDir === undefined && !routesDirDynamic && isPropertyKey(key, 'routesDir')) {
      if (val.kind === 'string' && !val.interpolated && val.value.length > 0) {
        routesDir = val.value;
      } else {
        routesDirDynamic = true;
      }
      continue;
    }

    if (
      routeExcludePatterns === undefined &&
      !routeExcludePatternsDynamic &&
      isPropertyKey(key, 'routeExcludePatterns')
    ) {
      if (val.kind === 'punct' && val.value === '[') {
        const parsed = parseStaticStringArray(tokens, i + 2);
        if (parsed.ok) {
          routeExcludePatterns = parsed.values;
        } else {
          routeExcludePatternsDynamic = true;
        }
      } else {
        routeExcludePatternsDynamic = true;
      }
    }
  }

  return {
    routesDir,
    routesDirDynamic,
    routeExcludePatterns,
    routeExcludePatternsDynamic,
  };
}

/**
 * Extracts a static string literal `routesDir` from a config file's text without
 * importing or executing user code.
 */
export function extractStaticRoutesDir(source: string): string | undefined {
  return extractStaticConfigMetadata(source).routesDir;
}

/**
 * Extracts a static string-literal array `routeExcludePatterns` from a config
 * file's text without importing or executing user code.
 */
export function extractStaticRouteExcludePatterns(source: string): string[] | undefined {
  return extractStaticConfigMetadata(source).routeExcludePatterns;
}

export function readStaticConfigMetadata(configPath?: string, cwd: string = process.cwd()): StaticConfigFileMetadata {
  const rawPath = configPath || 'vector.config.ts';
  const resolvedPath = isAbsolute(rawPath) ? rawPath : resolve(cwd, rawPath);
  if (!existsSync(resolvedPath)) {
    return {
      exists: false,
      resolvedPath,
      routesDirDynamic: false,
      routeExcludePatternsDynamic: false,
    };
  }

  try {
    const source = readFileSync(resolvedPath, 'utf8');
    if (resolvedPath.toLowerCase().endsWith('.json')) {
      const parsed = JSON.parse(source) as unknown;
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        const obj = parsed as Record<string, unknown>;
        const routesDir = typeof obj.routesDir === 'string' && obj.routesDir.length > 0 ? obj.routesDir : undefined;
        const routeExcludePatterns =
          Array.isArray(obj.routeExcludePatterns) && obj.routeExcludePatterns.every((item) => typeof item === 'string')
            ? (obj.routeExcludePatterns as string[])
            : undefined;
        return {
          exists: true,
          resolvedPath,
          routesDir,
          routesDirDynamic: false,
          routeExcludePatterns,
          routeExcludePatternsDynamic: false,
        };
      }
      return {
        exists: true,
        resolvedPath,
        routesDirDynamic: false,
        routeExcludePatternsDynamic: false,
      };
    }

    const extracted = extractStaticConfigMetadata(source);
    return {
      exists: true,
      resolvedPath,
      ...extracted,
    };
  } catch {
    return {
      exists: true,
      resolvedPath,
      routesDirDynamic: false,
      routeExcludePatternsDynamic: false,
    };
  }
}
