import { existsSync, readFileSync } from 'node:fs';
import { isAbsolute, resolve } from 'node:path';

type StaticConfigToken =
  /** `escaped`: the name is spelled with a `\u` escape (`r\u006futesDir`); `value` is decoded. */
  | { kind: 'ident'; value: string; escaped?: boolean }
  | {
      kind: 'string';
      value: string;
      /** The value is not known from the source: a template interpolation or an unsupported escape. */
      dynamic: boolean;
      /** The literal contains an escape sequence. */
      escaped: boolean;
      /** Tokens of every `${...}` in a template, so references to the config inside them are seen. */
      interpolations: StaticConfigToken[];
    }
  | { kind: 'regex'; value: string }
  | { kind: 'punct'; value: string };

export interface StaticConfigExtractionResult {
  routesDir?: string;
  routesDirDynamic: boolean;
  routeExcludePatterns?: string[];
  routeExcludePatternsDynamic: boolean;
  /**
   * Static determination of whether `checkpoint` is enabled in the config:
   * - `true`: `checkpoint` is a static object without `enabled: false` (since `enabled` defaults to `true`)
   * - `false`: `checkpoint` is absent, `undefined`/`null`/`false`, or statically sets `enabled: false`
   * - `undefined`: `checkpoint` (or its `enabled` flag) is dynamic/spread and cannot be determined statically
   */
  checkpointEnabled?: boolean;
  checkpointDynamic: boolean;
}

export interface StaticConfigFileMetadata extends StaticConfigExtractionResult {
  exists: boolean;
  resolvedPath: string;
}

/** Nothing could be read statically: `generate`/`build` import the config, and `ConfigLoader` decides (VEC-90). */
function allDynamic(): StaticConfigExtractionResult {
  return {
    routesDirDynamic: true,
    routeExcludePatternsDynamic: true,
    checkpointEnabled: undefined,
    checkpointDynamic: true,
  };
}

const REGEX_PRECEDING_KEYWORDS = new Set([
  'return',
  'throw',
  'case',
  'in',
  'of',
  'typeof',
  'void',
  'delete',
  'await',
  'yield',
  'new',
  'default',
  'else',
  'do',
]);

const REGEX_PRECEDING_PUNCTS = new Set([
  '(',
  '[',
  '{',
  ',',
  ';',
  ':',
  '=',
  '==',
  '===',
  '!=',
  '!==',
  '!',
  '?',
  '&',
  '|',
  '^',
  '~',
  '+',
  '-',
  '*',
  '%',
  '<',
  '>',
  '=>',
]);

function canPrecedingTokenStartRegex(prev: StaticConfigToken | undefined): boolean {
  if (!prev) {
    return true;
  }
  if (prev.kind === 'punct') {
    return REGEX_PRECEDING_PUNCTS.has(prev.value);
  }
  if (prev.kind === 'ident') {
    return REGEX_PRECEDING_KEYWORDS.has(prev.value);
  }
  return false;
}

const SINGLE_CHARACTER_ESCAPES: Readonly<Record<string, string>> = {
  n: '\n',
  r: '\r',
  t: '\t',
  b: '\b',
  f: '\f',
  v: '\v',
};
const LINE_TERMINATORS = new Set(['\n', '\r', '\u2028', '\u2029']);

interface DecodedEscape {
  value: string;
  /** Index just past the escape sequence. */
  end: number;
}

/** Reads a `\uHHHH` or `\u{H+}` (at most `0x10FFFF`) escape whose backslash is at `start`; `null` if malformed. */
function readUnicodeEscape(source: string, start: number): DecodedEscape | null {
  if (source[start] !== '\\' || source[start + 1] !== 'u') {
    return null;
  }
  if (source[start + 2] === '{') {
    const close = source.indexOf('}', start + 3);
    const hex = close === -1 ? '' : source.slice(start + 3, close);
    const codePoint = /^[0-9A-Fa-f]+$/.test(hex) ? Number.parseInt(hex, 16) : Number.NaN;
    return codePoint <= 0x10ffff ? { value: String.fromCodePoint(codePoint), end: close + 1 } : null;
  }
  const hex = source.slice(start + 2, start + 6);
  return /^[0-9A-Fa-f]{4}$/.test(hex) ? { value: String.fromCharCode(Number.parseInt(hex, 16)), end: start + 6 } : null;
}

/**
 * Decodes the string escape whose backslash is at `start`, as JavaScript does. Returns `null` for an
 * escape the extractor does not support (a legacy octal escape such as `\1` or `\08`, `\8`, `\9`, or a
 * malformed `\x` / `\u`), which makes the string dynamic.
 */
