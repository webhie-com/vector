import type { Server } from 'bun';
import { AuthManager } from '../auth/protected';
import { CacheManager } from '../cache/manager';
import type { CheckpointConfig } from '../checkpoint/types';
import { CHECKPOINTS_OPT_IN_REQUIRED, DEFAULT_CONFIG } from '../constants';
import { MiddlewareManager } from '../middleware/manager';
import type {
  CacheHandler,
  CheckpointGatewayLike,
  CheckpointGatewayOption,
  DefaultVectorTypes,
  InferRouteInputFromSchemaDefinition,
  ProtectedHandler,
  RouteHandler,
  RouteOptions,
  RouteSchemaDefinition,
  VectorConfig,
  VectorTypes,
} from '../types';
import { logger } from '../utils/logger';
import { validateServerConfig } from './config-normalizer';
import { VectorRouter } from './router';
import { resolveMaxRequestBodySize, VectorServer } from './server';
import { registerStaticRoutes } from './static-routes';

/** The longest delay `setTimeout` honours; Bun fires longer ones after 1 ms. */
const MAX_SHUTDOWN_TIMEOUT_MS = 2_147_483_647;

/** Whether `value` is a valid `shutdownTimeoutMs`: a whole number of milliseconds from 1 to 2147483647. */
export function isShutdownTimeoutMs(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 1 && value <= MAX_SHUTDOWN_TIMEOUT_MS;
}

function assertShutdownTimeout(value: unknown): void {
  if (value === undefined || isShutdownTimeoutMs(value)) {
    return;
  }
  // Objects (a null-prototype one cannot even be converted to a string) are named by type only.
  const shown =
    typeof value === 'string'
      ? JSON.stringify(value)
      : value === null || (typeof value !== 'object' && typeof value !== 'function')
        ? String(value)
        : `a value of type ${typeof value}`;
  throw new RangeError(
    `shutdownTimeoutMs must be an integer from 1 to ${MAX_SHUTDOWN_TIMEOUT_MS} (milliseconds); got ${shown}`
  );
}

/**
 * Core static Vector runtime without dynamic `import()`, `RouteScanner`,
 * `ConfigLoader`, or checkpoint child-process code. Used directly by
 * `vector-framework/static` so Bun `--compile --aot --trim` bundles stay
 * warning-free and tree-shakeable, and extended by `Vector` for dynamic
 * discovery and checkpoint gateways.
 */
export class VectorRuntime<TTypes extends VectorTypes = DefaultVectorTypes> {
  protected router: VectorRouter<TTypes>;
  protected server: VectorServer<TTypes> | null = null;
  protected middlewareManager: MiddlewareManager<TTypes>;
  protected authManager: AuthManager<TTypes>;
  protected cacheManager: CacheManager<TTypes>;
  protected config: VectorConfig<TTypes> = {};
  protected _protectedHandler: ProtectedHandler<TTypes> | null = null;
  protected _cacheHandler: CacheHandler | null = null;
  protected shutdownPromise: Promise<void> | null = null;
  protected activeCheckpointGateway: CheckpointGatewayLike | null = null;
  protected checkpointGatewayOption: CheckpointGatewayOption | undefined = undefined;

  constructor() {
    this.middlewareManager = new MiddlewareManager<TTypes>();
    this.authManager = new AuthManager<TTypes>();
    this.cacheManager = new CacheManager<TTypes>();
    this.router = new VectorRouter<TTypes>(this.middlewareManager, this.authManager, this.cacheManager);
  }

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

  setCheckpointGatewayOption(gateway: CheckpointGatewayOption | undefined): void {
    this.checkpointGatewayOption = gateway;
  }

  addRoute<TSchemaDef extends RouteSchemaDefinition | undefined>(
    options: Omit<RouteOptions<TTypes>, 'schema'> & { schema?: TSchemaDef },
    handler: RouteHandler<TTypes, InferRouteInputFromSchemaDefinition<TSchemaDef>>
  ): void;
  addRoute(options: RouteOptions<TTypes>, handler: RouteHandler<TTypes>): void {
    this.router.route(options, handler);
  }

