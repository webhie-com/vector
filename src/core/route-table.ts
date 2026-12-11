import {
  type BunMethodMap,
  type BunNativeMethodMap,
  type BunNativeRouteTable,
  type BunRouteTable,
  type DefaultVectorTypes,
  type RouteOptions,
  type VectorTypes,
} from '../types';
import { buildRouteRegex } from '../utils/path';
import type { RequestIPSource } from './context';
import { applyCors } from './cors-runtime';
import { routeSpecificityScore, selectNativePaths } from './native-routes';
import type { RequestRoutingInfo } from './request-input';

export interface RegisteredRouteDefinition<TTypes extends VectorTypes = DefaultVectorTypes> {
  method: string;
  path: string;
  options: RouteOptions<TTypes>;
}

interface RouteMatcher {
  path: string;
  regex: RegExp;
  specificity: number;
}

/** Wrapped handlers accept the internal routing info and the receiving server as optional arguments. */
type RoutingAwareHandler = (
  request: Request,
  routing?: RequestRoutingInfo,
  server?: RequestIPSource
) => Response | Promise<Response>;

/** Same comparator as the flat sort: specificity descending, then deterministic path order. */
function compareRouteMatchers(a: RouteMatcher, b: RouteMatcher): number {
  if (a.specificity !== b.specificity) {
    return b.specificity - a.specificity;
  }
  // Deterministic code-point order (localeCompare depends on the ICU locale).
  return a.path < b.path ? -1 : a.path > b.path ? 1 : 0;
}

/**
 * Normalized segment count used by `buildRouteRegex` (`/a//b` and `/a/b/` are both 2, `/` is 0):
 * counts non-empty `/`-separated segments without allocating (`charCodeAt(47)` is `/`).
 */
function normalizedSegmentCount(path: string): number {
  let count = 0;
  let inSegment = false;
  for (let i = 0; i < path.length; i += 1) {
    if (path.charCodeAt(i) === 47) {
      inSegment = false;
    } else if (!inSegment) {
      inSegment = true;
      count += 1;
    }
  }
  return count;
}

/** True when the regex can match pathnames with a different segment count (`*` or `:x+`). */
function isMultiSegmentMatcher(regex: RegExp): boolean {
  const source = regex.source;
  // Unescaped `.*` only comes from wildcard segments (`(/.*)?` or `/*suffix`); `:x+` emits `[\s\S]+`.
  return /(?<!\\)\.\*/.test(source) || source.includes('[\\s\\S]+');
}

function isLiteralStaticPath(path: string): boolean {
  return !path.includes(':') && !path.includes('*');
}

const STATIC_CORS_NATIVE_METHODS = ['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE'] as const;

/**
 * Binds a pre-stamped static `Response` across non-`OPTIONS` methods so Bun serves them
 * natively while `OPTIONS` CORS preflight (and bare `OPTIONS`) still fall through to `appFetch`.
 */
function createStaticCorsMethodMap(response: Response): BunNativeMethodMap {
  const methods = Object.create(null) as BunNativeMethodMap;
  for (const method of STATIC_CORS_NATIVE_METHODS) {
    methods[method] = response;
  }
  return methods;
}

/**
 * The route table: method maps per path, static `Response` entries and the flat,
 * specificity-sorted matcher list. Owns registration mutations (add/remove/sort) and the
 * path → handler lookup used by `VectorRouter.handle()` and `getNativeRoutes()`.
 */
export class RouteTable {
  private entries: BunRouteTable = Object.create(null) as BunRouteTable;
  // Literal static method maps and static `Response` entries eligible for exact-path O(1) lookup.
  // Pattern keys (`:` / `*`) stay out so requests like `/a/*` go through specificity-sorted matchers.
  private exactEntries: BunRouteTable = Object.create(null) as BunRouteTable;
  private matchers: RouteMatcher[] = [];
  private matcherPaths = new Set<string>();
  private matchersDirty = false;
  // VEC-16 index (separate from the flat `matchers` list tests read): matchers whose regex
  // matches exactly one segment count, bucketed by that count, plus one bucket for
  // wildcard/greedy (`*`, `:x+`) matchers that can span segment counts.
  private matchersBySegmentCount = new Map<number, RouteMatcher[]>();
  private multiSegmentMatchers: RouteMatcher[] = [];
  // Handlers built by wrapHandler always resolve to a Response, so Bun may call them directly.
  // Legacy route entries can resolve to nothing to fall through, which only the JS router supports.
  private nativeEligibleHandlers = new WeakSet<object>();
  // `${method}\0${path}` keys for routes registered with `expose: false`, omitted from Allow headers.
  private unexposedRoutes = new Set<string>();

