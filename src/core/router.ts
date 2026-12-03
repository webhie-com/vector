import type { AuthManager } from '../auth/protected';
import {
  type CachedResponseEnvelope,
  envelopeToResponse,
  isCacheableResponse,
  responseToEnvelope,
  UncacheableResult,
} from '../cache/envelope';
import { type CacheManager, identifyCacheUser } from '../cache/manager';
import type { CheckpointGateway } from '../checkpoint/gateway';
import { isValidCheckpointVersion } from '../checkpoint/version';
import { STATIC_RESPONSES } from '../constants';
import { APIError, createResponse } from '../http';
import type { MiddlewareManager } from '../middleware/manager';
import {
  AuthKind,
  type BunMethodMap,
  type BunRouteTable,
  type CacheOptions,
  type DefaultVectorTypes,
  type InferRouteInputFromSchemaDefinition,
  type LegacyRouteEntry,
  type RouteBooleanDefaults,
  type RouteHandler,
  type RouteOptions,
  type RouteSchemaDefinition,
  type VectorContext,
  type VectorRequest,
  type VectorTypes,
} from '../types';
import { resolveDevelopmentMode } from '../utils/environment';
import { logger } from '../utils/logger';
import { buildRouteRegex } from '../utils/path';
import { parseBody, parseCookies, parseQuery } from '../utils/request-input';
import {
  createValidationErrorPayload,
  extractThrownIssues,
  isStandardRouteSchema,
  normalizeValidationIssues,
  runStandardValidation,
} from '../utils/schema-validation';
import { routeSpecificityScore, selectNativePaths } from './native-routes';
import { errorToResponse, resultToResponse } from './route-response';

const AUTH_KIND_VALUES = new Set<string>(Object.values(AuthKind));

function isAuthKindValue(value: unknown): value is AuthKind {
  return typeof value === 'string' && AUTH_KIND_VALUES.has(value);
}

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

interface RequestInputs {
  params: Record<string, string>;
  query: Record<string, string | string[]>;
  cookies: Record<string, string>;
}

interface InputValidationResult {
  response: Response | null;
  requiresBody: boolean;
}

export class VectorRouter<TTypes extends VectorTypes = DefaultVectorTypes> {
  private middlewareManager: MiddlewareManager<TTypes>;
  private authManager: AuthManager<TTypes>;
  private cacheManager: CacheManager<TTypes>;
  private routeBooleanDefaults: RouteBooleanDefaults = {};
  private developmentMode: boolean | undefined = undefined;
  private routeDefinitions: RegisteredRouteDefinition<TTypes>[] = [];
  private routeTable: BunRouteTable = Object.create(null) as BunRouteTable;
  private routeMatchers: RouteMatcher[] = [];
  private corsHeadersEntries: [string, string][] | null = null;
  private corsHandler: ((response: Response, request: Request) => Response) | null = null;
  private checkpointGateway: CheckpointGateway | null = null;
  private cacheIdentityResolver: ((authUser: any) => string | null | undefined) | null = null;
  private cacheIdentityWarningRoutes = new Set<string>();
  // Handlers built by wrapHandler always resolve to a Response, so Bun may call them directly.
  // Legacy route entries can resolve to nothing to fall through, which only the JS router supports.
  private nativeEligibleHandlers = new WeakSet<object>();
  private routesChangedListener: (() => void) | null = null;

  constructor(
    middlewareManager: MiddlewareManager<TTypes>,
    authManager: AuthManager<TTypes>,
    cacheManager: CacheManager<TTypes>
  ) {
    this.middlewareManager = middlewareManager;
    this.authManager = authManager;
    this.cacheManager = cacheManager;
  }

  setCorsHeaders(entries: [string, string][] | null): void {
    this.corsHeadersEntries = entries;
  }

  setCorsHandler(handler: ((response: Response, request: Request) => Response) | null): void {
    this.corsHandler = handler;
  }

  setCheckpointGateway(gateway: CheckpointGateway | null): void {
    this.checkpointGateway = gateway;
  }

  setRouteBooleanDefaults(defaults?: RouteBooleanDefaults): void {
    this.routeBooleanDefaults = { ...defaults };

    // Re-apply to routes registered before startServer(): wrapHandler closures hold this
    // same options object, so mutating it updates the live route resolution too.
    const keys: (keyof RouteBooleanDefaults)[] = ['auth', 'expose', 'rawRequest', 'validate', 'rawResponse'];
    for (const route of this.routeDefinitions) {
      for (const key of keys) {
        if (route.options[key] === undefined && this.routeBooleanDefaults[key] !== undefined) {
          (route.options as any)[key] = this.routeBooleanDefaults[key];
        }
      }
      if (route.options.auth === true && isAuthKindValue(this.routeBooleanDefaults.auth)) {
        route.options.auth = this.routeBooleanDefaults.auth;
      }
    }
  }

