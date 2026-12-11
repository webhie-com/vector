import { loadOpenAPIDocsHtmlTemplate } from './embedded-assets';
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

let docsHtmlTemplate: string | null | undefined;

function getDocsHtmlTemplate(): string | null {
  docsHtmlTemplate ??= loadOpenAPIDocsHtmlTemplate();
  return docsHtmlTemplate;
}

const MISSING_DOCS_TEMPLATE = `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>{{TITLE}}</title>
</head>
<body>
  <h1>{{TITLE}}</h1>
  <p>OpenAPI docs UI shell template is missing; run <code>bun run build</code>.</p>
</body>
</html>
`;

/**
 * Renders the `/docs` HTML shell: static markup with escaped URL/title
 * substitutions only. The spec and all browser code live in separate
 * assets, so the page contains no inline `<script>` and no spec data.
 */
export function renderOpenAPIDocsHtml(options: OpenAPIDocsHtmlOptions): string {
  const { title, openapiPath, assets } = options;
  const template = getDocsHtmlTemplate() ?? MISSING_DOCS_TEMPLATE;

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
