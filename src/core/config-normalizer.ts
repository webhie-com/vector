import type {
  CacheHandler,
  CorsOptions,
  DefaultVectorTypes,
  ProtectedHandler,
  StartVectorConfigInput,
  VectorConfig,
  VectorConfigSchema,
  VectorTypes,
} from '../types';

const STRICT_PORT_STRING_RE = /^\d+$/;

const DEFAULT_BOOLEAN_CORS_OPTIONS: CorsOptions = {
  origin: '*',
  credentials: false,
  allowHeaders: 'Content-Type, Authorization',
  allowMethods: 'GET, POST, PUT, PATCH, DELETE, OPTIONS',
  exposeHeaders: 'Authorization',
  maxAge: 86400,
};

export function normalizePort(port: number | string | undefined | null): number | undefined {
  if (port === undefined || port === null) {
    return undefined;
  }

  let normalized: number;
  if (typeof port === 'string') {
    const trimmed = port.trim();
    if (!STRICT_PORT_STRING_RE.test(trimmed)) {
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

export function normalizeCorsConfig(cors: CorsOptions | boolean | undefined): CorsOptions | false | undefined {
  if (cors === undefined) {
    return undefined;
  }
  if (typeof cors === 'boolean') {
    return cors ? { ...DEFAULT_BOOLEAN_CORS_OPTIONS } : false;
  }
  return cors;
}

/**
 * Normalizes either a user-facing `VectorConfigSchema` (`after`, `cors: boolean`,
 * string `port`, `auth`, `cache`) or an internal `VectorConfig` (`finally`,
 * normalized `cors`) into `VectorConfig`. Only fields explicitly defined on `input`
 * are populated so partial overrides merge cleanly without clobbering loaded values.
 */
export function normalizeVectorConfig<TTypes extends VectorTypes = DefaultVectorTypes>(
  input: StartVectorConfigInput<TTypes> | null | undefined
): VectorConfig<TTypes> {
  if (!input || typeof input !== 'object') {
    return {};
  }

  const schema = input as Partial<VectorConfig<TTypes>> & Partial<VectorConfigSchema<TTypes>>;
  const config: VectorConfig<TTypes> = {};

  if (schema.port !== undefined) {
    config.port = normalizePort(schema.port);
  }
  if (schema.hostname !== undefined) {
    config.hostname = schema.hostname;
  }
  if (schema.reusePort !== undefined) {
    config.reusePort = schema.reusePort;
  }
  if (schema.development !== undefined) {
    config.development = schema.development;
  }
  if (schema.routesDir !== undefined) {
    config.routesDir = schema.routesDir;
  }
  if (schema.routeExcludePatterns !== undefined) {
    config.routeExcludePatterns = schema.routeExcludePatterns;
  }
  if (schema.routes !== undefined) {
    config.routes = schema.routes;
  }
  if (schema.autoDiscover !== undefined) {
    config.autoDiscover = schema.autoDiscover;
  }
  if (schema.strictRouteLoading !== undefined) {
    config.strictRouteLoading = schema.strictRouteLoading;
  }
  if (schema.idleTimeout !== undefined) {
    config.idleTimeout = schema.idleTimeout;
  }
  if (schema.maxRequestBodySize !== undefined) {
    config.maxRequestBodySize = schema.maxRequestBodySize;
  }
  if (schema.defaults !== undefined) {
    config.defaults = schema.defaults;
  }
  if (schema.cacheIdentity !== undefined) {
    config.cacheIdentity = schema.cacheIdentity;
  }
  if (schema.memoryCache !== undefined) {
    config.memoryCache = schema.memoryCache;
  }
  if (schema.openapi !== undefined) {
    config.openapi = schema.openapi;
  }
  if (schema.startup !== undefined) {
    config.startup = schema.startup;
  }
  if (schema.shutdown !== undefined) {
    config.shutdown = schema.shutdown;
  }
  if (schema.shutdownTimeoutMs !== undefined) {
    config.shutdownTimeoutMs = schema.shutdownTimeoutMs;
  }
  if (schema.checkpoint !== undefined) {
    config.checkpoint = schema.checkpoint;
  }
  if (schema.experimental !== undefined) {
    config.experimental = schema.experimental;
  }

  const normalizedCors = normalizeCorsConfig(schema.cors);
  if (normalizedCors !== undefined) {
    config.cors = normalizedCors;
  }

  if (schema.before !== undefined) {
    config.before = schema.before;
  }

  if (schema.after !== undefined && schema.finally !== undefined) {
    config.finally = [...schema.after, ...schema.finally];
  } else if (schema.finally !== undefined) {
    config.finally = schema.finally;
  } else if (schema.after !== undefined) {
    config.finally = schema.after;
  }

  return config;
}

export function extractAuthHandler<TTypes extends VectorTypes = DefaultVectorTypes>(
  input: StartVectorConfigInput<TTypes> | null | undefined
): ProtectedHandler<TTypes> | undefined {
  if (!input || typeof input !== 'object') {
    return undefined;
  }
  const candidate = (input as Partial<VectorConfigSchema<TTypes>>).auth;
  return typeof candidate === 'function' ? candidate : undefined;
}

export function extractCacheHandler<TTypes extends VectorTypes = DefaultVectorTypes>(
  input: StartVectorConfigInput<TTypes> | null | undefined
): CacheHandler | undefined {
  if (!input || typeof input !== 'object') {
    return undefined;
  }
  const candidate = (input as Partial<VectorConfigSchema<TTypes>>).cache;
  return typeof candidate === 'function' ? candidate : undefined;
}
