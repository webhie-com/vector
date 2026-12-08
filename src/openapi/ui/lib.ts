/**
 * Pure, DOM-free helpers for the OpenAPI docs client (VEC-29, VEC-81).
 *
 * These functions are imported by `docs.ts` (bundled for the browser) and
 * directly by unit tests, so they must never touch `window`, `document`,
 * `localStorage` or any other browser global.
 */

const LINK_ALLOWLIST = new Set(['http:', 'https:', 'mailto:']);
const INLINE_CODE_CLASS = 'text-xs font-mono bg-black/5 dark:bg-white/5 px-1 py-0.5 rounded';
const LINK_CLASS = 'text-brand hover:underline';
const JSON_TOKEN_REGEX =
  /"(?:\\[\s\S]|[^\\"])*"(?:\s*:)?|\b(?:true|false)\b|\bnull\b|-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?/g;
const COMPONENTS_SCHEMA_PREFIX = '#/components/schemas/';

export const MAX_SCHEMA_DEPTH = 20;
export const MAX_SCHEMA_INDENT_DEPTH = 10;

export type SchemaObject = Record<string, unknown>;

export interface ResolvedSchemaResult {
  schema: SchemaObject;
  ancestorRefs: Set<string>;
  circularRef: string | null;
}

export interface SchemaFieldNode {
  name: string;
  schema: SchemaObject;
  required: boolean;
  ancestorRefs?: ReadonlySet<string>;
}

export interface OperationParameterGroups<T = SchemaObject> {
  all: T[];
  path: T[];
  query: T[];
  headers: T[];
  cookies: T[];
}

export interface HeaderInputEntry {
  key: string;
  value: string;
  autoPopulated?: boolean;
}

