import { existsSync, promises as fs, realpathSync } from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { compileExcludePatterns, toRegExp } from '../utils/glob-matcher';

export interface RouteGeneratorOptions {
  /** Routes directory to scan (default: './routes'). */
  routesDir?: string;
  /** Output file path for the generated static route manifest (default: '.vector/routes.generated.ts'). */
  outputPath?: string;
  /** Additive exclude globs (appended to Vector's built-in defaults, matching RouteScanner). */
  routeExcludePatterns?: string[];
  /** Optional output path for a generated compiled entrypoint (e.g. '.vector/entry.generated.ts'). */
  entryOutputPath?: string;
  /** Optional config file path imported by the generated entrypoint (default: 'vector.config.ts'). */
  configPath?: string;
  /** Import specifier used by the generated entrypoint (default: 'vector-framework/static'). */
  vectorImport?: string;
  /** Base working directory for resolving relative paths (default: process.cwd()). */
  cwd?: string;
}

export interface GeneratedRouteFileEntry {
  filePath: string;
  importSpecifier: string;
  defaultPath: string;
}

export interface GeneratedRouteManifestResult {
  outputPath: string;
  routesDir: string;
  files: GeneratedRouteFileEntry[];
  entryOutputPath?: string;
}

function compareCodePoints(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function resolveFromCwd(cwd: string, targetPath: string): string {
  return isAbsolute(targetPath) ? targetPath : resolve(cwd, targetPath);
}

function resolveCanonicalPath(targetPath: string): string {
  try {
    return realpathSync(targetPath);
  } catch {
    return resolve(targetPath);
  }
}

function toImportSpecifier(targetFile: string, fromDir: string, stripTsJsExt = true): string {
  const canonicalFromDir = resolveCanonicalPath(fromDir);
  const canonicalTarget = resolveCanonicalPath(targetFile);
  let normalized = relative(canonicalFromDir, canonicalTarget).split(sep).join('/');
  if (stripTsJsExt) {
    normalized = normalized.replace(/\.(ts|js)$/, '');
  }
  if (normalized.startsWith('.') || normalized.startsWith('/')) {
    return normalized;
  }
  return `./${normalized}`;
}

function isExcludedPath(routesDir: string, filePath: string, excludeRegexps: readonly RegExp[]): boolean {
  const relativePath = relative(routesDir, filePath).split(sep).join('/');
  const filename = relativePath.split('/').pop() || '';

  const segments = relativePath.split('/');
  const candidates: string[] = [relativePath, filename];
  let prefix = '';
  for (const segment of segments) {
    prefix = prefix ? `${prefix}/${segment}` : segment;
    candidates.push(prefix);
  }

  return excludeRegexps.some((regex) => candidates.some((candidate) => regex.test(candidate)));
}

async function walkRouteDir(
  routesDir: string,
  dir: string,
  files: string[],
  seen: Set<string>,
  excludeRegexps: readonly RegExp[]
): Promise<void> {
  const entries = (await fs.readdir(dir)).sort(compareCodePoints);

  for (const entry of entries) {
    const fullPath = join(dir, entry);
    let stats;
    try {
      stats = await fs.stat(fullPath);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException | null)?.code;
      if (code === 'ENOENT' || code === 'ELOOP') {
        continue;
      }
      throw error;
    }

    if (stats.isDirectory()) {
      if (isExcludedPath(routesDir, fullPath, excludeRegexps)) {
        continue;
      }
      let real: string;
      try {
        real = await fs.realpath(fullPath);
      } catch (error) {
        const code = (error as NodeJS.ErrnoException | null)?.code;
        if (code === 'ENOENT' || code === 'ELOOP') {
          continue;
        }
        throw error;
      }
      if (seen.has(real)) {
        continue;
      }
      seen.add(real);
      await walkRouteDir(routesDir, fullPath, files, seen, excludeRegexps);
    } else if (entry.endsWith('.ts') || entry.endsWith('.js')) {
      if (isExcludedPath(routesDir, fullPath, excludeRegexps)) {
        continue;
      }
      files.push(fullPath);
    }
  }
}

/**
 * Pure filesystem route file scanner (no `import()` of user modules).
 * Mirrors `RouteScanner`'s directory walk, symlink-loop protection, and glob
 * exclusions while sorting lexicographically for deterministic manifest output.
 */
export async function scanRouteFiles(routesDir: string, routeExcludePatterns?: string[]): Promise<string[]> {
  if (!existsSync(routesDir)) {
    return [];
  }

  let rootRealPath: string;
  try {
    rootRealPath = await fs.realpath(routesDir);
  } catch {
    return [];
  }

  const excludeRegexps = compileExcludePatterns(routeExcludePatterns).map(toRegExp);
  const files: string[] = [];
  await walkRouteDir(routesDir, routesDir, files, new Set([rootRealPath]), excludeRegexps);
  return files;
}

/**
 * Generates deterministic static route manifests (`.vector/routes.generated.ts`)
 * and optional compiled entrypoints (`.vector/entry.generated.ts`) using namespace
 * imports so duplicate export names across controllers never collide and route
 * modules are never imported at generation time.
 */
export class RouteGenerator {
  private readonly defaultOptions: RouteGeneratorOptions;

  constructor(options: string | RouteGeneratorOptions = {}) {
    this.defaultOptions = typeof options === 'string' ? { outputPath: options } : { ...options };
  }

