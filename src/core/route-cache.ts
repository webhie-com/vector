import {
  type CacheOptions,
  type CheckpointGatewayLike,
  type DefaultVectorTypes,
  type GetAuthType,
  type RouteOptions,
  type VectorContext,
  type VectorTypes,
} from '../types';
import { parseUrl } from '../utils/url-parse';
import { getCheckpointRouteKeyOverrideVersion, getRequestedCheckpointVersion } from './checkpoint-bridge';
import type { RequestRoutingInfo } from './request-input';

/**
 * Route cache key building (B2), cacheability warnings and the checkpoint version
 * namespace. Keys are `JSON.stringify([...parts])` so parts are encoded unambiguously
 * (never by joining raw values with ':').
 */
export interface RouteCacheDeps<TTypes extends VectorTypes = DefaultVectorTypes> {
  /** Live gateway accessor: `setCheckpointGateway()` may run after route registration. */
  getCheckpointGateway: () => CheckpointGatewayLike | null;
  /** Live identity resolver accessor: `setCacheIdentity()` may run after route registration. */
  getCacheIdentityResolver: () => ((authUser: GetAuthType<TTypes> | true) => string | null | undefined) | null;
  /** Warning-once bookkeeping, shared for the router's lifetime. */
  identityWarningRoutes: Set<string>;
  /** Routes already warned about a `cache.key` function result that is not a valid key. */
  keyWarningRoutes: Set<string>;
}

/**
 * Appends the checkpoint version namespace `:checkpoint=<version>` (never replaces the
 * key) when the request carries a valid checkpoint version.
 */
export function applyCheckpointCacheNamespace(
  cacheKey: string,
  gateway: CheckpointGatewayLike | null,
  request: Request
): string {
  const checkpointVersion = getRequestedCheckpointVersion(gateway, request);
  if (!checkpointVersion) {
    return cacheKey;
  }

  return `${cacheKey}:checkpoint=${checkpointVersion}`;
}

/**
 * Builds the cache key for `ctx.cache(key, factory, ttl)` using the same JSON-array
 * part encoding as `buildRouteCacheKey` (`['ctx', key]`) plus the active checkpoint
 * version namespace when present.
 */
export function buildContextCacheKey(key: string, gateway: CheckpointGatewayLike | null, request: Request): string {
  return applyCheckpointCacheNamespace(JSON.stringify(['ctx', key]), gateway, request);
}

/**
 * Builds the cache key for a route as `JSON.stringify([...parts])` so parts are encoded
 * unambiguously (never by joining raw values with ':'). Every key kind ends with the user
 * identity unless `cache.shared` is true. Returns `null` when the request must bypass the
 * cache: a non-GET/HEAD method without a function `cache.key`, a request without a derivable
 * identity (see `resolveRouteCacheIdentity`), or a `cache.key` function that returned neither a
 * non-empty string nor a finite number (the last two also log a one-time warning per route).
 * `routing` is trusted only when its `pathname` is a string; otherwise the request URL is parsed.
 */
export function buildRouteCacheKey<TTypes extends VectorTypes = DefaultVectorTypes>(
  options: RouteOptions<TTypes>,
  context: VectorContext<TTypes>,
  request: Request,
  deps: RouteCacheDeps<TTypes>,
  routing?: RequestRoutingInfo
): string | null {
  const cache = options.cache;
  const cacheObject = typeof cache === 'object' && cache !== null ? cache : undefined;
  const key = cacheObject?.key;
  const routeMethod = options.method.toUpperCase();
  const method = request.method === 'HEAD' && routeMethod === 'GET' ? 'GET' : request.method;
  const routePath = options.path;

  if (method !== 'GET' && method !== 'HEAD' && typeof key !== 'function') {
    return null;
  }

  const shared = cacheObject?.shared === true;
  const identity = shared ? null : resolveRouteCacheIdentity(options, context, deps.getCacheIdentityResolver());
  if (!shared && identity === null) {
    warnMissingCacheIdentityOnce(deps.identityWarningRoutes, method, routePath);
    return null;
  }

  // Function keys are user-computed (e.g. from ctx.content); prefix method + routePath
  // so they cannot collide across routes.
  if (typeof key === 'function') {
    const userKey: unknown = key(context);
    if (!isValidFunctionKey(userKey)) {
      warnInvalidFunctionKeyOnce(deps.keyWarningRoutes, method, routePath, userKey);
      return null;
    }

    const parts: unknown[] = [method, routePath, userKey];
    if (!shared) {
      parts.push(identity);
    }
    return applyCheckpointCacheNamespace(JSON.stringify(parts), deps.getCheckpointGateway(), request);
  }

  const stringKey = typeof key === 'string' && key.length > 0 ? key : null;
  if (stringKey !== null) {
    // A string key is a namespace: routePath and sorted resolved params keep routes and
    // parameterized paths from colliding; only identity is omitted when shared is true.
    const parts: unknown[] = [method, routePath, stringKey, getSortedRouteCacheParams(context)];
    if (!shared) {
      parts.push(identity);
    }

    const overrideVersion = getCheckpointRouteKeyOverrideVersion(deps.getCheckpointGateway(), request);
    if (overrideVersion !== null) {
      parts.push(`checkpoint=${overrideVersion}`);
    }
    return JSON.stringify(parts);
  }

  let pathname: string;
  let search: string;
  if (typeof routing?.pathname === 'string') {
    // VEC-16: `appFetch`/`handle()` already parsed the URL once; reuse pathname/search.
    pathname = routing.pathname;
    search = normalizeSearch(routing.search);
  } else {
    pathname = '';
    search = '';
    try {
      const url = parseUrl(request.url);
      pathname = url.pathname;
      search = normalizeSearch(url.search);
    } catch {
      // Ignore malformed URLs; route matching already guards them.
    }
  }

  const parts: unknown[] = [method, routePath, pathname, search];
  if (!shared) {
    parts.push(identity);
  }
  return applyCheckpointCacheNamespace(JSON.stringify(parts), deps.getCheckpointGateway(), request);
}

