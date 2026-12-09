import type { BunRequest } from 'bun';

export type RouterKind = 'native' | 'js';

export interface RouterVariant {
  /** Label for `test.each` titles (use `'$name'`). */
  readonly name: string;
  /** Router this request reaches; `tests/harness/router-matrix.test.ts` proves it for every variant. */
  readonly router: RouterKind;
  /** Method to send. Register the route as `GET`: `HEAD` is answered by the `GET` route. */
  readonly method: 'GET' | 'HEAD';
  /** Route path to register for this variant. */
  readonly route: string;
  /**
   * Request path carrying `value` (a single segment, no `/`) in the matched part of the URL:
   * `ctx.params.id` for `:id` and `:id+` routes, the `*` segment for the wildcard route.
   * Append a query string yourself when you need one.
   */
  path(value: string): string;
}

/** Percent-encode every UTF-8 byte, so even `'1'` becomes `'%31'`. */
function percentEncodeAll(value: string): string {
  return Array.from(
    new TextEncoder().encode(value),
    (byte) => `%${byte.toString(16).toUpperCase().padStart(2, '0')}`
  ).join('');
}

/**
 * Request variants under `base` (e.g. `'/items'`) for `test.each`, covering Bun's native router and
 * Vector's JS router: plain `:id`, `HEAD` and a percent-encoded segment on each router, a trailing
 * slash, an `:id+` param and a `*` wildcard. Each variant names the route to register and builds the
 * request path.
 */
export function routerMatrix(base: string): RouterVariant[] {
  if (!base.startsWith('/') || base.endsWith('/')) {
    throw new Error(`routerMatrix: base must start with "/" and not end with one, got "${base}"`);
  }
  const param = `${base}/:id`;
  return [
    { name: 'native :param', router: 'native', method: 'GET', route: param, path: (v) => `${base}/${v}` },
    { name: 'native HEAD', router: 'native', method: 'HEAD', route: param, path: (v) => `${base}/${v}` },
    {
      name: 'native percent-encoded',
      router: 'native',
      method: 'GET',
      route: param,
      path: (v) => `${base}/${percentEncodeAll(v)}`,
    },
    { name: 'js trailing slash', router: 'js', method: 'GET', route: param, path: (v) => `${base}/${v}/` },
    // A trailing slash keeps the request off the native router, so these reach the JS router.
    { name: 'js HEAD', router: 'js', method: 'HEAD', route: param, path: (v) => `${base}/${v}/` },
    {
      name: 'js percent-encoded',
      router: 'js',
      method: 'GET',
      route: param,
      path: (v) => `${base}/${percentEncodeAll(v)}/`,
    },
    { name: 'js :param+', router: 'js', method: 'GET', route: `${base}/:id+`, path: (v) => `${base}/${v}` },
    { name: 'js wildcard', router: 'js', method: 'GET', route: `${base}/*`, path: (v) => `${base}/${v}` },
  ];
}

/**
 * Which router served the request a handler received (`servedBy(ctx.request)`). Bun attaches
 * `params` and `cookies` (a `BunRequest`) only to requests it matched through
 * `Bun.serve({ routes })`; requests that fall through to Vector's JS router arrive as the plain
 * `Request` given to `fetch`.
 */
export function servedBy(request: Request): RouterKind {
  const bunRequest = request as Partial<BunRequest>;
  return bunRequest.params !== undefined && bunRequest.cookies !== undefined ? 'native' : 'js';
}
