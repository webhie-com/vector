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
  private explicitPath: boolean;
  private config: VectorConfigSchema<TTypes> | null = null;
  private configSource: 'user' | 'default' = 'default';

  constructor(configPath?: string) {
    // Use provided config path or default to vector.config.ts
    const path = configPath || 'vector.config.ts';
    this.explicitPath = Boolean(configPath);

    // Handle absolute vs relative paths
    this.configPath = isAbsolute(path) ? path : resolve(process.cwd(), path);
  }

  /**
   * Fails closed (VEC-90): an explicit path that does not exist, a config file that fails to
   * import, or one that does not default-export an object rejects instead of falling back to
   * defaults. Only an absent default `vector.config.ts` uses the defaults.
   */
  async load(): Promise<VectorConfig<TTypes>> {
    if (!existsSync(this.configPath)) {
      if (this.explicitPath) {
        throw new Error(`Config file not found: ${this.configPath}`);
      }
      logger.info(`[vector] No config file found at ${this.configPath}; using defaults`);
      this.config = {};
      return this.buildLegacyConfig();
    }

    let userConfig;
    try {
      // Use explicit file:// URL to ensure correct resolution
      // Append cache-busting query to force re-import on dev reload
      userConfig = await import(`${toFileUrl(this.configPath)}?t=${Date.now()}`);
    } catch (error) {
      const cause = error instanceof Error ? error.message : String(error);
      throw new Error(`Failed to load config from ${this.configPath}: ${cause}`, { cause: error });
    }
    const exported: unknown = userConfig.default;
    const notAConfig = `Config file ${this.configPath} must default-export a config object`;
    if (exported === null || typeof exported !== 'object' || Array.isArray(exported)) {
      throw new Error(notAConfig);
    }
    if (typeof (exported as { then?: unknown }).then === 'function') {
      throw new Error(`${notAConfig}, not a Promise: await it at the top level (export default await ...)`);
    }
    this.config = exported as VectorConfigSchema<TTypes>;
    this.configSource = 'user';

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