function decodeStringEscape(source: string, start: number): DecodedEscape | null {
  const char = source[start + 1];
  if (char === undefined) {
    return null;
  }
  if (char === 'u') {
    return readUnicodeEscape(source, start);
  }
  if (char === 'x') {
    const hex = source.slice(start + 2, start + 4);
    return /^[0-9A-Fa-f]{2}$/.test(hex)
      ? { value: String.fromCharCode(Number.parseInt(hex, 16)), end: start + 4 }
      : null;
  }
  if (char === '0' && !/[0-9]/.test(source[start + 2] ?? '')) {
    return { value: '\0', end: start + 2 };
  }
  if (/[0-9]/.test(char)) {
    return null;
  }
  // Line continuation: a backslash before a line terminator adds nothing to the value.
  if (char === '\r' && source[start + 2] === '\n') {
    return { value: '', end: start + 3 };
  }
  if (LINE_TERMINATORS.has(char)) {
    return { value: '', end: start + 2 };
  }
  return { value: SINGLE_CHARACTER_ESCAPES[char] ?? char, end: start + 2 };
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

    // Regex literals when `/` appears in expression-start position.
    if (ch === '/' && canPrecedingTokenStartRegex(tokens[tokens.length - 1])) {
      const start = i;
      i += 1;
      let inCharClass = false;
      while (i < source.length) {
        const current = source[i] ?? '';
        if (current === '\\') {
          i += 2;
          continue;
        }
        if (current === '\n' || current === '\r') {
          break;
        }
        if (current === '[') {
          inCharClass = true;
          i += 1;
          continue;
        }
        if (current === ']') {
          inCharClass = false;
          i += 1;
          continue;
        }
        if (current === '/' && !inCharClass) {
          i += 1;
          while (i < source.length && /[A-Za-z]/.test(source[i] ?? '')) {
            i += 1;
          }
          break;
        }
        i += 1;
      }
      tokens.push({ kind: 'regex', value: source.slice(start, i) });
      continue;
    }

    // String and template literals.
    if (ch === "'" || ch === '"' || ch === '`') {
      const quote = ch;
      i += 1;
      let value = '';
      let dynamic = false;
      let escaped = false;
      const interpolations: StaticConfigToken[] = [];
      while (i < source.length) {
        const current = source[i] ?? '';
        if (current === '\\') {
          escaped = true;
          const decoded = decodeStringEscape(source, i);
          if (decoded) {
            value += decoded.value;
            i = decoded.end;
          } else {
            dynamic = true;
            i += 2;
          }
          continue;
        }
        if (quote === '`' && current === '$' && source[i + 1] === '{') {
          dynamic = true;
          i += 2;
          const expressionStart = i;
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
          interpolations.push(...tokenizeConfigSource(source.slice(expressionStart, i - 1)));
          continue;
        }
        if (current === quote) {
          i += 1;
          break;
        }
        value += current;
        i += 1;
      }
      tokens.push({ kind: 'string', value, dynamic, escaped, interpolations });
      continue;
    }

    // Identifiers, which may spell characters with `\u` escapes (`c\u0066g` is `cfg`).
    if (/[A-Za-z_$]/.test(ch) || readUnicodeEscape(source, i)) {
      let value = '';
      let escaped = false;
      while (i < source.length) {
        const escape = readUnicodeEscape(source, i);
        if (escape) {
          value += escape.value;
          escaped = true;
          i = escape.end;
          continue;
        }
        if (!/[A-Za-z0-9_$]/.test(source[i] ?? '')) {
          break;
        }
        value += source[i];
        i += 1;
      }
      tokens.push(escaped ? { kind: 'ident', value, escaped } : { kind: 'ident', value });
      continue;
    }

    if (ch === '.' && source[i + 1] === '.' && source[i + 2] === '.') {
      tokens.push({ kind: 'punct', value: '...' });
      i += 3;
      continue;
    }

    if (ch === '!' && source[i + 1] === '=') {
      const len = source[i + 2] === '=' ? 3 : 2;
      tokens.push({ kind: 'punct', value: source.slice(i, i + len) });
      i += len;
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

function isIdent(token: StaticConfigToken | undefined, name: string): boolean {
  return token?.kind === 'ident' && token.value === name;
}

function isPunct(token: StaticConfigToken | undefined, value: string): boolean {
  return token?.kind === 'punct' && token.value === value;
}

function isPropertyKey(token: StaticConfigToken | undefined, name: string): boolean {
  if (!token) {
    return false;
  }
  return (
    (token.kind === 'ident' && token.value === name) ||
    (token.kind === 'string' && !token.dynamic && token.value === name)
  );
}

/**
 * A computed (`[expr]`) or escaped (`'routesDi\x72'`, `r\u006futesDir`) property key. The extractor
 * does not trust the name of either, so it treats such a key as one that may set any property.
 */
function isOpaqueKey(token: StaticConfigToken | undefined): boolean {
  return isPunct(token, '[') || ((token?.kind === 'ident' || token?.kind === 'string') && token.escaped === true);
}

/** A key in an object literal or type (`{ name: ...`, `, name: ...`), as opposed to a reference to `name`. */
function isObjectKeyAt(tokens: readonly StaticConfigToken[], index: number): boolean {
  return isPunct(tokens[index + 1], ':') && (isPunct(tokens[index - 1], '{') || isPunct(tokens[index - 1], ','));
}

const STATEMENT_START_KEYWORDS = new Set([
  'export',
  'import',
  'const',
  'let',
  'var',
  'function',
  'class',
  'interface',
  'type',
  'if',
  'for',
  'while',
  'return',
  'module',
  'exports',
]);

/**
 * Checks whether the token immediately following a parsed value cleanly terminates
 * an expression (no trailing `+`, `.concat(...)`, `??`, etc.).
 */
function isValueTerminator(
  token: StaticConfigToken | undefined,
  terminators: ReadonlySet<string>,
  allowStatementKeyword = false
): boolean {
  if (!token) {
    return true;
  }
  if (token.kind === 'punct' && terminators.has(token.value)) {
    return true;
  }
  if (token.kind === 'ident') {
    if (token.value === 'as' || token.value === 'satisfies') {
      return true;
    }
    if (allowStatementKeyword && STATEMENT_START_KEYWORDS.has(token.value)) {
      return true;
    }
  }
  return false;
}

function parseStaticStringArray(
  tokens: readonly StaticConfigToken[],
  openBracketIndex: number
): { ok: true; values: string[]; closeIndex: number } | { ok: false } {
  const values: string[] = [];
  let i = openBracketIndex + 1;
  let expectValueOrEnd = true;

  while (i < tokens.length) {
    const token = tokens[i];
    if (!token) {
      return { ok: false };
    }
    if (isPunct(token, ']')) {
      return { ok: true, values, closeIndex: i };
    }
    if (expectValueOrEnd) {
      if (token.kind === 'string' && !token.dynamic) {
        values.push(token.value);
        expectValueOrEnd = false;
        i += 1;
        continue;
      }
      return { ok: false };
    }
    if (isPunct(token, ',')) {
      expectValueOrEnd = true;
      i += 1;
      continue;
    }
    return { ok: false };
  }

  return { ok: false };
}

/**
 * Finds the matching closing brace/bracket/paren index for an opener at `openIndex`.
 */
function findMatchingClose(tokens: readonly StaticConfigToken[], openIndex: number): number {
  const open = tokens[openIndex];
  if (!open || open.kind !== 'punct') {
    return -1;
  }
  const pairs: Record<string, string> = { '{': '}', '[': ']', '(': ')' };
  const closeChar = pairs[open.value];
  if (!closeChar) {
    return -1;
  }

  let depth = 1;
  for (let i = openIndex + 1; i < tokens.length; i += 1) {
    const tok = tokens[i];
    if (!tok || tok.kind !== 'punct') {
      continue;
    }
    if (tok.value === open.value) {
      depth += 1;
    } else if (tok.value === closeChar) {
      depth -= 1;
      if (depth === 0) {
        return i;
      }
    }
  }
  return -1;
}

/**
 * Known single-argument pass-through wrappers that return their object literal
 * unchanged (`defineConfig({ ... })`, `Object.freeze({ ... })`, `Object.seal({ ... })`).
 */
const SAFE_OBJECT_WRAPPERS = new Set(['defineConfig', 'Object.freeze', 'Object.seal']);

function skipAngleTypeArguments(tokens: readonly StaticConfigToken[], startIndex: number): number {
  if (!isPunct(tokens[startIndex], '<')) {
    return startIndex;
  }
  let depth = 1;
  let i = startIndex + 1;
  while (i < tokens.length && depth > 0) {
    if (isPunct(tokens[i], '<')) depth += 1;
    else if (isPunct(tokens[i], '>')) depth -= 1;
    i += 1;
  }
  return depth === 0 ? i : -1;
}

/**
 * Unwraps parentheses, TS angle-bracket assertions (`<Type>{ ... }`), and known
 * single-argument pass-through wrappers (`defineConfig`, `Object.freeze`, `Object.seal`)
 * to locate a top-level object literal `{ ... }` while ensuring no trailing arguments
 * or post-expression operators (like `Object.assign({}, a)` or `(() => ({}))()`) exist.
 */
function unwrapSafeObjectLiteral(
  tokens: readonly StaticConfigToken[],
  startIndex: number
): { openIndex: number; endIndex: number } | null {
  let i = startIndex;
  const wrapperCloseIndices: number[] = [];

  while (i < tokens.length) {
    if (isPunct(tokens[i], '(')) {
      const closeParen = findMatchingClose(tokens, i);
      if (closeParen === -1) {
        return null;
      }
      wrapperCloseIndices.push(closeParen);
      i += 1;
      continue;
    }

    // Optional TS angle-bracket type assertion `<VectorConfigSchema>{ ... }`
    if (isPunct(tokens[i], '<')) {
      const afterAngle = skipAngleTypeArguments(tokens, i);
      if (afterAngle === -1) {
        return null;
      }
      i = afterAngle;
      continue;
    }

    if (isPunct(tokens[i], '{')) {
      const closeBrace = findMatchingClose(tokens, i);
      if (closeBrace === -1) {
        return null;
      }
      let cursor = closeBrace + 1;
      for (let w = wrapperCloseIndices.length - 1; w >= 0; w -= 1) {
        const expectedClose = wrapperCloseIndices[w];
        if (expectedClose === undefined) {
          return null;
        }
        if (isPunct(tokens[cursor], ',')) {
          cursor += 1;
        }
        if (cursor !== expectedClose) {
          return null;
        }
        cursor = expectedClose + 1;
      }
      return { openIndex: i, endIndex: cursor };
    }

    const head = tokens[i];
    if (head?.kind === 'ident') {
      let name = head.value;
      let j = i + 1;
      while (j + 1 < tokens.length && isPunct(tokens[j], '.')) {
        const prop = tokens[j + 1];
        if (prop?.kind !== 'ident') {
          break;
        }
        name += `.${prop.value}`;
        j += 2;
      }
      if (!SAFE_OBJECT_WRAPPERS.has(name)) {
        return null;
      }
      if (isPunct(tokens[j], '<')) {
        j = skipAngleTypeArguments(tokens, j);
        if (j === -1) {
          return null;
        }
      }
      if (!isPunct(tokens[j], '(')) {
        return null;
      }
      const closeParen = findMatchingClose(tokens, j);
      if (closeParen === -1) {
        return null;
      }
      wrapperCloseIndices.push(closeParen);
      i = j + 1;
      continue;
    }

    return null;
  }

  return null;
}

/**
 * Unwraps parentheses / angle-bracket assertions around a bare identifier reference
 * (e.g. `export default config;` or `export default (config);`).
 */
function unwrapSafeIdentifierRef(
  tokens: readonly StaticConfigToken[],
  startIndex: number
): { name: string; index: number; endIndex: number } | null {
  let i = startIndex;
  const closeParens: number[] = [];

  while (i < tokens.length) {
    if (isPunct(tokens[i], '(')) {
      const closeParen = findMatchingClose(tokens, i);
      if (closeParen === -1) {
        return null;
      }
      closeParens.push(closeParen);
      i += 1;
      continue;
    }
    if (isPunct(tokens[i], '<')) {
      const afterAngle = skipAngleTypeArguments(tokens, i);
      if (afterAngle === -1) {
        return null;
      }
      i = afterAngle;
      continue;
    }
    const ident = tokens[i];
    if (ident?.kind === 'ident') {
      let cursor = i + 1;
      for (let w = closeParens.length - 1; w >= 0; w -= 1) {
        const expectedClose = closeParens[w];
        if (expectedClose === undefined || cursor !== expectedClose) {
          return null;
        }
        cursor = expectedClose + 1;
      }
      return { name: ident.value, index: i, endIndex: cursor };
    }
    return null;
  }

  return null;
}

/**
 * Scans forward from immediately after a declared binding name (`const x ...`),
 * skipping an optional TypeScript type annotation `: Type<...>` while tracking
 * nested `{}`, `()`, `[]`, and `<>` delimiters, and returns the index of the
 * initializer `=` token (or `-1` if none is found before `;` at depth 0).
 */
function findDeclarationEqualsIndex(tokens: readonly StaticConfigToken[], startIndex: number): number {
  let j = startIndex;
  let typeBrace = 0;
  let typeParen = 0;
  let typeBracket = 0;
  let typeAngle = 0;

  while (j < tokens.length) {
    const cur = tokens[j];
    if (!cur) {
      break;
    }
    if (typeBrace === 0 && typeParen === 0 && typeBracket === 0 && typeAngle === 0) {
      if (isPunct(cur, '=')) {
        return j;
      }
      if (isPunct(cur, ';')) {
        return -1;
      }
    }
    if (cur.kind === 'punct') {
      if (cur.value === '{') typeBrace += 1;
      else if (cur.value === '}') typeBrace = Math.max(0, typeBrace - 1);
      else if (cur.value === '(') typeParen += 1;
      else if (cur.value === ')') typeParen = Math.max(0, typeParen - 1);
      else if (cur.value === '[') typeBracket += 1;
      else if (cur.value === ']') typeBracket = Math.max(0, typeBracket - 1);
      else if (cur.value === '<') typeAngle += 1;
      else if (cur.value === '>') typeAngle = Math.max(0, typeAngle - 1);
    }
    j += 1;
  }

  return -1;
}

/**
 * Whether `name` is referenced anywhere but at the token indices in `allowed` (its declaration and the
 * one use being resolved), including inside template interpolations. Any other reference may mutate
 * the object or an array in it (`cfg.routeExcludePatterns.push(...)`), alias it
 * (`const list = cfg.routeExcludePatterns`) or pass it to a function (`lockDown(cfg)`), so the literal
 * is not its runtime value. `other.name` (a property) and `{ name: ... }` (a key) are not references.
 */
function isReferencedElsewhere(
  tokens: readonly StaticConfigToken[],
  name: string,
  allowed: ReadonlySet<number> = new Set()
): boolean {
  return tokens.some((tok, index) => {
    if (tok.kind === 'string') {
      return isReferencedElsewhere(tok.interpolations, name);
    }
    return (
      !allowed.has(index) && isIdent(tok, name) && !isPunct(tokens[index - 1], '.') && !isObjectKeyAt(tokens, index)
    );
  });
}

/**
 * Finds a top-level `const|let|var <name> [: Type] = <expr>` declaration and returns
 * the `{` token index if its initializer is a safe object literal (or pass-through wrapper)
 * and the binding is used nowhere but its declaration and `useIndex` (see `isReferencedElsewhere`).
 */
function findTopLevelVariableObjectLiteral(
  tokens: readonly StaticConfigToken[],
  varName: string,
  useIndex: number
): number {
  let braceDepth = 0;
  let parenDepth = 0;
  let bracketDepth = 0;

  for (let i = 0; i < tokens.length; i += 1) {
    const tok = tokens[i];
    if (!tok) continue;

    if (tok.kind === 'punct') {
      if (tok.value === '{') braceDepth += 1;
      else if (tok.value === '}') braceDepth = Math.max(0, braceDepth - 1);
      else if (tok.value === '(') parenDepth += 1;
      else if (tok.value === ')') parenDepth = Math.max(0, parenDepth - 1);
      else if (tok.value === '[') bracketDepth += 1;
      else if (tok.value === ']') bracketDepth = Math.max(0, bracketDepth - 1);
      continue;
    }

    if (braceDepth !== 0 || parenDepth !== 0 || bracketDepth !== 0) {
      continue;
    }

    if (tok.kind === 'ident' && (tok.value === 'const' || tok.value === 'let' || tok.value === 'var')) {
      const declNameIndex = i + 1;
      if (!isIdent(tokens[declNameIndex], varName)) {
        continue;
      }
      const eqIndex = findDeclarationEqualsIndex(tokens, i + 2);
      if (eqIndex === -1) {
        return -1;
      }
      if (isReferencedElsewhere(tokens, varName, new Set([declNameIndex, useIndex]))) {
        return -1;
      }
      const unwrapped = unwrapSafeObjectLiteral(tokens, eqIndex + 1);
      if (unwrapped && isValueTerminator(tokens[unwrapped.endIndex], STATEMENT_VALUE_TERMINATORS, true)) {
        return unwrapped.openIndex;
      }
      return -1;
    }
  }

  return -1;
}

const OBJECT_VALUE_TERMINATORS = new Set([',', '}']);
const STATEMENT_VALUE_TERMINATORS = new Set([';', ',', '}']);

interface CheckpointExtractionState {
  enabled?: boolean;
  dynamic: boolean;
}

function advanceToNextObjectProperty(
  tokens: readonly StaticConfigToken[],
  from: number,
  closeBraceIndex: number
): number {
  let cur = from;
  let b = 0;
  let p = 0;
  let k = 0;
  while (cur < closeBraceIndex) {
    const t = tokens[cur];
    if (!t) break;
    if (t.kind === 'punct') {
      if (b === 0 && p === 0 && k === 0 && t.value === ',') {
        return cur + 1;
      }
      if (t.value === '{') b += 1;
      else if (t.value === '}') b = Math.max(0, b - 1);
      else if (t.value === '(') p += 1;
      else if (t.value === ')') p = Math.max(0, p - 1);
      else if (t.value === '[') k += 1;
      else if (t.value === ']') k = Math.max(0, k - 1);
    }
    cur += 1;
  }
  return closeBraceIndex;
}

function extractCheckpointFromObjectLiteral(
  tokens: readonly StaticConfigToken[],
  openBraceIndex: number
): CheckpointExtractionState {
  const closeBraceIndex = findMatchingClose(tokens, openBraceIndex);
  if (closeBraceIndex === -1) {
    return { enabled: undefined, dynamic: true };
  }

  // In VectorRuntime, a present `checkpoint` object defaults to enabled (`enabled !== false`).
  let enabled: boolean | undefined = true;
  let dynamic = false;

  let i = openBraceIndex + 1;
  while (i < closeBraceIndex) {
    const startTok = tokens[i];
    if (!startTok) {
      break;
    }

    if (isPunct(startTok, ',')) {
      i += 1;
      continue;
    }

    // Spread or computed/escaped property key evaluates in source order and can override `enabled`.
    if (isPunct(startTok, '...') || isOpaqueKey(startTok)) {
      enabled = undefined;
      dynamic = true;
      i = advanceToNextObjectProperty(tokens, isPunct(startTok, '[') ? i : i + 1, closeBraceIndex);
      continue;
    }

    const nextTok = tokens[i + 1];

    // Getter accessor (`get enabled() { ... }` or `get [k]() { ... }`)
    if (
      isIdent(startTok, 'get') &&
      nextTok !== undefined &&
      !isPunct(nextTok, ':') &&
      !isPunct(nextTok, ',') &&
      !isPunct(nextTok, '}') &&
      !isPunct(nextTok, '(')
    ) {
      if (isOpaqueKey(nextTok) || isPropertyKey(nextTok, 'enabled')) {
        enabled = undefined;
        dynamic = true;
      }
      i = advanceToNextObjectProperty(tokens, i + 1, closeBraceIndex);
      continue;
    }

    if (isPropertyKey(startTok, 'enabled')) {
      if (isPunct(nextTok, ':')) {
        const valTok = tokens[i + 2];
        const afterVal = tokens[i + 3];
        if (
          valTok?.kind === 'ident' &&
          (valTok.value === 'true' || valTok.value === 'false' || valTok.value === 'undefined') &&
          isValueTerminator(afterVal, OBJECT_VALUE_TERMINATORS)
        ) {
          enabled = valTok.value !== 'false';
          dynamic = false;
        } else {
          enabled = undefined;
          dynamic = true;
        }
      } else if (nextTok === undefined || isPunct(nextTok, ',') || isPunct(nextTok, '}')) {
        // Shorthand `{ enabled }`
        enabled = undefined;
        dynamic = true;
      }
      i = advanceToNextObjectProperty(tokens, i + 1, closeBraceIndex);
      continue;
    }

    i = advanceToNextObjectProperty(tokens, i + 1, closeBraceIndex);
  }

  return { enabled, dynamic };
}

function extractCheckpointValue(
  tokens: readonly StaticConfigToken[],
  valueStartIndex: number,
  terminators: ReadonlySet<string>,
  allowStatementKeyword: boolean
): CheckpointExtractionState {
  const directObject = unwrapSafeObjectLiteral(tokens, valueStartIndex);
  if (directObject && isValueTerminator(tokens[directObject.endIndex], terminators, allowStatementKeyword)) {
    return extractCheckpointFromObjectLiteral(tokens, directObject.openIndex);
  }

  const identRef = unwrapSafeIdentifierRef(tokens, valueStartIndex);
  if (identRef && isValueTerminator(tokens[identRef.endIndex], terminators, allowStatementKeyword)) {
    if (identRef.name === 'null' || identRef.name === 'undefined' || identRef.name === 'false') {
      return { enabled: false, dynamic: false };
    }
    const varObjIndex = findTopLevelVariableObjectLiteral(tokens, identRef.name, identRef.index);
    if (varObjIndex !== -1) {
      return extractCheckpointFromObjectLiteral(tokens, varObjIndex);
    }
  }

  return { enabled: undefined, dynamic: true };
}

function extractFromObjectLiteral(
  tokens: readonly StaticConfigToken[],
  openBraceIndex: number
): StaticConfigExtractionResult {
  const closeBraceIndex = findMatchingClose(tokens, openBraceIndex);
  if (closeBraceIndex === -1) {
    return {
      routesDirDynamic: false,
      routeExcludePatternsDynamic: false,
      checkpointEnabled: undefined,
      checkpointDynamic: true,
    };
  }

  let routesDir: string | undefined;
  let routesDirDynamic = false;
  let routeExcludePatterns: string[] | undefined;
  let routeExcludePatternsDynamic = false;
  let checkpointEnabled: boolean | undefined = false;
  let checkpointDynamic = false;

  // Walk ONLY direct (depth-1) properties of `{ ... }`.
  let i = openBraceIndex + 1;
  while (i < closeBraceIndex) {
    const startTok = tokens[i];
    if (!startTok) {
      break;
    }

    if (isPunct(startTok, ',')) {
      i += 1;
      continue;
    }

    // Spread or computed/escaped property key evaluates in source order: it can override earlier
    // static keys, while later static keys in the same object literal override it.
    if (isPunct(startTok, '...') || isOpaqueKey(startTok)) {
      routesDir = undefined;
      routesDirDynamic = true;
      routeExcludePatterns = undefined;
      routeExcludePatternsDynamic = true;
      checkpointEnabled = undefined;
      checkpointDynamic = true;
      i = advanceToNextObjectProperty(tokens, isPunct(startTok, '[') ? i : i + 1, closeBraceIndex);
      continue;
    }

    const nextTok = tokens[i + 1];

    // Getter accessor (`get checkpoint() { ... }`, `get routesDir() { ... }`, `get [k]() { ... }`)
    if (
      isIdent(startTok, 'get') &&
      nextTok !== undefined &&
      !isPunct(nextTok, ':') &&
      !isPunct(nextTok, ',') &&
      !isPunct(nextTok, '}') &&
      !isPunct(nextTok, '(')
    ) {
      if (isOpaqueKey(nextTok)) {
        routesDir = undefined;
        routesDirDynamic = true;
        routeExcludePatterns = undefined;
        routeExcludePatternsDynamic = true;
        checkpointEnabled = undefined;
        checkpointDynamic = true;
      } else if (isPropertyKey(nextTok, 'routesDir')) {
        routesDir = undefined;
        routesDirDynamic = true;
      } else if (isPropertyKey(nextTok, 'routeExcludePatterns')) {
        routeExcludePatterns = undefined;
        routeExcludePatternsDynamic = true;
      } else if (isPropertyKey(nextTok, 'checkpoint')) {
        checkpointEnabled = undefined;
        checkpointDynamic = true;
      }
      i = advanceToNextObjectProperty(tokens, i + 1, closeBraceIndex);
      continue;
    }

    if (isPropertyKey(startTok, 'routesDir')) {
      if (isPunct(nextTok, ':')) {
        const valTok = tokens[i + 2];
        const afterVal = tokens[i + 3];
        if (
          valTok?.kind === 'string' &&
          !valTok.dynamic &&
          valTok.value.length > 0 &&
          isValueTerminator(afterVal, OBJECT_VALUE_TERMINATORS)
        ) {
          routesDir = valTok.value;
          routesDirDynamic = false;
        } else {
          routesDir = undefined;
          routesDirDynamic = true;
        }
      } else if (nextTok === undefined || isPunct(nextTok, ',') || isPunct(nextTok, '}')) {
        // Shorthand `{ routesDir }`
        routesDir = undefined;
        routesDirDynamic = true;
      }
      i = advanceToNextObjectProperty(tokens, i + 1, closeBraceIndex);
      continue;
    }

    if (isPropertyKey(startTok, 'routeExcludePatterns')) {
      if (isPunct(nextTok, ':')) {
        const valTok = tokens[i + 2];
        if (isPunct(valTok, '[')) {
          const parsed = parseStaticStringArray(tokens, i + 2);
          const afterClose = parsed.ok ? tokens[parsed.closeIndex + 1] : undefined;
          if (parsed.ok && isValueTerminator(afterClose, OBJECT_VALUE_TERMINATORS)) {
            routeExcludePatterns = parsed.values;
            routeExcludePatternsDynamic = false;
          } else {
            routeExcludePatterns = undefined;
            routeExcludePatternsDynamic = true;
          }
        } else {
          routeExcludePatterns = undefined;
          routeExcludePatternsDynamic = true;
        }
      } else if (nextTok === undefined || isPunct(nextTok, ',') || isPunct(nextTok, '}')) {
        // Shorthand `{ routeExcludePatterns }`
        routeExcludePatterns = undefined;
        routeExcludePatternsDynamic = true;
      }
      i = advanceToNextObjectProperty(tokens, i + 1, closeBraceIndex);
      continue;
    }

    if (isPropertyKey(startTok, 'checkpoint')) {
      if (isPunct(nextTok, ':')) {
        const parsed = extractCheckpointValue(tokens, i + 2, OBJECT_VALUE_TERMINATORS, false);
        checkpointEnabled = parsed.enabled;
        checkpointDynamic = parsed.dynamic;
      } else if (nextTok === undefined || isPunct(nextTok, ',') || isPunct(nextTok, '}')) {
        // Shorthand `{ checkpoint }`
        checkpointEnabled = undefined;
        checkpointDynamic = true;
      }
      i = advanceToNextObjectProperty(tokens, i + 1, closeBraceIndex);
      continue;
    }

    i = advanceToNextObjectProperty(tokens, i + 1, closeBraceIndex);
  }

  return {
    routesDir,
    routesDirDynamic,
    routeExcludePatterns,
    routeExcludePatternsDynamic,
    checkpointEnabled,
    checkpointDynamic,
  };
}

/**
 * Extracts config metadata from an exported value expression (`export default <expr>` or
 * `module.exports = <expr>`). Returns `null` only for `null`/`undefined`, which are not a config
 * object: the caller then reports the config as dynamic (see the end of `extractStaticConfigMetadata`).
 */
function extractFromExportedExpression(
  tokens: readonly StaticConfigToken[],
  exprStart: number
): StaticConfigExtractionResult | null {
  const directObject = unwrapSafeObjectLiteral(tokens, exprStart);
  if (directObject && isValueTerminator(tokens[directObject.endIndex], STATEMENT_VALUE_TERMINATORS, true)) {
    return extractFromObjectLiteral(tokens, directObject.openIndex);
  }

  const identRef = unwrapSafeIdentifierRef(tokens, exprStart);
  if (identRef && isValueTerminator(tokens[identRef.endIndex], STATEMENT_VALUE_TERMINATORS, true)) {
    if (identRef.name === 'null' || identRef.name === 'undefined') {
      return null;
    }
    const varObjIndex = findTopLevelVariableObjectLiteral(tokens, identRef.name, identRef.index);
    if (varObjIndex !== -1) {
      return extractFromObjectLiteral(tokens, varObjIndex);
    }
  }

  return {
    routesDirDynamic: true,
    routeExcludePatternsDynamic: true,
    checkpointEnabled: undefined,
    checkpointDynamic: true,
  };
}

/**
 * Index just past a `module.exports` or bare `exports` reference at `index`, or -1 (also for a property
 * such as `other.exports` and a key such as `{ exports: ... }`).
 */
function commonJsExportsEnd(tokens: readonly StaticConfigToken[], index: number): number {
  if (isPunct(tokens[index - 1], '.') || isObjectKeyAt(tokens, index)) {
    return -1;
  }
  if (isIdent(tokens[index], 'module') && isPunct(tokens[index + 1], '.') && isIdent(tokens[index + 2], 'exports')) {
    return index + 3;
  }
  return isIdent(tokens[index], 'exports') ? index + 1 : -1;
}

/**
 * Whether a CommonJS config reaches its exports other than through `module.exports` / `exports`:
 * `this` and `arguments[0]` are the exports object, `require` can load the module itself, and
 * `module` can be read some other way (`module['exports']`, `const m = module`).
 */
function reachesCommonJsExportsIndirectly(tokens: readonly StaticConfigToken[]): boolean {
  const moduleExports = new Set(
    tokens.flatMap((tok, index) => (isIdent(tok, 'module') && commonJsExportsEnd(tokens, index) !== -1 ? [index] : []))
  );
  return (
    isReferencedElsewhere(tokens, 'module', moduleExports) ||
    ['this', 'arguments', 'require'].some((name) => isReferencedElsewhere(tokens, name))
  );
}

/**
 * Extracts static `routesDir`, `routeExcludePatterns`, and `checkpoint` metadata
 * from a config file's source without executing user code. Scopes inspection to
 * the exported config object (depth-1 properties only) so nested objects, helper
 * code, and TypeScript `interface`/`type` declarations never produce false matches.
 *
 * Like `ConfigLoader`, only the default export is the config (Bun gives CommonJS modules one), so
 * ES named exports are never read. A config without a static default-exported object is reported
 * as dynamic: `generate`/`build` then import it, and `ConfigLoader` decides (VEC-90).
 */
export function extractStaticConfigMetadata(source: string): StaticConfigExtractionResult {
  const tokens = tokenizeConfigSource(source);
  // A direct `eval` can run code that references the config without naming it in the source.
  if (isReferencedElsewhere(tokens, 'eval')) {
    return allDynamic();
  }

  let braceDepth = 0;
  let parenDepth = 0;
  let bracketDepth = 0;

  let namedRoutesDir: string | undefined;
  let namedRoutesDirDynamic = false;
  let namedExcludes: string[] | undefined;
  let namedExcludesDynamic = false;
  let namedCheckpointEnabled: boolean | undefined = false;
  let namedCheckpointDynamic = false;
  let sawCommonJsExport = false;
  // `module.exports` or `exports` used other than as a top-level assignment (read, aliased, passed to a
  // function, mutated in place, or assigned inside a block): the assignments may not be its runtime value.
  let commonJsExportsEscape = false;

  const markAllDynamic = (): void => {
    namedRoutesDir = undefined;
    namedRoutesDirDynamic = true;
    namedExcludes = undefined;
    namedExcludesDynamic = true;
    namedCheckpointEnabled = undefined;
    namedCheckpointDynamic = true;
  };

  const applyNamedPropertyAssignment = (propTok: StaticConfigToken | undefined, valueStart: number): void => {
    if (isOpaqueKey(propTok)) {
      markAllDynamic();
    } else if (isPropertyKey(propTok, 'routesDir')) {
      const valTok = tokens[valueStart];
      const afterVal = tokens[valueStart + 1];
      if (
        valTok?.kind === 'string' &&
        !valTok.dynamic &&
        valTok.value.length > 0 &&
        isValueTerminator(afterVal, STATEMENT_VALUE_TERMINATORS, true)
      ) {
        namedRoutesDir = valTok.value;
        namedRoutesDirDynamic = false;
      } else {
        namedRoutesDir = undefined;
        namedRoutesDirDynamic = true;
      }
    } else if (isPropertyKey(propTok, 'routeExcludePatterns')) {
      const valTok = tokens[valueStart];
      if (isPunct(valTok, '[')) {
        const parsed = parseStaticStringArray(tokens, valueStart);
        const afterClose = parsed.ok ? tokens[parsed.closeIndex + 1] : undefined;
        if (parsed.ok && isValueTerminator(afterClose, STATEMENT_VALUE_TERMINATORS, true)) {
          namedExcludes = parsed.values;
          namedExcludesDynamic = false;
        } else {
          namedExcludes = undefined;
          namedExcludesDynamic = true;
        }
      } else {
        namedExcludes = undefined;
        namedExcludesDynamic = true;
      }
    } else if (isPropertyKey(propTok, 'checkpoint')) {
      const parsed = extractCheckpointValue(tokens, valueStart, STATEMENT_VALUE_TERMINATORS, true);
      namedCheckpointEnabled = parsed.enabled;
      namedCheckpointDynamic = parsed.dynamic;
    }
  };

  /**
   * Applies `module.exports = <expr>`, `module.exports.<key> = <expr>` or `[module.]exports[<key>] = <expr>`,
   * where `module.exports` / `exports` ends just before `at`. Returns `false` for any other use.
   */
  const applyCommonJsAssignment = (isModuleExports: boolean, at: number): boolean => {
    if (isModuleExports && isPunct(tokens[at], '=')) {
      const extracted = extractFromExportedExpression(tokens, at + 1);
      if (extracted === null) {
        return false;
      }
      namedRoutesDir = extracted.routesDir;
      namedRoutesDirDynamic = extracted.routesDirDynamic;
      namedExcludes = extracted.routeExcludePatterns;
      namedExcludesDynamic = extracted.routeExcludePatternsDynamic;
      namedCheckpointEnabled = extracted.checkpointEnabled;
      namedCheckpointDynamic = extracted.checkpointDynamic;
      return true;
    }
    if (isPunct(tokens[at], '.') && isPunct(tokens[at + 2], '=')) {
      applyNamedPropertyAssignment(tokens[at + 1], at + 3);
      return true;
    }
    if (isPunct(tokens[at], '[')) {
      const closeBracket = findMatchingClose(tokens, at);
      if (closeBracket !== -1 && isPunct(tokens[closeBracket + 1], '=')) {
        const keyTok = tokens[at + 1];
        if (closeBracket === at + 2 && keyTok?.kind === 'string' && !keyTok.dynamic) {
          applyNamedPropertyAssignment(keyTok, closeBracket + 2);
        } else {
          markAllDynamic();
        }
        return true;
      }
    }
    return false;
  };

  for (let i = 0; i < tokens.length; i += 1) {
    const tok = tokens[i];
    if (!tok) continue;

    if (tok.kind === 'punct') {
      if (tok.value === '{') braceDepth += 1;
      else if (tok.value === '}') braceDepth = Math.max(0, braceDepth - 1);
      else if (tok.value === '(') parenDepth += 1;
      else if (tok.value === ')') parenDepth = Math.max(0, parenDepth - 1);
      else if (tok.value === '[') bracketDepth += 1;
      else if (tok.value === ']') bracketDepth = Math.max(0, bracketDepth - 1);
      continue;
    }

    const atTopLevel = braceDepth === 0 && parenDepth === 0 && bracketDepth === 0;

    // CommonJS: `module.exports = ...`, `module.exports.<key> = ...`, `[module.]exports[<key>] = ...`.
    const exportsEnd = commonJsExportsEnd(tokens, i);
    if (exportsEnd !== -1) {
      sawCommonJsExport = true;
      if (!atTopLevel || !applyCommonJsAssignment(isIdent(tok, 'module'), exportsEnd)) {
        commonJsExportsEscape = true;
      }
      continue;
    }

    if (!atTopLevel) {
      continue;
    }

    // Handle `export default ...`
    if (isIdent(tok, 'export') && isIdent(tokens[i + 1], 'default')) {
      const extracted = extractFromExportedExpression(tokens, i + 2);
      if (extracted !== null) {
        return extracted;
      }
      continue;
    }
  }

  if (!sawCommonJsExport || commonJsExportsEscape || reachesCommonJsExportsIndirectly(tokens)) {
    // No default-exported object we could read (no default export, `export default null`, a
    // re-exported default, or CommonJS exports used beyond plain assignments): leave it to
    // `ConfigLoader`, which rejects anything but a config object.
    return allDynamic();
  }

  return {
    routesDir: namedRoutesDir,
    routesDirDynamic: namedRoutesDirDynamic,
    routeExcludePatterns: namedExcludes,
    routeExcludePatternsDynamic: namedExcludesDynamic,
    checkpointEnabled: namedCheckpointEnabled,
    checkpointDynamic: namedCheckpointDynamic,
  };
}

/**
 * Returns `true` when a generated static entrypoint should wire the opt-in
 * checkpoint gateway factory (`checkpointEnabled === true` or conservative
 * fallback when `checkpointDynamic` is `true`).
 */
export function shouldIncludeCheckpointGateway(meta: StaticConfigExtractionResult): boolean {
  return meta.checkpointEnabled === true || meta.checkpointDynamic;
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
      checkpointEnabled: false,
      checkpointDynamic: false,
    };
  }

  // A file that cannot be read or parsed, a JSON config that is not an object, or a JSON value of the
  // wrong type is left to `ConfigLoader`, which loads it as `vector start` does or fails (VEC-101).
  try {
    const source = readFileSync(resolvedPath, 'utf8');
    if (resolvedPath.toLowerCase().endsWith('.json')) {
      const parsed = JSON.parse(source) as unknown;
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        return { exists: true, resolvedPath, ...allDynamic() };
      }
      const obj = parsed as Record<string, unknown>;
      const routesDirKnown = obj.routesDir === undefined || typeof obj.routesDir === 'string';
      const excludesKnown =
        obj.routeExcludePatterns === undefined ||
        (Array.isArray(obj.routeExcludePatterns) && obj.routeExcludePatterns.every((item) => typeof item === 'string'));
      const rawCheckpoint = obj.checkpoint;
      const checkpointEnabled =
        Boolean(rawCheckpoint && typeof rawCheckpoint === 'object' && !Array.isArray(rawCheckpoint)) &&
        (rawCheckpoint as Record<string, unknown>).enabled !== false;
      return {
        exists: true,
        resolvedPath,
        routesDir: routesDirKnown && obj.routesDir ? (obj.routesDir as string) : undefined,
        routesDirDynamic: !routesDirKnown,
        routeExcludePatterns: excludesKnown ? (obj.routeExcludePatterns as string[] | undefined) : undefined,
        routeExcludePatternsDynamic: !excludesKnown,
        checkpointEnabled,
        checkpointDynamic: false,
      };
    }

    const extracted = extractStaticConfigMetadata(source);
    return {
      exists: true,
      resolvedPath,
      ...extracted,
    };
  } catch {
    return { exists: true, resolvedPath, ...allDynamic() };
  }
}
