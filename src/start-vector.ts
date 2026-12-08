import { DEFAULT_CONFIG } from './constants';
import { ConfigLoader } from './core/config-loader';
import { extractAuthHandler, extractCacheHandler, normalizeVectorConfig } from './core/config-normalizer';
import { getVectorInstance } from './core/vector';
import type {
  CacheHandler,
  DefaultVectorTypes,
  ProtectedHandler,
  StartedVectorApp,
  StartVectorOptions,
  VectorConfig,
  VectorTypes,
} from './types';

function shouldLoadConfigFromDisk<TTypes extends VectorTypes>(options: StartVectorOptions<TTypes>): boolean {
  if (options.loadConfigFile === false) {
    return false;
  }
  if (options.loadConfigFile === true) {
    return true;
  }
  // Skip dynamic disk import when a static config object is provided without an explicit configPath.
  return !(options.config !== undefined && options.configPath === undefined);
}

export async function startVector<TTypes extends VectorTypes = DefaultVectorTypes>(
  options: StartVectorOptions<TTypes> = {}
): Promise<StartedVectorApp<TTypes>> {
  let config: VectorConfig<TTypes>;
  let configSource: 'user' | 'default';
  let loadedAuthHandler: ProtectedHandler<TTypes> | null = null;
  let loadedCacheHandler: CacheHandler | null = null;

  const normalizedOptionsConfig =
    options.config !== undefined ? normalizeVectorConfig<TTypes>(options.config) : undefined;

  let autoDiscoverExplicitlySet =
    options.autoDiscover !== undefined || normalizedOptionsConfig?.autoDiscover !== undefined;

  if (shouldLoadConfigFromDisk(options)) {
    const configLoader = new ConfigLoader<TTypes>(options.configPath);
    const loadedConfig = await configLoader.load();
    configSource = configLoader.getConfigSource();
    loadedAuthHandler = configLoader.loadAuthHandler();
    loadedCacheHandler = configLoader.loadCacheHandler();

    const rawDiskConfig = configLoader.getConfig();
    if (rawDiskConfig && typeof rawDiskConfig === 'object' && rawDiskConfig.autoDiscover !== undefined) {
      autoDiscoverExplicitlySet = true;
    }

    config = { ...loadedConfig };
    // When static routes are supplied alongside a disk config that didn't explicitly set
    // autoDiscover, default autoDiscover to false BEFORE mutateConfig so a mutateConfig
    // callback explicitly setting `autoDiscover: true` is preserved.
    const hasPendingStaticRoutes =
      options.routes !== undefined || normalizedOptionsConfig?.routes !== undefined || config.routes !== undefined;
    if (hasPendingStaticRoutes && !autoDiscoverExplicitlySet) {
      config.autoDiscover = false;
    }
    if (options.mutateConfig) {
      const beforeAutoDiscover = config.autoDiscover;
      config = await options.mutateConfig(config, { configSource });
      if (config.autoDiscover !== beforeAutoDiscover) {
        autoDiscoverExplicitlySet = true;
      }
    }
    if (normalizedOptionsConfig) {
      config = { ...config, ...normalizedOptionsConfig };
    }
  } else {
    configSource = options.config !== undefined ? 'user' : 'default';
    config = normalizedOptionsConfig ? { ...normalizedOptionsConfig } : {};
    if (options.mutateConfig) {
      const beforeAutoDiscover = config.autoDiscover;
      config = await options.mutateConfig(config, { configSource });
      if (config.autoDiscover !== beforeAutoDiscover) {
        autoDiscoverExplicitlySet = true;
      }
    }
  }

  if (options.routes !== undefined) {
    config.routes = options.routes;
  }

  if (options.autoDiscover !== undefined) {
    config.autoDiscover = options.autoDiscover;
  } else if (config.routes !== undefined && !autoDiscoverExplicitlySet) {
    // Passing static routes disables filesystem auto-discovery unless autoDiscover was explicitly set.
    config.autoDiscover = false;
  }

  const vector = getVectorInstance<TTypes>();
  const configAuthHandler = extractAuthHandler<TTypes>(options.config);
  const configCacheHandler = extractCacheHandler(options.config);

  const resolvedProtectedHandler =
    options.protectedHandler !== undefined
      ? options.protectedHandler
      : configAuthHandler !== undefined
        ? configAuthHandler
        : loadedAuthHandler;
  const resolvedCacheHandler =
    options.cacheHandler !== undefined
      ? options.cacheHandler
      : configCacheHandler !== undefined
        ? configCacheHandler
        : loadedCacheHandler;

  vector.setProtectedHandler(resolvedProtectedHandler ?? null);
  vector.setCacheHandler(resolvedCacheHandler ?? null);
  vector.setCheckpointGatewayOption(options.checkpointGateway);

  const server = await vector.startServer(config);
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
    stop: () => vector.stop(),
    shutdown: () => vector.shutdown(),
  };
}