  setDevelopmentMode(mode?: boolean): void {
    this.developmentMode = mode;
  }

  setCacheIdentity(resolver?: ((authUser: any) => string | null | undefined) | null): void {
    this.cacheIdentityResolver = resolver ?? null;
  }

  private applyRouteBooleanDefaults(options: RouteOptions<TTypes>): RouteOptions<TTypes> {
    const resolved = { ...options };
    const defaults = this.routeBooleanDefaults;

    const keys: (keyof RouteBooleanDefaults)[] = ['auth', 'expose', 'rawRequest', 'validate', 'rawResponse'];

    for (const key of keys) {
      if (resolved[key] === undefined && defaults[key] !== undefined) {
        (resolved as any)[key] = defaults[key];
      }
    }

    // If a route explicitly sets auth:true and the global default auth is an AuthKind,
    // promote the route to that kind so OpenAPI docs and runtime defaults stay aligned.
    if (resolved.auth === true && isAuthKindValue(defaults.auth)) {
      resolved.auth = defaults.auth;
    }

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
    this.warnIfCacheIgnored(method, path, resolvedOptions.cache);
    const wrappedHandler = this.wrapHandler(resolvedOptions, handler);
    this.nativeEligibleHandlers.add(wrappedHandler);
    const methodMap = this.getOrCreateMethodMap(path);
    methodMap[method] = wrappedHandler;

    this.routeDefinitions.push({
      method,
      path,
      options: resolvedOptions,
    });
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

  /**
   * The routes to hand to Bun.serve's native router. Requests it does not match natively fall
   * through to `fetch`, which must call {@link handle}; see ./native-routes.ts for why the
   * selected subset always resolves to the route the JS router would pick.
   */
  getNativeRoutes(options: { corsEnabled: boolean }): BunRouteTable {
    const nativeRoutes = Object.create(null) as BunRouteTable;
    const selectedPaths = selectNativePaths(Object.keys(this.routeTable));

    for (const path of selectedPaths) {
      const entry = this.routeTable[path];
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
   * @deprecated Legacy tuple registration. Prefer `route(options, handler)`, which applies
   * middleware, auth, validation, and `finally`. Kept for backward compatibility;
   * `discoverRoutes` logs a one-time deprecation warning when a route file exports a tuple.
   */
  addRoute(entry: LegacyRouteEntry): void {
    const [method, , handlers, path] = entry;
    if (!path) return;
    const methodMap = this.getOrCreateMethodMap(path);
    methodMap[method.toUpperCase()] = handlers[0];

    const normalizedMethod = method.toUpperCase();
    this.routeDefinitions.push({
      method: normalizedMethod,
      path,
      options: {
        method: normalizedMethod,
        path,
        expose: true,
      } as RouteOptions<TTypes>,
    });
    this.notifyRoutesChanged();
  }

  /**
   * @deprecated Legacy tuple registration. Prefer `route(options, handler)`.
   */
  bulkAddRoutes(entries: LegacyRouteEntry[]): void {
    for (const entry of entries) {
      this.addRoute(entry);
    }
  }

  addStaticRoute(path: string, response: Response): void {
    const existing = this.routeTable[path];
    if (existing && !(existing instanceof Response)) {
      throw new Error(`Cannot register static route for path "${path}" because method routes already exist.`);
    }
    this.routeTable[path] = response;
    this.removeRouteMatcher(path);
    this.notifyRoutesChanged();
  }

  getRouteTable(): BunRouteTable {
    return this.routeTable;
  }

  /**
   * @deprecated Legacy compatibility: returns route entries in a flat list for tests.
   * Prefer `getRouteDefinitions()`.
   */
  getRoutes(): LegacyRouteEntry[] {
    const routes: LegacyRouteEntry[] = [];
    for (const matcher of this.routeMatchers) {
      const value = this.routeTable[matcher.path];
      if (!value || value instanceof Response) continue;

      for (const [method, handler] of Object.entries(value as BunMethodMap)) {
        routes.push([method, matcher.regex, [handler], matcher.path]);
      }
    }
    return routes;
  }

  getRouteDefinitions(): RegisteredRouteDefinition<TTypes>[] {
    return [...this.routeDefinitions];
  }

  clearRoutes(): void {
    this.routeTable = Object.create(null) as BunRouteTable;
    this.routeMatchers = [];
    this.routeDefinitions = [];
    this.notifyRoutesChanged();
  }

  // Legacy shim — no-op (Bun handles route priority natively)
  sortRoutes(): void {}

  // Compatibility handle() for unit tests — mirrors Bun's native routing without a server
  async handle(request: Request): Promise<Response> {
    let url: URL;
    try {
      url = new URL(request.url);
    } catch {
      return this.applyCorsResponse(APIError.badRequest('Malformed request URL'), request);
    }
    const pathname = url.pathname;
    // CORE-23: a falsy exact-path response must not re-enter the matcher loop for the same path.
    let triedExactPath = false;
    // Fast path: exact route lookup avoids scanning regex matchers for common static/method routes.
    const exactPathRoute = this.routeTable[pathname];

    if (exactPathRoute) {
      if (exactPathRoute instanceof Response) {
        // Route table stores a shared Response instance for static routes; clone per request.
        return this.applyCorsResponse(exactPathRoute.clone() as unknown as Response, request);
      }

      const exactPathMethodMap = exactPathRoute as BunMethodMap;
      const handler =
        exactPathMethodMap[request.method] ?? (request.method === 'HEAD' ? exactPathMethodMap['GET'] : undefined);

      if (handler) {
        triedExactPath = true;
        const response = await handler(request);
        if (response) {
          return response;
        }
      }
    }

    for (const matcher of this.routeMatchers) {
      const path = matcher.path;
      if (triedExactPath && path === pathname) {
        continue;
      }
      const routeEntry = this.routeTable[path];
      if (!routeEntry) continue;
      if (routeEntry instanceof Response) {
        if (pathname === path) {
          // Same reason as exact-path static route handling above.
          return this.applyCorsResponse(routeEntry.clone() as unknown as Response, request);
        }
        continue;
      }
      const methodMap = routeEntry as BunMethodMap;
      const handler = methodMap[request.method] ?? (request.method === 'HEAD' ? methodMap['GET'] : undefined);
      if (!handler) {
        continue;
      }

      const match = pathname.match(matcher.regex);
      if (!match) {
        continue;
      }

      const response = await handler(request);
      if (response) return response;
    }

    // Miss path only (the hot path above is unchanged): a path that matched a route but not its
    // method is 405 with Allow, and OPTIONS to a known path is 204 + Allow.
    const allowedMethods = this.collectAllowedMethods(pathname, request.method);
    if (allowedMethods) {
      const allow = allowedMethods.join(', ');
      if (request.method === 'OPTIONS') {
        return await this.finalizeUnmatched(new Response(null, { status: 204, headers: { Allow: allow } }), request);
      }
      const methodNotAllowed = APIError.methodNotAllowed();
      methodNotAllowed.headers.set('Allow', allow);
      return await this.finalizeUnmatched(methodNotAllowed, request);
    }

    // STATIC_RESPONSES are shared singletons; clone before per-request header mutation.
    // VEC-14: unmatched requests run global `finally` (logging/metrics) before CORS.
    return await this.finalizeUnmatched(STATIC_RESPONSES.NOT_FOUND.clone() as unknown as Response, request);
  }

  /**
   * Methods registered for routes whose regex matches `pathname`, plus the implicit `HEAD`
   * (when `GET` exists) and `OPTIONS`; `null` when no route matches the path at all (404) or
   * when `requestMethod` itself was registered and merely returned a falsy value (legacy
   * fall-through stays 404).
   */
  private collectAllowedMethods(pathname: string, requestMethod: string): string[] | null {
    const methods = new Set<string>();
    for (const matcher of this.routeMatchers) {
      const routeEntry = this.routeTable[matcher.path];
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
   * Runs the global `finally` middleware for a response with no matched route (404; VEC-15 will
   * reuse for 405), then applies CORS. Context is minimal (`createContext(request, {})`): no
   * params/query/cookies parsing, no `authUser`, no route `metadata`.
   */
  private async finalizeUnmatched(response: Response, request: Request): Promise<Response> {
    const context = this.createContext(request as unknown as VectorRequest<TTypes>, {});
    const finalized = await this.middlewareManager.executeFinally(response, context);
    return this.applyCorsResponse(finalized, request);
  }

  private cloneMetadata<T>(value: T): T {
    if (Array.isArray(value)) {
      return [...value] as unknown as T;
    }

    if (value && typeof value === 'object') {
      return { ...(value as Record<string, unknown>) } as unknown as T;
    }

    return value;
  }

  private createContext(
    request: VectorRequest<TTypes>,
    options?: {
      metadata?: any;
      params?: Record<string, string>;
      query?: Record<string, string | string[]>;
      cookies?: Record<string, string>;
    }
  ): VectorContext<TTypes> {
    const context = {
      request,
    } as VectorContext<TTypes>;

    this.setContextField(
      context,
      'metadata',
      options?.metadata !== undefined ? this.cloneMetadata(options.metadata) : ({} as any)
    );
    this.setContextField(context, 'params', options?.params ?? {});
    this.setContextField(context, 'query', options?.query ?? {});
    this.setContextField(context, 'cookies', options?.cookies ?? {});

    return context;
  }

  private setContextField(context: VectorContext<TTypes>, key: string, value: unknown): void {
    (context as Record<string, unknown>)[key] = value;
  }

  private hasOwnContextField(context: VectorContext<TTypes>, key: string): boolean {
    return Object.prototype.hasOwnProperty.call(context, key);
  }

  private buildCheckpointContextPayload(context: VectorContext<TTypes>): Record<string, unknown> {
    const payload: Record<string, unknown> = {};
    const allowedKeys = ['metadata', 'content', 'validatedInput', 'authUser'] as const;
    for (const key of allowedKeys) {
      if (!this.hasOwnContextField(context, key)) {
        continue;
      }

      const value = (context as Record<string, unknown>)[key];
      if (typeof value === 'function' || typeof value === 'symbol' || value === undefined) {
        continue;
      }
      payload[key] = value;
    }
    return payload;
  }

  private resolveFallbackParams(pathname: string, routeMatcher: RegExp | null): Record<string, string> | undefined {
    if (!routeMatcher) {
      return undefined;
    }

    const matched = pathname.match(routeMatcher);
    if (!matched?.groups) {
      return undefined;
    }

    // Decode like Bun's native router does, so a param has the same value however it was routed.
    const params: Record<string, string> = {};
    for (const [key, value] of Object.entries(matched.groups)) {
      if (value === undefined) {
        continue;
      }
      try {
        params[key] = decodeURIComponent(value);
      } catch {
        params[key] = value;
      }
    }
    return params;
  }

  private hasNativeParams(request: Request): boolean {
    const params = this.readRequestObjectField(request, 'params');
    if (!params) {
      return false;
    }
    for (const _ in params) {
      return true;
    }
    return false;
  }

  private getRequestedCheckpointVersion(request: Request): string | null {
    if (!this.checkpointGateway) {
      return null;
    }

    const gateway = this.checkpointGateway as unknown as {
      getRequestedVersion?: (request: Request) => string | null;
    } | null;
    if (gateway?.getRequestedVersion) {
      const value = gateway.getRequestedVersion(request);
      return value && isValidCheckpointVersion(value) ? value : null;
    }

    const primary = request.headers.get('x-vector-checkpoint-version');
    if (primary && isValidCheckpointVersion(primary.trim())) {
      return primary.trim();
    }

    const fallback = request.headers.get('x-vector-checkpoint');
    if (fallback && isValidCheckpointVersion(fallback.trim())) {
      return fallback.trim();
    }

    return null;
  }

  private getCheckpointCacheKeyOverrideValue(request: Request): string | null {
    if (!this.checkpointGateway) {
      return null;
    }

    const gateway = this.checkpointGateway as unknown as {
      getCacheKeyOverrideValue?: (request: Request) => string | null;
    } | null;
    if (gateway?.getCacheKeyOverrideValue) {
      const value = gateway.getCacheKeyOverrideValue(request);
      if (!value) {
        return null;
      }
      const separator = value.indexOf(':');
      const headerValue = separator >= 0 ? value.slice(separator + 1) : value;
      return isValidCheckpointVersion(headerValue) ? value : null;
    }

    const primary = request.headers.get('x-vector-checkpoint-version');
    if (primary && isValidCheckpointVersion(primary.trim())) {
      return `x-vector-checkpoint-version:${primary.trim()}`;
    }

    const fallback = request.headers.get('x-vector-checkpoint');
    if (fallback && isValidCheckpointVersion(fallback.trim())) {
      return `x-vector-checkpoint:${fallback.trim()}`;
    }

    return null;
  }

  private applyCheckpointCacheNamespace(cacheKey: string, request: Request): string {
    const checkpointVersion = this.getRequestedCheckpointVersion(request);
    if (!checkpointVersion) {
      return cacheKey;
    }

    return `${cacheKey}:checkpoint=${checkpointVersion}`;
  }

  private getCheckpointRouteKeyOverrideVersion(request: Request): string | null {
    const override = this.getCheckpointCacheKeyOverrideValue(request);
    if (!override) {
      return null;
    }

    // Resolver format is "<header>:<version>"; append the version part, never replace the key.
    const separator = override.indexOf(':');
    return separator === -1 ? override : override.slice(separator + 1);
  }

  private async parseRequestBodyForContext(
    context: VectorContext<TTypes>,
    request: Request,
    checkpointRequested: boolean,
    options: { bodyLimit?: number; responseContentType?: string } = {}
  ): Promise<void> {
    // For checkpoint requests we may forward the original stream later, so parse from a clone.
    const bodyReadRequest = (checkpointRequested ? request.clone() : request) as Request;
    const parsedContent = await parseBody(bodyReadRequest, {
      mode: 'content',
      bodyLimit: options.bodyLimit,
      responseContentType: options.responseContentType,
    });

    this.setContextField(context, 'content', parsedContent);
  }

  private isLikelyStreamingBodyRequest(request: Request): boolean {
    if (request.method === 'GET' || request.method === 'HEAD') {
      return false;
    }

    if (!request.body) {
      return false;
    }

    if ((request as { duplex?: unknown }).duplex === 'half') {
      return true;
    }

    const transferEncoding = request.headers.get('transfer-encoding');
    if (transferEncoding) {
      const hasChunked = transferEncoding.split(',').some((value) => value.trim().toLowerCase() === 'chunked');
      if (hasChunked) {
        return true;
      }
    }

    return false;
  }

  private wrapHandler(options: RouteOptions<TTypes>, handler: RouteHandler<TTypes>) {
    const routePath = options.path;
    const routeMatcher = routePath.includes(':') ? buildRouteRegex(routePath) : null;

    return async (request: Request) => {
      const vectorRequest = request as unknown as VectorRequest<TTypes>;
      // Bun's native router sets request.params; only requests routed in JS need the regex.
      let fallbackParams: Record<string, string> | undefined;
      if (routeMatcher && !this.hasNativeParams(request)) {
        let pathname = '';
        try {
          pathname = new URL(request.url).pathname;
        } catch {
          // Ignore malformed URLs here; router.handle() already guards route matching.
        }
        fallbackParams = this.resolveFallbackParams(pathname, routeMatcher);
      }
      // Parsed once per request and shared by the context and input validation.
      const requestInputs: RequestInputs = {
        params: this.getRequestParams(request, fallbackParams),
        query: this.getRequestQuery(request),
        cookies: this.getRequestCookies(request),
      };
      const context = this.createContext(vectorRequest, {
        metadata: options.metadata,
        params: requestInputs.params,
        query: requestInputs.query,
        cookies: requestInputs.cookies,
      });
      const finalizeResponse = async (response: Response): Promise<Response> => {
        const finalized = await this.middlewareManager.executeFinally(response, context);
        return this.applyCorsResponse(finalized, context.request as unknown as Request);
      };

      try {
        if (options.expose === false) {
          // VEC-14: short-circuit responses run `finally` too; `context.authUser` stays unset.
          return await finalizeResponse(APIError.forbidden('Forbidden'));
        }

        const beforeResponse = await this.middlewareManager.executeBefore(context);
        if (beforeResponse instanceof Response) {
          // VEC-14: before short-circuits run `finally` too; `context.authUser` stays unset.
          return await finalizeResponse(beforeResponse);
        }

        if (options.auth) {
          try {
            await this.authManager.authenticate(context);
          } catch (error) {
            // VEC-14: auth failures run `finally` too; `context.authUser` stays unset.
            return await finalizeResponse(
              APIError.unauthorized(
                this.isDevelopmentMode()
                  ? error instanceof Error
                    ? error.message
                    : 'Authentication failed'
                  : 'Unauthorized',
                options.responseContentType
              )
            );
          }
        }

        const req = context.request;
        const requestForRoute = req as unknown as Request;
        const checkpointRequested = this.getRequestedCheckpointVersion(requestForRoute) !== null;
        // Library-wide behavior: applies to any streaming request with input schema validation enabled,
        // regardless of whether checkpoint routing is in play.
        const shouldDeferStreamingValidation =
          this.isLikelyStreamingBodyRequest(requestForRoute) &&
          options.schema?.input !== undefined &&
          options.validate !== false;

        // Body parsing and input validation run before the cache lookup so validation failures are
        // never cached and `ctx.content` is available while building function-based cache keys.
        const bodyParseOptions = {
          bodyLimit: options.bodyLimit,
          responseContentType: options.responseContentType,
        };
        if (!options.rawRequest && req.method !== 'GET' && req.method !== 'HEAD' && !shouldDeferStreamingValidation) {
          await this.parseRequestBodyForContext(context, requestForRoute, checkpointRequested, bodyParseOptions);
        }

        if (shouldDeferStreamingValidation) {
          const validationWithoutBody = await this.validateInputSchema(context, options, requestInputs, {
            includeBody: false,
            allowBodyDeferral: true,
          });
          if (validationWithoutBody.response) {
            return await finalizeResponse(validationWithoutBody.response);
          }

          if (validationWithoutBody.requiresBody) {
            if (!options.rawRequest && req.method !== 'GET' && req.method !== 'HEAD') {
              await this.parseRequestBodyForContext(context, requestForRoute, checkpointRequested, bodyParseOptions);
            }

            const fullValidation = await this.validateInputSchema(context, options, requestInputs);
            if (fullValidation.response) {
              return await finalizeResponse(fullValidation.response);
            }
          }
        } else {
          const inputValidation = await this.validateInputSchema(context, options, requestInputs);
          if (inputValidation.response) {
            return await finalizeResponse(inputValidation.response);
          }
        }

        // Only the checkpoint gateway call and the handler stay behind the cache boundary.
        const executeRoute = async (): Promise<unknown> => {
          if (this.checkpointGateway) {
            const checkpointResponse = await this.checkpointGateway.handle(
              requestForRoute,
              this.buildCheckpointContextPayload(context)
            );
            if (checkpointResponse) {
              return checkpointResponse;
            }
          }

          return await handler(context as any);
        };

        const toResponse = (value: unknown): Response => resultToResponse(value, options);

        let response: Response;
        const cacheOptions = options.cache;
        const cacheTtl = typeof cacheOptions === 'number' ? cacheOptions : cacheOptions?.ttl;

        if (cacheOptions && cacheTtl) {
          const cacheKey = this.buildRouteCacheKey(options, context, requestForRoute);
          if (cacheKey === null) {
            response = toResponse(await executeRoute());
          } else {
            // The factory stores a serializable envelope (never a Response or raw value);
            // hits rebuild a NEW Response, and non-cacheable results signal via UncacheableResult.
            let envelope: CachedResponseEnvelope;
            try {
              envelope = await this.cacheManager.get<CachedResponseEnvelope>(
                cacheKey,
                async () => {
                  const routeResponse = toResponse(await executeRoute());
                  if (!isCacheableResponse(routeResponse)) {
                    throw new UncacheableResult(await responseToEnvelope(routeResponse));
                  }
                  return await responseToEnvelope(routeResponse);
                },
                cacheTtl
              );
            } catch (error) {
              if (!(error instanceof UncacheableResult)) {
                throw error;
              }
              envelope = error.envelope;
            }
            response = envelopeToResponse(envelope);
          }
        } else {
          response = toResponse(await executeRoute());
        }

        return await finalizeResponse(response);
      } catch (error) {
        if (error instanceof Response) {
          return await finalizeResponse(error);
        }

        logger.error('Route handler error:', error);
        return await finalizeResponse(
          errorToResponse(error, {
            development: this.developmentMode,
            responseContentType: options.responseContentType,
          })
        );
      }
    };
  }

  /**
   * Builds the cache key for a route as `JSON.stringify([...parts])` so parts are encoded
   * unambiguously (never by joining raw values with ':'). Returns `null` when the route must
   * bypass the cache: a non-GET/HEAD method without a function `cache.key`, or an `auth` route
   * without a derivable identity (which also logs a one-time warning per route).
   */
  private buildRouteCacheKey(
    options: RouteOptions<TTypes>,
    context: VectorContext<TTypes>,
    request: Request
  ): string | null {
    const cache = options.cache;
    const cacheObject = typeof cache === 'object' && cache !== null ? cache : undefined;
    const key = cacheObject?.key;
    const method = request.method;
    const routePath = options.path;

    if (method !== 'GET' && method !== 'HEAD' && typeof key !== 'function') {
      return null;
    }

    // Function keys are user-computed (e.g. from ctx.content); prefix method + routePath
    // so they cannot collide across routes.
    if (typeof key === 'function') {
      const parts: unknown[] = [method, routePath, key(context)];
      return this.applyCheckpointCacheNamespace(JSON.stringify(parts), request);
    }

    const shared = cacheObject?.shared === true;
    const identity = shared ? null : this.resolveRouteCacheIdentity(options, context);
    if (!shared && identity === null) {
      this.warnMissingCacheIdentityOnce(method, routePath);
      return null;
    }

    const stringKey = typeof key === 'string' && key.length > 0 ? key : null;
    if (stringKey !== null) {
      // A string key is a namespace: routePath and sorted resolved params keep routes and
      // parameterized paths from colliding; only identity is omitted when shared is true.
      const parts: unknown[] = [method, routePath, stringKey, this.getSortedRouteCacheParams(context)];
      if (!shared) {
        parts.push(identity);
      }

      const overrideVersion = this.getCheckpointRouteKeyOverrideVersion(request);
      if (overrideVersion !== null) {
        parts.push(`checkpoint=${overrideVersion}`);
      }
      return JSON.stringify(parts);
    }

    let pathname = '';
    let search = '';
    try {
      const url = new URL(request.url);
      pathname = url.pathname;
      search = this.normalizeSearch(url.search);
    } catch {
      // Ignore malformed URLs; route matching already guards them.
    }

    const parts: unknown[] = [method, routePath, pathname, search];
    if (!shared) {
      parts.push(identity);
    }
    return this.applyCheckpointCacheNamespace(JSON.stringify(parts), request);
  }

  private resolveRouteCacheIdentity(options: RouteOptions<TTypes>, context: VectorContext<TTypes>): string | null {
    const authUser = context.authUser;
    if (this.cacheIdentityResolver) {
      const customIdentity = this.cacheIdentityResolver(authUser);
      if (customIdentity !== null && customIdentity !== undefined) {
        return String(customIdentity);
      }
    } else {
      const derivedIdentity = identifyCacheUser(authUser);
      if (derivedIdentity !== null) {
        return derivedIdentity;
      }
    }

    if (options.auth) {
      return null;
    }
    return 'anonymous';
  }

  private getSortedRouteCacheParams(context: VectorContext<TTypes>): [string, string][] {
    const params = context.params as Record<string, string> | undefined;
    if (!params) {
      return [];
    }
    return Object.entries(params).sort(([a], [b]) => a.localeCompare(b));
  }

  private normalizeSearch(search: string): string {
    if (!search) {
      return '';
    }
    const params = new URLSearchParams(search);
    params.sort();
    return params.toString();
  }

  private warnIfCacheIgnored(method: string, path: string, cache: CacheOptions<TTypes> | number | undefined): void {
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

  private warnMissingCacheIdentityOnce(method: string, routePath: string): void {
    const routeKey = `${method} ${routePath}`;
    if (this.cacheIdentityWarningRoutes.has(routeKey)) {
      return;
    }
    this.cacheIdentityWarningRoutes.add(routeKey);
    console.warn(
      `[vector] cache bypassed for ${routeKey}: auth route provided no identity (id, sub, or userId); ` +
        'return one from the auth handler, configure cacheIdentity, or set cache.shared: true'
    );
  }

  private isDevelopmentMode(): boolean {
    return resolveDevelopmentMode(this.developmentMode);
  }

  private async buildInputValidationPayload(
    context: VectorContext<TTypes>,
    options: RouteOptions<TTypes>,
    requestInputs: RequestInputs,
    validationOptions?: { includeBody?: boolean }
  ): Promise<Record<string, unknown>> {
    const request = context.request;
    const includeBody = validationOptions?.includeBody !== false;
    let body = includeBody && this.hasOwnContextField(context, 'content') ? context.content : undefined;

    if (includeBody && options.rawRequest && request.method !== 'GET' && request.method !== 'HEAD') {
      try {
        // Read raw body from a clone so handlers/checkpoint forwarding can still consume the original stream.
        body = await parseBody((request as unknown as Request).clone() as unknown as Request, {
          mode: 'raw',
          bodyLimit: options.bodyLimit,
        });
      } catch (error) {
        if (error instanceof Response) {
          throw error;
        }
        body = null;
      }
    }

    return {
      params: requestInputs.params,
      query: requestInputs.query,
      headers: Object.fromEntries(request.headers.entries()),
      cookies: requestInputs.cookies,
      body,
    };
  }

  private getRequestParams(request: Request, fallbackParams?: Record<string, string>): Record<string, string> {
    const nativeParams = this.readRequestObjectField(request, 'params');
    if (nativeParams && Object.keys(nativeParams).length > 0) {
      return nativeParams as Record<string, string>;
    }
    return fallbackParams ?? {};
  }

  private getRequestQuery(request: Request): Record<string, string | string[]> {
    const nativeQuery = this.readRequestObjectField(request, 'query');
    if (nativeQuery) {
      return nativeQuery as Record<string, string | string[]>;
    }

    // request.url never carries a fragment, so everything after the first '?' is the query.
    const url = request.url;
    const queryStart = url.indexOf('?');
    if (queryStart === -1 || queryStart === url.length - 1) {
      return {};
    }
    return parseQuery(url.slice(queryStart + 1));
  }

  private getRequestCookies(request: Request): Record<string, string> {
    const nativeCookies = this.readRequestObjectField(request, 'cookies');
    // Bun's native router sets request.cookies to a CookieMap (values behind .get()), which decodes
    // values and keeps the first duplicate. Parse the header instead so cookies look the same
    // however the request was routed.
    if (nativeCookies && typeof (nativeCookies as { get?: unknown }).get !== 'function') {
      return nativeCookies as Record<string, string>;
    }

    return parseCookies(request.headers.get('cookie'));
  }

  private readRequestObjectField(request: Request, key: string): Record<string, unknown> | undefined {
    const value = (request as any)[key];
    if (!value || typeof value !== 'object' || Array.isArray(value)) {
      return undefined;
    }
    return value as Record<string, unknown>;
  }

  private applyValidatedInput(context: VectorContext<TTypes>, validatedValue: unknown): void {
    this.setContextField(context, 'validatedInput', validatedValue as any);
  }

  /**
   * Extracts an issue's root path segment (its `key` for object segments) as a string, or
   * `null` when the issue carries no explicit path. Used to decide whether a body-less
   * early validation failed ONLY on non-body fields (definitive 422) or might involve the
   * body (parse the body and validate again).
   */
  private getIssueRootPath(issue: unknown): string | null {
    if (!issue || typeof issue !== 'object' || !('path' in (issue as Record<string, unknown>))) {
      return null;
    }

    const path = (issue as { path?: unknown }).path;
    if (!Array.isArray(path) || path.length === 0) {
      return null;
    }

    const segment = path[0];
    if (segment && typeof segment === 'object' && 'key' in (segment as Record<string, unknown>)) {
      const key = (segment as { key?: unknown }).key;
      return typeof key === 'string' || typeof key === 'number' ? String(key) : null;
    }
    return typeof segment === 'string' || typeof segment === 'number' ? String(segment) : null;
  }

  private shouldDeferBodyValidation(
    issues: readonly unknown[],
    context: VectorContext<TTypes>,
    validationOptions?: { includeBody?: boolean; allowBodyDeferral?: boolean }
  ): boolean {
    if (!(validationOptions?.allowBodyDeferral === true && validationOptions?.includeBody === false)) {
      return false;
    }

    const request = context.request as unknown as Request;
    const mayHaveRequestBody = request.method !== 'GET' && request.method !== 'HEAD' && request.body !== null;
    if (!mayHaveRequestBody) {
      return false;
    }

    // Success without body is not final: an optional `body` schema must not skip body reading.
    // A failure is an early reject only when EVERY issue names an explicit non-body root path.
    if (issues.length === 0) {
      return true;
    }

    return issues.some((issue) => {
      const rootPath = this.getIssueRootPath(issue);
      return rootPath === null || rootPath === 'body';
    });
  }

  private async validateInputSchema(
    context: VectorContext<TTypes>,
    options: RouteOptions<TTypes>,
    requestInputs: RequestInputs,
    validationOptions?: { includeBody?: boolean; allowBodyDeferral?: boolean }
  ): Promise<InputValidationResult> {
    const inputSchema = options.schema?.input;

    if (!inputSchema) {
      return { response: null, requiresBody: false };
    }

    if (options.validate === false) {
      return { response: null, requiresBody: false };
    }

    if (!isStandardRouteSchema(inputSchema)) {
      return {
        response: APIError.internalServerError('Invalid route schema configuration', options.responseContentType),
        requiresBody: false,
      };
    }

    const includeRawIssues = this.isDevelopmentMode();
    const payload = await this.buildInputValidationPayload(context, options, requestInputs, {
      includeBody: validationOptions?.includeBody,
    });

    try {
      const validation = await runStandardValidation(inputSchema, payload);
      if (validation.success === false) {
        if (this.shouldDeferBodyValidation(validation.issues, context, validationOptions)) {
          return { response: null, requiresBody: true };
        }

        const issues = normalizeValidationIssues(validation.issues, includeRawIssues);
        return {
          response: createResponse(422, createValidationErrorPayload('input', issues), options.responseContentType),
          requiresBody: false,
        };
      }

      this.applyValidatedInput(context, validation.value);
      // Success without body is not final for streaming requests: an optional `body`
      // schema must not skip body reading and full validation.
      return { response: null, requiresBody: this.shouldDeferBodyValidation([], context, validationOptions) };
    } catch (error) {
      const thrownIssues = extractThrownIssues(error);
      if (thrownIssues) {
        if (this.shouldDeferBodyValidation(thrownIssues, context, validationOptions)) {
          return { response: null, requiresBody: true };
        }

        const issues = normalizeValidationIssues(thrownIssues, includeRawIssues);
        return {
          response: createResponse(422, createValidationErrorPayload('input', issues), options.responseContentType),
          requiresBody: false,
        };
      }

      console.error('Route validation error:', error);
      return {
        response: APIError.internalServerError(
          this.isDevelopmentMode()
            ? error instanceof Error
              ? error.message
              : 'Validation failed'
            : 'Internal Server Error',
          options.responseContentType
        ),
        requiresBody: false,
      };
    }
  }

  private getOrCreateMethodMap(path: string): BunMethodMap {
    const existing = this.routeTable[path];
    if (existing instanceof Response) {
      throw new Error(`Cannot register method route for path "${path}" because a static route already exists.`);
    }
    if (existing) {
      return existing as BunMethodMap;
    }

    const methodMap = Object.create(null) as BunMethodMap;
    this.routeTable[path] = methodMap;
    this.addRouteMatcher(path);
    return methodMap;
  }

  private addRouteMatcher(path: string): void {
    if (this.routeMatchers.some((matcher) => matcher.path === path)) {
      return;
    }

    this.routeMatchers.push({
      path,
      regex: buildRouteRegex(path),
      specificity: routeSpecificityScore(path),
    });

    this.routeMatchers.sort((a, b) => {
      if (a.specificity !== b.specificity) {
        return b.specificity - a.specificity;
      }
      // Deterministic code-point order (localeCompare depends on the ICU locale).
      return a.path < b.path ? -1 : a.path > b.path ? 1 : 0;
    });
  }

  private removeRouteMatcher(path: string): void {
    this.routeMatchers = this.routeMatchers.filter((matcher) => matcher.path !== path);
  }

  private applyCorsResponse(response: Response, request: Request): Response {
    const entries = this.corsHeadersEntries;
    if (entries) {
      for (const [k, v] of entries) {
        response.headers.set(k, v);
      }
      return response;
    }

    const dynamicCors = this.corsHandler;
    if (dynamicCors) {
      return dynamicCors(response, request);
    }

    return response;
  }
}
