import { existsSync, promises as fs, realpathSync } from 'node:fs';
import { join, relative, resolve, sep } from 'node:path';
import { isLegacyRouteEntry } from '../core/static-routes';
import { type GeneratedRoute, isRouteGroup, type LegacyRouteEntry } from '../types';
import { DEFAULT_EXCLUDE_PATTERNS, toRegExp } from '../utils/glob-matcher';
import { logger } from '../utils/logger';
import { toFileUrl } from '../utils/path';

/** A route file that failed to import during `scan()`, kept for fail-fast startup (VEC-15). */
export interface RouteScanError {
  path: string;
  error: unknown;
}

interface ScannedRouteDefinition {
  entry: unknown;
  options: GeneratedRoute['options'] & { method: string; path: string };
  handler: (...args: unknown[]) => unknown;
}

function isRouteDefinition(value: unknown): value is ScannedRouteDefinition {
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

/** A deprecated legacy tuple export, which `Vector` registers through `router.addLegacyRoute` (VEC-139). */
function legacyRoute(
  name: string,
  fullPath: string,
  [method, , , path = '']: LegacyRouteEntry,
  module: Record<string, unknown>
): GeneratedRoute {
  return { name, path: fullPath, method, options: { method, path, expose: true }, module };
}

export class RouteScanner {
  private routesDir: string;
  private excludeRegexps: RegExp[];
  private scanErrors: RouteScanError[] = [];

  constructor(routesDir = './routes', scanExclude?: string[]) {
    // Always resolve from the current working directory (user's project)
    this.routesDir = resolve(process.cwd(), routesDir);
    // User patterns are additive: built-ins always stay in front (VEC-33).
    this.excludeRegexps = [...DEFAULT_EXCLUDE_PATTERNS, ...(scanExclude ?? [])].map(toRegExp);
  }

  /**
   * Import failures collected by the most recent `scan()` (reset at the start of each scan).
   * `scan()` still resolves with the routes that loaded; consumers decide whether to warn or
   * fail fast (`Vector.discoverRoutes` → `strictRouteLoading`).
   */
  get errors(): RouteScanError[] {
    return this.scanErrors;
  }

  async scan(): Promise<GeneratedRoute[]> {
    const routes: GeneratedRoute[] = [];
    this.scanErrors = [];

    // Check if routes directory exists before attempting to scan
    if (!existsSync(this.routesDir)) {
      return [];
    }

    try {
      // Seed the visited set with the scan root so a symlink back into the
      // tree (root/link -> root) terminates instead of recursing forever.
      await this.scanDirectory(this.routesDir, routes, '', new Set([realpathSync(this.routesDir)]));
    } catch (error) {
      const code = (error as NodeJS.ErrnoException | null)?.code;
      if (code === 'ENOENT' || code === 'ELOOP') {
        logger.warn(`  ✗ Routes directory not accessible: ${this.routesDir}`);
        return [];
      }
      throw error;
    }

    return routes;
  }

  private isExcluded(filePath: string): boolean {
    const relativePath = relative(this.routesDir, filePath).split(sep).join('/');
    const filename = relativePath.split('/').pop() || '';

    // Every ancestor directory (`__tests__`, `a/__tests__`, ...) is also tested,
    // so `**/__tests__` excludes a top-level `__tests__` directory and its contents.
    const segments = relativePath.split('/');
    const candidates: string[] = [relativePath, filename];
    let prefix = '';
    for (const segment of segments) {
      prefix = prefix ? `${prefix}/${segment}` : segment;
      candidates.push(prefix);
    }

    for (const regex of this.excludeRegexps) {
      if (candidates.some((candidate) => regex.test(candidate))) {
        return true;
      }
    }

    return false;
  }

  private collectRouteGroup(
    routes: GeneratedRoute[],
    exportName: string,
    fullPath: string,
    group: { readonly routes: readonly unknown[] },
    module: Record<string, unknown>
  ): void {
    for (let i = 0; i < group.routes.length; i += 1) {
      const member = group.routes[i];
      if (!isRouteDefinition(member)) {
        logger.warn(
          `[vector] Ignoring invalid route group member at index ${i} in export "${exportName}" (${fullPath})`
        );
        continue;
      }
      routes.push({
        name: exportName,
        path: fullPath,
        method: member.options.method,
        options: member.options,
        module,
      });
    }
  }

  private async scanDirectory(
    dir: string,
    routes: GeneratedRoute[],
    basePath: string,
    seen: Set<string>
  ): Promise<void> {
    const entries = await fs.readdir(dir);

    for (const entry of entries) {
      const fullPath = join(dir, entry);
      let stats;
      try {
        stats = await fs.stat(fullPath);
      } catch (error) {
        const code = (error as NodeJS.ErrnoException | null)?.code;
        if (code === 'ENOENT' || code === 'ELOOP') {
          logger.warn(`  ✗ Skipping broken route entry (${code}): ${fullPath}`);
          continue;
        }
        throw error;
      }

      if (stats.isDirectory()) {
        if (this.isExcluded(fullPath)) {
          continue;
        }
        // Track realpaths of visited directories: a symlinked directory that
        // resolves to something already walked is skipped, bounding the walk.
        let real: string;
        try {
          real = realpathSync(fullPath);
        } catch (error) {
          const code = (error as NodeJS.ErrnoException | null)?.code;
          if (code === 'ENOENT' || code === 'ELOOP') {
            logger.warn(`  ✗ Skipping broken route directory (${code}): ${fullPath}`);
            continue;
          }
          throw error;
        }
        if (seen.has(real)) {
          continue;
        }
        seen.add(real);
        const newBasePath = basePath ? `${basePath}/${entry}` : entry;
        await this.scanDirectory(fullPath, routes, newBasePath, seen);
      } else if (entry.endsWith('.ts') || entry.endsWith('.js')) {
        // Skip excluded files (test files, etc.)
        if (this.isExcluded(fullPath)) {
          continue;
        }
        const routePath = relative(this.routesDir, fullPath)
          .replace(/\.(ts|js)$/, '')
          .split(sep)
          .join('/');

        try {
          // Each route file is imported exactly once per scan and the module
          // namespace is kept on every GeneratedRoute so consumers (Vector)
          // never re-import it (dev reloads restart a fresh child process).
          const module = await import(toFileUrl(fullPath));

          if (isRouteGroup(module.default)) {
            this.collectRouteGroup(routes, 'default', fullPath, module.default, module);
          } else if (isRouteDefinition(module.default)) {
            routes.push({
              name: 'default',
              path: fullPath,
              method: module.default.options.method,
              options: module.default.options,
              module,
            });
          } else if (isLegacyRouteEntry(module.default)) {
            routes.push(legacyRoute('default', fullPath, module.default, module));
          } else if (typeof module.default === 'function') {
            routes.push({
              name: 'default',
              path: fullPath,
              method: 'GET',
              options: {
                method: 'GET',
                path: `/${routePath}`,
                expose: true,
              },
              module,
            });
          }

          for (const [name, value] of Object.entries(module)) {
            if (name === 'default') continue;

            if (isRouteGroup(value)) {
              this.collectRouteGroup(routes, name, fullPath, value, module);
            } else if (isRouteDefinition(value)) {
              routes.push({
                name,
                path: fullPath,
                method: value.options.method,
                options: value.options,
                module,
              });
            } else if (isLegacyRouteEntry(value)) {
              routes.push(legacyRoute(name, fullPath, value, module));
            }
          }
        } catch (error) {
          // Collected (not swallowed): Vector logs in development and throws at startup otherwise.
          this.scanErrors.push({ path: fullPath, error });
        }
      }
    }
  }
}