  async startServer(config?: VectorConfig<TTypes>): Promise<Server<undefined>> {
    // Fail on a misconfigured server option before a running server stops, startup hooks run or the port is bound.
    validateServerConfig(config ?? this.config);

    if (this.server) {
      const previousServer = this.server;
      this.server = null;
      await previousServer.stop();
      this.cacheManager.stop();
    }

    await this.stopCheckpointGateway();

    // Replace config on explicit calls so omitted options from a prior start never bleed in;
    // keep the previous config when called with no argument (`startServer()`).
    if (config !== undefined) {
      this.config = { ...config };
    }
    assertShutdownTimeout(this.config.shutdownTimeoutMs);

    const gatewayOption = this.checkpointGatewayOption;
    const startsCheckpoints = this.startsCheckpoints();
    if (startsCheckpoints) {
      // Checkpoints are experimental (VEC-108): fail before startup hooks run or the port is bound.
      if (this.config.experimental?.checkpoints !== true) {
        throw new Error(
          `${CHECKPOINTS_OPT_IN_REQUIRED} to use the \`checkpoint\` config block or the \`checkpointGateway\` option.`
        );
      }
      logger.warn(
        '[vector] Checkpoints are experimental: they may change or break in any release and are not covered by the security policy (SECURITY.md).'
      );
    }

    const hasStaticRoutes = this.config.routes !== undefined;
    const shouldAutoDiscover = this.config.autoDiscover !== undefined ? this.config.autoDiscover : !hasStaticRoutes;

    const routeDefaults = { ...this.config.defaults?.route };
    this.router.setRouteBooleanDefaults(routeDefaults);
    this.router.setDevelopmentMode(this.config.development);
    this.router.setCacheIdentity(this.config.cacheIdentity);
    this.cacheManager.configure(this.config.memoryCache);

    // Clear previous middleware to avoid accumulation across multiple starts
    this.middlewareManager.clear();

    // Clear routes before registering static routes or running auto-discovery so restarts
    // never duplicate routes. Programmatic `addRoute()` calls without static routes or
    // auto-discovery keep their registered routes intact.
    if (hasStaticRoutes || shouldAutoDiscover) {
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

    if (hasStaticRoutes && this.config.routes) {
      registerStaticRoutes(this.router, this.config.routes);
    }

    if (shouldAutoDiscover) {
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

    const nextServer = new VectorServer<TTypes>(this.router, this.config);
    this.cacheManager.start();
    let bunServer: Server<undefined>;
    try {
      bunServer = await nextServer.start();
    } catch (error) {
      this.cacheManager.stop();
      throw error;
    }
    this.server = nextServer;

    if (startsCheckpoints) {
      try {
        if (typeof gatewayOption === 'function') {
          await this.attachCheckpointGateway(await gatewayOption(this.config.checkpoint));
        } else if (gatewayOption) {
          await this.attachCheckpointGateway(gatewayOption);
        } else {
          await this.enableCheckpointGateway(this.config.checkpoint);
        }
      } catch (error) {
        await this.stopCheckpointGateway().catch(() => {});
        if (this.server === nextServer) {
          this.server = null;
        }
        await nextServer.stop();
        this.cacheManager.stop();
        throw error;
      }
    }

    return bunServer;
  }

  /**
   * Whether this start attaches a checkpoint gateway: an explicit gateway instance, or an enabled
   * `checkpoint` config block (served by a gateway factory or the built-in gateway). `checkpointGateway: null`
   * and `checkpoint.enabled: false` start nothing.
   */
  private startsCheckpoints(): boolean {
    const gatewayOption = this.checkpointGatewayOption;
    const checkpoint = this.config.checkpoint;
    if (gatewayOption === null || checkpoint?.enabled === false) {
      return false;
    }
    return (gatewayOption !== undefined && typeof gatewayOption !== 'function') || Boolean(checkpoint);
  }

  protected async discoverRoutes(): Promise<void> {
    throw new Error(
      "Dynamic route discovery (autoDiscover: true) is not available in 'vector-framework/static'. Pass static 'routes' or import startVector from 'vector-framework'."
    );
  }

  protected async attachCheckpointGateway(gateway: CheckpointGatewayLike): Promise<void> {
    if (!this.server) {
      throw new Error('Cannot enable checkpoint gateway before server is started. Call startServer() first.');
    }

    await this.stopCheckpointGateway();
    this.activeCheckpointGateway = gateway;
    gateway.setDevelopmentMode?.(this.config.development);
    gateway.setMaxRequestBodySize?.(resolveMaxRequestBodySize(this.config.maxRequestBodySize));
    this.server.setCheckpointGateway(gateway);
    await gateway.start?.();
  }

  async enableCheckpointGateway(_checkpointConfig?: CheckpointConfig): Promise<void> {
    throw new Error(
      "Checkpoint gateway is not available in 'vector-framework/static' without an opt-in gateway. Pass 'checkpointGateway: createCheckpointGateway(config.checkpoint)' from 'vector-framework/checkpoint' or import startVector from 'vector-framework'."
    );
  }

  protected async stopCheckpointGateway(): Promise<void> {
    this.router.setCheckpointGateway(null);
    const gateway = this.activeCheckpointGateway;
    this.activeCheckpointGateway = null;
    if (gateway?.stop) {
      await gateway.stop();
    }
  }

  stop(): void {
    if (this.server) {
      // Fire-and-forget: callers of `stop()` do not wait for in-flight
      // requests to drain. Use `shutdown()` to await the drain first.
      void this.server.stop();
      this.server = null;
    }
    this.cacheManager.stop();
    // Don't reset managers or routes - they persist for the instance
    // Routes will be cleared on next startServer() call when routes/autoDiscover are active
  }

  async shutdown(): Promise<void> {
    if (this.shutdownPromise) {
      return this.shutdownPromise;
    }

    this.shutdownPromise = (async () => {
      try {
        // Stop accepting new traffic first and let in-flight requests (open streams included) finish
        // BEFORE checkpoint `stopAll()` and `shutdown` hooks run. They get half of shutdownTimeoutMs;
        // then the connections still open are closed, so a stream that never ends cannot keep the
        // hooks from running.
        const shutdownTimeoutMs = this.config.shutdownTimeoutMs ?? DEFAULT_CONFIG.SHUTDOWN_TIMEOUT_MS;
        const drain = this.server ? this.server.stop(shutdownTimeoutMs / 2) : undefined;
        this.server = null;
        await drain;

        // Clear gateway reference and stop all checkpoint child processes
        await this.stopCheckpointGateway();

        if (typeof this.config.shutdown === 'function') {
          await this.config.shutdown();
        }
      } finally {
        this.cacheManager.stop();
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
}
