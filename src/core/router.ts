import type { AuthManager } from '../auth/protected';
import type { CacheManager } from '../cache/manager';
import { APIError } from '../http';
import type { MiddlewareManager } from '../middleware/manager';
import {
  AuthKind,
  type BunNativeRouteTable,
  type BunRouteTable,
  type CheckpointGatewayLike,
  type DefaultVectorTypes,
  type GetAuthType,
  type InferRouteInputFromSchemaDefinition,
  type LegacyRouteEntry,
  type RouteBooleanDefaults,
  type RouteHandler,
  type RouteOptions,
  type RouteSchemaDefinition,
  type VectorTypes,
} from '../types';
import { resolveDevelopmentMode } from '../utils/environment';
import { logger } from '../utils/logger';
import { findReservedWildcardParam } from '../utils/path';
import { assertValidBodyLimit } from '../utils/request-input';
import { parseUrl } from '../utils/url-parse';
import type { RequestIPSource, VectorContextCacheRuntime } from './context';
import { applyCors, type CorsRuntimeState } from './cors-runtime';
import type { RequestRoutingInfo } from './request-input';
import { createRequestHandler, finalizeUnmatched, type RequestHandlerDeps } from './request-pipeline';
import { buildContextCacheKey, type RouteCacheDeps, warnIfCacheIgnored } from './route-cache';
import { type RegisteredRouteDefinition, RouteTable } from './route-table';

const AUTH_KIND_VALUES = new Set<string>(Object.values(AuthKind));

function isAuthKindValue(value: unknown): value is AuthKind {
  return typeof value === 'string' && AUTH_KIND_VALUES.has(value);
}

export type { RegisteredRouteDefinition } from './route-table';

/**
 * The router facade: public registration/lifecycle API, owning the route table and the
 * request-pipeline/caches/checkpoint modules. `routeMatchers` stays an instance member
 * (flat, specificity-sorted) because tests assert it directly.
 */
export class VectorRouter<TTypes extends VectorTypes = DefaultVectorTypes> {
  private middlewareManager: MiddlewareManager<TTypes>;
  private routeBooleanDefaults: RouteBooleanDefaults = {};
  private developmentMode: boolean | undefined = undefined;
  private routeDefinitions: RegisteredRouteDefinition<TTypes>[] = [];
  private routeHandlers = new WeakMap<RouteOptions<TTypes>, RouteHandler<TTypes>>();
  private routeTable = new RouteTable();
  private corsHeadersEntries: [string, string][] | null = null;
  private corsHandler: ((response: Response, request: Request) => Response) | null = null;
  private cachedCorsState: CorsRuntimeState = { entries: null, handler: null };
  private checkpointGateway: CheckpointGatewayLike | null = null;
  private cacheIdentityResolver: ((authUser: GetAuthType<TTypes> | true) => string | null | undefined) | null = null;
  private cacheIdentityWarningRoutes = new Set<string>();
  private cacheKeyWarningRoutes = new Set<string>();
  private routesChangedListener: (() => void) | null = null;
  private legacyRouteWarned = false;
  private routeCacheDeps: RouteCacheDeps<TTypes> = {
    getCheckpointGateway: () => this.checkpointGateway,
    getCacheIdentityResolver: () => this.cacheIdentityResolver,
    identityWarningRoutes: this.cacheIdentityWarningRoutes,
    keyWarningRoutes: this.cacheKeyWarningRoutes,
  };
  private readonly contextCacheRuntime: VectorContextCacheRuntime;
  private requestHandlerDeps: RequestHandlerDeps<TTypes>;

