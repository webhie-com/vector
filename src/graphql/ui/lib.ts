/**
 * Pure, DOM-free helpers for Vector's first-party GraphQL Query Explorer (VEC-54).
 *
 * Imported by `explorer.ts` (bundled for browsers), `src/graphql/explorer.ts`
 * (for HTML attribute escaping), and unit tests directly. Must never reference
 * browser globals (`window`, `document`, `localStorage`) or `graphql` runtime.
 */

export const INTROSPECTION_QUERY = `query IntrospectionQuery {
  __schema {
    queryType { name }
    mutationType { name }
    subscriptionType { name }
    types {
      ...FullType
    }
    directives {
      name
      description
      locations
      args {
        ...InputValue
      }
    }
  }
}

fragment FullType on __Type {
  kind
  name
  description
  fields(includeDeprecated: true) {
    name
    description
    args {
      ...InputValue
    }
    type {
      ...TypeRef
    }
    isDeprecated
    deprecationReason
  }
  inputFields {
    ...InputValue
  }
  interfaces {
    ...TypeRef
  }
  enumValues(includeDeprecated: true) {
    name
    description
    isDeprecated
    deprecationReason
  }
  possibleTypes {
    ...TypeRef
  }
}

fragment InputValue on __InputValue {
  name
  description
  type { ...TypeRef }
  defaultValue
}

fragment TypeRef on __Type {
  kind
  name
  ofType {
    kind
    name
    ofType {
      kind
      name
      ofType {
        kind
        name
        ofType {
          kind
          name
          ofType {
            kind
            name
            ofType {
              kind
              name
            }
          }
        }
      }
    }
  }
}`;

export type GraphQLTokenKind =
  | 'comment'
  | 'string'
  | 'keyword'
  | 'type'
  | 'variable'
  | 'directive'
  | 'number'
  | 'boolean'
  | 'null'
  | 'punctuator'
  | 'name'
  | 'whitespace';

export interface GraphQLToken {
  readonly kind: GraphQLTokenKind;
  readonly value: string;
  readonly start: number;
  readonly end: number;
}

export type IntrospectionTypeKind =
  | 'SCALAR'
  | 'OBJECT'
  | 'INTERFACE'
  | 'UNION'
  | 'ENUM'
  | 'INPUT_OBJECT'
  | 'LIST'
  | 'NON_NULL';

export interface IntrospectionTypeRef {
  readonly kind: IntrospectionTypeKind;
  readonly name?: string | null;
  readonly ofType?: IntrospectionTypeRef | null;
}

export interface IntrospectionInputValue {
  readonly name: string;
  readonly description?: string | null;
  readonly type: IntrospectionTypeRef;
  readonly defaultValue?: string | null;
}

export interface IntrospectionField {
  readonly name: string;
  readonly description?: string | null;
  readonly args: readonly IntrospectionInputValue[];
  readonly type: IntrospectionTypeRef;
  readonly isDeprecated?: boolean;
  readonly deprecationReason?: string | null;
}

export interface IntrospectionEnumValue {
  readonly name: string;
  readonly description?: string | null;
  readonly isDeprecated?: boolean;
  readonly deprecationReason?: string | null;
}

export interface IntrospectionType {
  readonly kind: IntrospectionTypeKind;
  readonly name: string;
  readonly description?: string | null;
  readonly fields?: readonly IntrospectionField[] | null;
  readonly inputFields?: readonly IntrospectionInputValue[] | null;
  readonly interfaces?: readonly IntrospectionTypeRef[] | null;
  readonly enumValues?: readonly IntrospectionEnumValue[] | null;
  readonly possibleTypes?: readonly IntrospectionTypeRef[] | null;
}

export interface IntrospectionDirective {
  readonly name: string;
  readonly description?: string | null;
  readonly locations: readonly string[];
  readonly args: readonly IntrospectionInputValue[];
}

export interface IntrospectionSchema {
  readonly queryType?: { readonly name: string } | null;
  readonly mutationType?: { readonly name: string } | null;
  readonly subscriptionType?: { readonly name: string } | null;
  readonly types: readonly IntrospectionType[];
  readonly directives?: readonly IntrospectionDirective[] | null;
}

export interface IndexedField {
  readonly name: string;
  readonly description: string;
  readonly returnType: string;
  readonly namedReturnType: string;
  readonly isDeprecated: boolean;
  readonly deprecationReason: string;
  readonly field: IntrospectionField;
  readonly searchText: string;
}

export interface IndexedType {
  readonly name: string;
  readonly kind: IntrospectionTypeKind;
  readonly description: string;
  readonly isBuiltIn: boolean;
  readonly type: IntrospectionType;
  readonly searchText: string;
}

export interface IndexedSchema {
  readonly queryTypeName: string | null;
  readonly mutationTypeName: string | null;
  readonly subscriptionTypeName: string | null;
  readonly queries: readonly IndexedField[];
  readonly mutations: readonly IndexedField[];
  readonly subscriptions: readonly IndexedField[];
  readonly types: readonly IndexedType[];
  readonly typesByName: ReadonlyMap<string, IntrospectionType>;
  readonly directives: readonly IntrospectionDirective[];
}

export type SchemaTab = 'queries' | 'mutations' | 'subscriptions' | 'types';

export interface SchemaSearchOptions {
  readonly tab: SchemaTab;
  readonly query?: string;
  readonly offset?: number;
  readonly limit?: number;
}

export interface SchemaSearchResult {
  readonly tab: SchemaTab;
  readonly items: readonly (IndexedField | IndexedType)[];
  readonly total: number;
  readonly offset: number;
  readonly limit: number;
  readonly hasMore: boolean;
}

export interface BuiltOperation {
  readonly operationName: string;
  readonly query: string;
  readonly variables: Record<string, unknown>;
  readonly variablesJson: string;
}

export interface GraphQLCompletion {
  readonly label: string;
  readonly kind: 'field' | 'arg' | 'type' | 'keyword' | 'directive' | 'enum';
  readonly detail?: string;
  readonly description?: string;
  readonly insertText: string;
}

export interface BuildGraphQLCurlOptions {
  readonly url: string;
  readonly query: string;
  readonly variables?: Record<string, unknown> | null;
  readonly operationName?: string | null;
  readonly headers?: Readonly<Record<string, string>>;
  readonly includeSensitiveHeaders?: boolean;
}

export interface ExplorerErrorLocation {
  readonly line: number;
  readonly column: number;
}

export interface ExplorerValidationIssue {
  readonly path?: readonly (string | number)[];
  readonly message: string;
}

export interface ExplorerGraphQLError {
  readonly message: string;
  readonly code?: string;
  readonly locations: readonly ExplorerErrorLocation[];
  readonly path: readonly (string | number)[];
  readonly issues: readonly ExplorerValidationIssue[];
  readonly extensions?: Record<string, unknown>;
}

export type ParsedExplorerResponse =
  | {
      readonly kind: 'graphql';
      readonly status: number;
      readonly data: unknown;
      readonly errors: readonly ExplorerGraphQLError[];
      readonly extensions?: Record<string, unknown>;
      readonly parsed: Record<string, unknown>;
      readonly raw: string;
      readonly formatted: string;
    }
  | {
      readonly kind: 'json';
      readonly status: number;
      readonly parsed: unknown;
      readonly raw: string;
      readonly formatted: string;
    }
  | {
      readonly kind: 'text';
      readonly status: number;
      readonly contentType: string;
      readonly raw: string;
    };

const GRAPHQL_KEYWORDS = new Set([
  'query',
  'mutation',
  'subscription',
  'fragment',
  'on',
  'type',
  'interface',
  'union',
  'enum',
  'input',
  'scalar',
  'extend',
  'schema',
  'directive',
  'implements',
  'repeatable',
]);

const BUILTIN_SCALARS = new Set(['String', 'Int', 'Float', 'Boolean', 'ID']);

const JSON_TOKEN_REGEX =
  /"(?:\\[\s\S]|[^\\"])*"(?:\s*:)?|\b(?:true|false)\b|\bnull\b|-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?/g;

export const SENSITIVE_HEADER_NAMES: ReadonlySet<string> = new Set([
  'authorization',
  'proxy-authorization',
  'cookie',
  'set-cookie',
  'x-api-key',
  'api-key',
  'x-auth-token',
  'x-access-token',
  'x-csrf-token',
]);

const DEFAULT_SEARCH_LIMIT = 100;
const MAX_SEARCH_LIMIT = 500;
const MAX_OPERATION_DEPTH = 6;
const MAX_VARIABLE_DEPTH = 6;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Escapes HTML text and attribute characters plus Unicode line/paragraph
 * separators (`U+2028` / `U+2029`) so interpolated data can never break HTML
 * markup, attributes, or JS-like parsers.
 */
