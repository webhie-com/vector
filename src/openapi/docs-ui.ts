import { readFileSync } from 'node:fs';
import { escapeHtmlAttribute } from './ui/lib';

/**
 * URLs embedded into the docs HTML shell (`src/openapi/ui/docs.html`).
 * `specUrl` is the internal docs-filtered JSON endpoint the client `fetch`es
 * instead of an inlined spec (OAPI-09); `jsUrl`/`cssUrl` are content-hashed
 * build outputs (OAPI-10).
 */
export interface OpenAPIDocsAssetUrls {
  specUrl: string;
  cssUrl: string;
  jsUrl: string;
  logoDarkUrl: string;
  logoWhiteUrl: string;
  appleTouchIconUrl: string;
  favicon32Url: string;
  favicon16Url: string;
  webManifestUrl: string;
}

export interface OpenAPIDocsHtmlOptions {
  /** Document `info.title`, rendered as `<title>` (OAPI-11). */
  title: string;
  /** Public OpenAPI JSON path, exposed as a `describedby` link. */
  openapiPath: string;
  assets: OpenAPIDocsAssetUrls;
}

const OPENAPI_DOCS_HTML_RELATIVE_CANDIDATES = [
  // Bundled dist entrypoints (dist/index.mjs|dist/cli.js -> dist/openapi/ui/docs.html)
  './openapi/ui/docs.html',
  // Source execution (src/core/server.ts -> src/openapi/ui/docs.html)
  '../openapi/ui/docs.html',
] as const;

function resolveDocsHtmlTemplate(): string | null {
  for (const relativePath of OPENAPI_DOCS_HTML_RELATIVE_CANDIDATES) {
    try {
      return readFileSync(new URL(relativePath, import.meta.url), 'utf8');
    } catch {
      // Try the next candidate; a missing template must never crash the
      // process (e.g. checkpoint bundles without docs assets).
    }
  }
  return null;
}

let docsHtmlTemplate: string | null | undefined;

function getDocsHtmlTemplate(): string | null {
  docsHtmlTemplate ??= resolveDocsHtmlTemplate();
  return docsHtmlTemplate;
}

/**
 * Renders the `/docs` HTML shell: static markup with escaped URL/title
 * substitutions only. The spec and all browser code live in separate
 * assets, so the page contains no inline `<script>` and no spec data.
 */
export function renderOpenAPIDocsHtml(options: OpenAPIDocsHtmlOptions): string {
  const { title, openapiPath, assets } = options;

  const template = getDocsHtmlTemplate();
  if (template === null) {
    return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>${escapeHtmlAttribute(title)}</title>
</head>
<body>
  <h1>${escapeHtmlAttribute(title)}</h1>
  <p>OpenAPI docs UI shell template is missing; run <code>bun run build</code>.</p>
</body>
</html>
`;
  }

  const replacements: Record<string, string> = {
    '{{TITLE}}': escapeHtmlAttribute(title),
    '{{OPENAPI_URL}}': escapeHtmlAttribute(openapiPath),
    '{{SPEC_URL}}': escapeHtmlAttribute(assets.specUrl),
    '{{CSS_URL}}': escapeHtmlAttribute(assets.cssUrl),
    '{{JS_URL}}': escapeHtmlAttribute(assets.jsUrl),
    '{{LOGO_DARK_URL}}': escapeHtmlAttribute(assets.logoDarkUrl),
    '{{LOGO_WHITE_URL}}': escapeHtmlAttribute(assets.logoWhiteUrl),
    '{{APPLE_TOUCH_ICON_URL}}': escapeHtmlAttribute(assets.appleTouchIconUrl),
    '{{FAVICON_32_URL}}': escapeHtmlAttribute(assets.favicon32Url),
    '{{FAVICON_16_URL}}': escapeHtmlAttribute(assets.favicon16Url),
    '{{WEB_MANIFEST_URL}}': escapeHtmlAttribute(assets.webManifestUrl),
  };

  return template.replace(/\{\{[A-Z0-9_]+\}\}/g, (token) => replacements[token] ?? token);
}
