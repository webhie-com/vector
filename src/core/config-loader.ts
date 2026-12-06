import { existsSync } from 'node:fs';
import { isAbsolute, resolve } from 'node:path';
import type {
  CacheHandler,
  DefaultVectorTypes,
  ProtectedHandler,
  VectorConfig,
  VectorConfigSchema,
  VectorTypes,
} from '../types';
import { logger } from '../utils/logger';
import { toFileUrl } from '../utils/path';
import { extractAuthHandler, extractCacheHandler, normalizeVectorConfig } from './config-normalizer';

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
    const config = normalizeVectorConfig<TTypes>(this.config);

    // ConfigLoader always defaults routesDir and autoDiscover unless explicitly configured
    config.routesDir = config.routesDir || './routes';
    if (config.autoDiscover === undefined) {
      config.autoDiscover = true;
    }

    return config;
  }

  loadAuthHandler(): ProtectedHandler<TTypes> | null {
    return extractAuthHandler<TTypes>(this.config) ?? null;
  }

  loadCacheHandler(): CacheHandler | null {
    return extractCacheHandler<TTypes>(this.config) ?? null;
  }

  getConfig(): VectorConfigSchema<TTypes> | null {
    return this.config;
  }
}