  /** The flat, specificity-sorted matcher list; kept as a router instance member for tests. */
  get routeMatchers(): { path: string; regex: RegExp; specificity: number }[] {
    return this.routeTable.routeMatchers;
  }
  constructor(
    middlewareManager: MiddlewareManager<TTypes>,
    authManager: AuthManager<TTypes>,
    cacheManager: CacheManager<TTypes>
  ) {
    this.middlewareManager = middlewareManager;
    this.contextCacheRuntime = Object.freeze({
      get: <T>(request: Request, key: string, factory: () => Promise<T>, ttl: number): Promise<T> => {
        const fullKey = buildContextCacheKey(key, this.checkpointGateway, request);
        return cacheManager.get<T>(fullKey, factory, ttl);
      },
    });
    this.requestHandlerDeps = {
      middlewareManager,
      authManager,
      cacheManager,
      getCorsState: () => this.corsState,
      getCheckpointGateway: () => this.checkpointGateway,
      isDevelopmentMode: () => resolveDevelopmentMode(this.developmentMode),
      getDevelopmentMode: () => this.developmentMode,
      routeCacheDeps: this.routeCacheDeps,
      contextCacheRuntime: this.contextCacheRuntime,
    };
  }

  setCorsHeaders(entries: [string, string][] | null): void {
    this.corsHeadersEntries = entries;
    this.cachedCorsState = { entries: this.corsHeadersEntries, handler: this.corsHandler };
  }

  setCorsHandler(handler: ((response: Response, request: Request) => Response) | null): void {
    this.corsHandler = handler;
    this.cachedCorsState = { entries: this.corsHeadersEntries, handler: this.corsHandler };
  }

  setCheckpointGateway(gateway: CheckpointGatewayLike | null): void {
    this.checkpointGateway = gateway;
  }

  setRouteBooleanDefaults(defaults?: RouteBooleanDefaults): void {
    this.routeBooleanDefaults = { ...defaults };
    const resolvedDefaults = this.routeBooleanDefaults;

    // Re-apply to routes registered before startServer() and re-wrap any route whose
    // boolean/`auth` options changed so its specialized pipeline matches the live flags.
    let rewrapped = false;
    for (const route of this.routeDefinitions) {
      const prevAuth = route.options.auth;
      const prevExpose = route.options.expose;
      const prevRawRequest = route.options.rawRequest;
      const prevValidate = route.options.validate;
      const prevRawResponse = route.options.rawResponse;
      this.applyBooleanDefault(route.options, resolvedDefaults);
      if (
        route.options.auth !== prevAuth ||
        route.options.expose !== prevExpose ||
        route.options.rawRequest !== prevRawRequest ||
        route.options.validate !== prevValidate ||
        route.options.rawResponse !== prevRawResponse
      ) {
        const handler = this.routeHandlers.get(route.options);
        if (handler) {
          const wrappedHandler = createRequestHandler(route.options, handler, this.requestHandlerDeps);
          this.routeTable.markNativeEligible(wrappedHandler);
          const methodMap = this.routeTable.getOrCreateMethodMap(route.path);
          methodMap[route.method] = wrappedHandler;
          this.routeTable.setMethodExposed(route.path, route.method, route.options.expose !== false);
          rewrapped = true;
        }
      }
    }
    if (rewrapped) {
      this.notifyRoutesChanged();
    }
  }

  setDevelopmentMode(mode?: boolean): void {
    this.developmentMode = mode;
  }

  setCacheIdentity(resolver?: ((authUser: GetAuthType<TTypes> | true) => string | null | undefined) | null): void {
    this.cacheIdentityResolver = resolver ?? null;
  }

  /** Applies each undefined boolean/`auth` route option from the shared defaults (typed per key). */
  private applyBooleanDefault(options: RouteOptions<TTypes>, defaults: RouteBooleanDefaults): void {
    if (options.auth === undefined && defaults.auth !== undefined) {
      options.auth = defaults.auth;
    }
    if (options.expose === undefined && defaults.expose !== undefined) {
      options.expose = defaults.expose;
    }
    if (options.rawRequest === undefined && defaults.rawRequest !== undefined) {
      options.rawRequest = defaults.rawRequest;
    }
    if (options.validate === undefined && defaults.validate !== undefined) {
      options.validate = defaults.validate;
    }
    if (options.rawResponse === undefined && defaults.rawResponse !== undefined) {
      options.rawResponse = defaults.rawResponse;
    }

    // If a route explicitly sets auth:true and the global default auth is an AuthKind,
    // promote the route to that kind so OpenAPI docs and runtime defaults stay aligned.
    if (options.auth === true && isAuthKindValue(defaults.auth)) {
      options.auth = defaults.auth;
    }
  }