function isSchemaObject(value: unknown): value is SchemaObject {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function isNullSchema(schema: SchemaObject): boolean {
  return schema.type === 'null';
}

function appendNullable(label: string, nullable: boolean): string {
  if (!nullable) return label;
  if (label.split('|').some((part) => part.trim() === 'null')) return label;
  return `${label} | null`;
}

/**
 * Escapes text for HTML text nodes AND attribute values (`"` and `'` too),
 * so a single helper is safe in both positions (OAPI-08).
 */
export function escapeHtml(value: unknown): string {
  return String(value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

/** Escapes a value for use inside a double-quoted HTML attribute. */
export function escapeHtmlAttribute(value: unknown): string {
  return escapeHtml(value);
}

/**
 * Resolves a markdown link target against the page URL and accepts ONLY
 * `http:`, `https:` and `mailto:` (relative URLs resolve to http(s)).
 *
 * `new URL()` strips leading C0 controls, tabs and newlines, so inputs like
 * `\u0001javascript:`, `java\tscript:` or `JaVaScRiPt:` normalize to a real
 * `javascript:` protocol and are rejected (OAPI-08). Returns `null` for
 * anything outside the allowlist so callers can render the text instead.
 */
export function resolveLinkHref(url: unknown, baseUrl: string): string | null {
  try {
    const resolved = new URL(String(url), baseUrl);
    const protocol = resolved.protocol.toLowerCase();
    if (!LINK_ALLOWLIST.has(protocol)) return null;
    return resolved.href;
  } catch {
    return null;
  }
}

function renderMarkdownInline(text: string, baseUrl: string, allowLinks: boolean): string {
  const placeholders: string[] = [];
  const pattern = allowLinks ? /`([^`\n]+)`|\[([^\]]+)\]\(([^)]+)\)/g : /`([^`\n]+)`/g;
  let intermediate = '';
  let lastIndex = 0;

  for (const match of text.matchAll(pattern)) {
    const index = match.index ?? 0;
    if (index > lastIndex) {
      intermediate += escapeHtml(text.slice(lastIndex, index));
    }

    const codeContent = match[1];
    if (codeContent !== undefined) {
      const id = placeholders.length;
      placeholders.push(`<code class="${INLINE_CODE_CLASS}">${escapeHtml(codeContent)}</code>`);
      intermediate += `<VEC_MD_${String(id)}>`;
    } else if (allowLinks) {
      const linkText = match[2] ?? '';
      const linkUrl = match[3] ?? '';
      const renderedLabel = renderMarkdownInline(linkText, baseUrl, false);
      const href = resolveLinkHref(linkUrl, baseUrl);
      const id = placeholders.length;
      if (href) {
        placeholders.push(
          `<a href="${escapeHtmlAttribute(href)}" target="_blank" rel="noopener noreferrer" class="${LINK_CLASS}">${renderedLabel}</a>`
        );
      } else {
        placeholders.push(renderedLabel);
      }
      intermediate += `<VEC_MD_${String(id)}>`;
    }

    lastIndex = index + match[0].length;
  }

  if (lastIndex < text.length) {
    intermediate += escapeHtml(text.slice(lastIndex));
  }

  // Apply bold and italic only to escaped text outside code spans and link URLs.
  // Because user `<` / `>` were escaped first, `<VEC_MD_N>` placeholders can
  // never collide with user text.
  let formatted = intermediate.replace(/\*\*([^*\n]+)\*\*/g, '<strong>$1</strong>');
  formatted = formatted.replace(/\*([^*\n]+)\*/g, '<em>$1</em>');

  return formatted.replace(/<VEC_MD_(\d+)>/g, (_m, idx: string) => placeholders[Number(idx)] ?? '');
}

/**
 * Renders a small markdown subset (inline code, bold, italic, links).
 *
 * `baseUrl` is the document URL used to resolve relative link targets;
 * links whose resolved scheme is not `http:`/`https:`/`mailto:` render as
 * plain text instead of `<a>` (OAPI-08).
 */
export function renderMarkdown(text: unknown, baseUrl: string): string {
  if (!text || typeof text !== 'string') return '';
  return renderMarkdownInline(text, baseUrl, true);
}

/**
 * Syntax-highlights raw JSON into HTML spans with safe HTML escaping.
 *
 * Tokenizes the raw JSON before HTML-escaping so quotes (`"`) match string and
 * key tokens accurately and entities like `&#39;` are never re-tokenized as
 * numbers.
 */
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

/**
 * UTF-8 encodes HTTP Basic credentials (`username:password`) into base64
 * per RFC 7617 so non-Latin1 characters never throw `InvalidCharacterError`.
 */
export function encodeBasicCredentials(username: string, password: string): string {
  const bytes = new TextEncoder().encode(`${username}:${password}`);
  let binary = '';
  for (let i = 0; i < bytes.length; i += 1) {
    binary += String.fromCharCode(bytes[i] as number);
  }
  return btoa(binary);
}

/**
 * Formats an `Authorization` header value for an OpenAPI `type: "http"`
 * security scheme (`basic`, `digest`, `bearer`, etc.).
 */
export function buildHttpAuthHeaderValue(
  httpScheme: string,
  state: { username?: unknown; password?: unknown; token?: unknown }
): string | null {
  const normalized = httpScheme.toLowerCase();
  if (normalized === 'basic') {
    if (!state.username || !state.password) return null;
    return `Basic ${encodeBasicCredentials(String(state.username), String(state.password))}`;
  }
  if (normalized === 'digest') {
    if (!state.token) return null;
    const trimmed = String(state.token).trim();
    if (!trimmed) return null;
    return /^digest\s+/i.test(trimmed) ? trimmed : `Digest ${trimmed}`;
  }
  if (!state.token) return null;
  return `Bearer ${String(state.token)}`;
}

/**
 * Quotes a single shell argument with the POSIX `'…'\''…'` idiom so `$`,
 * backticks and `\` are never expanded by the shell (OAPI-12).
 */
export function shellQuote(value: unknown): string {
  return `'${String(value).replace(/'/g, "'\\''")}'`;
}

/**
 * Builds a copy-paste-safe curl command; every argument is single-quoted.
 *
 * `origin` is injected (not read from `window`) so the helper stays pure.
 */
export function buildCurl(
  method: string,
  headers: Record<string, string>,
  body: string,
  requestPath: string,
  origin: string
): string {
  const url = `${origin}${requestPath}`;
  const lines = [`curl -X ${shellQuote(method)} ${shellQuote(url)}`];

  for (const [name, value] of Object.entries(headers)) {
    lines.push(`  -H ${shellQuote(`${String(name)}: ${String(value)}`)}`);
  }

  if (body) {
    lines.push(`  -d ${shellQuote(body)}`);
  }

  return lines.join(' \\\n');
}

/**
 * Substitutes `{param}` placeholders into a path template.
 *
 * Values are `encodeURIComponent`-escaped; parameters flagged with
 * `x-vector-greedy: true` keep encoded slashes (`%2F` → `/`) so wildcard
 * path parameters can span segments (VEC-28).
 */
export function resolvePath(
  pathTemplate: string,
  pathParams: ReadonlyArray<{ name?: unknown; 'x-vector-greedy'?: unknown }>,
  values: Record<string, unknown>
): string {
  let resolved = pathTemplate;
  for (const param of pathParams) {
    const name = String(param.name);
    const rawValue = values[name];
    if (rawValue === undefined || rawValue === null || rawValue === '') {
      continue;
    }
    const placeholder = `{${name}}`;
    const encoded = encodeURIComponent(String(rawValue));
    resolved = resolved
      .split(placeholder)
      .join(param['x-vector-greedy'] === true ? encoded.split('%2F').join('/') : encoded);
  }
  return resolved;
}

/**
 * Parses a docs URL hash of the form `#/<tag>/<operationId>` without throwing
 * on malformed percent-encoding (e.g. `#/%E0%A4%A/foo`).
 */
export function parseOpHash(hash: string): { tag: string; id: string } | null {
  if (!hash || hash.length <= 1) return null;
  const parts = hash.slice(1).split('/').filter(Boolean);
  if (parts.length < 2) return null;
  try {
    return {
      tag: decodeURIComponent(parts[0] as string),
      id: decodeURIComponent(parts[1] as string),
    };
  } catch {
    return null;
  }
}

export function getOperationHashId(op: {
  method: string;
  path: string;
  operation?: { operationId?: unknown } | null;
}): string {
  if (op.operation && typeof op.operation.operationId === 'string' && op.operation.operationId) {
    return op.operation.operationId;
  }
  return `${op.method.toLowerCase()}_${op.path.split('/').filter(Boolean).join('_').replace(/[{}]/g, '')}`;
}

export function findOperationByHash<
  T extends { tag: string; method: string; path: string; operation?: { operationId?: unknown } | null },
>(operations: readonly T[], hash: string): T | null {
  const parsed = parseOpHash(hash);
  if (!parsed) return null;
  return operations.find((op) => op.tag === parsed.tag && getOperationHashId(op) === parsed.id) || null;
}

export function groupOperationParameters<T extends { in?: unknown }>(
  params: readonly T[] | null | undefined
): OperationParameterGroups<T>;
export function groupOperationParameters<T extends { in?: unknown } = SchemaObject>(
  params: unknown
): OperationParameterGroups<T>;
export function groupOperationParameters<T extends { in?: unknown } = SchemaObject>(
  params: unknown
): OperationParameterGroups<T> {
  const all = Array.isArray(params) ? (params as T[]) : [];
  return {
    all,
    path: all.filter((p) => Boolean(p) && p.in === 'path'),
    query: all.filter((p) => Boolean(p) && p.in === 'query'),
    headers: all.filter((p) => Boolean(p) && p.in === 'header'),
    cookies: all.filter((p) => Boolean(p) && p.in === 'cookie'),
  };
}

/**
 * Merges an operation's declared `in: "header"` parameters into Try-It header
 * inputs while preserving user-entered headers and dropping untouched
 * auto-populated rows from previously viewed operations.
 */
export function mergeDeclaredHeaderParameters(
  existing: ReadonlyArray<HeaderInputEntry>,
  declaredHeaders: ReadonlyArray<SchemaObject>,
  componentsSchemas?: Record<string, SchemaObject>
): HeaderInputEntry[] {
  const declaredNamesLower = new Set<string>();
  const declaredEntries: Array<{ name: string; initialValue: string }> = [];

  for (const param of declaredHeaders) {
    const rawName = typeof param.name === 'string' ? param.name.trim() : '';
    if (!rawName) continue;
    const lower = rawName.toLowerCase();
    if (declaredNamesLower.has(lower)) continue;
    declaredNamesLower.add(lower);

    let initialValue = '';
    if (param.example !== undefined && param.example !== null) {
      initialValue = String(param.example);
    } else if (isSchemaObject(param.schema)) {
      const resolvedSchema = resolveSchemaRefWithMeta(param.schema, componentsSchemas).schema;
      if (resolvedSchema.default !== undefined && resolvedSchema.default !== null) {
        initialValue = String(resolvedSchema.default);
      } else if (resolvedSchema.example !== undefined && resolvedSchema.example !== null) {
        initialValue = String(resolvedSchema.example);
      }
    }

    declaredEntries.push({ name: rawName, initialValue });
  }

  const kept: HeaderInputEntry[] = [];
  const keptKeysLower = new Set<string>();
  for (const entry of existing) {
    const key = String(entry.key || '');
    const value = String(entry.value || '');
    const trimmedLower = key.trim().toLowerCase();

    if (entry.autoPopulated && !declaredNamesLower.has(trimmedLower)) {
      continue;
    }
    if (declaredEntries.length > 0 && trimmedLower === '' && value.trim() === '') {
      continue;
    }

    kept.push({ ...entry, key, value });
    if (trimmedLower) {
      keptKeysLower.add(trimmedLower);
    }
  }

  for (const declared of declaredEntries) {
    if (keptKeysLower.has(declared.name.toLowerCase())) continue;
    kept.push({
      key: declared.name,
      value: declared.initialValue,
      autoPopulated: true,
    });
    keptKeysLower.add(declared.name.toLowerCase());
  }

  return kept.length > 0 ? kept : [{ key: '', value: '' }];
}

export function getRefName(ref: string): string {
  const parts = ref.split('/').filter(Boolean);
  return parts[parts.length - 1] || ref;
}

function lookupComponentSchema(ref: string, componentsSchemas?: Record<string, SchemaObject>): SchemaObject | null {
  if (!componentsSchemas || !ref.startsWith(COMPONENTS_SCHEMA_PREFIX)) {
    return null;
  }
  const rawName = ref.slice(COMPONENTS_SCHEMA_PREFIX.length);
  if (Object.prototype.hasOwnProperty.call(componentsSchemas, rawName)) {
    const candidate = componentsSchemas[rawName];
    return isSchemaObject(candidate) ? candidate : null;
  }
  try {
    const decoded = decodeURIComponent(rawName).replace(/~1/g, '/').replace(/~0/g, '~');
    if (Object.prototype.hasOwnProperty.call(componentsSchemas, decoded)) {
      const candidate = componentsSchemas[decoded];
      return isSchemaObject(candidate) ? candidate : null;
    }
  } catch {
    // Ignore malformed percent-encoding in $ref.
  }
  return null;
}

/**
 * Resolves `#/components/schemas/*` `$ref` chains while tracking ancestor
 * references so direct and indirect cycles terminate cleanly instead of
 * overflowing the call stack.
 */
export function resolveSchemaRefWithMeta(
  schema: SchemaObject | undefined | null,
  componentsSchemas?: Record<string, SchemaObject>,
  ancestorRefs?: ReadonlySet<string>
): ResolvedSchemaResult {
  const seen = new Set<string>(ancestorRefs);
  if (!isSchemaObject(schema)) {
    return { schema: {}, ancestorRefs: seen, circularRef: null };
  }

  let current: SchemaObject = schema;
  while (typeof current.$ref === 'string' && current.$ref.startsWith(COMPONENTS_SCHEMA_PREFIX)) {
    const ref = current.$ref;
    if (seen.has(ref)) {
      return { schema: current, ancestorRefs: seen, circularRef: ref };
    }
    const referenced = lookupComponentSchema(ref, componentsSchemas);
    if (!referenced) {
      return { schema: current, ancestorRefs: seen, circularRef: null };
    }
    seen.add(ref);
    const siblings: SchemaObject = { ...current };
    delete siblings.$ref;
    current = { ...referenced, ...siblings };
  }

  return { schema: current, ancestorRefs: seen, circularRef: null };
}

export function resolveSchemaRef(
  schema: SchemaObject | undefined | null,
  componentsSchemas?: Record<string, SchemaObject>,
  visitedRefs?: ReadonlySet<string>
): SchemaObject {
  return resolveSchemaRefWithMeta(schema, componentsSchemas, visitedRefs).schema;
}

export function getSchemaTypeLabel(
  schema: SchemaObject | undefined | null,
  componentsSchemas?: Record<string, SchemaObject>,
  ancestorRefs?: ReadonlySet<string>,
  depth = 0
): string {
  if (depth > MAX_SCHEMA_DEPTH) return 'unknown';
  const {
    schema: resolved,
    ancestorRefs: nextAncestors,
    circularRef,
  } = resolveSchemaRefWithMeta(schema, componentsSchemas, ancestorRefs);
  const isNullable = resolved.nullable === true;
  if (circularRef) {
    return appendNullable(`recursive ($ref: ${getRefName(circularRef)})`, isNullable);
  }
  if (Array.isArray(resolved.type)) {
    return appendNullable(resolved.type.map(String).join(' | '), isNullable);
  }
  if (typeof resolved.type === 'string' && resolved.type) {
    return appendNullable(resolved.type, isNullable);
  }
  if (isSchemaObject(resolved.properties)) {
    return appendNullable('object', isNullable);
  }
  if (resolved.items !== undefined) {
    return appendNullable('array', isNullable);
  }
  if (Array.isArray(resolved.allOf) && resolved.allOf.length > 0) {
    if (resolved.allOf.length === 1 && isSchemaObject(resolved.allOf[0])) {
      const inner = getSchemaTypeLabel(resolved.allOf[0], componentsSchemas, nextAncestors, depth + 1);
      return appendNullable(inner, isNullable);
    }
    return appendNullable('allOf', isNullable);
  }
  for (const keyword of ['oneOf', 'anyOf'] as const) {
    const rawVariants = resolved[keyword];
    if (Array.isArray(rawVariants) && rawVariants.length > 0) {
      const variants = rawVariants.filter(isSchemaObject);
      const nonNullVariants = variants.filter((variant) => {
        const vr = resolveSchemaRefWithMeta(variant, componentsSchemas, nextAncestors);
        return vr.circularRef !== null || !isNullSchema(vr.schema);
      });
      const hasNullVariant = nonNullVariants.length < variants.length;
      if (hasNullVariant && nonNullVariants.length === 1 && nonNullVariants[0]) {
        const inner = getSchemaTypeLabel(nonNullVariants[0], componentsSchemas, nextAncestors, depth + 1);
        return appendNullable(inner, true);
      }
      return appendNullable(keyword, isNullable);
    }
  }
  return appendNullable('unknown', isNullable);
}

function unwrapSingleWrapperForConstraints(
  schema: SchemaObject,
  componentsSchemas: Record<string, SchemaObject> | undefined,
  ancestorRefs: ReadonlySet<string>,
  depth = 0
): SchemaObject {
  if (depth > MAX_SCHEMA_DEPTH) return schema;
  if (Array.isArray(schema.allOf) && schema.allOf.length === 1 && isSchemaObject(schema.allOf[0])) {
    const innerRes = resolveSchemaRefWithMeta(schema.allOf[0], componentsSchemas, ancestorRefs);
    if (!innerRes.circularRef) {
      const unwrapped = unwrapSingleWrapperForConstraints(
        innerRes.schema,
        componentsSchemas,
        innerRes.ancestorRefs,
        depth + 1
      );
      return { ...unwrapped, ...schema };
    }
  }
  for (const keyword of ['oneOf', 'anyOf'] as const) {
    const rawVariants = schema[keyword];
    if (Array.isArray(rawVariants) && rawVariants.length > 0) {
      const variants = rawVariants.filter(isSchemaObject);
      const nonNullVariants = variants.filter((variant) => {
        const vr = resolveSchemaRefWithMeta(variant, componentsSchemas, ancestorRefs);
        return vr.circularRef !== null || !isNullSchema(vr.schema);
      });
      if (nonNullVariants.length === 1 && nonNullVariants.length < variants.length && nonNullVariants[0]) {
        const innerRes = resolveSchemaRefWithMeta(nonNullVariants[0], componentsSchemas, ancestorRefs);
        if (!innerRes.circularRef) {
          const unwrapped = unwrapSingleWrapperForConstraints(
            innerRes.schema,
            componentsSchemas,
            innerRes.ancestorRefs,
            depth + 1
          );
          return { ...unwrapped, ...schema };
        }
      }
    }
  }
  return schema;
}

export function buildSchemaExtra(
  schema: SchemaObject | undefined | null,
  componentsSchemas?: Record<string, SchemaObject>,
  ancestorRefs?: ReadonlySet<string>
): string {
  const resolvedResult = resolveSchemaRefWithMeta(schema, componentsSchemas, ancestorRefs);
  if (resolvedResult.circularRef) return '';
  const resolved = unwrapSingleWrapperForConstraints(
    resolvedResult.schema,
    componentsSchemas,
    resolvedResult.ancestorRefs
  );
  const chips: string[] = [];
  if (resolved.format) chips.push(escapeHtml(String(resolved.format)));
  if (Array.isArray(resolved.enum) && resolved.enum.length > 0) {
    const shown = resolved.enum.slice(0, 5).map((v: unknown) => escapeHtml(String(JSON.stringify(v) ?? 'undefined')));
    chips.push(`${shown.join(' | ')}${resolved.enum.length > 5 ? ' …' : ''}`);
  }
  if (typeof resolved.minimum === 'number' && Number.isFinite(resolved.minimum)) {
    chips.push(`min: ${escapeHtml(String(resolved.minimum))}`);
  }
  if (typeof resolved.maximum === 'number' && Number.isFinite(resolved.maximum)) {
    chips.push(`max: ${escapeHtml(String(resolved.maximum))}`);
  }
  if (typeof resolved.exclusiveMinimum === 'number' && Number.isFinite(resolved.exclusiveMinimum)) {
    chips.push(`&gt;${escapeHtml(String(resolved.exclusiveMinimum))}`);
  }
  if (typeof resolved.exclusiveMaximum === 'number' && Number.isFinite(resolved.exclusiveMaximum)) {
    chips.push(`&lt;${escapeHtml(String(resolved.exclusiveMaximum))}`);
  }
  if (typeof resolved.minLength === 'number' && Number.isFinite(resolved.minLength)) {
    chips.push(`minLen: ${escapeHtml(String(resolved.minLength))}`);
  }
  if (typeof resolved.maxLength === 'number' && Number.isFinite(resolved.maxLength)) {
    chips.push(`maxLen: ${escapeHtml(String(resolved.maxLength))}`);
  }
  if (typeof resolved.minItems === 'number' && Number.isFinite(resolved.minItems)) {
    chips.push(`minItems: ${escapeHtml(String(resolved.minItems))}`);
  }
  if (typeof resolved.maxItems === 'number' && Number.isFinite(resolved.maxItems)) {
    chips.push(`maxItems: ${escapeHtml(String(resolved.maxItems))}`);
  }
  if (resolved.uniqueItems === true) chips.push('unique');
  if (resolved.pattern) chips.push(`/${escapeHtml(String(resolved.pattern))}/`);
  if (!chips.length) return '';
  return `<div class="flex flex-wrap gap-1 mt-1.5">${chips
    .map(
      (c) =>
        `<span class="text-[10px] px-1.5 py-0.5 rounded bg-black/5 dark:bg-white/5 font-mono opacity-80">${c}</span>`
    )
    .join('')}</div>`;
}

function getArrayItemNodeName(
  itemSchema: SchemaObject | undefined | null,
  componentsSchemas?: Record<string, SchemaObject>,
  ancestorRefs?: ReadonlySet<string>
): string {
  if (!isSchemaObject(itemSchema)) return 'item';
  if (typeof itemSchema.title === 'string' && itemSchema.title.trim()) {
    return itemSchema.title.trim();
  }
  if (typeof itemSchema.$ref === 'string' && itemSchema.$ref.trim()) {
    return getRefName(itemSchema.$ref.trim());
  }
  const typeLabel = getSchemaTypeLabel(itemSchema, componentsSchemas, ancestorRefs);
  if (typeLabel && typeLabel !== 'unknown') return typeLabel;
  return 'type';
}

function getVariantNodeName(
  variantSchema: SchemaObject,
  index: number,
  keyword: 'oneOf' | 'anyOf',
  componentsSchemas?: Record<string, SchemaObject>,
  ancestorRefs?: ReadonlySet<string>
): string {
  if (typeof variantSchema.title === 'string' && variantSchema.title.trim()) {
    return variantSchema.title.trim();
  }
  if (typeof variantSchema.$ref === 'string' && variantSchema.$ref.trim()) {
    return getRefName(variantSchema.$ref.trim());
  }
  const resolved = resolveSchemaRefWithMeta(variantSchema, componentsSchemas, ancestorRefs);
  if (!resolved.circularRef && typeof resolved.schema.title === 'string' && resolved.schema.title.trim()) {
    return resolved.schema.title.trim();
  }
  return `${keyword === 'oneOf' ? 'Option' : 'Variant'} ${String(index + 1)}`;
}

export function buildSchemaChildren(
  schema: SchemaObject | undefined | null,
  componentsSchemas?: Record<string, SchemaObject>,
  ancestorRefs?: ReadonlySet<string>,
  depth = 0
): SchemaFieldNode[] {
  if (depth >= MAX_SCHEMA_DEPTH) return [];
  const {
    schema: resolved,
    ancestorRefs: nextAncestors,
    circularRef,
  } = resolveSchemaRefWithMeta(schema, componentsSchemas, ancestorRefs);
  if (circularRef) return [];

  const propertyChildren: SchemaFieldNode[] = [];
  const propertyIndexByName = new Map<string, number>();
  const mergedRequired = new Set<string>();
  const extraChildren: SchemaFieldNode[] = [];

  const collect = (targetSchema: SchemaObject, targetAncestors: ReadonlySet<string>, currentDepth: number) => {
    if (currentDepth > MAX_SCHEMA_DEPTH) return;

    if (Array.isArray(targetSchema.required)) {
      for (const reqName of targetSchema.required) {
        if (typeof reqName === 'string') mergedRequired.add(reqName);
      }
    }

    if (Array.isArray(targetSchema.allOf)) {
      for (const branch of targetSchema.allOf) {
        if (!isSchemaObject(branch)) continue;
        const branchRes = resolveSchemaRefWithMeta(branch, componentsSchemas, targetAncestors);
        if (branchRes.circularRef) {
          if (targetSchema.allOf.length > 1) {
            extraChildren.push({
              name: getRefName(branchRes.circularRef),
              schema: branch,
              required: false,
              ancestorRefs: branchRes.ancestorRefs,
            });
          }
          continue;
        }
        collect(branchRes.schema, branchRes.ancestorRefs, currentDepth + 1);
      }
    }

    if (isSchemaObject(targetSchema.properties)) {
      for (const [propName, childSchema] of Object.entries(targetSchema.properties)) {
        const childDef = isSchemaObject(childSchema) ? childSchema : {};
        const childResolved = resolveSchemaRefWithMeta(childDef, componentsSchemas, targetAncestors).schema;
        const isArrayType = Array.isArray(childResolved.type)
          ? childResolved.type.includes('array')
          : childResolved.type === 'array';
        const isArrayLike = isArrayType || childResolved.items !== undefined;
        const node: SchemaFieldNode = {
          name: isArrayLike ? `${propName}[]` : propName,
          schema: childDef,
          required: mergedRequired.has(propName),
          ancestorRefs: targetAncestors,
        };
        const existingIdx = propertyIndexByName.get(propName);
        if (existingIdx !== undefined) {
          propertyChildren[existingIdx] = node;
        } else {
          propertyIndexByName.set(propName, propertyChildren.length);
          propertyChildren.push(node);
        }
      }
    }

    if (isSchemaObject(targetSchema.items)) {
      extraChildren.push({
        name: getArrayItemNodeName(targetSchema.items, componentsSchemas, targetAncestors),
        schema: targetSchema.items,
        required: true,
        ancestorRefs: targetAncestors,
      });
    }

    for (const keyword of ['oneOf', 'anyOf'] as const) {
      const rawVariants = targetSchema[keyword];
      if (!Array.isArray(rawVariants) || rawVariants.length === 0) continue;
      const variants = rawVariants.filter(isSchemaObject);
      const nonNullVariants = variants.filter((variant) => {
        const vr = resolveSchemaRefWithMeta(variant, componentsSchemas, targetAncestors);
        return vr.circularRef !== null || !isNullSchema(vr.schema);
      });
      const hasNullVariant = nonNullVariants.length < variants.length;
      if (hasNullVariant && nonNullVariants.length === 1 && nonNullVariants[0]) {
        const onlyRes = resolveSchemaRefWithMeta(nonNullVariants[0], componentsSchemas, targetAncestors);
        if (!onlyRes.circularRef) {
          collect(onlyRes.schema, onlyRes.ancestorRefs, currentDepth + 1);
        }
      } else {
        for (let i = 0; i < variants.length; i += 1) {
          const variant = variants[i] as SchemaObject;
          extraChildren.push({
            name: getVariantNodeName(variant, i, keyword, componentsSchemas, targetAncestors),
            schema: variant,
            required: false,
            ancestorRefs: targetAncestors,
          });
        }
      }
    }
  };

  collect(resolved, nextAncestors, depth);

  for (const [propName, idx] of propertyIndexByName.entries()) {
    const child = propertyChildren[idx];
    if (child && mergedRequired.has(propName)) {
      child.required = true;
    }
  }

  return [...propertyChildren, ...extraChildren];
}

export function renderSchemaFieldNode(
  field: SchemaFieldNode,
  depth: number,
  parentPath: string,
  componentsSchemas?: Record<string, SchemaObject>,
  ancestorRefs?: ReadonlySet<string>
): string {
  const effectiveAncestors = field.ancestorRefs ?? ancestorRefs;
  const resolvedResult = resolveSchemaRefWithMeta(field.schema || {}, componentsSchemas, effectiveAncestors);
  const schema = resolvedResult.schema;
  const nextAncestors = resolvedResult.ancestorRefs;
  const circularRef = resolvedResult.circularRef;

  const nameRaw = field.name || 'field';
  const name = escapeHtml(nameRaw);
  const requiredLabel = field.required ? 'required' : 'optional';
  const typeRaw = circularRef
    ? appendNullable(`recursive ($ref: ${getRefName(circularRef)})`, schema.nullable === true)
    : getSchemaTypeLabel(schema, componentsSchemas, nextAncestors, depth);
  const type = escapeHtml(typeRaw);
  const tooltipName = escapeHtmlAttribute(nameRaw);
  const tooltipType = escapeHtmlAttribute(typeRaw);
  const fieldPath = parentPath ? `${parentPath}.${nameRaw}` : nameRaw;
  const tooltipPath = escapeHtmlAttribute(fieldPath);
  const tooltipDescription =
    typeof schema.description === 'string' && schema.description.trim()
      ? escapeHtmlAttribute(schema.description.trim())
      : '';
  const children =
    circularRef || depth >= MAX_SCHEMA_DEPTH
      ? []
      : buildSchemaChildren(schema, componentsSchemas, nextAncestors, depth);
  const depthClass = `param-depth-${String(Math.min(Math.max(0, depth), MAX_SCHEMA_INDENT_DEPTH))}`;
  const extra = circularRef ? '' : buildSchemaExtra(schema, componentsSchemas, nextAncestors);

  if (!children.length) {
    return `<div class="param-row ${depthClass} py-2 border-b border-light-border/50 dark:border-dark-border/50">
        <div class="param-row-head">
          <div class="param-row-main">
            <button type="button" class="param-tooltip-trigger param-name-trigger" data-param-tooltip-label="Field" data-param-tooltip-value="${tooltipName}" data-param-tooltip-related="${tooltipPath}" data-param-tooltip-description="${tooltipDescription}" aria-expanded="false">
              <code class="text-sm font-mono param-name-text">${name}</code>
            </button>
            <span class="text-xs text-brand shrink-0">${requiredLabel}</span>
          </div>
          <button type="button" class="param-tooltip-trigger param-type-fade text-xs font-mono opacity-60" data-param-tooltip-label="Type" data-param-tooltip-value="${tooltipType}" data-param-tooltip-description="${tooltipDescription}" aria-expanded="false">
            ${type}
          </button>
        </div>
        ${extra}
      </div>`;
  }

  let nested = '';
  for (const child of children) {
    nested += renderSchemaFieldNode(
      child,
      depth + 1,
      fieldPath,
      componentsSchemas,
      child.ancestorRefs ?? nextAncestors
    );
  }

  return `<details open>
      <summary class="param-row ${depthClass} list-none cursor-pointer py-2 border-b border-light-border/50 dark:border-dark-border/50">
        <div class="param-row-head">
          <div class="param-row-main">
            <span class="text-xs opacity-70 shrink-0">▾</span>
            <button type="button" class="param-tooltip-trigger param-name-trigger" data-param-tooltip-label="Field" data-param-tooltip-value="${tooltipName}" data-param-tooltip-related="${tooltipPath}" data-param-tooltip-description="${tooltipDescription}" aria-expanded="false">
              <code class="text-sm font-mono param-name-text">${name}</code>
            </button>
            <span class="text-xs text-brand shrink-0">${requiredLabel}</span>
          </div>
          <button type="button" class="param-tooltip-trigger param-type-fade text-xs font-mono opacity-60" data-param-tooltip-label="Type" data-param-tooltip-value="${tooltipType}" data-param-tooltip-description="${tooltipDescription}" aria-expanded="false">
            ${type}
          </button>
        </div>
        ${extra}
      </summary>
      <div>${nested}</div>
    </details>`;
}

function renderRootSchemaRows(
  schema: SchemaObject | undefined | null,
  componentsSchemas?: Record<string, SchemaObject>
): string {
  if (!isSchemaObject(schema)) return '';
  const resolvedRoot = resolveSchemaRefWithMeta(schema, componentsSchemas);
  if (resolvedRoot.circularRef) {
    return renderSchemaFieldNode(
      {
        name: getRefName(resolvedRoot.circularRef),
        schema,
        required: true,
        ancestorRefs: resolvedRoot.ancestorRefs,
      },
      0,
      '',
      componentsSchemas,
      resolvedRoot.ancestorRefs
    );
  }
  const rootChildren = buildSchemaChildren(resolvedRoot.schema, componentsSchemas, resolvedRoot.ancestorRefs, 0);
  if (!rootChildren.length) return '';

  let rows = '';
  for (const child of rootChildren) {
    rows += renderSchemaFieldNode(child, 0, '', componentsSchemas, child.ancestorRefs ?? resolvedRoot.ancestorRefs);
  }
  return rows;
}

export function renderRequestBodySchemaHtml(
  schema: SchemaObject | undefined | null,
  componentsSchemas?: Record<string, SchemaObject>
): string {
  const rows = renderRootSchemaRows(schema, componentsSchemas);
  if (!rows) return '';
  return `<div><h3 class="text-sm font-semibold mb-3 flex items-center border-b border-light-border dark:border-dark-border pb-2">Request Body</h3>${rows}</div>`;
}

const JSON_MEDIA_TYPE = /^application\/(?:[^;]*\+)?json\s*(?:;|$)/i;

/** The schema of the first media type that has one, JSON (`application/json`, `*+json`) first. */
function pickResponseSchema(content: SchemaObject): SchemaObject | null {
  const mediaTypes = Object.keys(content);
  for (const mediaType of [...mediaTypes.filter((type) => JSON_MEDIA_TYPE.test(type)), ...mediaTypes]) {
    const media = content[mediaType];
    if (isSchemaObject(media) && isSchemaObject(media.schema)) return media.schema;
  }
  return null;
}

export function renderResponseSchemasHtml(
  responses: Record<string, unknown> | undefined | null,
  componentsSchemas?: Record<string, SchemaObject>
): string {
  if (!isSchemaObject(responses)) return '';

  const statusCodes = Object.keys(responses).sort((a, b) => {
    const aNum = Number(a);
    const bNum = Number(b);
    if (Number.isInteger(aNum) && Number.isInteger(bNum)) return aNum - bNum;
    if (Number.isInteger(aNum)) return -1;
    if (Number.isInteger(bNum)) return 1;
    return a.localeCompare(b);
  });

  let sections = '';
  for (const statusCode of statusCodes) {
    const responseDef = responses[statusCode];
    if (!isSchemaObject(responseDef)) continue;

    const responseDesc =
      typeof responseDef.description === 'string' && responseDef.description.trim()
        ? responseDef.description.trim()
        : '';

    const content = isSchemaObject(responseDef.content) ? responseDef.content : null;
    const schema = content ? pickResponseSchema(content) : null;

    const rows = schema ? renderRootSchemaRows(schema, componentsSchemas) : '';
    if (!responseDesc && !rows) continue;

    const descHtml = responseDesc
      ? ` <span class="normal-case font-sans opacity-70 ml-1">— ${escapeHtml(responseDesc)}</span>`
      : '';
    const contentHtml = rows || '<p class="text-xs opacity-60 mt-1">No schema fields</p>';

    sections += `<details class="mb-4">
        <summary class="list-none cursor-pointer">
          <h4 class="text-xs font-mono uppercase tracking-wider opacity-70 mb-2">Status ${escapeHtml(statusCode)}${descHtml}</h4>
        </summary>
        ${contentHtml}
      </details>`;
  }

  if (!sections) return '';
  return `<div><h3 class="text-sm font-semibold mb-3 flex items-center border-b border-light-border dark:border-dark-border pb-2">Response Schemas</h3>${sections}</div>`;
}

function collectAllOfObjectShape(
  schema: SchemaObject,
  componentsSchemas: Record<string, SchemaObject> | undefined,
  ancestorRefs: ReadonlySet<string>,
  depth: number
): {
  properties: Record<string, { schema: SchemaObject; ancestorRefs: Set<string> }>;
  required: string[];
  isObject: boolean;
  defaults: Record<string, unknown>;
} {
  const properties: Record<string, { schema: SchemaObject; ancestorRefs: Set<string> }> = {};
  const requiredSet = new Set<string>();
  const defaults: Record<string, unknown> = {};
  let isObject = false;

  const visit = (current: SchemaObject, currentAncestors: ReadonlySet<string>, currentDepth: number) => {
    if (currentDepth > MAX_SCHEMA_DEPTH) return;
    if (current.type === 'object' || (Array.isArray(current.type) && current.type.includes('object'))) {
      isObject = true;
    }
    if (isSchemaObject(current.default)) {
      isObject = true;
      Object.assign(defaults, current.default);
    } else if (isSchemaObject(current.example)) {
      isObject = true;
      Object.assign(defaults, current.example);
    }
    if (Array.isArray(current.required)) {
      isObject = true;
      for (const req of current.required) {
        if (typeof req === 'string') requiredSet.add(req);
      }
    }
    if (Array.isArray(current.allOf)) {
      for (const branch of current.allOf) {
        if (!isSchemaObject(branch)) continue;
        const resolved = resolveSchemaRefWithMeta(branch, componentsSchemas, currentAncestors);
        if (resolved.circularRef) continue;
        visit(resolved.schema, resolved.ancestorRefs, currentDepth + 1);
      }
    }
    if (isSchemaObject(current.properties)) {
      isObject = true;
      for (const [key, propSchema] of Object.entries(current.properties)) {
        if (isSchemaObject(propSchema)) {
          properties[key] = { schema: propSchema, ancestorRefs: new Set(currentAncestors) };
        }
      }
    }
  };

  visit(schema, ancestorRefs, depth);
  return { properties, required: Array.from(requiredSet), isObject, defaults };
}

export function schemaDefaultValue(
  schema: SchemaObject | undefined | null,
  componentsSchemas?: Record<string, SchemaObject>,
  ancestorRefs?: ReadonlySet<string>,
  depth = 0
): unknown {
  if (!isSchemaObject(schema) || depth > MAX_SCHEMA_DEPTH) return null;
  const {
    schema: resolved,
    ancestorRefs: nextAncestors,
    circularRef,
  } = resolveSchemaRefWithMeta(schema, componentsSchemas, ancestorRefs);
  if (circularRef) return null;

  if (resolved.default !== undefined) return resolved.default;
  if (resolved.example !== undefined) return resolved.example;
  if (Array.isArray(resolved.enum) && resolved.enum.length > 0) return resolved.enum[0];

  for (const keyword of ['oneOf', 'anyOf'] as const) {
    const rawVariants = resolved[keyword];
    if (Array.isArray(rawVariants) && rawVariants.length > 0) {
      const variants = rawVariants.filter(isSchemaObject);
      const preferred =
        variants.find((variant) => {
          const vr = resolveSchemaRefWithMeta(variant, componentsSchemas, nextAncestors);
          return !vr.circularRef && !isNullSchema(vr.schema);
        }) ?? variants[0];
      return schemaDefaultValue(preferred, componentsSchemas, nextAncestors, depth + 1);
    }
  }

  if (Array.isArray(resolved.allOf) && resolved.allOf.length > 0) {
    const shape = collectAllOfObjectShape(resolved, componentsSchemas, nextAncestors, depth);
    if (shape.isObject) {
      const obj: Record<string, unknown> = { ...shape.defaults };
      for (const fieldName of shape.required) {
        if (!(fieldName in obj)) {
          const propEntry = shape.properties[fieldName];
          obj[fieldName] = propEntry
            ? schemaDefaultValue(propEntry.schema, componentsSchemas, propEntry.ancestorRefs, depth + 1)
            : null;
        }
      }
      return obj;
    }
    for (const branch of resolved.allOf) {
      if (!isSchemaObject(branch)) continue;
      const val = schemaDefaultValue(branch, componentsSchemas, nextAncestors, depth + 1);
      if (val !== null) return val;
    }
    return null;
  }

  let effectiveType: string | undefined;
  if (Array.isArray(resolved.type)) {
    effectiveType =
      resolved.type.find((t): t is string => typeof t === 'string' && t !== 'null') ?? String(resolved.type[0] ?? '');
  } else if (typeof resolved.type === 'string') {
    effectiveType = resolved.type;
  } else if (isSchemaObject(resolved.properties) || Array.isArray(resolved.required)) {
    effectiveType = 'object';
  } else if (resolved.items !== undefined) {
    effectiveType = 'array';
  }

  switch (effectiveType) {
    case 'string':
      return '';
    case 'number':
    case 'integer':
      return 0;
    case 'boolean':
      return false;
    case 'array':
      return [];
    case 'object': {
      const required = Array.isArray(resolved.required) ? resolved.required : [];
      const properties = isSchemaObject(resolved.properties) ? resolved.properties : {};
      const obj: Record<string, unknown> = {};
      for (const fieldName of required) {
        if (typeof fieldName !== 'string') continue;
        const propSchema = properties[fieldName];
        obj[fieldName] = isSchemaObject(propSchema)
          ? schemaDefaultValue(propSchema, componentsSchemas, nextAncestors, depth + 1)
          : null;
      }
      return obj;
    }
    default:
      return null;
  }
}

export function buildRequiredBodyPrefill(
  schema: SchemaObject | undefined | null,
  componentsSchemas?: Record<string, SchemaObject>
): string {
  if (!isSchemaObject(schema)) return '';
  const prefillValue = schemaDefaultValue(schema, componentsSchemas);
  if (
    prefillValue &&
    typeof prefillValue === 'object' &&
    !Array.isArray(prefillValue) &&
    Object.keys(prefillValue).length === 0
  ) {
    return '';
  }
  try {
    return JSON.stringify(prefillValue, null, 2);
  } catch {
    return '';
  }
}

export function hasMeaningfulRequestBodySchema(
  schema: SchemaObject | undefined | null,
  componentsSchemas?: Record<string, SchemaObject>,
  ancestorRefs?: ReadonlySet<string>,
  depth = 0
): boolean {
  if (!isSchemaObject(schema) || depth > MAX_SCHEMA_DEPTH) return false;
  const {
    schema: resolved,
    ancestorRefs: nextAncestors,
    circularRef,
  } = resolveSchemaRefWithMeta(schema, componentsSchemas, ancestorRefs);
  if (circularRef) return false;

  if (Array.isArray(resolved.oneOf) && resolved.oneOf.length > 0) {
    return resolved.oneOf.some(
      (branch) =>
        isSchemaObject(branch) && hasMeaningfulRequestBodySchema(branch, componentsSchemas, nextAncestors, depth + 1)
    );
  }
  if (Array.isArray(resolved.anyOf) && resolved.anyOf.length > 0) {
    return resolved.anyOf.some(
      (branch) =>
        isSchemaObject(branch) && hasMeaningfulRequestBodySchema(branch, componentsSchemas, nextAncestors, depth + 1)
    );
  }
  if (Array.isArray(resolved.allOf) && resolved.allOf.length > 0) {
    if (
      resolved.allOf.some(
        (branch) =>
          isSchemaObject(branch) && hasMeaningfulRequestBodySchema(branch, componentsSchemas, nextAncestors, depth + 1)
      )
    ) {
      return true;
    }
  }
  if (Array.isArray(resolved.type)) {
    if (resolved.type.some((t) => t !== 'object')) return true;
  } else if (typeof resolved.type === 'string' && resolved.type && resolved.type !== 'object') {
    return true;
  }
  if (resolved.additionalProperties !== undefined && resolved.additionalProperties !== false) return true;
  if (Array.isArray(resolved.required) && resolved.required.length > 0) return true;
  if (isSchemaObject(resolved.properties)) {
    return Object.keys(resolved.properties).length > 0;
  }
  return false;
}

/**
 * Escapes a JSON string for embedding inside an inline `<script>` element.
 *
 * The docs page no longer inlines the spec (OAPI-09: the page `fetch`es a
 * JSON endpoint instead), but the guard is kept here for any future inline
 * embedding and for tests.
 */
export function escapeJsonForInlineScript(value: unknown): string {
  return JSON.stringify(value)
    .replace(/</g, '\\u003c')
    .replace(/\u2028/g, '\\u2028')
    .replace(/\u2029/g, '\\u2029');
}
