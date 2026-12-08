// Static-only public entrypoint for compiled / AOT Bun binaries (`vector-framework/static`).
// Intentionally excludes ConfigLoader, RouteScanner, and checkpoint child-process code
// so bundles contain zero dynamic `import()` calls and tree-shake cleanly under `--aot --trim`.
import { DEFAULT_CONFIG } from './constants';
import { extractAuthHandler, extractCacheHandler, normalizeVectorConfig } from './core/config-normalizer';
import { VectorRuntime } from './core/vector-runtime';
import { APIError, createResponse, depRoute, isRouteGroup, ROUTE_GROUP_KIND, route, routeGroup } from './http';
import type { DefaultVectorTypes, StartedVectorApp, StartVectorOptions, VectorConfig, VectorTypes } from './types';

export async function startVector<TTypes extends VectorTypes = DefaultVectorTypes>(
  options: StartVectorOptions<TTypes> = {}
): Promise<StartedVectorApp<TTypes>> {
  if (options.configPath !== undefined || options.loadConfigFile === true) {
    throw new Error(
      "Loading config from disk (configPath / loadConfigFile: true) is not supported in 'vector-framework/static'. Pass a static 'config' object or import startVector from 'vector-framework'."
    );
  }

  const normalizedOptionsConfig =
    options.config !== undefined ? normalizeVectorConfig<TTypes>(options.config) : undefined;
  const configSource: 'user' | 'default' = options.config !== undefined ? 'user' : 'default';

  let config: VectorConfig<TTypes> = normalizedOptionsConfig ? { ...normalizedOptionsConfig } : {};
  if (options.mutateConfig) {
    config = await options.mutateConfig(config, { configSource });
  }

  if (options.routes !== undefined) {
    config.routes = options.routes;
  }

  if (options.autoDiscover !== undefined) {
    config.autoDiscover = options.autoDiscover;
  } else if (config.autoDiscover === undefined) {
    config.autoDiscover = false;
  }

  const runtime = new VectorRuntime<TTypes>();
  const configAuthHandler = extractAuthHandler<TTypes>(options.config);
  const configCacheHandler = extractCacheHandler(options.config);

  const resolvedProtectedHandler =
    options.protectedHandler !== undefined ? options.protectedHandler : (configAuthHandler ?? null);
  const resolvedCacheHandler = options.cacheHandler !== undefined ? options.cacheHandler : (configCacheHandler ?? null);

  runtime.setProtectedHandler(resolvedProtectedHandler ?? null);
  runtime.setCacheHandler(resolvedCacheHandler ?? null);
  runtime.setCheckpointGatewayOption(options.checkpointGateway);

  const server = await runtime.startServer(config);
  const effectiveConfig: VectorConfig<TTypes> = {
    ...config,
    port: server.port ?? config.port ?? DEFAULT_CONFIG.PORT,
    hostname: server.hostname || config.hostname || DEFAULT_CONFIG.HOSTNAME,
    reusePort: config.reusePort === true,
    idleTimeout: config.idleTimeout ?? 60,
    shutdownTimeoutMs: config.shutdownTimeoutMs ?? DEFAULT_CONFIG.SHUTDOWN_TIMEOUT_MS,
  };

  return {
    server,
    config: effectiveConfig,
    stop: () => runtime.stop(),
    shutdown: () => runtime.shutdown(),
  };
}

export { APIError, createResponse, depRoute, isRouteGroup, ROUTE_GROUP_KIND, route, routeGroup };
export type { CachedResponseEnvelope } from './cache/envelope';
export { UncacheableResult } from './cache/envelope';
export type { RedisCacheHandler } from './cache/redis';
export type {
  ApiOptions,
  CreateResponseOptions,
  ExtendedApiOptions,
  ResponseCookie,
  ResponseCookieInput,
  ResponseCookiePriority,
  ResponseCookieSameSite,
  ResponseHeadersInit,
  RouteDefinition,
  RouteGroupDefinition,
} from './http';
export * from './types';