  /** The flat, specificity-sorted matcher list (public: tests assert its order via the router). */
  get routeMatchers(): RouteMatcher[] {
    this.ensureMatchersReady();
    return this.matchers;
  }

  getTable(): BunRouteTable {
    return this.entries;
  }

  getOrCreateMethodMap(path: string): BunMethodMap {
    const existing = this.entries[path];
    if (existing instanceof Response) {
      throw new Error(`Cannot register method route for path "${path}" because a static route already exists.`);
    }
    if (existing) {
      return existing as BunMethodMap;
    }

    const methodMap = Object.create(null) as BunMethodMap;
    this.entries[path] = methodMap;
    if (isLiteralStaticPath(path)) {
      this.exactEntries[path] = methodMap;
    }
    this.addRouteMatcher(path);
    return methodMap;
  }

  addStatic(path: string, response: Response): void {
    const existing = this.entries[path];
    if (existing && !(existing instanceof Response)) {
      throw new Error(`Cannot register static route for path "${path}" because method routes already exist.`);
    }
    this.entries[path] = response;
    this.exactEntries[path] = response;
    this.removeRouteMatcher(path);
  }

  markNativeEligible(handler: object): void {
    this.nativeEligibleHandlers.add(handler);
  }

  setMethodExposed(path: string, method: string, exposed: boolean): void {
    const key = `${method}\0${path}`;
    if (exposed) {
      this.unexposedRoutes.delete(key);
    } else {
      this.unexposedRoutes.add(key);
    }
  }

  clear(): void {
    this.entries = Object.create(null) as BunRouteTable;
    this.exactEntries = Object.create(null) as BunRouteTable;
    this.matchers = [];
    this.matcherPaths.clear();
    this.matchersDirty = false;
    this.matchersBySegmentCount = new Map();
    this.multiSegmentMatchers = [];
    this.unexposedRoutes.clear();
  }

  /**
   * Candidates for `(pathname, method)` in resolution order: the exact-path entry first
   * (static `Response` clones per request), then specificity-sorted regex matchers.
   * CORE-23: once the exact-path method map produced a handler, the matcher loop never
   * re-tests the same path, so a falsy legacy return stays a single pass.
   * VEC-16: instead of scanning every matcher, only the bucket for the pathname's
   * normalized segment count and the wildcard/greedy bucket can match; both buckets
   * preserve the flat sort order, so merging their heads by the same comparator yields
   * the identical sequence a full linear scan would visit (a same-segment route and a
   * greedy `:x+` route can tie on specificity, so cross-bucket order is preserved).
   */
  *candidates(
    pathname: string,
    method: string
  ): Generator<{ handler: RoutingAwareHandler; groups?: Record<string, string> } | { staticResponse: Response }> {
    // Fast path: exact lookup only for registered literal static paths and static Response entries.
    let triedExactPath = false;
    const exactPathRoute = this.exactEntries[pathname];

    if (exactPathRoute) {
      if (exactPathRoute instanceof Response) {
        // Route table stores a shared Response instance for static routes; clone per request.
        yield { staticResponse: exactPathRoute.clone() as unknown as Response };
        return;
      }

      const exactPathMethodMap = exactPathRoute as BunMethodMap;
      const handler = exactPathMethodMap[method] ?? (method === 'HEAD' ? exactPathMethodMap['GET'] : undefined);

      if (handler) {
        triedExactPath = true;
        yield { handler: handler as unknown as RoutingAwareHandler };
      }
    }

    this.ensureMatchersReady();
    const sameSegmentBucket = this.matchersBySegmentCount.get(normalizedSegmentCount(pathname));
    const multiSegment = this.multiSegmentMatchers;
    let bucketIndex = 0;
    let multiIndex = 0;

    while (true) {
      const inBucket = sameSegmentBucket !== undefined && bucketIndex < sameSegmentBucket.length;
      const inMulti = multiIndex < multiSegment.length;
      if (!inBucket && !inMulti) {
        return;
      }

      let matcher: RouteMatcher;
      if (!inBucket) {
        matcher = multiSegment[multiIndex++] as RouteMatcher;
      } else if (!inMulti) {
        matcher = sameSegmentBucket[bucketIndex++] as RouteMatcher;
      } else if (
        compareRouteMatchers(
          sameSegmentBucket[bucketIndex] as RouteMatcher,
          multiSegment[multiIndex] as RouteMatcher
        ) <= 0
      ) {
        matcher = sameSegmentBucket[bucketIndex++] as RouteMatcher;
      } else {
        matcher = multiSegment[multiIndex++] as RouteMatcher;
      }

      const path = matcher.path;
      if (triedExactPath && path === pathname) {
        continue;
      }
      const routeEntry = this.entries[path];
      if (!routeEntry) continue;
      // `addStatic` removes the matcher, so a matcher-list path never holds a static Response.
      const methodMap = routeEntry as BunMethodMap;
      const handler = methodMap[method] ?? (method === 'HEAD' ? methodMap['GET'] : undefined);
      if (!handler) {
        continue;
      }

      const match = pathname.match(matcher.regex);
      if (!match) {
        continue;
      }

      // VEC-16: hand the named groups to the handler so `resolveFallbackParams` never re-runs the regex.
      yield {
        handler: handler as unknown as RoutingAwareHandler,
        groups: match.groups as Record<string, string> | undefined,
      };
    }
  }

