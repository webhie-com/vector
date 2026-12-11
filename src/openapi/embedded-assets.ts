import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const OPENAPI_DOCS_HTML_RELATIVE_CANDIDATES = [
  // Bundled dist entrypoints (dist/index.mjs|dist/cli.js -> dist/openapi/ui/docs.html)
  './openapi/ui/docs.html',
  // Source execution (src/openapi/embedded-assets.ts -> src/openapi/ui/docs.html)
  '../openapi/ui/docs.html',
] as const;

/**
 * Build-time embedded OpenAPI docs assets hook.
 *
 * When executing directly from `src/` (e.g. `bun test`), `HAS_EMBEDDED_OPENAPI_ASSETS`
 * is `false` so assets resolve lazily from disk on first access with zero import-time I/O.
 * During `bun run build`, `scripts/embedded-assets-plugin.ts` replaces this module
 * with `HAS_EMBEDDED_OPENAPI_ASSETS = true` and the prebuilt `dist/openapi/` payloads
 * so published bundles (`dist/*.mjs`, `dist/*.js`, `dist/*.aot.ts`) and standalone
 * compiled binaries (`bun build --compile` / `bun compile`) serve `/docs` and every
 * OpenAPI asset without external files on disk or `TS100098` warnings.
 */
export const HAS_EMBEDDED_OPENAPI_ASSETS: boolean = false;

export function getEmbeddedOpenAPIAsset(key: 'docs.html'): string | null;
export function getEmbeddedOpenAPIAsset(key: string): string | Uint8Array<ArrayBuffer> | null;
export function getEmbeddedOpenAPIAsset(_key: string): string | Uint8Array<ArrayBuffer> | null {
  return null;
}

export function loadOpenAPIDocsHtmlTemplate(): string | null {
  const moduleUrl = (import.meta as { url: string }).url;
  for (const relativePath of OPENAPI_DOCS_HTML_RELATIVE_CANDIDATES) {
    try {
      return readFileSync(fileURLToPath(new URL(relativePath, moduleUrl)), 'utf8');
    } catch {
      // Try the next candidate; a missing template must never crash the
      // process (e.g. checkpoint bundles without docs assets).
    }
  }
  return null;
}
