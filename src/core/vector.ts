import type { Server } from 'bun';
import { AuthManager } from '../auth/protected';
import { CacheManager } from '../cache/manager';
import type { CheckpointConfig } from '../checkpoint/types';
import { RouteGenerator } from '../dev/route-generator';
import { type RouteScanError, RouteScanner } from '../dev/route-scanner';
import type { RouteDefinition } from '../http';
import { MiddlewareManager } from '../middleware/manager';
import type {
  CacheHandler,
  DefaultVectorTypes,
  InferRouteInputFromSchemaDefinition,
  LegacyRouteEntry,
  ProtectedHandler,
  RouteHandler,
  RouteOptions,
  RouteSchemaDefinition,
  VectorConfig,
  VectorTypes,
} from '../types';
import { resolveDevelopmentMode } from '../utils/environment';
import { logger } from '../utils/logger';
import { toFileUrl } from '../utils/path';
import { VectorRouter } from './router';
import { VectorServer } from './server';

/**
 * An imported route module export shaped like `route()`'s return value: the unified
 * `RouteDefinition` from `src/http.ts` (`entry`/`handler`) with router-side `RouteOptions`.
 */
interface LoadedRouteDefinition<TTypes extends VectorTypes = DefaultVectorTypes>
  extends Omit<RouteDefinition<TTypes>, 'options'> {
  options: RouteOptions<TTypes>;
}

// One-time-per-process deprecation notice for legacy tuple route exports (VEC-14).
let legacyRouteDeprecationWarned = false;

// Internal-only class - not exposed to users
export class Vector<TTypes extends VectorTypes = DefaultVectorTypes> {
  private static instance: Vector<any> | null;
  private router: VectorRouter<TTypes>;
  private server: VectorServer<TTypes> | null = null;
  private middlewareManager: MiddlewareManager<TTypes>;
  private authManager: AuthManager<TTypes>;
  private cacheManager: CacheManager<TTypes>;
  private config: VectorConfig<TTypes> = {};
  private routeScanner: RouteScanner | null = null;
  private routeGenerator: RouteGenerator | null = null;
  private _protectedHandler: ProtectedHandler<TTypes> | null = null;
  private _cacheHandler: CacheHandler | null = null;
  private shutdownPromise: Promise<void> | null = null;
  private checkpointProcessManager: { stopAll: () => Promise<void> } | null = null;

  private constructor() {
    this.middlewareManager = new MiddlewareManager<TTypes>();
    this.authManager = new AuthManager<TTypes>();
    this.cacheManager = new CacheManager<TTypes>();
    this.router = new VectorRouter<TTypes>(this.middlewareManager, this.authManager, this.cacheManager);
  }

  // Internal use only - not exposed to users
  static getInstance<T extends VectorTypes = DefaultVectorTypes>(): Vector<T> {
    if (!Vector.instance) {
      Vector.instance = new Vector<T>();
    }
    return Vector.instance as Vector<T>;
  }

  // Internal method to set protected handler
  setProtectedHandler(handler: ProtectedHandler<TTypes> | null) {
    this._protectedHandler = handler;
    if (handler) {
      this.authManager.setProtectedHandler(handler);
      return;
    }
    this.authManager.clearProtectedHandler();
  }

  getProtectedHandler(): ProtectedHandler<TTypes> | null {
    return this._protectedHandler;
  }

  // Internal method to set cache handler
  setCacheHandler(handler: CacheHandler | null) {
    this._cacheHandler = handler;
    if (handler) {
      this.cacheManager.setCacheHandler(handler);
      return;
    }
    this.cacheManager.clearCacheHandler();
  }

  getCacheHandler(): CacheHandler | null {
    return this._cacheHandler;
  }

  // Internal method to add route
  addRoute<TSchemaDef extends RouteSchemaDefinition | undefined>(
    options: Omit<RouteOptions<TTypes>, 'schema'> & { schema?: TSchemaDef },
    handler: RouteHandler<TTypes, InferRouteInputFromSchemaDefinition<TSchemaDef>>
  ): void;
  addRoute(options: RouteOptions<TTypes>, handler: RouteHandler<TTypes>): void {
    this.router.route(options, handler);
  }

