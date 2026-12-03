import type { RouteOptions } from '../types';
import {
  type BunMethodMap,
  type BunRouteHandler,
  type BunRouteTable,
  type DefaultVectorTypes,
  type LegacyRouteEntry,
  type VectorTypes,
} from '../types';
import { buildRouteRegex } from '../utils/path';
import { routeSpecificityScore, selectNativePaths } from './native-routes';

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

/**
 * The route table: method maps per path, static `Response` entries and the flat,
 * specificity-sorted matcher list. Owns registration mutations (add/remove/sort) and the
 * path → handler lookup used by `VectorRouter.handle()` and `getNativeRoutes()`.
 */
export class RouteTable {
  private entries: BunRouteTable = Object.create(null) as BunRouteTable;
  private matchers: RouteMatcher[] = [];
  // Handlers built by wrapHandler always resolve to a Response, so Bun may call them directly.
  // Legacy route entries can resolve to nothing to fall through, which only the JS router supports.
  private nativeEligibleHandlers = new WeakSet<object>();

  /** The flat, specificity-sorted matcher list (public: tests assert its order via the router). */
  get routeMatchers(): RouteMatcher[] {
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
    this.addRouteMatcher(path);
    return methodMap;
  }

  addStatic(path: string, response: Response): void {
    const existing = this.entries[path];
    if (existing && !(existing instanceof Response)) {
      throw new Error(`Cannot register static route for path "${path}" because method routes already exist.`);
    }
    this.entries[path] = response;
    this.removeRouteMatcher(path);
  }

  markNativeEligible(handler: object): void {
    this.nativeEligibleHandlers.add(handler);
  }

  clear(): void {
    this.entries = Object.create(null) as BunRouteTable;
    this.matchers = [];
  }

  /**
   * Candidates for `(pathname, method)` in resolution order: the exact-path entry first
   * (static `Response` clones per request), then specificity-sorted regex matchers.
   * CORE-23: once the exact-path method map produced a handler, the matcher loop never
   * re-tests the same path, so a falsy legacy return stays a single pass.
   */
  *candidates(
    pathname: string,
    method: string
  ): Generator<{ handler: BunRouteHandler } | { staticResponse: Response }> {
    // Fast path: exact route lookup avoids scanning regex matchers for common static/method routes.
    let triedExactPath = false;
    const exactPathRoute = this.entries[pathname];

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
        yield { handler };
      }
    }

    for (const matcher of this.matchers) {
      const path = matcher.path;
      if (triedExactPath && path === pathname) {
        continue;
      }
      const routeEntry = this.entries[path];
      if (!routeEntry) continue;
      if (routeEntry instanceof Response) {
        if (pathname === path) {
          // Same reason as exact-path static route handling above.
          yield { staticResponse: routeEntry.clone() as unknown as Response };
          return;
        }
        continue;
      }
      const methodMap = routeEntry as BunMethodMap;
      const handler = methodMap[method] ?? (method === 'HEAD' ? methodMap['GET'] : undefined);
      if (!handler) {
        continue;
      }

      const match = pathname.match(matcher.regex);
      if (!match) {
        continue;
      }

      yield { handler };
    }
  }

  /**
   * Methods registered for routes whose regex matches `pathname`, plus the implicit `HEAD`
   * (when `GET` exists) and `OPTIONS`; `null` when no route matches the path at all (404) or
   * when `requestMethod` itself was registered and merely returned a falsy value (legacy
   * fall-through stays 404).
   */
  collectAllowedMethods(pathname: string, requestMethod: string): string[] | null {
    const methods = new Set<string>();
    for (const matcher of this.matchers) {
      const routeEntry = this.entries[matcher.path];
      if (!routeEntry || routeEntry instanceof Response) {
        continue;
      }
      if (matcher.regex.test(pathname)) {
        for (const method of Object.keys(routeEntry as BunMethodMap)) {
          methods.add(method);
        }
      }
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

  /**
   * The routes to hand to Bun.serve's native router. Requests it does not match natively fall
   * through to `fetch`, which must call `VectorRouter.handle`; see ./native-routes.ts for why
   * the selected subset always resolves to the route the JS router would pick.
   */
  selectNativeRoutes(options: { corsEnabled: boolean }): BunRouteTable {
    const nativeRoutes = Object.create(null) as BunRouteTable;
    const selectedPaths = selectNativePaths(Object.keys(this.entries));

    for (const path of selectedPaths) {
      const entry = this.entries[path];
      if (entry instanceof Response) {
        // The JS router adds CORS headers to static responses; Bun would serve them untouched.
        if (!options.corsEnabled) {
          nativeRoutes[path] = entry;
        }
        continue;
      }

      const methods = Object.create(null) as BunMethodMap;
      for (const [method, handler] of Object.entries(entry as BunMethodMap)) {
        if (!this.nativeEligibleHandlers.has(handler)) {
          continue;
        }
        // With CORS on, the server answers every OPTIONS request with a preflight first.
        if (method === 'OPTIONS' && options.corsEnabled) {
          continue;
        }
        methods[method] = handler;
      }

      if (Object.keys(methods).length > 0) {
        nativeRoutes[path] = methods;
      }
    }

    return nativeRoutes;
  }

  /**
   * @deprecated Legacy compatibility: returns route entries in a flat list for tests.
   * Prefer `VectorRouter.getRouteDefinitions()`.
   */
  getLegacyRoutes(): LegacyRouteEntry[] {
    const routes: LegacyRouteEntry[] = [];
    for (const matcher of this.matchers) {
      const value = this.entries[matcher.path];
      if (!value || value instanceof Response) continue;

      for (const [method, handler] of Object.entries(value as BunMethodMap)) {
        routes.push([method, matcher.regex, [handler], matcher.path]);
      }
    }
    return routes;
  }

  private addRouteMatcher(path: string): void {
    if (this.matchers.some((matcher) => matcher.path === path)) {
      return;
    }

    this.matchers.push({
      path,
      regex: buildRouteRegex(path),
      specificity: routeSpecificityScore(path),
    });

    this.matchers.sort((a, b) => {
      if (a.specificity !== b.specificity) {
        return b.specificity - a.specificity;
      }
      // Deterministic code-point order (localeCompare depends on the ICU locale).
      return a.path < b.path ? -1 : a.path > b.path ? 1 : 0;
    });
  }

  private removeRouteMatcher(path: string): void {
    this.matchers = this.matchers.filter((matcher) => matcher.path !== path);
  }
}
