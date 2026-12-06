import { existsSync } from 'node:fs';
import { isAbsolute, resolve } from 'node:path';
import type {
  CacheHandler,
  CorsOptions,
  DefaultVectorTypes,
  ProtectedHandler,
  VectorConfig,
  VectorConfigSchema,
  VectorTypes,
} from '../types';
import { logger } from '../utils/logger';
import { toFileUrl } from '../utils/path';

export class ConfigLoader<TTypes extends VectorTypes = DefaultVectorTypes> {
  private configPath: string;
  private config: VectorConfigSchema<TTypes> | null = null;
  private configSource: 'user' | 'default' = 'default';

  constructor(configPath?: string) {
    // Use provided config path or default to vector.config.ts
    const path = configPath || 'vector.config.ts';

    // Handle absolute vs relative paths
    this.configPath = isAbsolute(path) ? path : resolve(process.cwd(), path);
  }

  async load(): Promise<VectorConfig<TTypes>> {
    // Check if config file exists before attempting to load
    if (existsSync(this.configPath)) {
      try {
        // Use explicit file:// URL to ensure correct resolution
        // Append cache-busting query to force re-import on dev reload
        const userConfigPath = toFileUrl(this.configPath);
        const userConfig = await import(`${userConfigPath}?t=${Date.now()}`);
        this.config = userConfig.default || userConfig;
        this.configSource = 'user';
      } catch (error) {
        const msg = error instanceof Error ? error.message : String(error);
        logger.error(`[vector] Failed to load config from ${this.configPath}: ${msg}`);
        logger.error('[vector] Server is using default configuration. Fix your config file and restart.');
        this.config = {};
      }
    } else {
      // Config file doesn't exist, use defaults
      this.config = {};
    }

    // Convert new config schema to legacy VectorConfig format
    return this.buildLegacyConfig();
  }

  getConfigSource(): 'user' | 'default' {
    return this.configSource;
  }

  private buildLegacyConfig(): VectorConfig<TTypes> {
    const config: VectorConfig<TTypes> = {};

    // Direct mapping - schemas are now the same (flat)
    if (this.config) {
      config.port = this.normalizePort(this.config.port);
      config.hostname = this.config.hostname;
      config.reusePort = this.config.reusePort;
      config.development = this.config.development;
      config.routesDir = this.config.routesDir || './routes';
      config.routeExcludePatterns = this.config.routeExcludePatterns;
      config.strictRouteLoading = this.config.strictRouteLoading;
      config.idleTimeout = this.config.idleTimeout;
      config.maxRequestBodySize = this.config.maxRequestBodySize;
      config.defaults = this.config.defaults;
      config.cacheIdentity = this.config.cacheIdentity;
      config.memoryCache = this.config.memoryCache;
      config.openapi = this.config.openapi;
      config.startup = this.config.startup;
      config.shutdown = this.config.shutdown;
      config.checkpoint = this.config.checkpoint;
    }

    // Always auto-discover routes
    config.autoDiscover = true;

    // CORS configuration
    if (this.config?.cors !== undefined) {
      if (typeof this.config.cors === 'boolean') {
        config.cors = this.config.cors
          ? {
              origin: '*',
              credentials: false,
              allowHeaders: 'Content-Type, Authorization',
              allowMethods: 'GET, POST, PUT, PATCH, DELETE, OPTIONS',
              exposeHeaders: 'Authorization',
              maxAge: 86400,
            }
          : false;
      } else {
        config.cors = this.config.cors as CorsOptions;
      }
    }

    // Middleware mapping (VectorConfig uses 'finally' instead of 'after')
    if (this.config?.before) {
      config.before = this.config.before;
    }

    if (this.config?.after) {
      config.finally = this.config.after;
    }

    return config;
  }

  private normalizePort(port: number | string | undefined): number | undefined {
    if (port === undefined || port === null) {
      return undefined;
    }
    let normalized: number;
    if (typeof port === 'string') {
      const trimmed = port.trim();
      if (!/^\d+$/.test(trimmed)) {
        throw new Error(`Invalid port: ${port}. Port must be an integer between 0 and 65535.`);
      }
      normalized = Number(trimmed);
    } else if (typeof port === 'number') {
      normalized = port;
    } else {
      throw new Error(`Invalid port: ${String(port)}. Port must be an integer between 0 and 65535.`);
    }
    if (!Number.isInteger(normalized) || normalized < 0 || normalized > 65535) {
      throw new Error(`Invalid port: ${String(port)}. Port must be an integer between 0 and 65535.`);
    }
    return normalized;
  }

  loadAuthHandler(): ProtectedHandler<TTypes> | null {
    return this.config?.auth || null;
  }

  loadCacheHandler(): CacheHandler | null {
    return this.config?.cache || null;
  }

  getConfig(): VectorConfigSchema<TTypes> | null {
    return this.config;
  }
}