export function escapeHtml(value: unknown): string {
  return String(value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;')
    .replace(/\u2028/g, '&#x2028;')
    .replace(/\u2029/g, '&#x2029;');
}

/** Escapes a value for safe embedding inside a double-quoted HTML attribute. */
export function escapeAttr(value: unknown): string {
  return escapeHtml(value);
}

function normalizeRoutePath(path: string): string {
  const trimmed = path.trim();
  if (!trimmed) return '/';
  const withLeading = trimmed.startsWith('/') ? trimmed : `/${trimmed}`;
  const collapsed = withLeading.replace(/\/+/g, '/');
  if (collapsed === '/') return '/';
  const stripped = collapsed.replace(/\/+$/, '');
  return stripped.length > 0 ? stripped : '/';
}

/**
 * The `localStorage` key for one persisted Explorer setting (`history`, `auth`, ...), scoped to the
 * GraphQL endpoint so that two Explorers on one origin never share history or saved credentials.
 */
export const explorerStorageKey = (name: string, endpoint: string): string => `vector-gql-${name}-v1:${endpoint}`;

/**
 * Resolves the GraphQL endpoint URL relative to `window.location.pathname`,
 * preserving reverse-proxy path prefixes and normalizing trailing slashes.
 */
export function resolveEndpointUrl(
  configuredEndpoint: string,
  windowPathname: string,
  configuredExplorerPath?: string
): string {
  const trimmedEndpoint = configuredEndpoint.trim();
  if (/^https?:\/\//i.test(trimmedEndpoint)) {
    return trimmedEndpoint;
  }

  const endpoint = normalizeRoutePath(trimmedEndpoint || '/graphql');
  const pathname = normalizeRoutePath(windowPathname || '/');

  if (configuredExplorerPath && configuredExplorerPath.trim().length > 0) {
    const explorerPath = normalizeRoutePath(configuredExplorerPath);
    if (explorerPath !== '/' && (pathname === explorerPath || pathname.endsWith(explorerPath))) {
      const prefix = pathname.slice(0, pathname.length - explorerPath.length);
      if (prefix.length > 0) {
        return endpoint === '/' ? prefix : `${prefix}${endpoint}`;
      }
      return endpoint;
    }
  }

  if (endpoint === '/') {
    return pathname;
  }
  if (pathname === endpoint || pathname.endsWith(endpoint)) {
    return pathname;
  }
  const nestedIdx = pathname.lastIndexOf(`${endpoint}/`);
  if (nestedIdx !== -1) {
    const prefix = pathname.slice(0, nestedIdx);
    return `${prefix}${endpoint}`;
  }
  return endpoint;
}

function isNameStart(ch: number): boolean {
  return (ch >= 65 && ch <= 90) || (ch >= 97 && ch <= 122) || ch === 95;
}

function isNameContinue(ch: number): boolean {
  return isNameStart(ch) || (ch >= 48 && ch <= 57);
}

function isDigit(ch: number): boolean {
  return ch >= 48 && ch <= 57;
}

function looksLikeTypeName(name: string, prevNonWs: GraphQLToken | undefined): boolean {
  if (BUILTIN_SCALARS.has(name)) {
    return true;
  }
  const first = name.charCodeAt(0);
  if (first < 65 || first > 90) {
    return false;
  }
  if (
    prevNonWs &&
    (prevNonWs.value === ':' ||
      prevNonWs.value === 'on' ||
      prevNonWs.value === 'implements' ||
      prevNonWs.value === '[' ||
      prevNonWs.value === '|' ||
      prevNonWs.value === '&')
  ) {
    return true;
  }
  for (let i = 1; i < name.length; i += 1) {
    const c = name.charCodeAt(i);
    if (c >= 97 && c <= 122) {
      return true;
    }
  }
  return false;
}

/**
 * Total, non-throwing GraphQL lexer covering comments, block strings, strings,
 * variables, directives, keywords, types, numbers, booleans, null, and punctuators.
 */
export function tokenizeGraphQL(source: string): GraphQLToken[] {
  const tokens: GraphQLToken[] = [];
  const len = source.length;
  let i = 0;
  let prevNonWs: GraphQLToken | undefined;

  while (i < len) {
    const ch = source.charCodeAt(i);

    // Whitespace (space, tab, CR, LF, BOM)
    if (ch === 32 || ch === 9 || ch === 10 || ch === 13 || ch === 0xfeff) {
      const start = i;
      i += 1;
      while (i < len) {
        const c = source.charCodeAt(i);
        if (c === 32 || c === 9 || c === 10 || c === 13 || c === 0xfeff) {
          i += 1;
        } else {
          break;
        }
      }
      tokens.push({ kind: 'whitespace', value: source.slice(start, i), start, end: i });
      continue;
    }

    // Comment (# to end of line)
    if (ch === 35) {
      const start = i;
      i += 1;
      while (i < len && source.charCodeAt(i) !== 10 && source.charCodeAt(i) !== 13) {
        i += 1;
      }
      const token: GraphQLToken = { kind: 'comment', value: source.slice(start, i), start, end: i };
      tokens.push(token);
      continue;
    }

    // Block string ("""...""") or single-line string ("...")
    if (ch === 34) {
      const start = i;
      if (source.charCodeAt(i + 1) === 34 && source.charCodeAt(i + 2) === 34) {
        i += 3;
        while (i < len) {
          if (source.charCodeAt(i) === 92 && source.slice(i + 1, i + 4) === '"""') {
            i += 4;
            continue;
          }
          if (source.slice(i, i + 3) === '"""') {
            i += 3;
            break;
          }
          i += 1;
        }
      } else {
        i += 1;
        while (i < len) {
          const c = source.charCodeAt(i);
          if (c === 92 && i + 1 < len) {
            i += 2;
            continue;
          }
          if (c === 34) {
            i += 1;
            break;
          }
          if (c === 10 || c === 13) {
            break;
          }
          i += 1;
        }
      }
      const token: GraphQLToken = { kind: 'string', value: source.slice(start, i), start, end: i };
      tokens.push(token);
      prevNonWs = token;
      continue;
    }

    // Spread operator (...)
    if (ch === 46 && source.charCodeAt(i + 1) === 46 && source.charCodeAt(i + 2) === 46) {
      const token: GraphQLToken = { kind: 'punctuator', value: '...', start: i, end: i + 3 };
      tokens.push(token);
      prevNonWs = token;
      i += 3;
      continue;
    }

    // Variable ($name)
    if (ch === 36 && i + 1 < len && isNameStart(source.charCodeAt(i + 1))) {
      const start = i;
      i += 2;
      while (i < len && isNameContinue(source.charCodeAt(i))) {
        i += 1;
      }
      const token: GraphQLToken = { kind: 'variable', value: source.slice(start, i), start, end: i };
      tokens.push(token);
      prevNonWs = token;
      continue;
    }

    // Directive (@name)
    if (ch === 64 && i + 1 < len && isNameStart(source.charCodeAt(i + 1))) {
      const start = i;
      i += 2;
      while (i < len && isNameContinue(source.charCodeAt(i))) {
        i += 1;
      }
      const token: GraphQLToken = { kind: 'directive', value: source.slice(start, i), start, end: i };
      tokens.push(token);
      prevNonWs = token;
      continue;
    }

    // Number (-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?)
    if (isDigit(ch) || (ch === 45 && i + 1 < len && isDigit(source.charCodeAt(i + 1)))) {
      const start = i;
      if (ch === 45) i += 1;
      while (i < len && isDigit(source.charCodeAt(i))) i += 1;
      if (i < len && source.charCodeAt(i) === 46 && i + 1 < len && isDigit(source.charCodeAt(i + 1))) {
        i += 1;
        while (i < len && isDigit(source.charCodeAt(i))) i += 1;
      }
      if (i < len && (source.charCodeAt(i) === 101 || source.charCodeAt(i) === 69)) {
        const expPos = i;
        i += 1;
        if (i < len && (source.charCodeAt(i) === 43 || source.charCodeAt(i) === 45)) i += 1;
        if (i < len && isDigit(source.charCodeAt(i))) {
          while (i < len && isDigit(source.charCodeAt(i))) i += 1;
        } else {
          i = expPos;
        }
      }
      const token: GraphQLToken = { kind: 'number', value: source.slice(start, i), start, end: i };
      tokens.push(token);
      prevNonWs = token;
      continue;
    }

    // Name / Keyword / Boolean / Null / Type
    if (isNameStart(ch)) {
      const start = i;
      i += 1;
      while (i < len && isNameContinue(source.charCodeAt(i))) {
        i += 1;
      }
      const word = source.slice(start, i);
      let kind: GraphQLTokenKind = 'name';
      if (word === 'true' || word === 'false') {
        kind = 'boolean';
      } else if (word === 'null') {
        kind = 'null';
      } else if (GRAPHQL_KEYWORDS.has(word) && prevNonWs?.value !== ':') {
        kind = 'keyword';
      } else if (looksLikeTypeName(word, prevNonWs)) {
        kind = 'type';
      }
      const token: GraphQLToken = { kind, value: word, start, end: i };
      tokens.push(token);
      prevNonWs = token;
      continue;
    }

    // Punctuator or fallback single character
    const token: GraphQLToken = { kind: 'punctuator', value: source.charAt(i), start: i, end: i + 1 };
    tokens.push(token);
    if (token.value !== ',') {
      prevNonWs = token;
    }
    i += 1;
  }

  return tokens;
}

/**
 * Syntax-highlights GraphQL text into HTML `<span>` elements.
 * Every token passes through `escapeHtml` so raw user characters can never inject HTML.
 */
export function highlightGraphQL(source: string): string {
  const tokens = tokenizeGraphQL(source);
  let out = '';
  for (const token of tokens) {
    if (token.kind === 'whitespace') {
      out += escapeHtml(token.value);
    } else {
      out += `<span class="gql-${token.kind}">${escapeHtml(token.value)}</span>`;
    }
  }
  return out;
}

/** Syntax-highlights JSON text into safely HTML-escaped `<span>` elements. */
export function highlightJson(jsonText: string): string {
  let result = '';
  let lastIndex = 0;

  for (const match of jsonText.matchAll(JSON_TOKEN_REGEX)) {
    const token = match[0];
    const index = match.index ?? 0;

    if (index > lastIndex) {
      result += escapeHtml(jsonText.slice(lastIndex, index));
    }

    let cls = 'json-number';
    if (token.startsWith('"')) {
      cls = token.endsWith(':') ? 'json-key' : 'json-string';
    } else if (token === 'true' || token === 'false') {
      cls = 'json-boolean';
    } else if (token === 'null') {
      cls = 'json-null';
    }

    result += `<span class="${cls}">${escapeHtml(token)}</span>`;
    lastIndex = index + token.length;
  }

  if (lastIndex < jsonText.length) {
    result += escapeHtml(jsonText.slice(lastIndex));
  }

  return result;
}

const TOP_LEVEL_DEF_KEYWORDS = new Set([
  'query',
  'mutation',
  'subscription',
  'fragment',
  'type',
  'interface',
  'union',
  'enum',
  'input',
  'scalar',
  'extend',
  'schema',
  'directive',
]);

function isValueEndToken(token: GraphQLToken | undefined): boolean {
  if (!token) return false;
  return (
    token.kind === 'name' ||
    token.kind === 'type' ||
    token.kind === 'variable' ||
    token.kind === 'string' ||
    token.kind === 'number' ||
    token.kind === 'boolean' ||
    token.kind === 'null' ||
    token.value === '!' ||
    token.value === ']' ||
    token.value === '}'
  );
}

/**
 * Formats a GraphQL query/document with clean indentation, argument spacing,
 * directives, fragments, block strings, and preserved comments.
 */
export function formatGraphQL(source: string, indentSize = 2): string {
  const rawTokens = tokenizeGraphQL(source);
  const unit = ' '.repeat(Math.max(1, indentSize));

  interface AnnotatedToken {
    readonly token: GraphQLToken;
    readonly hadNewlineBefore: boolean;
  }

  const stream: AnnotatedToken[] = [];
  let sawNewline = false;

  for (const token of rawTokens) {
    if (token.kind === 'whitespace') {
      if (token.value.includes('\n')) {
        sawNewline = true;
      }
      continue;
    }
    if (token.kind === 'punctuator' && token.value === ',') {
      continue;
    }
    stream.push({ token, hadNewlineBefore: sawNewline });
    sawNewline = false;
  }

  if (stream.length === 0) {
    return '';
  }

  const lines: string[] = [];
  let currentLine = '';
  let indentLevel = 0;
  let parenDepth = 0;
  let bracketDepth = 0;
  // Tracks whether each open `{` is a multiline block (`true`) or inline input object (`false`).
  const braceStack: boolean[] = [];

  const flushLine = (): void => {
    const trimmed = currentLine.trimEnd();
    if (trimmed.length > 0) {
      lines.push(trimmed);
    }
    currentLine = '';
  };

  const ensureIndent = (): void => {
    if (currentLine.length === 0 && indentLevel > 0) {
      currentLine = unit.repeat(indentLevel);
    }
  };

  const append = (text: string): void => {
    ensureIndent();
    currentLine += text;
  };

  let prev: GraphQLToken | undefined;

  for (let i = 0; i < stream.length; i += 1) {
    const entry = stream[i];
    if (!entry) continue;
    const { token, hadNewlineBefore } = entry;
    const next = stream[i + 1]?.token;
    const inInline =
      parenDepth > 0 || bracketDepth > 0 || (braceStack.length > 0 && !braceStack[braceStack.length - 1]);

    // Comments
    if (token.kind === 'comment') {
      if (currentLine.trim().length > 0 && !hadNewlineBefore) {
        currentLine += ` ${token.value}`;
        flushLine();
      } else {
        flushLine();
        append(token.value);
        flushLine();
      }
      continue;
    }

    // Opening brace
    if (token.value === '{') {
      if (inInline) {
        if (
          currentLine.trim().length > 0 &&
          !currentLine.endsWith('(') &&
          !currentLine.endsWith('[') &&
          !currentLine.endsWith(' ')
        ) {
          currentLine += ' ';
        }
        append('{');
        braceStack.push(false);
        prev = token;
        continue;
      }
      if (currentLine.trim().length > 0) {
        currentLine += ' {';
      } else {
        append('{');
      }
      flushLine();
      braceStack.push(true);
      indentLevel += 1;
      prev = token;
      continue;
    }

    // Closing brace
    if (token.value === '}') {
      const isMultiline = braceStack.pop() ?? true;
      if (!isMultiline) {
        if (!currentLine.endsWith('{') && !currentLine.endsWith(' ')) {
          currentLine += ' ';
        }
        append('}');
        prev = token;
        continue;
      }
      flushLine();
      indentLevel = Math.max(0, indentLevel - 1);
      append('}');
      flushLine();
      if (
        indentLevel === 0 &&
        next &&
        (next.kind === 'comment' ||
          (next.kind === 'keyword' && TOP_LEVEL_DEF_KEYWORDS.has(next.value)) ||
          next.value === '{')
      ) {
        lines.push('');
      }
      prev = token;
      continue;
    }

    // Parentheses
    if (token.value === '(') {
      if (prev && prev.kind === 'keyword' && TOP_LEVEL_DEF_KEYWORDS.has(prev.value)) {
        currentLine += ' (';
      } else {
        append('(');
      }
      parenDepth += 1;
      prev = token;
      continue;
    }

    if (token.value === ')') {
      parenDepth = Math.max(0, parenDepth - 1);
      append(')');
      prev = token;
      continue;
    }

    // Brackets
    if (token.value === '[') {
      if (prev && (prev.value === ':' || prev.value === '=')) {
        currentLine += ' [';
      } else if (inInline && isValueEndToken(prev)) {
        currentLine += ', [';
      } else {
        append('[');
      }
      bracketDepth += 1;
      prev = token;
      continue;
    }

    if (token.value === ']') {
      bracketDepth = Math.max(0, bracketDepth - 1);
      append(']');
      prev = token;
      continue;
    }

    // Colon, bang, equals
    if (token.value === ':') {
      append(':');
      prev = token;
      continue;
    }
    if (token.value === '!') {
      append('!');
      prev = token;
      continue;
    }
    if (token.value === '=') {
      currentLine += ' =';
      prev = token;
      continue;
    }

    // Directives attach to the current item on the same line
    if (token.kind === 'directive') {
      if (currentLine.trim().length > 0) {
        currentLine += ` ${token.value}`;
      } else {
        append(token.value);
      }
      prev = token;
      continue;
    }

    // Inside inline args / lists / input objects
    if (inInline) {
      if (prev && (prev.value === ':' || prev.value === '=')) {
        currentLine += ` ${token.value}`;
      } else if (prev && prev.value === '{') {
        currentLine += ` ${token.value}`;
      } else if (prev && (prev.value === '(' || prev.value === '[')) {
        append(token.value);
      } else if (isValueEndToken(prev)) {
        currentLine += `, ${token.value}`;
      } else if (currentLine.trim().length > 0) {
        currentLine += ` ${token.value}`;
      } else {
        append(token.value);
      }
      prev = token;
      continue;
    }

    // Inside a multiline selection set
    if (indentLevel > 0) {
      if (token.value === '...') {
        if (currentLine.trim().length > 0) {
          flushLine();
        }
        append('...');
        prev = token;
        continue;
      }

      if (prev?.value === '...') {
        if (token.value === 'on') {
          currentLine += ' on';
        } else {
          currentLine += token.value;
        }
        prev = token;
        continue;
      }

      if (prev?.value === ':' || prev?.value === 'on') {
        currentLine += ` ${token.value}`;
        prev = token;
        continue;
      }

      if (currentLine.trim().length > 0) {
        flushLine();
      }
      append(token.value);
      prev = token;
      continue;
    }

    // Top-level tokens (indentLevel === 0)
    if (token.kind === 'keyword' && TOP_LEVEL_DEF_KEYWORDS.has(token.value) && currentLine.trim().length > 0) {
      flushLine();
    }
    if (currentLine.trim().length > 0) {
      if (prev?.value === ':') {
        currentLine += ` ${token.value}`;
      } else {
        currentLine += ` ${token.value}`;
      }
    } else {
      append(token.value);
    }
    prev = token;
  }

  flushLine();
  return lines
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

/** Extracts top-level named operations (`query|mutation|subscription Name`) from a document. */
export function extractOperationNames(source: string): string[] {
  const tokens = tokenizeGraphQL(source).filter((t) => t.kind !== 'whitespace' && t.kind !== 'comment');
  const names: string[] = [];
  const seen = new Set<string>();
  let depth = 0;

  for (let i = 0; i < tokens.length; i += 1) {
    const t = tokens[i];
    if (!t) continue;
    if (t.value === '{') {
      depth += 1;
      continue;
    }
    if (t.value === '}') {
      depth = Math.max(0, depth - 1);
      continue;
    }
    if (
      depth === 0 &&
      t.kind === 'keyword' &&
      (t.value === 'query' || t.value === 'mutation' || t.value === 'subscription')
    ) {
      const next = tokens[i + 1];
      if (next && (next.kind === 'name' || next.kind === 'type') && !seen.has(next.value)) {
        seen.add(next.value);
        names.push(next.value);
      }
    }
  }

  return names;
}

/** Renders an IntrospectionTypeRef chain as standard GraphQL notation (e.g. `[User!]!`). */
export function formatTypeRef(ref: IntrospectionTypeRef | null | undefined): string {
  if (!ref) return 'Unknown';
  if (ref.kind === 'NON_NULL') {
    return `${formatTypeRef(ref.ofType)}!`;
  }
  if (ref.kind === 'LIST') {
    return `[${formatTypeRef(ref.ofType)}]`;
  }
  return ref.name ?? 'Unknown';
}

/** Unwraps `NON_NULL` and `LIST` wrappers to find the underlying named type. */
export function unwrapTypeRef(
  ref: IntrospectionTypeRef | null | undefined
): { readonly name: string; readonly kind: IntrospectionTypeKind } | null {
  let current: IntrospectionTypeRef | null | undefined = ref;
  let guard = 0;
  while (current && guard < 16) {
    if (current.kind !== 'NON_NULL' && current.kind !== 'LIST') {
      if (typeof current.name === 'string' && current.name.length > 0) {
        return { name: current.name, kind: current.kind };
      }
      return null;
    }
    current = current.ofType;
    guard += 1;
  }
  return null;
}

function indexRootFields(rootType: IntrospectionType | undefined): IndexedField[] {
  if (!rootType || !Array.isArray(rootType.fields)) {
    return [];
  }
  const fields: IndexedField[] = [];
  for (const field of rootType.fields) {
    const returnType = formatTypeRef(field.type);
    const namedReturnType = unwrapTypeRef(field.type)?.name ?? '';
    const description = field.description ?? '';
    const argNames = (field.args ?? []).map((a: IntrospectionInputValue) => a.name).join(' ');
    fields.push({
      name: field.name,
      description,
      returnType,
      namedReturnType,
      isDeprecated: field.isDeprecated === true,
      deprecationReason: field.deprecationReason ?? '',
      field,
      searchText: `${field.name} ${returnType} ${argNames} ${description}`.toLowerCase(),
    });
  }
  return fields;
}

/**
 * Indexes a standard GraphQL introspection response (`{ data: { __schema } }`,
 * `{ __schema }`, or `__schema`) for instant search, drill-down, and autocomplete.
 */
export function indexIntrospectionSchema(raw: unknown): IndexedSchema | null {
  if (!isRecord(raw)) return null;

  let schemaObj: unknown = raw;
  if (isRecord(raw.data) && isRecord(raw.data.__schema)) {
    schemaObj = raw.data.__schema;
  } else if (isRecord(raw.__schema)) {
    schemaObj = raw.__schema;
  }

  if (!isRecord(schemaObj) || !Array.isArray(schemaObj.types)) {
    return null;
  }

  const schema = schemaObj as unknown as IntrospectionSchema;
  const typesByName = new Map<string, IntrospectionType>();
  const indexedTypes: IndexedType[] = [];

  for (const rawType of schema.types) {
    if (!rawType || typeof rawType.name !== 'string' || rawType.name.length === 0) {
      continue;
    }
    typesByName.set(rawType.name, rawType);
    if (rawType.name.startsWith('__')) {
      continue;
    }
    const description = rawType.description ?? '';
    const memberNames = [
      ...(rawType.fields ?? []).map((f) => f.name),
      ...(rawType.inputFields ?? []).map((f) => f.name),
      ...(rawType.enumValues ?? []).map((e) => e.name),
    ].join(' ');
    indexedTypes.push({
      name: rawType.name,
      kind: rawType.kind,
      description,
      isBuiltIn: BUILTIN_SCALARS.has(rawType.name),
      type: rawType,
      searchText: `${rawType.name} ${rawType.kind} ${description} ${memberNames}`.toLowerCase(),
    });
  }

  indexedTypes.sort((a, b) => a.name.localeCompare(b.name));

  const queryTypeName = schema.queryType?.name ?? null;
  const mutationTypeName = schema.mutationType?.name ?? null;
  const subscriptionTypeName = schema.subscriptionType?.name ?? null;

  return {
    queryTypeName,
    mutationTypeName,
    subscriptionTypeName,
    queries: indexRootFields(queryTypeName ? typesByName.get(queryTypeName) : undefined),
    mutations: indexRootFields(mutationTypeName ? typesByName.get(mutationTypeName) : undefined),
    subscriptions: indexRootFields(subscriptionTypeName ? typesByName.get(subscriptionTypeName) : undefined),
    types: indexedTypes,
    typesByName,
    directives: Array.isArray(schema.directives) ? schema.directives : [],
  };
}

/**
 * Paginated, capped search across an indexed schema so 1,000+ type schemas stay
 * instantaneous in the sidebar without rendering thousands of DOM nodes at once.
 */
export function searchSchema(indexed: IndexedSchema, options: SchemaSearchOptions): SchemaSearchResult {
  const limit = Math.min(MAX_SEARCH_LIMIT, Math.max(1, Math.floor(options.limit ?? DEFAULT_SEARCH_LIMIT)));
  const offset = Math.max(0, Math.floor(options.offset ?? 0));
  const q = (options.query ?? '').trim().toLowerCase();

  const sourceList: readonly (IndexedField | IndexedType)[] =
    options.tab === 'queries'
      ? indexed.queries
      : options.tab === 'mutations'
        ? indexed.mutations
        : options.tab === 'subscriptions'
          ? indexed.subscriptions
          : indexed.types;

  let filtered: readonly (IndexedField | IndexedType)[];
  if (q.length === 0) {
    filtered = sourceList;
  } else {
    const terms = q.split(/\s+/).filter(Boolean);
    filtered = sourceList.filter((item) => terms.every((term) => item.searchText.includes(term)));
  }

  const total = filtered.length;
  const items = filtered.slice(offset, offset + limit);
  return {
    tab: options.tab,
    items,
    total,
    offset,
    limit,
    hasMore: offset + items.length < total,
  };
}

function buildSkeletonForTypeRef(
  indexed: IndexedSchema,
  ref: IntrospectionTypeRef,
  depth: number,
  maxDepth: number,
  ancestors: ReadonlySet<string>
): unknown {
  if (ref.kind === 'NON_NULL' && ref.ofType) {
    return buildSkeletonForTypeRef(indexed, ref.ofType, depth, maxDepth, ancestors);
  }
  if (ref.kind === 'LIST') {
    if (depth >= maxDepth || !ref.ofType) {
      return [];
    }
    const innerNamed = unwrapTypeRef(ref.ofType);
    if (innerNamed && ancestors.has(innerNamed.name)) {
      return [];
    }
    return [buildSkeletonForTypeRef(indexed, ref.ofType, depth + 1, maxDepth, ancestors)];
  }

  const name = ref.name ?? '';
  if (ref.kind === 'SCALAR') {
    if (name === 'Int') return 0;
    if (name === 'Float') return 0.0;
    if (name === 'Boolean') return false;
    return '';
  }

  const resolved = indexed.typesByName.get(name);
  if (ref.kind === 'ENUM') {
    return resolved?.enumValues?.[0]?.name ?? '';
  }

  if (ref.kind === 'INPUT_OBJECT') {
    if (depth >= maxDepth || ancestors.has(name) || !resolved?.inputFields) {
      return {};
    }
    const nextAncestors = new Set(ancestors);
    nextAncestors.add(name);
    const obj: Record<string, unknown> = {};
    for (const inputField of resolved.inputFields) {
      const parsedDefault = parseDefaultValueLiteral(inputField.defaultValue);
      obj[inputField.name] = parsedDefault.ok
        ? parsedDefault.value
        : buildSkeletonForTypeRef(indexed, inputField.type, depth + 1, maxDepth, nextAncestors);
    }
    return obj;
  }

  return null;
}

function parseDefaultValueLiteral(raw: string | null | undefined): { ok: true; value: unknown } | { ok: false } {
  if (typeof raw !== 'string' || raw.trim().length === 0) {
    return { ok: false };
  }
  const trimmed = raw.trim();
  if (trimmed === 'true') return { ok: true, value: true };
  if (trimmed === 'false') return { ok: true, value: false };
  if (trimmed === 'null') return { ok: true, value: null };
  if (/^-?\d+(?:\.\d+)?$/.test(trimmed)) return { ok: true, value: Number(trimmed) };
  try {
    return { ok: true, value: JSON.parse(trimmed) };
  } catch {
    // Bare enum identifier like ACTIVE
    if (/^[A-Za-z_][A-Za-z0-9_]*$/.test(trimmed)) {
      return { ok: true, value: trimmed };
    }
    return { ok: false };
  }
}

/** Generates a cycle-safe JSON variables skeleton for a list of field arguments. */
export function buildVariablesSkeleton(
  indexed: IndexedSchema,
  args: readonly IntrospectionInputValue[],
  maxDepth = 4
): Record<string, unknown> {
  const cappedDepth = Math.min(MAX_VARIABLE_DEPTH, Math.max(1, maxDepth));
  const result: Record<string, unknown> = {};
  for (const arg of args) {
    const parsedDefault = parseDefaultValueLiteral(arg.defaultValue);
    if (parsedDefault.ok) {
      result[arg.name] = parsedDefault.value;
    } else {
      result[arg.name] = buildSkeletonForTypeRef(indexed, arg.type, 0, cappedDepth, new Set());
    }
  }
  return result;
}

function parseTypeRefString(typeText: string, indexed: IndexedSchema): IntrospectionTypeRef {
  const trimmed = typeText.trim();
  if (trimmed.endsWith('!')) {
    return { kind: 'NON_NULL', ofType: parseTypeRefString(trimmed.slice(0, -1), indexed) };
  }
  if (trimmed.startsWith('[') && trimmed.endsWith(']')) {
    return { kind: 'LIST', ofType: parseTypeRefString(trimmed.slice(1, -1), indexed) };
  }
  const found = indexed.typesByName.get(trimmed);
  return { kind: found?.kind ?? 'SCALAR', name: trimmed };
}

/** Parses `$var: Type` definitions from an operation document and generates a variables skeleton. */
export function buildVariablesForDocument(indexed: IndexedSchema, source: string): Record<string, unknown> {
  const tokens = tokenizeGraphQL(source).filter((t) => t.kind !== 'whitespace' && t.kind !== 'comment');
  const args: IntrospectionInputValue[] = [];
  const seen = new Set<string>();

  for (let i = 0; i < tokens.length; i += 1) {
    const t = tokens[i];
    if (!t || t.kind !== 'keyword') continue;
    if (t.value !== 'query' && t.value !== 'mutation' && t.value !== 'subscription') continue;

    let j = i + 1;
    if (tokens[j] && (tokens[j]?.kind === 'name' || tokens[j]?.kind === 'type')) {
      j += 1;
    }
    if (tokens[j]?.value !== '(') continue;
    j += 1;

    while (j < tokens.length && tokens[j]?.value !== ')') {
      const varTok = tokens[j];
      if (!varTok || varTok.kind !== 'variable') {
        j += 1;
        continue;
      }
      const varName = varTok.value.slice(1);
      j += 1;
      if (tokens[j]?.value !== ':') continue;
      j += 1;

      let typeStr = '';
      let listDepth = 0;
      while (j < tokens.length) {
        const cur = tokens[j];
        if (!cur) break;
        if (cur.value === '[') {
          listDepth += 1;
          typeStr += '[';
          j += 1;
        } else if (cur.value === ']') {
          listDepth = Math.max(0, listDepth - 1);
          typeStr += ']';
          j += 1;
        } else if (cur.value === '!' || cur.kind === 'type' || cur.kind === 'name') {
          typeStr += cur.value;
          j += 1;
          if (listDepth === 0 && tokens[j]?.value !== '!') {
            break;
          }
        } else {
          break;
        }
      }

      let defaultValue: string | undefined;
      if (tokens[j]?.value === '=') {
        j += 1;
        defaultValue = tokens[j]?.value;
        j += 1;
      }

      if (varName && typeStr && !seen.has(varName)) {
        seen.add(varName);
        args.push({
          name: varName,
          type: parseTypeRefString(typeStr, indexed),
          defaultValue: defaultValue ?? null,
        });
      }
    }
  }

  return buildVariablesSkeleton(indexed, args);
}

function buildSelectionLines(
  indexed: IndexedSchema,
  typeName: string,
  depth: number,
  maxDepth: number,
  ancestors: ReadonlySet<string>,
  indent: string
): string[] {
  const typeObj = indexed.typesByName.get(typeName);
  if (!typeObj) {
    return [`${indent}__typename`];
  }

  if (typeObj.kind === 'UNION') {
    const members = typeObj.possibleTypes ?? [];
    if (members.length === 0 || depth >= maxDepth || ancestors.has(typeName)) {
      return [`${indent}__typename`];
    }
    const nextAncestors = new Set(ancestors);
    nextAncestors.add(typeName);
    const lines: string[] = [`${indent}__typename`];
    for (const member of members.slice(0, 5)) {
      if (!member.name || nextAncestors.has(member.name)) continue;
      const sub = buildSelectionLines(indexed, member.name, depth + 1, maxDepth, nextAncestors, `${indent}  `);
      lines.push(`${indent}... on ${member.name} {`, ...sub, `${indent}}`);
    }
    return lines;
  }

  if (typeObj.kind !== 'OBJECT' && typeObj.kind !== 'INTERFACE') {
    return [];
  }

  const fields = typeObj.fields ?? [];
  if (fields.length === 0) {
    return [`${indent}__typename`];
  }

  const nextAncestors = new Set(ancestors);
  nextAncestors.add(typeName);

  const lines: string[] = [];
  const compositeFields: Array<{ field: IntrospectionField; targetName: string }> = [];

  for (const field of fields) {
    const named = unwrapTypeRef(field.type);
    if (!named) continue;
    const hasRequiredArgs = (field.args ?? []).some((a) => a.type.kind === 'NON_NULL' && a.defaultValue === null);
    if (hasRequiredArgs) continue;

    if (named.kind === 'SCALAR' || named.kind === 'ENUM') {
      lines.push(`${indent}${field.name}`);
    } else if (
      (named.kind === 'OBJECT' || named.kind === 'INTERFACE' || named.kind === 'UNION') &&
      depth + 1 < maxDepth &&
      !nextAncestors.has(named.name)
    ) {
      compositeFields.push({ field, targetName: named.name });
    }
  }

  for (const item of compositeFields.slice(0, 6)) {
    const sub = buildSelectionLines(indexed, item.targetName, depth + 1, maxDepth, nextAncestors, `${indent}  `);
    if (sub.length > 0) {
      lines.push(`${indent}${item.field.name} {`, ...sub, `${indent}}`);
    }
  }

  if (lines.length === 0) {
    lines.push(`${indent}__typename`);
  }

  return lines;
}

function capitalize(name: string): string {
  return name.length > 0 ? name.charAt(0).toUpperCase() + name.slice(1) : '';
}

/**
 * Click-to-build GraphQL operation + cycle-safe JSON variable skeleton from an
 * introspection root field.
 */
export function buildOperationFromField(
  indexed: IndexedSchema,
  operationType: 'query' | 'mutation' | 'subscription',
  field: IntrospectionField,
  options: { readonly maxDepth?: number } = {}
): BuiltOperation {
  const maxDepth = Math.min(MAX_OPERATION_DEPTH, Math.max(1, options.maxDepth ?? 3));
  const args = field.args ?? [];
  const operationName = `${capitalize(operationType)}${capitalize(field.name)}`;
  const varDefs = args.map((a) => `$${a.name}: ${formatTypeRef(a.type)}`).join(', ');
  const argPass = args.map((a) => `${a.name}: $${a.name}`).join(', ');

  const header =
    varDefs.length > 0 ? `${operationType} ${operationName}(${varDefs})` : `${operationType} ${operationName}`;
  const fieldCall = argPass.length > 0 ? `${field.name}(${argPass})` : field.name;

  const namedReturn = unwrapTypeRef(field.type);
  let query: string;
  if (
    namedReturn &&
    (namedReturn.kind === 'OBJECT' || namedReturn.kind === 'INTERFACE' || namedReturn.kind === 'UNION')
  ) {
    const selectionLines = buildSelectionLines(indexed, namedReturn.name, 0, maxDepth, new Set(), '    ');
    query = `${header} {\n  ${fieldCall} {\n${selectionLines.join('\n')}\n  }\n}`;
  } else {
    query = `${header} {\n  ${fieldCall}\n}`;
  }

  const variables = buildVariablesSkeleton(indexed, args);
  const variablesJson = Object.keys(variables).length > 0 ? JSON.stringify(variables, null, 2) : '{}';

  return { operationName, query, variables, variablesJson };
}

/**
 * Schema-aware autocomplete suggestions for a cursor position inside a GraphQL document.
 */
export function getGraphQLCompletions(
  indexed: IndexedSchema | null,
  source: string,
  cursorOffset: number,
  limit = 30
): GraphQLCompletion[] {
  const safeOffset = Math.max(0, Math.min(cursorOffset, source.length));
  const allTokens = tokenizeGraphQL(source);

  // If cursor is inside a string or comment, return no completions.
  for (const tok of allTokens) {
    if ((tok.kind === 'string' || tok.kind === 'comment') && safeOffset > tok.start && safeOffset < tok.end) {
      return [];
    }
    if (tok.kind === 'comment' && safeOffset === tok.end) {
      return [];
    }
  }

  const beforeTokens = allTokens.filter((t) => t.start < safeOffset && t.kind !== 'whitespace' && t.kind !== 'comment');
  const lastTok = beforeTokens[beforeTokens.length - 1];
  const cursorTouchingLast = Boolean(lastTok && lastTok.end === safeOffset);

  let prefix = '';
  let contextTokens = beforeTokens;

  if (cursorTouchingLast && lastTok) {
    if (lastTok.kind === 'name' || lastTok.kind === 'keyword' || lastTok.kind === 'type') {
      prefix = lastTok.value;
      contextTokens = beforeTokens.slice(0, -1);
    } else if (lastTok.kind === 'directive') {
      prefix = lastTok.value.slice(1);
      contextTokens = beforeTokens.slice(0, -1);
      return completeDirectives(indexed, prefix, limit);
    } else if (lastTok.value === '@') {
      return completeDirectives(indexed, '', limit);
    }
  }

  const prevTok = contextTokens[contextTokens.length - 1];
  if (prevTok?.value === '@') {
    return completeDirectives(indexed, prefix, limit);
  }

  // Track brace & paren scopes up to cursor.
  interface ScopeFrame {
    typeName: string | null;
    isHeaderVars?: boolean;
  }

  const braceStack: ScopeFrame[] = [];
  let pendingOpKind: 'query' | 'mutation' | 'subscription' = 'query';
  let pendingFieldName: string | null = null;
  let pendingTypeCondition: string | null = null;
  let parenDepth = 0;
  let parenKind: 'vars' | 'args' | null = null;
  let parenFieldName: string | null = null;

  for (let i = 0; i < contextTokens.length; i += 1) {
    const t = contextTokens[i];
    if (!t) continue;

    if (braceStack.length === 0 && parenDepth === 0) {
      if (t.kind === 'keyword' && (t.value === 'query' || t.value === 'mutation' || t.value === 'subscription')) {
        pendingOpKind = t.value;
      } else if (t.value === 'on') {
        const nextType = contextTokens[i + 1];
        if (nextType && (nextType.kind === 'type' || nextType.kind === 'name')) {
          pendingTypeCondition = nextType.value;
        }
      }
    }

    if (t.value === '(') {
      if (parenDepth === 0) {
        if (braceStack.length === 0) {
          parenKind = 'vars';
          parenFieldName = null;
        } else {
          parenKind = 'args';
          parenFieldName = pendingFieldName;
        }
      }
      parenDepth += 1;
      continue;
    }

    if (t.value === ')') {
      parenDepth = Math.max(0, parenDepth - 1);
      if (parenDepth === 0) {
        parenKind = null;
        parenFieldName = null;
      }
      continue;
    }

    if (t.value === '{') {
      if (parenDepth > 0) {
        continue;
      }
      if (braceStack.length === 0) {
        const rootName =
          pendingTypeCondition ??
          (pendingOpKind === 'mutation'
            ? (indexed?.mutationTypeName ?? 'Mutation')
            : pendingOpKind === 'subscription'
              ? (indexed?.subscriptionTypeName ?? 'Subscription')
              : (indexed?.queryTypeName ?? 'Query'));
        braceStack.push({ typeName: rootName });
        pendingTypeCondition = null;
        pendingFieldName = null;
      } else {
        const parentTypeName = braceStack[braceStack.length - 1]?.typeName ?? null;
        let nextTypeName: string | null = pendingTypeCondition;
        if (!nextTypeName && parentTypeName && pendingFieldName && indexed) {
          const parentType = indexed.typesByName.get(parentTypeName);
          const matchedField = parentType?.fields?.find((f) => f.name === pendingFieldName);
          nextTypeName = unwrapTypeRef(matchedField?.type)?.name ?? null;
        }
        braceStack.push({ typeName: nextTypeName });
        pendingTypeCondition = null;
        pendingFieldName = null;
      }
      continue;
    }

    if (t.value === '}') {
      if (parenDepth === 0) {
        braceStack.pop();
        pendingFieldName = null;
        pendingTypeCondition = null;
      }
      continue;
    }

    if (parenDepth === 0 && braceStack.length > 0) {
      if (t.value === 'on') {
        const nextType = contextTokens[i + 1];
        if (nextType && (nextType.kind === 'type' || nextType.kind === 'name')) {
          pendingTypeCondition = nextType.value;
        }
      } else if (t.kind === 'name' && contextTokens[i + 1]?.value !== ':') {
        pendingFieldName = t.value;
      }
    }
  }

  const lowerPrefix = prefix.toLowerCase();
  const matches = (label: string): boolean => lowerPrefix.length === 0 || label.toLowerCase().startsWith(lowerPrefix);

  // 1. After `on` keyword -> suggest object / interface types
  if (prevTok?.value === 'on' && indexed) {
    const out: GraphQLCompletion[] = [];
    for (const item of indexed.types) {
      if ((item.kind === 'OBJECT' || item.kind === 'INTERFACE') && matches(item.name)) {
        out.push({
          label: item.name,
          kind: 'type',
          detail: item.kind,
          description: item.description || undefined,
          insertText: item.name,
        });
        if (out.length >= limit) break;
      }
    }
    return out;
  }

  // 2. Inside variable definitions after `:` or `[` -> suggest input types
  if (parenDepth > 0 && parenKind === 'vars' && (prevTok?.value === ':' || prevTok?.value === '[')) {
    return completeInputTypes(indexed, lowerPrefix, limit);
  }

  // 3. Inside field arguments `field(...)` -> suggest field args (or enum values after `:`)
  if (parenDepth > 0 && parenKind === 'args' && indexed) {
    const parentTypeName = braceStack[braceStack.length - 1]?.typeName ?? null;
    const parentType = parentTypeName ? indexed.typesByName.get(parentTypeName) : undefined;
    const fieldDef = parentType?.fields?.find((f) => f.name === parenFieldName);
    if (fieldDef) {
      if (prevTok?.value === ':') {
        const argNameTok = contextTokens[contextTokens.length - 2];
        const argDef = argNameTok ? fieldDef.args.find((a) => a.name === argNameTok.value) : undefined;
        const unwrapped = unwrapTypeRef(argDef?.type);
        if (unwrapped?.kind === 'ENUM') {
          const enumType = indexed.typesByName.get(unwrapped.name);
          return (enumType?.enumValues ?? [])
            .filter((ev) => matches(ev.name))
            .slice(0, limit)
            .map((ev) => ({
              label: ev.name,
              kind: 'enum' as const,
              detail: unwrapped.name,
              description: ev.description ?? undefined,
              insertText: ev.name,
            }));
        }
        if (unwrapped?.name === 'Boolean') {
          return ['true', 'false']
            .filter((b) => matches(b))
            .map((b) => ({ label: b, kind: 'keyword' as const, detail: 'Boolean', insertText: b }));
        }
        return [];
      }

      return fieldDef.args
        .filter((arg) => matches(arg.name))
        .slice(0, limit)
        .map((arg) => ({
          label: arg.name,
          kind: 'arg' as const,
          detail: formatTypeRef(arg.type),
          description: arg.description ?? undefined,
          insertText: `${arg.name}: `,
        }));
    }
    return [];
  }

  // 4. Inside selection set `{ ... }` -> suggest fields on current type
  if (braceStack.length > 0 && parenDepth === 0) {
    const currentTypeName = braceStack[braceStack.length - 1]?.typeName ?? null;
    const currentType = currentTypeName && indexed ? indexed.typesByName.get(currentTypeName) : undefined;
    const out: GraphQLCompletion[] = [];

    if (currentType?.fields) {
      for (const field of currentType.fields) {
        if (!matches(field.name)) continue;
        out.push({
          label: field.name,
          kind: 'field',
          detail: formatTypeRef(field.type),
          description: field.description ?? undefined,
          insertText: field.name,
        });
        if (out.length >= limit) break;
      }
    }

    if (out.length < limit && matches('__typename')) {
      out.push({
        label: '__typename',
        kind: 'field',
        detail: 'String!',
        insertText: '__typename',
      });
    }

    return out;
  }

  // 5. Top level -> suggest GraphQL document keywords
  const topKeywords = ['query', 'mutation', 'subscription', 'fragment'];
  return topKeywords
    .filter((kw) => matches(kw))
    .slice(0, limit)
    .map((kw) => ({
      label: kw,
      kind: 'keyword' as const,
      detail: 'keyword',
      insertText: `${kw} `,
    }));
}

function completeDirectives(indexed: IndexedSchema | null, prefix: string, limit: number): GraphQLCompletion[] {
  const lower = prefix.toLowerCase();
  const names = new Map<string, string | undefined>([
    ['include', 'Include field when if is true'],
    ['skip', 'Skip field when if is true'],
  ]);
  if (indexed) {
    for (const dir of indexed.directives) {
      names.set(dir.name, dir.description ?? undefined);
    }
  }
  const out: GraphQLCompletion[] = [];
  for (const [name, description] of names) {
    if (lower.length === 0 || name.toLowerCase().startsWith(lower)) {
      out.push({
        label: `@${name}`,
        kind: 'directive',
        description,
        insertText: `@${name}`,
      });
      if (out.length >= limit) break;
    }
  }
  return out;
}

function completeInputTypes(indexed: IndexedSchema | null, lowerPrefix: string, limit: number): GraphQLCompletion[] {
  const out: GraphQLCompletion[] = [];
  const seen = new Set<string>();
  const matches = (name: string): boolean => lowerPrefix.length === 0 || name.toLowerCase().startsWith(lowerPrefix);

  for (const scalar of BUILTIN_SCALARS) {
    if (matches(scalar)) {
      seen.add(scalar);
      out.push({ label: scalar, kind: 'type', detail: 'SCALAR', insertText: scalar });
    }
  }

  if (indexed) {
    for (const item of indexed.types) {
      if (out.length >= limit) break;
      if (seen.has(item.name)) continue;
      if (item.kind === 'SCALAR' || item.kind === 'ENUM' || item.kind === 'INPUT_OBJECT') {
        if (matches(item.name)) {
          seen.add(item.name);
          out.push({
            label: item.name,
            kind: 'type',
            detail: item.kind,
            description: item.description || undefined,
            insertText: item.name,
          });
        }
      }
    }
  }

  return out.slice(0, limit);
}

function formatDescriptionBlock(description: string | null | undefined, indent = ''): string {
  if (!description || description.trim().length === 0) {
    return '';
  }
  const escaped = description.replace(/"""/g, '\\"""');
  if (!escaped.includes('\n')) {
    return `${indent}"""${escaped}"""\n`;
  }
  const body = escaped
    .split('\n')
    .map((line) => (line.length > 0 ? `${indent}${line}` : ''))
    .join('\n');
  return `${indent}"""\n${body}\n${indent}"""\n`;
}

function formatInputValueSDL(arg: IntrospectionInputValue): string {
  const def = arg.defaultValue !== undefined && arg.defaultValue !== null ? ` = ${arg.defaultValue}` : '';
  return `${arg.name}: ${formatTypeRef(arg.type)}${def}`;
}

function formatDeprecatedDirective(isDeprecated?: boolean, reason?: string | null): string {
  if (!isDeprecated) return '';
  if (reason && reason.trim().length > 0 && reason !== 'No longer supported') {
    return ` @deprecated(reason: ${JSON.stringify(reason)})`;
  }
  return ' @deprecated';
}

/** Renders an indexed GraphQL introspection schema to standard GraphQL SDL. */
export function renderIntrospectionToSDL(indexed: IndexedSchema): string {
  const blocks: string[] = [];

  const needsSchemaBlock =
    (indexed.queryTypeName && indexed.queryTypeName !== 'Query') ||
    (indexed.mutationTypeName && indexed.mutationTypeName !== 'Mutation') ||
    (indexed.subscriptionTypeName && indexed.subscriptionTypeName !== 'Subscription');

  if (needsSchemaBlock) {
    const schemaLines: string[] = ['schema {'];
    if (indexed.queryTypeName) schemaLines.push(`  query: ${indexed.queryTypeName}`);
    if (indexed.mutationTypeName) schemaLines.push(`  mutation: ${indexed.mutationTypeName}`);
    if (indexed.subscriptionTypeName) schemaLines.push(`  subscription: ${indexed.subscriptionTypeName}`);
    schemaLines.push('}');
    blocks.push(schemaLines.join('\n'));
  }

  for (const item of indexed.types) {
    const t = item.type;
    if (t.kind === 'SCALAR' && BUILTIN_SCALARS.has(t.name)) {
      continue;
    }

    const desc = formatDescriptionBlock(t.description);

    if (t.kind === 'SCALAR') {
      blocks.push(`${desc}scalar ${t.name}`);
      continue;
    }

    if (t.kind === 'ENUM') {
      const vals = (t.enumValues ?? [])
        .map(
          (ev) =>
            `${formatDescriptionBlock(ev.description, '  ')}  ${ev.name}${formatDeprecatedDirective(ev.isDeprecated, ev.deprecationReason)}`
        )
        .join('\n');
      blocks.push(`${desc}enum ${t.name} {\n${vals}\n}`);
      continue;
    }

    if (t.kind === 'UNION') {
      const members = (t.possibleTypes ?? [])
        .map((m) => m.name)
        .filter((n): n is string => typeof n === 'string' && n.length > 0)
        .join(' | ');
      blocks.push(`${desc}union ${t.name}${members ? ` = ${members}` : ''}`);
      continue;
    }

    if (t.kind === 'INPUT_OBJECT') {
      const inputLines = (t.inputFields ?? [])
        .map((f) => `${formatDescriptionBlock(f.description, '  ')}  ${formatInputValueSDL(f)}`)
        .join('\n');
      blocks.push(`${desc}input ${t.name} {\n${inputLines}\n}`);
      continue;
    }

    if (t.kind === 'OBJECT' || t.kind === 'INTERFACE') {
      const kw = t.kind === 'OBJECT' ? 'type' : 'interface';
      const ifaces = (t.interfaces ?? [])
        .map((i) => i.name)
        .filter((n): n is string => typeof n === 'string' && n.length > 0);
      const implementsClause = ifaces.length > 0 ? ` implements ${ifaces.join(' & ')}` : '';
      const fieldLines = (t.fields ?? [])
        .map((f) => {
          const argStr = f.args.length > 0 ? `(${f.args.map(formatInputValueSDL).join(', ')})` : '';
          const dep = formatDeprecatedDirective(f.isDeprecated, f.deprecationReason);
          return `${formatDescriptionBlock(f.description, '  ')}  ${f.name}${argStr}: ${formatTypeRef(f.type)}${dep}`;
        })
        .join('\n');
      blocks.push(`${desc}${kw} ${t.name}${implementsClause} {\n${fieldLines}\n}`);
    }
  }

  return blocks.join('\n\n');
}

/** Returns `true` for headers that hold credentials/secrets and should be omitted from cURL by default. */
export function isSensitiveHeader(name: string): boolean {
  return SENSITIVE_HEADER_NAMES.has(name.trim().toLowerCase());
}

/** Single-quotes a shell argument safely using POSIX `'...'` escaping. */
export function shellQuote(value: string): string {
  return `'${value.replace(/'/g, "'\\''")}'`;
}

/**
 * Builds a copy-paste-safe `curl` command for a GraphQL POST request.
 * Omits sensitive auth headers (`Authorization`, `Cookie`, `X-API-Key`, etc.)
 * by default unless `includeSensitiveHeaders: true` is explicitly passed.
 */
export function buildGraphQLCurl(options: BuildGraphQLCurlOptions): string {
  const includeSensitive = options.includeSensitiveHeaders === true;
  const payload: Record<string, unknown> = { query: options.query };
  if (options.operationName && options.operationName.trim().length > 0) {
    payload.operationName = options.operationName.trim();
  }
  if (options.variables && Object.keys(options.variables).length > 0) {
    payload.variables = options.variables;
  }

  const normalizedHeaders: Array<[string, string]> = [];
  const seenLower = new Set<string>();

  if (options.headers) {
    for (const [rawKey, rawValue] of Object.entries(options.headers)) {
      const key = rawKey.trim();
      if (!key) continue;
      const lower = key.toLowerCase();
      if (!includeSensitive && isSensitiveHeader(lower)) {
        continue;
      }
      if (seenLower.has(lower)) continue;
      seenLower.add(lower);
      normalizedHeaders.push([key, rawValue]);
    }
  }

  if (!seenLower.has('content-type')) {
    normalizedHeaders.unshift(['Content-Type', 'application/json']);
  }
  if (!seenLower.has('accept')) {
    normalizedHeaders.push(['Accept', 'application/graphql-response+json, application/json']);
  }

  const lines = [`curl -X POST ${shellQuote(options.url)}`];
  for (const [key, value] of normalizedHeaders) {
    lines.push(`  -H ${shellQuote(`${key}: ${value}`)}`);
  }
  lines.push(`  --data-raw ${shellQuote(JSON.stringify(payload))}`);
  return lines.join(' \\\n');
}

function parseGraphQLErrorItem(raw: unknown): ExplorerGraphQLError | null {
  if (!isRecord(raw) || typeof raw.message !== 'string') {
    return null;
  }

  const locations: ExplorerErrorLocation[] = [];
  if (Array.isArray(raw.locations)) {
    for (const loc of raw.locations) {
      if (isRecord(loc) && typeof loc.line === 'number' && typeof loc.column === 'number') {
        locations.push({ line: loc.line, column: loc.column });
      }
    }
  }

  const path: (string | number)[] = [];
  if (Array.isArray(raw.path)) {
    for (const seg of raw.path) {
      if (typeof seg === 'string' || typeof seg === 'number') {
        path.push(seg);
      }
    }
  }

  const extensions = isRecord(raw.extensions) ? raw.extensions : undefined;
  const code = typeof extensions?.code === 'string' ? extensions.code : undefined;

  const issues: ExplorerValidationIssue[] = [];
  if (Array.isArray(extensions?.issues)) {
    for (const issue of extensions.issues) {
      if (isRecord(issue) && typeof issue.message === 'string') {
        const issuePath: (string | number)[] = [];
        if (Array.isArray(issue.path)) {
          for (const seg of issue.path) {
            if (typeof seg === 'string' || typeof seg === 'number') {
              issuePath.push(seg);
            } else if (isRecord(seg) && (typeof seg.key === 'string' || typeof seg.key === 'number')) {
              issuePath.push(seg.key);
            }
          }
        }
        issues.push({
          ...(issuePath.length > 0 ? { path: issuePath } : {}),
          message: issue.message,
        });
      }
    }
  }

  return {
    message: raw.message,
    ...(code !== undefined ? { code } : {}),
    locations,
    path,
    issues,
    ...(extensions !== undefined ? { extensions } : {}),
  };
}

/**
 * Safely parses any HTTP response body returned by a GraphQL endpoint (standard
 * GraphQL JSON, REST JSON 401/403, 413 plain text, nginx 502 HTML) without ever
 * throwing on malformed or non-JSON payloads.
 */
export function parseGraphQLHttpResponse(
  rawText: string,
  contentType: string | null,
  status: number
): ParsedExplorerResponse {
  const safeContentType = contentType ?? 'text/plain';
  const trimmed = rawText.trim();

  if (trimmed.length === 0) {
    return { kind: 'text', status, contentType: safeContentType, raw: rawText };
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return { kind: 'text', status, contentType: safeContentType, raw: rawText };
  }

  const formatted = JSON.stringify(parsed, null, 2);

  if (isRecord(parsed) && ('data' in parsed || Array.isArray(parsed.errors))) {
    const errors: ExplorerGraphQLError[] = [];
    if (Array.isArray(parsed.errors)) {
      for (const item of parsed.errors) {
        const parsedItem = parseGraphQLErrorItem(item);
        if (parsedItem) {
          errors.push(parsedItem);
        }
      }
    }
    const extensions = isRecord(parsed.extensions) ? parsed.extensions : undefined;
    return {
      kind: 'graphql',
      status,
      data: parsed.data,
      errors,
      ...(extensions !== undefined ? { extensions } : {}),
      parsed,
      raw: rawText,
      formatted,
    };
  }

  return { kind: 'json', status, parsed, raw: rawText, formatted };
}

/** Formats a byte count cleanly (`42 B`, `1.4 KB`, `2.3 MB`). */
export function formatByteSize(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return '0 B';
  if (bytes < 1024) return `${Math.round(bytes)} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

/** UTF-8 safe RFC 7617 HTTP Basic Authorization header value builder. */
export function buildBasicAuthHeader(username: string, password: string): string {
  const bytes = new TextEncoder().encode(`${username}:${password}`);
  let binary = '';
  for (let i = 0; i < bytes.length; i += 1) {
    const byte = bytes[i];
    if (byte !== undefined) {
      binary += String.fromCharCode(byte);
    }
  }
  return `Basic ${btoa(binary)}`;
}

const MAX_JSON_TREE_DEPTH = 12;

/** Renders a parsed JSON value into a safe, collapsible HTML `<details>` tree. */
export function renderJsonTreeHtml(value: unknown, keyName?: string, depth = 0): string {
  const keyPrefix =
    keyName !== undefined ? `<span class="json-key">${escapeHtml(JSON.stringify(keyName))}</span>: ` : '';

  if (value === null) {
    return `<div>${keyPrefix}<span class="json-null">null</span></div>`;
  }
  if (typeof value === 'boolean') {
    return `<div>${keyPrefix}<span class="json-boolean">${String(value)}</span></div>`;
  }
  if (typeof value === 'number') {
    return `<div>${keyPrefix}<span class="json-number">${String(value)}</span></div>`;
  }
  if (typeof value === 'string') {
    return `<div>${keyPrefix}<span class="json-string">${escapeHtml(JSON.stringify(value))}</span></div>`;
  }

  if (Array.isArray(value)) {
    if (value.length === 0) {
      return `<div>${keyPrefix}<span class="opacity-60">[]</span></div>`;
    }
    if (depth >= MAX_JSON_TREE_DEPTH) {
      return `<div>${keyPrefix}<span class="opacity-60">[${String(value.length)} items]</span></div>`;
    }
    const openAttr = depth < 2 ? ' open' : '';
    const cap = Math.min(value.length, 200);
    const items: string[] = [];
    for (let i = 0; i < cap; i += 1) {
      items.push(renderJsonTreeHtml(value[i], undefined, depth + 1));
    }
    if (value.length > cap) {
      items.push(`<div class="opacity-55">... ${String(value.length - cap)} more items (switch to Raw view)</div>`);
    }
    return `<details${openAttr}><summary>${keyPrefix}<span class="opacity-65">[${String(value.length)}]</span></summary><div class="json-tree-children">${items.join('')}</div></details>`;
  }

  if (typeof value === 'object') {
    const entries = Object.entries(value as Record<string, unknown>);
    if (entries.length === 0) {
      return `<div>${keyPrefix}<span class="opacity-60">{}</span></div>`;
    }
    if (depth >= MAX_JSON_TREE_DEPTH) {
      return `<div>${keyPrefix}<span class="opacity-60">{${String(entries.length)} keys}</span></div>`;
    }
    const openAttr = depth < 3 ? ' open' : '';
    const cap = Math.min(entries.length, 200);
    const children: string[] = [];
    for (let i = 0; i < cap; i += 1) {
      const pair = entries[i];
      if (!pair) continue;
      children.push(renderJsonTreeHtml(pair[1], pair[0], depth + 1));
    }
    if (entries.length > cap) {
      children.push(`<div class="opacity-55">... ${String(entries.length - cap)} more keys</div>`);
    }
    return `<details${openAttr}><summary>${keyPrefix}<span class="opacity-65">{${String(entries.length)}}</span></summary><div class="json-tree-children">${children.join('')}</div></details>`;
  }

  return `<div>${keyPrefix}${escapeHtml(String(value))}</div>`;
}