  async generate(overrides: RouteGeneratorOptions = {}): Promise<GeneratedRouteManifestResult> {
    const merged: RouteGeneratorOptions = { ...this.defaultOptions, ...overrides };
    const cwd = merged.cwd ? resolve(merged.cwd) : process.cwd();
    const routesDir = resolveFromCwd(cwd, merged.routesDir || './routes');
    const outputPath = resolveFromCwd(cwd, merged.outputPath || '.vector/routes.generated.ts');

    const rawFiles = await scanRouteFiles(routesDir, merged.routeExcludePatterns);
    const outputDir = dirname(outputPath);
    await fs.mkdir(outputDir, { recursive: true });

    const files: GeneratedRouteFileEntry[] = rawFiles.map((filePath) => {
      const routePath = relative(routesDir, filePath)
        .replace(/\.(ts|js)$/, '')
        .split(sep)
        .join('/');
      return {
        filePath,
        importSpecifier: toImportSpecifier(filePath, outputDir, true),
        defaultPath: `/${routePath}`,
      };
    });

    const manifestSource = this.renderRoutesManifest(files);
    await fs.writeFile(outputPath, manifestSource, 'utf-8');

    let entryOutputPath: string | undefined;
    if (merged.entryOutputPath) {
      entryOutputPath = resolveFromCwd(cwd, merged.entryOutputPath);
      const entryDir = dirname(entryOutputPath);
      await fs.mkdir(entryDir, { recursive: true });

      const configPathCandidate = resolveFromCwd(cwd, merged.configPath || 'vector.config.ts');
      const configImportSpecifier = existsSync(configPathCandidate)
        ? toImportSpecifier(configPathCandidate, entryDir, true)
        : null;
      const routesImportSpecifier = toImportSpecifier(outputPath, entryDir, true);
      const vectorImport = merged.vectorImport || 'vector-framework/static';

      const entrySource = this.renderCompiledEntrypoint({
        vectorImport,
        configImportSpecifier,
        routesImportSpecifier,
      });
      await fs.writeFile(entryOutputPath, entrySource, 'utf-8');
    }

    return {
      outputPath,
      routesDir,
      files,
      entryOutputPath,
    };
  }

  private renderRoutesManifest(files: readonly GeneratedRouteFileEntry[]): string {
    const imports = files.map(
      (entry, index) => `import * as route_${index} from ${JSON.stringify(entry.importSpecifier)};`
    );
    const routeEntries = files.map(
      (entry, index) => `  { defaultPath: ${JSON.stringify(entry.defaultPath)}, module: route_${index} },`
    );

    const lines: string[] = [
      '// This file is auto-generated by Vector. Do not edit manually.',
      '// Re-generate with: vector generate',
      '',
    ];

    if (imports.length > 0) {
      lines.push(...imports, '');
    }

    lines.push(
      'export interface GeneratedStaticRouteModule {',
      '  readonly defaultPath: string;',
      '  readonly module: Record<string, unknown>;',
      '}',
      ''
    );

    if (routeEntries.length > 0) {
      lines.push('export const routes: readonly GeneratedStaticRouteModule[] = [', ...routeEntries, '];');
    } else {
      lines.push('export const routes: readonly GeneratedStaticRouteModule[] = [];');
    }

    lines.push('', 'export default routes;', '');
    return lines.join('\n');
  }

  private renderCompiledEntrypoint(params: {
    vectorImport: string;
    configImportSpecifier: string | null;
    routesImportSpecifier: string;
  }): string {
    const { vectorImport, configImportSpecifier, routesImportSpecifier } = params;
    const lines: string[] = [
      '// This file is auto-generated by Vector. Do not edit manually.',
      '// Re-generate with: vector generate --entry',
      '',
      `import { type StartedVectorApp, type StartVectorOptions, startVector } from ${JSON.stringify(vectorImport)};`,
    ];

    if (configImportSpecifier) {
      lines.push(`import userConfig from ${JSON.stringify(configImportSpecifier)};`);
    }

    lines.push(`import { routes } from ${JSON.stringify(routesImportSpecifier)};`, '');

    if (!configImportSpecifier) {
      lines.push('const userConfig = {};', '');
    }

    lines.push(
      'export function startCompiledVector(',
      '  overrides: Partial<StartVectorOptions> = {}',
      '): Promise<StartedVectorApp> {',
      '  const mergedConfig = overrides.config ? { ...userConfig, ...overrides.config } : userConfig;',
      '  return startVector({',
      '    routes,',
      '    ...overrides,',
      '    config: mergedConfig,',
      '  });',
      '}',
      '',
      'if (import.meta.main) {',
      '  const app = await startCompiledVector();',
      '  const shutdown = async () => {',
      '    try {',
      '      await app.shutdown();',
      '    } finally {',
      '      process.exit(0);',
      '    }',
      '  };',
      "  process.on('SIGINT', () => {",
      '    void shutdown();',
      '  });',
      "  process.on('SIGTERM', () => {",
      '    void shutdown();',
      '  });',
      '}',
      ''
    );

    return lines.join('\n');
  }
}

export function generateStaticRouteManifest(
  options: RouteGeneratorOptions = {}
): Promise<GeneratedRouteManifestResult> {
  return new RouteGenerator(options).generate();
}
