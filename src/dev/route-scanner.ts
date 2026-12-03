import { existsSync, promises as fs, realpathSync } from 'node:fs';
import { join, relative, resolve, sep } from 'node:path';
import type { GeneratedRoute } from '../types';
import { DEFAULT_EXCLUDE_PATTERNS, toRegExp } from '../utils/glob-matcher';
import { logger } from '../utils/logger';

/** A route file that failed to import during `scan()`, kept for fail-fast startup (VEC-15). */
export interface RouteScanError {
  path: string;
  error: unknown;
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
      if ((error as any).code === 'ENOENT') {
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

  private async scanDirectory(
    dir: string,
    routes: GeneratedRoute[],
    basePath: string,
    seen: Set<string>
  ): Promise<void> {
    const entries = await fs.readdir(dir);

    for (const entry of entries) {
      const fullPath = join(dir, entry);
      const stats = await fs.stat(fullPath);

      if (stats.isDirectory()) {
        // Track realpaths of visited directories: a symlinked directory that
        // resolves to something already walked is skipped, bounding the walk.
        const real = realpathSync(fullPath);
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
          // Convert Windows paths to URLs for import.
          // Each route file is imported exactly once per scan and the module
          // namespace is kept on every GeneratedRoute so consumers (Vector)
          // never re-import it (dev reloads restart a fresh child process).
          const importPath = process.platform === 'win32' ? `file:///${fullPath.replace(/\\/g, '/')}` : fullPath;

          const module = await import(importPath);

          if (module.default && typeof module.default === 'function') {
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

            // Check for new RouteDefinition format
            if (value && typeof value === 'object' && 'entry' in value && 'options' in value && 'handler' in value) {
              const routeDef = value as any;
              routes.push({
                name,
                path: fullPath,
                method: routeDef.options.method as string,
                options: routeDef.options,
                module,
              });
            }
            // Legacy RouteEntry format support
            else if (Array.isArray(value) && value.length >= 4) {
              const [method, , , path] = value;
              routes.push({
                name,
                path: fullPath,
                method: method as string,
                options: {
                  method: method as string,
                  path: path as string,
                  expose: true,
                },
                module,
              });
            }
          }
        } catch (error) {
          // Collected (not swallowed): Vector logs in development and throws at startup otherwise.
          this.scanErrors.push({ path: fullPath, error });
        }
      }
    }
  }

  enableWatch(callback: () => void) {
    if (typeof Bun !== 'undefined' && Bun.env.NODE_ENV === 'development') {
      logger.info(`Watching for route changes in ${this.routesDir}`);

      setInterval(async () => {
        await callback();
      }, 1000);
    }
  }
}
