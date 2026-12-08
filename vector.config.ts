import type { VectorConfigSchema } from './src/types';

// Vector Framework Configuration
// This file replaces all programmatic API calls
const development = process.env.NODE_ENV === 'development';

const config: VectorConfigSchema = {
  // Server configuration
  port: process.env.PORT ?? 3000,
  hostname: 'localhost',
  reusePort: true,
  development,
  routesDir: './examples/routes',
  defaults: {
    route: {
      auth: false,
      expose: true,
      rawResponse: false,
    },
  },

  // CORS configuration: explicit dev allowlist, never credentials with a wildcard origin.
  // `origin: '*'` combined with `credentials: true` is rejected at startup (fail-closed);
  // reflection only happens for origins present in this allowlist.
  cors: {
    origin: ['http://localhost:3000', 'http://localhost:5173'],
    credentials: false,
    allowHeaders: ['Content-Type', 'Authorization'],
    allowMethods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
    exposeHeaders: ['Authorization'],
    maxAge: 86400,
  },

  // Local OpenAPI endpoints for development
  openapi: {
    enabled: development,
    path: '/openapi.json',
    target: 'openapi-3.0',
    docs: {
      enabled: development,
      path: '/docs',
    },
    info: {
      title: 'Vector Local API',
      version: '0.0.0-local',
      description: 'Local development OpenAPI document',
    },
  },

  // Checkpoints are experimental and disabled by default so a fresh clone never spawns
  // checkpoint machinery (storage dirs, idle timers, cache-key overrides). Uncomment to try:
  // experimental: { checkpoints: true },
  // checkpoint: {
  //   enabled: true,
  //   storageDir: './.vector/checkpoints',
  //   maxCheckpoints: 10,
  //   versionHeader: 'x-vector-checkpoint-version',
  //   idleTimeoutMs: 600000,
  //   cacheKeyOverride: true,
  // },

  // Optional: Custom TypeScript types (`VectorTypes`: auth, state, metadata, cache)
  // types: {
  //   auth: MyCustomAuthUser,
  //   state: MyRequestState,
  //   metadata: MyRouteMetadata,
  //   cache: MyCacheValue,
  // }
};

export default config;
