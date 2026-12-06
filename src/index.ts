// Public exports for route definitions and Vector startup API
import { depRoute, isRouteGroup, ROUTE_GROUP_KIND, route, routeGroup } from './http';
import { startVector } from './start-vector';

// Export route functions and route group helpers for defining routes
export { depRoute, isRouteGroup, ROUTE_GROUP_KIND, route, routeGroup };
export { startVector };

export type { CachedResponseEnvelope } from './cache/envelope';
export { UncacheableResult } from './cache/envelope';
export type { RedisCacheHandler } from './cache/redis';
// Package-root `RouteDefinition` is the `{ entry; options; handler }` object `route()`
// returns (this explicit export shadows the deprecated `RouteDefinition` alias that
// `export * from './types'` re-exports from the types module).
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
// Export utilities for route handlers
export { APIError, createResponse } from './http';
// Export types for TypeScript users
export * from './types';

// Note: Vector is config-driven and can run via CLI or programmatic startup API
