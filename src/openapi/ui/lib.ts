/**
 * Pure, DOM-free helpers for the OpenAPI docs client (VEC-29).
 *
 * These functions are imported by `docs.ts` (bundled for the browser) and
 * directly by unit tests, so they must never touch `window`, `document`,
 * `localStorage` or any other browser global.
 */

const LINK_ALLOWLIST = new Set(['http:', 'https:', 'mailto:']);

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

/**
 * Renders a small markdown subset (inline code, bold, italic, links).
 *
 * `baseUrl` is the document URL used to resolve relative link targets;
 * links whose resolved scheme is not `http:`/`https:`/`mailto:` render as
 * plain text instead of `<a>` (OAPI-08).
 */
export function renderMarkdown(text: unknown, baseUrl: string): string {
  if (!text || typeof text !== 'string') return '';
  let s = escapeHtml(text);
  // inline code — process first to protect content inside backticks
  s = s.replace(
    /`([^`\n]+)`/g,
    '<code class="text-xs font-mono bg-black/5 dark:bg-white/5 px-1 py-0.5 rounded">$1</code>'
  );
  // bold **text**
  s = s.replace(/\*\*([^*\n]+)\*\*/g, '<strong>$1</strong>');
  // italic *text*
  s = s.replace(/\*([^*\n]+)\*/g, '<em>$1</em>');
  // links [text](url) — scheme allowlist via URL resolution
  s = s.replace(/\[([^\]]+)\]\(([^)]+)\)/g, (_match, txt: string, url: string) => {
    const href = resolveLinkHref(url, baseUrl);
    if (!href) return txt;
    return `<a href="${escapeHtmlAttribute(href)}" target="_blank" rel="noopener noreferrer" class="text-brand hover:underline">${txt}</a>`;
  });
  return s;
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