/**
 * The identity part of a route cache key. A request whose identity (the `cacheIdentity` result, or
 * `authUser.id ?? sub ?? userId`) is a non-empty string, a finite number or a bigint gets
 * `user:<identity>`; the prefix keeps every identity apart from the `anonymous` marker, which only a
 * request without an `authUser` (null or undefined) on a route without `auth` gets. Any other request
 * (a set `authUser` without a usable identity, on any route) returns `null`: bypass the cache.
 */
export function resolveRouteCacheIdentity<TTypes extends VectorTypes>(
  options: RouteOptions<TTypes>,
  context: VectorContext<TTypes>,
  cacheIdentityResolver: ((authUser: GetAuthType<TTypes> | true) => string | null | undefined) | null
): string | null {
  const authUser = context.authUser;
  // Public `cacheIdentity` signature is `(authUser: GetAuthType<TTypes> | true)`; unauthenticated
  // routes may reach it with `undefined`.
  const identity: unknown = cacheIdentityResolver
    ? cacheIdentityResolver(authUser as GetAuthType<TTypes> | true)
    : defaultCacheIdentity(authUser);
  if (isUsableIdentity(identity)) {
    return `user:${identity}`;
  }
  if (options.auth || (authUser !== null && authUser !== undefined)) {
    return null;
  }
  return 'anonymous';
}

/** `authUser.id ?? authUser.sub ?? authUser.userId`, unconverted (`undefined` for a non-object). */
function defaultCacheIdentity(authUser: unknown): unknown {
  if (typeof authUser !== 'object' || authUser === null) {
    return undefined;
  }
  const user = authUser as { id?: unknown; sub?: unknown; userId?: unknown };
  return user.id ?? user.sub ?? user.userId;
}

/** Only these name one user; `''`, objects (`[object Object]`), booleans and `NaN` can put many users in one entry. */
function isUsableIdentity(value: unknown): value is string | number | bigint {
  return (
    (typeof value === 'string' && value.length > 0) ||
    (typeof value === 'number' && Number.isFinite(value)) ||
    typeof value === 'bigint'
  );
}

export function getSortedRouteCacheParams<TTypes extends VectorTypes>(
  context: VectorContext<TTypes>
): [string, string][] {
  const params = context.params as Record<string, string> | undefined;
  if (!params) {
    return [];
  }
  return Object.entries(params).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
}

export function normalizeSearch(search: string): string {
  if (!search) {
    return '';
  }
  const params = new URLSearchParams(search);
  params.sort();
  return params.toString();
}

export function warnIfCacheIgnored<TTypes extends VectorTypes>(
  method: string,
  path: string,
  cache: CacheOptions<TTypes> | number | null | undefined
): void {
  if (!cache) {
    return;
  }
  if (method === 'GET' || method === 'HEAD') {
    return;
  }
  if (typeof cache === 'object' && typeof cache.key === 'function') {
    return;
  }
  console.warn(`[vector] cache ignored for ${method} ${path}: non-GET routes need cache.key as a function`);
}

export function warnMissingCacheIdentityOnce(warnedRoutes: Set<string>, method: string, routePath: string): void {
  const routeKey = `${method} ${routePath}`;
  if (warnedRoutes.has(routeKey)) {
    return;
  }
  warnedRoutes.add(routeKey);
  console.warn(
    `[vector] cache bypassed for ${routeKey}: ctx.authUser has no identity ` +
      '(id, sub, or userId as a non-empty string, a number or a bigint); ' +
      'return one from the auth handler or middleware that sets it, configure cacheIdentity, ' +
      'or set cache.shared: true if every user gets the same response'
  );
}

function isValidFunctionKey(value: unknown): value is string | number {
  return (typeof value === 'string' && value.length > 0) || (typeof value === 'number' && Number.isFinite(value));
}

function describeFunctionKeyResult(value: unknown): string {
  if (value === '') {
    return 'an empty string';
  }
  if (value === null || typeof value === 'number') {
    return String(value);
  }
  if (value instanceof Promise) {
    return 'a Promise (cache.key is not awaited)';
  }
  return typeof value;
}

function warnInvalidFunctionKeyOnce(
  warnedRoutes: Set<string>,
  method: string,
  routePath: string,
  value: unknown
): void {
  const routeKey = `${method} ${routePath}`;
  if (warnedRoutes.has(routeKey)) {
    return;
  }
  warnedRoutes.add(routeKey);
  console.warn(
    `[vector] cache bypassed for ${routeKey}: cache.key returned ${describeFunctionKeyResult(value)}; ` +
      'return a non-empty string or a finite number'
  );
}