  private applyRouteBooleanDefaults(options: RouteOptions<TTypes>): RouteOptions<TTypes> {
    const resolved = { ...options };
    this.applyBooleanDefault(resolved, this.routeBooleanDefaults);
    return resolved;
  }

  route<TSchemaDef extends RouteSchemaDefinition | undefined>(
    options: Omit<RouteOptions<TTypes>, 'schema'> & { schema?: TSchemaDef },
    handler: RouteHandler<TTypes, InferRouteInputFromSchemaDefinition<TSchemaDef>>
  ): void;
  route(options: RouteOptions<TTypes>, handler: RouteHandler<TTypes>): void {
    const resolvedOptions = this.applyRouteBooleanDefaults(options);
    const method = resolvedOptions.method.toUpperCase();
    const path = resolvedOptions.path;
    const reservedParam = findReservedWildcardParam(path);
    if (reservedParam !== null) {
      throw new Error(
        `Route ${method} ${path} mixes "*" with the param ":${reservedParam}"; ` +
          'the names wildcard, wildcard2, ... are reserved for "*" captures, so rename the param'
      );
    }
    assertValidBodyLimit(method, path, resolvedOptions.bodyLimit);
    warnIfCacheIgnored(method, path, resolvedOptions.cache);
    const wrappedHandler = createRequestHandler(resolvedOptions, handler, this.requestHandlerDeps);
    this.routeHandlers.set(resolvedOptions, handler);
    this.routeTable.markNativeEligible(wrappedHandler);
    const methodMap = this.routeTable.getOrCreateMethodMap(path);
    methodMap[method] = wrappedHandler;
    this.routeTable.setMethodExposed(path, method, resolvedOptions.expose !== false);

    const definition: RegisteredRouteDefinition<TTypes> = {
      method,
      path,
      options: resolvedOptions,
    };
    const existingIndex = this.routeDefinitions.findIndex((entry) => entry.method === method && entry.path === path);
    if (existingIndex !== -1) {
      this.routeDefinitions[existingIndex] = definition;
    } else {
      this.routeDefinitions.push(definition);
    }
    this.notifyRoutesChanged();
  }

  /**
   * Called whenever the route table changes, so a running server can refresh its native routes.
   * Returns an unsubscribe function that only removes this listener, so a stopped server cannot
   * detach the listener of a server started after it.
   */
  onRoutesChanged(listener: () => void): () => void {
    this.routesChangedListener = listener;
    return () => {
      if (this.routesChangedListener === listener) {
        this.routesChangedListener = null;
      }
    };
  }

  private notifyRoutesChanged(): void {
    this.routesChangedListener?.();
  }

  getNativeRoutes(options: { corsEnabled: boolean }): BunNativeRouteTable {
    return this.routeTable.selectNativeRoutes({
      corsEnabled: options.corsEnabled,
      staticCorsEntries: options.corsEnabled ? this.corsHeadersEntries : null,
    });
  }

  addStaticRoute(path: string, response: Response): void {
    this.routeTable.addStatic(path, response);
    this.notifyRoutesChanged();
  }

