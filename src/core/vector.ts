import type { CheckpointConfig } from '../checkpoint/types';
import { type RouteScanError, RouteScanner } from '../dev/route-scanner';
import {
  type DefaultVectorTypes,
  isRouteGroup,
  type RouteHandler,
  type RouteOptions,
  type VectorTypes,
} from '../types';
import { resolveDevelopmentMode } from '../utils/environment';
import { logger } from '../utils/logger';
import { toFileUrl } from '../utils/path';
import { isRouteDefinition } from './static-routes';
import { VectorRuntime } from './vector-runtime';

// Internal-only class - not exposed to users
export class Vector<TTypes extends VectorTypes = DefaultVectorTypes> extends VectorRuntime<TTypes> {
  private static instance: Vector<VectorTypes> | null;
  private routeScanner: RouteScanner | null = null;

  private constructor() {
    super();
  }

  // Internal use only - not exposed to users
  static getInstance<T extends VectorTypes = DefaultVectorTypes>(): Vector<T> {
    if (!Vector.instance) {
      Vector.instance = new Vector<T>() as unknown as Vector<VectorTypes>;
    }
    return Vector.instance as unknown as Vector<T>;
  }

  protected override async discoverRoutes(): Promise<void> {
    const routesDir = this.config.routesDir || './routes';
    const excludePatterns = this.config.routeExcludePatterns;

    // Always create a new RouteScanner with the current config's routesDir
    // to ensure we're using the correct path from the user's config
    this.routeScanner = new RouteScanner(routesDir, excludePatterns);

    const loadErrors: RouteScanError[] = [];

    try {
      const routes = await this.routeScanner.scan();
      loadErrors.push(...this.routeScanner.errors);

      if (routes.length > 0) {
        const registeredGroupExports = new Set<string>();
        for (const route of routes) {
          try {
            // RouteScanner already imported the file once per scan; reuse the
            // captured namespace instead of re-importing (no cache-busting).
            const module = route.module ?? (await import(toFileUrl(route.path)));
            const exported = route.name === 'default' ? module.default : module[route.name];

            if (exported) {
              if (isRouteGroup<TTypes>(exported)) {
                // RouteScanner emits one GeneratedRoute per group member with the
                // same (path, name), so register each group export's members once.
                const exportKey = `${route.path}\0${route.name}`;
                if (registeredGroupExports.has(exportKey)) {
                  continue;
                }
                registeredGroupExports.add(exportKey);
                for (const member of exported.routes) {
                  // Invalid members were already warned during RouteScanner.scan().
                  if (!isRouteDefinition<TTypes>(member)) {
                    continue;
                  }
                  this.router.route(member.options, member.handler);
                }
              } else if (isRouteDefinition<TTypes>(exported)) {
                // Use router.route() to ensure middleware is applied
                this.router.route(exported.options, exported.handler);
              } else if (typeof exported === 'function') {
                this.router.route(
                  route.options as unknown as RouteOptions<TTypes>,
                  exported as unknown as RouteHandler<TTypes>
                );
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

  override async enableCheckpointGateway(checkpointConfig?: CheckpointConfig): Promise<void> {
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

  // Reset instance for testing purposes only
  static resetInstance(): void {
    Vector.instance = null;
  }
}

// Export for internal use only
export const getVectorInstance = Vector.getInstance;
