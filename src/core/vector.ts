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
import { isLegacyRouteEntry, isRouteDefinition } from './static-routes';
import { VectorRuntime } from './vector-runtime';

// Internal-only class - not exposed to users. Each root-entry `startVector()` call creates its own.
export class Vector<TTypes extends VectorTypes = DefaultVectorTypes> extends VectorRuntime<TTypes> {
  private routeScanner: RouteScanner | null = null;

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
              } else if (isLegacyRouteEntry(exported)) {
                this.router.addLegacyRoute(exported);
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

    const { createCheckpointGateway } = await import('../checkpoint');
    await this.attachCheckpointGateway(createCheckpointGateway(checkpointConfig));
  }
}
