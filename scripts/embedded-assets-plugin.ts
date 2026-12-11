import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import type { BunPlugin } from 'bun';

const OPENAPI_TEXT_ASSETS: ReadonlyArray<readonly [string, string]> = [
  ['docs.html', 'dist/openapi/ui/docs.html'],
  ['docs.js', 'dist/openapi/assets/docs.js'],
  ['docs.css', 'dist/openapi/assets/docs.css'],
  ['logo_dark.svg', 'dist/openapi/assets/logo_dark.svg'],
  ['logo_white.svg', 'dist/openapi/assets/logo_white.svg'],
  ['favicon/site.webmanifest', 'dist/openapi/assets/favicon/site.webmanifest'],
];

const OPENAPI_BINARY_ASSETS: ReadonlyArray<readonly [string, string]> = [
  ['favicon/apple-touch-icon.png', 'dist/openapi/assets/favicon/apple-touch-icon.png'],
  ['favicon/favicon-32x32.png', 'dist/openapi/assets/favicon/favicon-32x32.png'],
  ['favicon/favicon-16x16.png', 'dist/openapi/assets/favicon/favicon-16x16.png'],
  ['favicon/favicon.ico', 'dist/openapi/assets/favicon/favicon.ico'],
  ['favicon/android-chrome-192x192.png', 'dist/openapi/assets/favicon/android-chrome-192x192.png'],
  ['favicon/android-chrome-512x512.png', 'dist/openapi/assets/favicon/android-chrome-512x512.png'],
];

function readRequiredUtf8(relPath: string): string {
  const fullPath = resolve(relPath);
  if (!existsSync(fullPath)) {
    throw new Error(
      `[embedded-assets-plugin] Missing prebuilt asset "${relPath}". Run build:assets and build:ui first.`
    );
  }
  return readFileSync(fullPath, 'utf8');
}

function readRequiredBase64(relPath: string): string {
  const fullPath = resolve(relPath);
  if (!existsSync(fullPath)) {
    throw new Error(
      `[embedded-assets-plugin] Missing prebuilt asset "${relPath}". Run build:assets and build:ui first.`
    );
  }
  return readFileSync(fullPath).toString('base64');
}

export function generateOpenAPIEmbeddedModule(): string {
  const textEntries = OPENAPI_TEXT_ASSETS.map(
    ([key, file]) => `  ${JSON.stringify(key)}: ${JSON.stringify(readRequiredUtf8(file))},`
  ).join('\n');

  const binaryEntries = OPENAPI_BINARY_ASSETS.map(
    ([key, file]) => `  ${JSON.stringify(key)}: ${JSON.stringify(readRequiredBase64(file))},`
  ).join('\n');

  return `export const HAS_EMBEDDED_OPENAPI_ASSETS = true;

const OPENAPI_EMBEDDED_TEXT: Readonly<Record<string, string>> = {
${textEntries}
};

const OPENAPI_EMBEDDED_BINARY_BASE64: Readonly<Record<string, string>> = {
${binaryEntries}
};

const decodedBinaryCache = new Map<string, Uint8Array<ArrayBuffer>>();

export function getEmbeddedOpenAPIAsset(key: 'docs.html'): string | null;
export function getEmbeddedOpenAPIAsset(key: string): string | Uint8Array<ArrayBuffer> | null;
export function getEmbeddedOpenAPIAsset(key: string): string | Uint8Array<ArrayBuffer> | null {
  const text = OPENAPI_EMBEDDED_TEXT[key];
  if (text !== undefined) {
    return text;
  }
  const cached = decodedBinaryCache.get(key);
  if (cached !== undefined) {
    return cached;
  }
  const b64 = OPENAPI_EMBEDDED_BINARY_BASE64[key];
  if (b64 === undefined) {
    return null;
  }
  const buf = Buffer.from(b64, 'base64');
  const bytes = new Uint8Array(buf.byteLength);
  bytes.set(buf);
  decodedBinaryCache.set(key, bytes);
  return bytes;
}

export function loadOpenAPIDocsHtmlTemplate(): string | null {
  return OPENAPI_EMBEDDED_TEXT['docs.html'] ?? null;
}
`;
}

/**
 * Replaces `src/openapi/embedded-assets.ts` at bundle time with prebuilt `dist/openapi/`
 * assets so published bundles (`dist/*.mjs`, `dist/*.js`, `dist/*.aot.ts`) and standalone
 * compiled binaries serve `/docs` and every OpenAPI asset with zero external disk files.
 */
export function createEmbeddedAssetsPlugin(): BunPlugin {
  let openApiModule: string | null = null;

  return {
    name: 'vector-embedded-assets',
    setup(build) {
      build.onLoad({ filter: /[/\\]src[/\\]openapi[/\\]embedded-assets\.ts$/ }, () => {
        openApiModule ??= generateOpenAPIEmbeddedModule();
        return { contents: openApiModule, loader: 'ts' };
      });
    },
  };
}