  // Internal method to start server - only called by CLI
  async startServer(config?: VectorConfig<TTypes>): Promise<Server<any>> {
    if (this.checkpointProcessManager) {
      await this.checkpointProcessManager.stopAll();
      this.checkpointProcessManager = null;
    }

    this.config = { ...this.config, ...config };
    const routeDefaults = { ...this.config.defaults?.route };
    this.router.setRouteBooleanDefaults(routeDefaults);
    this.router.setDevelopmentMode(this.config.development);
    this.router.setCacheIdentity(this.config.cacheIdentity);
    this.cacheManager.configure(this.config.memoryCache);

    // Clear previous middleware to avoid accumulation across multiple starts
    this.middlewareManager.clear();

    // Only clear routes if we're doing auto-discovery
    if (this.config.autoDiscover !== false) {
      this.router.clearRoutes();
    }

    // Use the merged config so a second startServer() without a config argument
    // keeps the before/finally middleware registered by an earlier call.
    if (this.config.before) {
      this.middlewareManager.addBefore(...this.config.before);
    }

    if (this.config.finally) {
      this.middlewareManager.addFinally(...this.config.finally);
    }

    if (typeof this.config.startup === 'function') {
      await this.config.startup();
    }

    if (this.config.autoDiscover !== false) {
      await this.discoverRoutes();
    }

    // Fail fast on misconfiguration instead of returning a per-request 401 for every auth route.
    // Routes registered on the router after startup keep the per-request 401 fallback.
    if (!this.authManager.hasProtectedHandler()) {
      for (const route of this.router.getRouteDefinitions()) {
        if (route.options.auth) {
          throw new Error(
            `Route ${route.method} ${route.path} has auth enabled but no auth handler is configured (vector.config.ts → auth)`
          );
        }
      }
    }

    this.server = new VectorServer<TTypes>(this.router, this.config);
    const bunServer = await this.server.start();
    if (this.config.checkpoint && this.config.checkpoint.enabled !== false) {
      await this.enableCheckpointGateway(this.config.checkpoint);
    }

    return bunServer;
  }

  private async discoverRoutes() {
    const routesDir = this.config.routesDir || './routes';
    const excludePatterns = this.config.routeExcludePatterns;

    // Always create a new RouteScanner with the current config's routesDir
    // to ensure we're using the correct path from the user's config
    this.routeScanner = new RouteScanner(routesDir, excludePatterns);

    if (!this.routeGenerator) {
      this.routeGenerator = new RouteGenerator();
    }

    const loadErrors: RouteScanError[] = [];

    try {
      const routes = await this.routeScanner.scan();
      loadErrors.push(...this.routeScanner.errors);

      if (routes.length > 0) {
        if (this.config.development) {
          await this.routeGenerator.generate(routes);
        }

        for (const route of routes) {
          try {
            // RouteScanner already imported the file once per scan; reuse the
            // captured namespace instead of re-importing (no cache-busting).
            const module = route.module ?? (await import(toFileUrl(route.path)));
            const exported = route.name === 'default' ? module.default : module[route.name];

            if (exported) {
              if (this.isRouteDefinition(exported)) {
                // Use router.route() to ensure middleware is applied
                this.router.route(exported.options, exported.handler);
                this.logRouteLoaded(exported.options);
              } else if (this.isRouteEntry(exported)) {
                // Legacy support for direct RouteEntry (won't have middleware)
                if (!legacyRouteDeprecationWarned) {
                  legacyRouteDeprecationWarned = true;
                  logger.warn(
                    '[vector] Deprecated: route file exports a legacy tuple route entry ([method, regex, handlers, path]). ' +
                      'Legacy tuples bypass middleware, auth, validation, and finally. ' +
                      'Migrate to route(options, handler) — see docs/routing.md.'
                  );
                }
                this.router.addRoute(exported);
                this.logRouteLoaded(exported);
              } else if (typeof exported === 'function') {
                this.router.route(
                  route.options as unknown as RouteOptions<TTypes>,
                  exported as unknown as RouteHandler<TTypes>
                );
                this.logRouteLoaded(route.options as unknown as RouteOptions<TTypes>);
              }
            }
          } catch (error) {
            loadErrors.push({ path: route.path, error });
          }
        }
      }
    } catch (error) {
      const code = (error as { code?: string } | null)?.code;
      if (code !== 'ENOENT' && code !== 'ENOTDIR') {
        logger.error('Failed to discover routes:', error);
      }
    }

    this.reportRouteLoadFailures(loadErrors);
  }

  /**
   * VEC-15: broken route files must not deploy silently. Outside development (the default for
   * `strictRouteLoading`) startup fails with one error listing every failing file; in
   * development each failure is logged and the server starts with the routes that loaded.
   */
  private reportRouteLoadFailures(loadErrors: RouteScanError[]): void {
    if (loadErrors.length === 0) {
      return;
    }

    const strictRouteLoading = this.config.strictRouteLoading ?? !resolveDevelopmentMode(this.config.development);
    if (!strictRouteLoading) {
      for (const { path, error } of loadErrors) {
        logger.error(`Failed to load route from ${path}:`, error);
      }
      return;
    }

    const details = loadErrors
      .map(({ path, error }) => `  - ${path}: ${error instanceof Error ? error.message : String(error)}`)
      .join('\n');
    throw new Error(
      `[vector] Failed to load ${loadErrors.length} route file(s) at startup; fix them or set strictRouteLoading: false (default outside development):\n${details}`
    );
  }

