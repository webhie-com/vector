import type {
  DefaultVectorTypes,
  LegacyRouteEntry,
  RouteHandler,
  RouteOptions,
  StaticRouteDefinitionLike,
  StaticRouteInput,
  StaticRouteModuleDescriptor,
  VectorTypes,
} from '../types';
import type { VectorRouter } from './router';

export interface LoadedRouteDefinition<TTypes extends VectorTypes = DefaultVectorTypes> {
  entry: { method: string; path: string };
  options: RouteOptions<TTypes>;
  handler: RouteHandler<TTypes>;
}

export function isRouteDefinition<TTypes extends VectorTypes = DefaultVectorTypes>(
  value: unknown
): value is LoadedRouteDefinition<TTypes> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return false;
  }
  const candidate = value as Record<string, unknown>;
  if (!('entry' in candidate) || typeof candidate.handler !== 'function') {
    return false;
  }
  const options = candidate.options;
  if (!options || typeof options !== 'object') {
    return false;
  }
  const opts = options as Record<string, unknown>;
  return typeof opts.method === 'string' && typeof opts.path === 'string';
}

export function isLegacyRouteEntry(value: unknown): value is LegacyRouteEntry {
  if (!Array.isArray(value) || value.length < 3) {
    return false;
  }
  const [method, regex, handlers, path] = value;
  if (typeof method !== 'string' || !(regex instanceof RegExp)) {
    return false;
  }
  if (!Array.isArray(handlers) || handlers.length === 0 || typeof handlers[0] !== 'function') {
    return false;
  }
  return path === undefined || typeof path === 'string';
}

export function isStaticRouteModuleDescriptor(value: unknown): value is StaticRouteModuleDescriptor {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return false;
  }
  if (isRouteDefinition(value)) {
    return false;
  }
  const candidate = value as Record<string, unknown>;
  const keys = Object.keys(candidate);
  return (
    keys.length === 2 &&
    typeof candidate.defaultPath === 'string' &&
    Boolean(candidate.module) &&
    typeof candidate.module === 'object' &&
    !Array.isArray(candidate.module)
  );
}

export function normalizeDefaultRoutePath(defaultPath: string): string {
  const trimmed = defaultPath.trim();
  if (!trimmed || trimmed === '/') {
    return '/';
  }
  return trimmed.startsWith('/') ? trimmed : `/${trimmed}`;
}

function registerRouteModuleNamespace<TTypes extends VectorTypes>(
  router: VectorRouter<TTypes>,
  moduleNamespace: Record<string, unknown>,
  defaultPath?: string
): void {
  const defaultExport = moduleNamespace.default;
  if (defaultExport !== undefined) {
    if (isRouteDefinition<TTypes>(defaultExport)) {
      router.route(defaultExport.options, defaultExport.handler);
    } else if (isLegacyRouteEntry(defaultExport)) {
      router.addLegacyRoute(defaultExport);
    } else if (typeof defaultExport === 'function' && defaultPath !== undefined) {
      router.route(
        {
          method: 'GET',
          path: normalizeDefaultRoutePath(defaultPath),
          expose: true,
        } as RouteOptions<TTypes>,
        defaultExport as RouteHandler<TTypes>
      );
    }
  }

  for (const [name, exported] of Object.entries(moduleNamespace)) {
    if (name === 'default') {
      continue;
    }
    if (isRouteDefinition<TTypes>(exported)) {
      router.route(exported.options, exported.handler);
    } else if (isLegacyRouteEntry(exported)) {
      router.addLegacyRoute(exported);
    }
  }
}

/**
 * Registers statically imported route definitions, legacy tuple entries,
 * namespace module objects, and `{ defaultPath, module }` descriptors onto
 * `router` with the same registration semantics as `RouteScanner`.
 */
export function registerStaticRoutes<TTypes extends VectorTypes = DefaultVectorTypes>(
  router: VectorRouter<TTypes>,
  inputs: readonly StaticRouteInput<TTypes>[]
): void {
  for (const item of inputs) {
    if (!item || typeof item !== 'object') {
      continue;
    }
    if (isRouteDefinition<TTypes>(item)) {
      const routeDef = item as StaticRouteDefinitionLike<TTypes>;
      router.route(routeDef.options, routeDef.handler as RouteHandler<TTypes>);
      continue;
    }
    if (isLegacyRouteEntry(item)) {
      router.addLegacyRoute(item);
      continue;
    }
    if (isStaticRouteModuleDescriptor(item)) {
      registerRouteModuleNamespace(router, item.module, item.defaultPath);
      continue;
    }
    registerRouteModuleNamespace(router, item as Record<string, unknown>);
  }
}
