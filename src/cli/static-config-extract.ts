import { existsSync, readFileSync } from 'node:fs';
import { isAbsolute, resolve } from 'node:path';

type StaticConfigToken =
  | { kind: 'ident'; value: string }
  | { kind: 'string'; value: string; interpolated: boolean }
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
    (token.kind === 'string' && !token.interpolated && token.value === name)
  );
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
      if (token.kind === 'string' && !token.interpolated) {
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
): { name: string; endIndex: number } | null {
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
      return { name: ident.value, endIndex: cursor };
    }
    return null;
  }

  return null;
}

const OBJECT_MUTATING_METHODS = new Set(['assign', 'defineProperty', 'defineProperties']);
const REFLECT_MUTATING_METHODS = new Set(['set', 'defineProperty', 'deleteProperty']);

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

function isAssignmentOperatorAt(tokens: readonly StaticConfigToken[], index: number): boolean {
  const tok = tokens[index];
  if (isPunct(tok, '=')) {
    return true;
  }
  // Logical assignment (`??=`, `||=`, `&&=`) tokenizes as two identical puncts followed by `=`.
  if (
    tok?.kind === 'punct' &&
    (tok.value === '?' || tok.value === '|' || tok.value === '&') &&
    isPunct(tokens[index + 1], tok.value) &&
    isPunct(tokens[index + 2], '=')
  ) {
    return true;
  }
  return false;
}

function isVariableMutatedOrReassigned(
  tokens: readonly StaticConfigToken[],
  varName: string,
  declNameIndex: number
): boolean {
  for (let m = 0; m < tokens.length; m += 1) {
    const tok = tokens[m];
    if (!tok) continue;

    // Detect `Object.assign(varName, ...)`, `Object.defineProperty(varName, ...)`,
    // `Reflect.set(varName, ...)`, etc.
    if (
      (isIdent(tok, 'Object') &&
        isPunct(tokens[m + 1], '.') &&
        tokens[m + 2]?.kind === 'ident' &&
        OBJECT_MUTATING_METHODS.has(tokens[m + 2]?.value ?? '')) ||
      (isIdent(tok, 'Reflect') &&
        isPunct(tokens[m + 1], '.') &&
        tokens[m + 2]?.kind === 'ident' &&
        REFLECT_MUTATING_METHODS.has(tokens[m + 2]?.value ?? ''))
    ) {
      if (isPunct(tokens[m + 3], '(')) {
        const argRef = unwrapSafeIdentifierRef(tokens, m + 4);
        if (argRef && argRef.name === varName && isPunct(tokens[argRef.endIndex], ',')) {
          return true;
        }
      }
      continue;
    }

    if (m === declNameIndex || !isIdent(tok, varName)) {
      continue;
    }

    const prev = tokens[m - 1];
    // Property access on another object (`other.cfg`)
    if (isPunct(prev, '.')) {
      continue;
    }

    // Re-declaration (`var cfg = ...`)
    if (prev?.kind === 'ident' && (prev.value === 'const' || prev.value === 'let' || prev.value === 'var')) {
      return true;
    }

    // Direct reassignment (`cfg = ...`, `cfg ??= ...`, `cfg ||= ...`, `cfg &&= ...`)
    if (isAssignmentOperatorAt(tokens, m + 1)) {
      return true;
    }

    // Member access chain (`cfg.checkpoint = ...`, `cfg['checkpoint'] = ...`, `cfg.checkpoint.enabled = ...`, `delete cfg.checkpoint`)
    let cursor = m + 1;
    let hasMemberAccess = false;
    while (cursor < tokens.length) {
      if (isPunct(tokens[cursor], '.') && tokens[cursor + 1]?.kind === 'ident') {
        hasMemberAccess = true;
        cursor += 2;
        continue;
      }
      if (isPunct(tokens[cursor], '[')) {
        const closeBracket = findMatchingClose(tokens, cursor);
        if (closeBracket === -1) {
          return true;
        }
        hasMemberAccess = true;
        cursor = closeBracket + 1;
        continue;
      }
      break;
    }

    if (hasMemberAccess && (isIdent(prev, 'delete') || isAssignmentOperatorAt(tokens, cursor))) {
      return true;
    }
  }

  return false;
}

/**
 * Finds a top-level `const|let|var <name> [: Type] = <expr>` declaration and returns
 * the `{` token index if its initializer is a safe object literal (or pass-through wrapper)
 * and the binding is never subsequently reassigned or property-mutated.
 */