  /**
   * Registers a deprecated legacy tuple route `[method, regex, handlers, path]`.
   * Legacy tuples run their raw `BunRouteHandler` directly (bypassing middleware/auth/validation)
   * while still receiving configured CORS headers on returned responses. The first one registered
   * logs a deprecation warning naming it, once per router (that is, per app), whichever way it was
   * registered. A tuple without a non-empty `path` (4th element) is skipped with a warning naming
   * its method and regex.
   */
  addLegacyRoute(entry: LegacyRouteEntry): void {
    const [method, regex, handlers, path] = entry;
    if (typeof method !== 'string' || !Array.isArray(handlers) || typeof handlers[0] !== 'function') {
      return;
    }
    const normalizedMethod = method.toUpperCase();
    if (typeof path !== 'string' || path.trim().length === 0) {
      logger.warn(
        `[vector] Skipping legacy tuple route (${normalizedMethod} ${String(regex)}): missing path (4th tuple element); add a path or migrate to route(options, handler).`
      );
      return;
    }
    if (!this.legacyRouteWarned) {
      this.legacyRouteWarned = true;
      logger.warn(
        `[vector] Deprecated: legacy tuple routes ([method, regex, handlers, path]) bypass middleware, auth, validation and finally; migrate to route(options, handler) (first: ${normalizedMethod} ${path}).`
      );
    }
    const rawHandler = handlers[0];
    const methodMap = this.routeTable.getOrCreateMethodMap(path);
    methodMap[normalizedMethod] = async (request: Request) => {
      const response = await rawHandler(request);
      return response ? this.applyCorsResponse(response, request) : response;
    };
    this.routeTable.setMethodExposed(path, normalizedMethod, true);

    const definition: RegisteredRouteDefinition<TTypes> = {
      method: normalizedMethod,
      path,
      options: {
        method: normalizedMethod,
        path,
        auth: false,
        expose: true,
      } as RouteOptions<TTypes>,
    };
    const existingIndex = this.routeDefinitions.findIndex(
      (item) => item.method === normalizedMethod && item.path === path
    );
    if (existingIndex !== -1) {
      this.routeDefinitions[existingIndex] = definition;
    } else {
      this.routeDefinitions.push(definition);
    }
    this.notifyRoutesChanged();
  }

  getRouteTable(): BunRouteTable {
    return this.routeTable.getTable();
  }

  getRouteDefinitions(): RegisteredRouteDefinition<TTypes>[] {
    return [...this.routeDefinitions];
  }

  clearRoutes(): void {
    this.routeTable.clear();
    this.routeDefinitions = [];
    this.notifyRoutesChanged();
  }

  /**
   * Routes `request` through the JS router (unit tests call it directly). `server` is the Bun server
   * the request arrived on, which answers `ctx.clientIp`.
   */
  async handle(request: Request, routing?: RequestRoutingInfo, server?: RequestIPSource): Promise<Response> {
    let pathname: string;
    let search: string;
    if (routing) {
      pathname = routing.pathname;
      search = routing.search;
    } else {
      let url: URL;
      try {
        url = parseUrl(request.url);
      } catch {
        return this.applyCorsResponse(APIError.badRequest('Malformed request URL'), request);
      }
      pathname = url.pathname;
      search = url.search;
    }
    for (const candidate of this.routeTable.candidates(pathname, request.method)) {
      if ('staticResponse' in candidate) {
        return this.applyCorsResponse(candidate.staticResponse, request);
      }
      // VEC-16: reuse the parse and the matched groups; the handler never re-parses.
      const response = await candidate.handler(request, { pathname, search, groups: candidate.groups }, server);
      if (response) {
        return response;
      }
    }

    // Miss path only (the hot path above is unchanged): a path that matched a route but not its
    // method is 405 with Allow, and OPTIONS to a known path is 204 + Allow.
    const allowedMethods = this.routeTable.collectAllowedMethods(pathname, request.method);
    if (allowedMethods) {
      const allow = allowedMethods.join(', ');
      if (request.method === 'OPTIONS') {
        return await finalizeUnmatched(
          this.middlewareManager,
          new Response(null, { status: 204, headers: { Allow: allow } }),
          request,
          this.corsState,
          server,
          this.developmentMode
        );
      }
      const methodNotAllowed = APIError.methodNotAllowed();
      methodNotAllowed.headers.set('Allow', allow);
      return await finalizeUnmatched(
        this.middlewareManager,
        methodNotAllowed,
        request,
        this.corsState,
        server,
        this.developmentMode
      );
    }

    // VEC-14: unmatched requests run global `finally` (logging/metrics) before CORS.
    // CORE-7: build a fresh 404 via APIError.notFound() so unmatched 404 bodies carry a
    // per-request ISO timestamp matching 405 and all other standard error responses.
    return await finalizeUnmatched(
      this.middlewareManager,
      APIError.notFound(),
      request,
      this.corsState,
      server,
      this.developmentMode
    );
  }

  private get corsState(): CorsRuntimeState {
    return this.cachedCorsState;
  }

  private applyCorsResponse(response: Response, request: Request): Response {
    try {
      return applyCors(response, request, this.corsState);
    } catch (error) {
      logger.error('CORS error:', error);
      return new Response('Internal Server Error', { status: 500 });
    }
  }
}