  /**
   * Methods registered for routes whose regex matches `pathname`, plus the implicit `HEAD`
   * (when `GET` exists) and `OPTIONS`; `null` when no route matches the path at all (404) or
   * when `requestMethod` itself was registered and merely returned a falsy value (legacy
   * fall-through stays 404).
   */
  collectAllowedMethods(pathname: string, requestMethod: string): string[] | null {
    this.ensureMatchersReady();
    const sameSegmentBucket = this.matchersBySegmentCount.get(normalizedSegmentCount(pathname));
    const hasSameSegment = sameSegmentBucket !== undefined && sameSegmentBucket.length > 0;
    const hasMultiSegment = this.multiSegmentMatchers.length > 0;
    if (!hasSameSegment && !hasMultiSegment) {
      return null;
    }

    const methods = new Set<string>();
    if (hasSameSegment) {
      this.collectMethodsFromMatchers(sameSegmentBucket, pathname, methods);
    }
    if (hasMultiSegment) {
      this.collectMethodsFromMatchers(this.multiSegmentMatchers, pathname, methods);
    }

    if (methods.size === 0) {
      return null;
    }
    if (methods.has(requestMethod) || (requestMethod === 'HEAD' && methods.has('GET'))) {
      return null;
    }
    if (methods.has('GET')) {
      methods.add('HEAD');
    }
    methods.add('OPTIONS');

    return [...methods].sort();
  }

  private collectMethodsFromMatchers(matchers: RouteMatcher[], pathname: string, methods: Set<string>): void {
    for (const matcher of matchers) {
      const routeEntry = this.entries[matcher.path];
      if (!routeEntry || routeEntry instanceof Response) {
        continue;
      }
      if (matcher.regex.test(pathname)) {
        for (const method of Object.keys(routeEntry as BunMethodMap)) {
          if (this.unexposedRoutes.size > 0 && this.unexposedRoutes.has(`${method}\0${matcher.path}`)) {
            continue;
          }
          methods.add(method);
        }
      }
    }
  }