function findTopLevelVariableObjectLiteral(tokens: readonly StaticConfigToken[], varName: string): number {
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
      if (isVariableMutatedOrReassigned(tokens, varName, declNameIndex)) {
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

    // Spread or computed property key evaluates in source order and can override `enabled`.
    if (isPunct(startTok, '...') || isPunct(startTok, '[')) {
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
      if (isPunct(nextTok, '[') || isPropertyKey(nextTok, 'enabled')) {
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
    const varObjIndex = findTopLevelVariableObjectLiteral(tokens, identRef.name);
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

    // Spread or computed property key evaluates in source order: it can override earlier
    // static keys, while later static keys in the same object literal override it.
    if (isPunct(startTok, '...') || isPunct(startTok, '[')) {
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
      if (isPunct(nextTok, '[')) {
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
          !valTok.interpolated &&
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
 * `module.exports = <expr>`). Returns `null` only for `null`/`undefined` (so `export default null`
 * falls through to named exports, matching `ConfigLoader`).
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
    const varObjIndex = findTopLevelVariableObjectLiteral(tokens, identRef.name);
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
 * Extracts static `routesDir`, `routeExcludePatterns`, and `checkpoint` metadata
 * from a config file's source without executing user code. Scopes inspection to
 * the exported config object (depth-1 properties only) so nested objects, helper
 * code, and TypeScript `interface`/`type` declarations never produce false matches.
 */
export function extractStaticConfigMetadata(source: string): StaticConfigExtractionResult {
  const tokens = tokenizeConfigSource(source);

  let braceDepth = 0;
  let parenDepth = 0;
  let bracketDepth = 0;

  let namedRoutesDir: string | undefined;
  let namedRoutesDirDynamic = false;
  let namedExcludes: string[] | undefined;
  let namedExcludesDynamic = false;
  let namedCheckpointEnabled: boolean | undefined = false;
  let namedCheckpointDynamic = false;

  const applyNamedPropertyAssignment = (propTok: StaticConfigToken | undefined, valueStart: number): void => {
    if (isPropertyKey(propTok, 'routesDir')) {
      const valTok = tokens[valueStart];
      const afterVal = tokens[valueStart + 1];
      if (
        valTok?.kind === 'string' &&
        !valTok.interpolated &&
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

  const markAllDynamic = (): void => {
    namedRoutesDir = undefined;
    namedRoutesDirDynamic = true;
    namedExcludes = undefined;
    namedExcludesDynamic = true;
    namedCheckpointEnabled = undefined;
    namedCheckpointDynamic = true;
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

    if (braceDepth !== 0 || parenDepth !== 0 || bracketDepth !== 0) {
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

    // Handle CommonJS `module.exports = ...` and `module.exports.<key> = ...` / `module.exports[<key>] = ...`
    if (isIdent(tok, 'module') && isPunct(tokens[i + 1], '.') && isIdent(tokens[i + 2], 'exports')) {
      if (isPunct(tokens[i + 3], '=')) {
        const extracted = extractFromExportedExpression(tokens, i + 4);
        if (extracted !== null) {
          namedRoutesDir = extracted.routesDir;
          namedRoutesDirDynamic = extracted.routesDirDynamic;
          namedExcludes = extracted.routeExcludePatterns;
          namedExcludesDynamic = extracted.routeExcludePatternsDynamic;
          namedCheckpointEnabled = extracted.checkpointEnabled;
          namedCheckpointDynamic = extracted.checkpointDynamic;
        }
        continue;
      }
      if (isPunct(tokens[i + 3], '.') && isPunct(tokens[i + 5], '=')) {
        applyNamedPropertyAssignment(tokens[i + 4], i + 6);
        continue;
      }
      if (isPunct(tokens[i + 3], '[')) {
        const closeBracket = findMatchingClose(tokens, i + 3);
        if (closeBracket !== -1 && isPunct(tokens[closeBracket + 1], '=')) {
          const keyTok = tokens[i + 4];
          if (closeBracket === i + 5 && keyTok?.kind === 'string' && !keyTok.interpolated) {
            applyNamedPropertyAssignment(keyTok, closeBracket + 2);
          } else {
            markAllDynamic();
          }
          continue;
        }
      }
    }

    // Handle CommonJS `exports.<key> = ...` / `exports[<key>] = ...`
    if (isIdent(tok, 'exports') && !isPunct(tokens[i - 1], '.')) {
      if (isPunct(tokens[i + 1], '.') && isPunct(tokens[i + 3], '=')) {
        applyNamedPropertyAssignment(tokens[i + 2], i + 4);
        continue;
      }
      if (isPunct(tokens[i + 1], '[')) {
        const closeBracket = findMatchingClose(tokens, i + 1);
        if (closeBracket !== -1 && isPunct(tokens[closeBracket + 1], '=')) {
          const keyTok = tokens[i + 2];
          if (closeBracket === i + 3 && keyTok?.kind === 'string' && !keyTok.interpolated) {
            applyNamedPropertyAssignment(keyTok, closeBracket + 2);
          } else {
            markAllDynamic();
          }
          continue;
        }
      }
    }

    // Handle `export * from '...'` conservatively
    if (isIdent(tok, 'export') && isPunct(tokens[i + 1], '*')) {
      markAllDynamic();
      continue;
    }

    // Handle `export { ... }` re-exports / deferred named exports conservatively
    if (isIdent(tok, 'export') && isPunct(tokens[i + 1], '{')) {
      const closeExportBrace = findMatchingClose(tokens, i + 1);
      if (closeExportBrace !== -1) {
        for (let k = i + 2; k < closeExportBrace; k += 1) {
          const item = tokens[k];
          if (isPropertyKey(item, 'default') && !isIdent(tokens[k + 1], 'as')) {
            // `export { default } from './base'` or `export { config as default }`
            return {
              routesDirDynamic: true,
              routeExcludePatternsDynamic: true,
              checkpointEnabled: undefined,
              checkpointDynamic: true,
            };
          }
          if (isPropertyKey(item, 'routesDir')) {
            namedRoutesDir = undefined;
            namedRoutesDirDynamic = true;
          } else if (isPropertyKey(item, 'routeExcludePatterns')) {
            namedExcludes = undefined;
            namedExcludesDynamic = true;
          } else if (isPropertyKey(item, 'checkpoint')) {
            namedCheckpointEnabled = undefined;
            namedCheckpointDynamic = true;
          }
        }
      }
      continue;
    }

    // Handle top-level named exports (`export const routesDir = './api';`)
    if (
      isIdent(tok, 'export') &&
      tokens[i + 1]?.kind === 'ident' &&
      (tokens[i + 1]?.value === 'const' || tokens[i + 1]?.value === 'let' || tokens[i + 1]?.value === 'var')
    ) {
      const declNameIndex = i + 2;
      const nameTok = tokens[declNameIndex];
      const eqIndex = findDeclarationEqualsIndex(tokens, i + 3);
      const isMutated =
        nameTok?.kind === 'ident' && isVariableMutatedOrReassigned(tokens, nameTok.value, declNameIndex);
      if (eqIndex === -1 || isMutated) {
        if (isIdent(nameTok, 'routesDir')) {
          namedRoutesDir = undefined;
          namedRoutesDirDynamic = true;
        } else if (isIdent(nameTok, 'routeExcludePatterns')) {
          namedExcludes = undefined;
          namedExcludesDynamic = true;
        } else if (isIdent(nameTok, 'checkpoint')) {
          namedCheckpointEnabled = undefined;
          namedCheckpointDynamic = true;
        }
        continue;
      }

      applyNamedPropertyAssignment(nameTok, eqIndex + 1);
    }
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
        const rawCheckpoint = obj.checkpoint;
        const checkpointEnabled =
          Boolean(rawCheckpoint && typeof rawCheckpoint === 'object' && !Array.isArray(rawCheckpoint)) &&
          (rawCheckpoint as Record<string, unknown>).enabled !== false;
        return {
          exists: true,
          resolvedPath,
          routesDir,
          routesDirDynamic: false,
          routeExcludePatterns,
          routeExcludePatternsDynamic: false,
          checkpointEnabled,
          checkpointDynamic: false,
        };
      }
      return {
        exists: true,
        resolvedPath,
        routesDirDynamic: false,
        routeExcludePatternsDynamic: false,
        checkpointEnabled: false,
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
    return {
      exists: true,
      resolvedPath,
      routesDirDynamic: false,
      routeExcludePatternsDynamic: false,
      checkpointEnabled: undefined,
      checkpointDynamic: true,
    };
  }
}