  async loadRoute(routeModule: (() => unknown) | Record<string, unknown>): Promise<void> {
    if (typeof routeModule === 'function') {
      const routeEntry = routeModule();
      if (this.isRouteEntry(routeEntry)) {
        this.router.addRoute(routeEntry);
      }
    } else if (routeModule && typeof routeModule === 'object') {
      for (const [, value] of Object.entries(routeModule)) {
        if (typeof value === 'function') {
          const routeEntry = (value as () => unknown)();
          if (this.isRouteEntry(routeEntry)) {
            this.router.addRoute(routeEntry);
          }
        }
      }
    }
  }

  private isRouteEntry(value: unknown): value is LegacyRouteEntry {
    if (!Array.isArray(value) || value.length < 3) {
      return false;
    }

    const [method, matcher, handlers, path] = value;
    return (
      typeof method === 'string' &&
      matcher instanceof RegExp &&
      Array.isArray(handlers) &&
      handlers.length > 0 &&
      handlers.every((handler) => typeof handler === 'function') &&
      (path === undefined || typeof path === 'string')
    );
  }

  private isRouteDefinition(value: unknown): value is LoadedRouteDefinition<TTypes> {
    return (
      value !== null &&
      typeof value === 'object' &&
      'entry' in value &&
      'options' in value &&
      'handler' in value &&
      typeof (value as LoadedRouteDefinition<TTypes>).handler === 'function'
    );
  }

  private logRouteLoaded(_: RouteOptions<TTypes> | LegacyRouteEntry): void {
    // Silent - no logging
  }

  async enableCheckpointGateway(checkpointConfig?: CheckpointConfig): Promise<void> {
    if (!this.server) {
      throw new Error('Cannot enable checkpoint gateway before server is started. Call startServer() first.');
    }

    const { CheckpointManager } = await import('../checkpoint/manager');
    const { CheckpointProcessManager } = await import('../checkpoint/process-manager');
    const { CheckpointResolver } = await import('../checkpoint/resolver');
    const { CheckpointForwarder } = await import('../checkpoint/forwarder');
    const { CheckpointGateway } = await import('../checkpoint/gateway');

    if (this.checkpointProcessManager) {
      await this.checkpointProcessManager.stopAll();
      this.checkpointProcessManager = null;
    }

    const manager = new CheckpointManager(checkpointConfig);
    const processManager = new CheckpointProcessManager({
      idleTimeoutMs: checkpointConfig?.idleTimeoutMs,
    });
    this.checkpointProcessManager = processManager;

    const resolver = new CheckpointResolver(manager, processManager, {
      versionHeader: checkpointConfig?.versionHeader,
      cacheKeyOverride: checkpointConfig?.cacheKeyOverride,
    });
    const forwarder = new CheckpointForwarder({
      forwardTimeoutMs: checkpointConfig?.forwardTimeoutMs,
    });
    const gateway = new CheckpointGateway(resolver, forwarder, processManager);

    this.server.setCheckpointGateway(gateway);

    // Auto-start the active checkpoint if one exists
    const active = await manager.getActive();
    if (active) {
      try {
        const manifest = await manager.readManifest(active.version);
        await processManager.spawn(manifest, manager.getStorageDir());
        // VEC-24: keep the active child warm — exempt from the idle stop.
        // "Active" means pre-start + pin; requests still route by header only.
        processManager.pin(active.version);
      } catch (err) {
        logger.error(`[Checkpoint] Failed to start active checkpoint ${active.version}:`, err);
      }
    }
  }

  stop(): void {
    if (this.server) {
      // Fire-and-forget: callers of `stop()` do not wait for in-flight
      // requests to drain. Use `shutdown()` to await the drain first.
      void this.server.stop();
      this.server = null;
    }
    // Don't reset managers or routes - they persist for the singleton
    // Routes will be cleared on next startServer() call
  }

  async shutdown(): Promise<void> {
    if (this.shutdownPromise) {
      return this.shutdownPromise;
    }

    this.shutdownPromise = (async () => {
      // Stop accepting new traffic first and wait for in-flight requests to
      // drain BEFORE checkpoint `stopAll()` and `shutdown` hooks run.
      const drain = this.server ? this.server.stop() : undefined;
      this.server = null;
      await drain;

      // Stop all checkpoint child processes
      if (this.checkpointProcessManager) {
        await this.checkpointProcessManager.stopAll();
        this.checkpointProcessManager = null;
      }

      if (typeof this.config.shutdown === 'function') {
        await this.config.shutdown();
      }
    })();

    try {
      await this.shutdownPromise;
    } finally {
      this.shutdownPromise = null;
    }
  }

  getServer(): VectorServer<TTypes> | null {
    return this.server;
  }

  getRouter(): VectorRouter<TTypes> {
    return this.router;
  }

  getCacheManager(): CacheManager<TTypes> {
    return this.cacheManager;
  }

  getAuthManager(): AuthManager<TTypes> {
    return this.authManager;
  }

  // Reset instance for testing purposes only
  static resetInstance(): void {
    Vector.instance = null;
  }
}

// Export for internal use only
export const getVectorInstance = Vector.getInstance;
