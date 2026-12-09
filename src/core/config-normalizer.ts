import { ConfigurationError } from '../errors';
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
/** Bun's `idleTimeout` range, in seconds. */
const MAX_IDLE_TIMEOUT = 255;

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

/**
 * Rejects server options Vector would otherwise misapply (VEC-104). A negative, `NaN` or non-number
 * `maxRequestBodySize` used to fall back to Bun's 128 MB default, a negative `idleTimeout` reached Bun,
 * which accepts it, and a string `routeExcludePatterns` was spread into single-character patterns.
 * `maxRequestBodySize: 0` and `Infinity` keep meaning Bun's default. A `cors.maxAge` that is not whole
 * seconds was sent as is (VEC-123).
 */
export function validateServerConfig<TTypes extends VectorTypes>(config: VectorConfig<TTypes>): void {
  const { maxRequestBodySize, idleTimeout, routeExcludePatterns } = config;
  if (maxRequestBodySize !== undefined && !(typeof maxRequestBodySize === 'number' && maxRequestBodySize >= 0)) {
    throw new ConfigurationError(
      `Invalid maxRequestBodySize: ${String(maxRequestBodySize)}. It must be a number of bytes, at least 0 (0 or Infinity uses Bun's default).`
    );
  }
  if (
    idleTimeout !== undefined &&
    !(Number.isInteger(idleTimeout) && idleTimeout >= 0 && idleTimeout <= MAX_IDLE_TIMEOUT)
  ) {
    throw new ConfigurationError(
      `Invalid idleTimeout: ${String(idleTimeout)}. It must be a whole number of seconds from 0 to ${MAX_IDLE_TIMEOUT}.`
    );
  }
  if (
    routeExcludePatterns !== undefined &&
    !(Array.isArray(routeExcludePatterns) && routeExcludePatterns.every((pattern) => typeof pattern === 'string'))
  ) {
    throw new ConfigurationError('Invalid routeExcludePatterns: it must be an array of glob strings.');
  }
  // Sent as Access-Control-Max-Age, which takes delta-seconds; browsers ignore any other value (VEC-123).
  const corsMaxAge = config.cors ? config.cors.maxAge : undefined;
  if (corsMaxAge !== undefined && !(Number.isSafeInteger(corsMaxAge) && corsMaxAge >= 0)) {
    throw new ConfigurationError(
      `Invalid cors.maxAge: ${String(corsMaxAge)}. It must be a whole number of seconds from 0 to ${Number.MAX_SAFE_INTEGER}.`
    );
  }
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
