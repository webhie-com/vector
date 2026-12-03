export type UrlParser = (url: string) => URL;

const defaultUrlParser: UrlParser = (url) => new URL(url);

let urlParser: UrlParser = defaultUrlParser;

/**
 * Single injectable seam for request-URL parsing (VEC-16). All request-path
 * `new URL(request.url)` sites go through it so tests can count parses without
 * monkey-patching `globalThis.URL` (a read-only built-in under `bun test --aot`).
 */
export function parseUrl(url: string): URL {
  return urlParser(url);
}

/** Replaces the parser for the process lifetime; `null` restores the default. */
export function setUrlParser(parser: UrlParser | null): void {
  urlParser = parser ?? defaultUrlParser;
}