  /**
   * The routes to hand to Bun.serve's native router. Requests it does not match natively fall
   * through to `fetch`, which must call `VectorRouter.handle`; see ./native-routes.ts for why
   * the selected subset always resolves to the route the JS router would pick.
   */
  selectNativeRoutes(options: {
    corsEnabled: boolean;
    staticCorsEntries?: [string, string][] | null;
  }): BunNativeRouteTable {
    this.ensureMatchersReady();
    const candidateEntries = new Map<string, Response | BunNativeMethodMap>();
    const nativeCandidatePaths: string[] = [];
    const jsOnlyPaths: string[] = [];
    const staticCorsState = options.staticCorsEntries ? { entries: options.staticCorsEntries, handler: null } : null;

    for (const [path, entry] of Object.entries(this.entries)) {
      if (entry instanceof Response) {
        if (options.corsEnabled) {
          if (staticCorsState) {
            // Static (non-reflecting) CORS headers are stamped once onto a clone and bound to
            // non-OPTIONS methods so Bun serves them natively while OPTIONS preflight falls
            // through to `appFetch` (bare Response entries in Bun intercept OPTIONS too).
            const cloned = entry.clone() as unknown as Response;
            const stamped = applyCors(cloned, undefined, staticCorsState);
            candidateEntries.set(path, createStaticCorsMethodMap(stamped));
            nativeCandidatePaths.push(path);
          } else {
            // Dynamic/reflecting CORS requires per-request Origin inspection on the JS path.
            jsOnlyPaths.push(path);
          }
        } else {
          candidateEntries.set(path, entry);
          nativeCandidatePaths.push(path);
        }
        continue;
      }

      const methods = Object.create(null) as BunMethodMap;
      let hasJsOnlyHandler = false;
      for (const [method, handler] of Object.entries(entry as BunMethodMap)) {
        if (!this.nativeEligibleHandlers.has(handler)) {
          hasJsOnlyHandler = true;
          continue;
        }
        // With CORS on, the server answers every OPTIONS request with a preflight first.
        if (method === 'OPTIONS' && options.corsEnabled) {
          continue;
        }
        // Bun calls native handlers as `(request, server)`; pass the server on for `ctx.clientIp`, never
        // as the pipeline's optional `routing` argument.
        methods[method] = (request: Request, server?: RequestIPSource) =>
          (handler as unknown as RoutingAwareHandler)(request, undefined, server);
      }

      if (hasJsOnlyHandler || Object.keys(methods).length === 0) {
        jsOnlyPaths.push(path);
      } else {
        candidateEntries.set(path, methods);
        nativeCandidatePaths.push(path);
      }
    }

    const nativeRoutes = Object.create(null) as BunNativeRouteTable;
    const selectedPaths = selectNativePaths(nativeCandidatePaths, jsOnlyPaths);

    for (const path of selectedPaths) {
      const candidate = candidateEntries.get(path);
      if (candidate) {
        nativeRoutes[path] = candidate;
      }
    }

    return nativeRoutes;
  }

  private addRouteMatcher(path: string): void {
    if (this.matcherPaths.has(path)) {
      return;
    }

    this.matcherPaths.add(path);
    this.matchers.push({
      path,
      regex: buildRouteRegex(path),
      specificity: routeSpecificityScore(path),
    });
    this.matchersDirty = true;
  }

  private removeRouteMatcher(path: string): void {
    if (!this.matcherPaths.delete(path)) {
      return;
    }
    this.matchers = this.matchers.filter((matcher) => matcher.path !== path);
    this.matchersDirty = true;
  }

  private ensureMatchersReady(): void {
    if (!this.matchersDirty) {
      return;
    }
    this.matchers.sort(compareRouteMatchers);
    this.rebuildMatcherIndex();
    this.matchersDirty = false;
  }

  /** Buckets the freshly sorted flat list; each bucket keeps the flat order (it is a subsequence). */
  private rebuildMatcherIndex(): void {
    const buckets = new Map<number, RouteMatcher[]>();
    const multiSegment: RouteMatcher[] = [];

    for (const matcher of this.matchers) {
      if (isMultiSegmentMatcher(matcher.regex)) {
        multiSegment.push(matcher);
        continue;
      }
      const count = normalizedSegmentCount(matcher.path);
      const bucket = buckets.get(count);
      if (bucket) {
        bucket.push(matcher);
      } else {
        buckets.set(count, [matcher]);
      }
    }

    this.matchersBySegmentCount = buckets;
    this.multiSegmentMatchers = multiSegment;
  }
}
