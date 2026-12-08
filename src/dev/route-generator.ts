import { existsSync, promises as fs, realpathSync } from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { readStaticConfigMetadata, shouldIncludeCheckpointGateway } from '../cli/static-config-extract';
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
  /**
   * Optional checkpoint subpath import specifier used when checkpoints are enabled
   * (defaults to deriving from `vectorImport`, e.g. 'vector-framework/checkpoint').
   */
  checkpointImport?: string;
  /**
   * Explicitly force including or omitting the opt-in checkpoint gateway import in the
   * generated entrypoint. When omitted, auto-detected statically from `configPath`.
   */
  includeCheckpointGateway?: boolean;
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

const WINDOWS_DRIVE_PREFIX_RE = /^[A-Za-z]:\//;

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

/**
 * Normalizes a `path.relative()` result into a valid ESM import specifier across
 * POSIX and Windows (including cross-drive paths such as `D:\routes\foo.ts`).
 */
export function normalizeRelativeImportSpecifier(relPath: string, stripTsJsExt = true, pathSep: string = sep): string {
  let normalized = pathSep === '\\' ? relPath.replace(/\\/g, '/') : relPath;
  if (stripTsJsExt) {
    normalized = normalized.replace(/\.(ts|js)$/, '');
  }
  if (normalized.startsWith('.') || normalized.startsWith('/') || WINDOWS_DRIVE_PREFIX_RE.test(normalized)) {
    return normalized;
  }
  return `./${normalized}`;
}

/**
 * Derives the matching `vector-framework/checkpoint` import specifier from `vectorImport`,
 * preserving relative/absolute local source or dist paths (e.g. `./src/static.ts` ->
 * `./src/checkpoint/index.ts`, `../src/static` -> `../src/checkpoint`, `/repo/dist/static.js` ->
 * `/repo/dist/checkpoint/index.js`).
 */
export function resolveCheckpointImportSpecifier(vectorImport: string): string {
  const normalized = vectorImport.replace(/\\/g, '/');
  const isPathSpecifier =
    normalized.startsWith('./') ||
    normalized.startsWith('../') ||
    normalized.startsWith('/') ||
    WINDOWS_DRIVE_PREFIX_RE.test(normalized);

  if (!isPathSpecifier) {
    if (normalized === 'vector-framework' || normalized === 'vector-framework/static') {
      return 'vector-framework/checkpoint';
    }
    if (normalized.endsWith('/static')) {
      return `${normalized.slice(0, -'/static'.length)}/checkpoint`;
    }
    return `${normalized.replace(/\/+$/, '')}/checkpoint`;
  }

  const match = /^(.*)\/(?:static|index)(\.[cm]?[jt]s)?$/.exec(normalized);
  if (match) {
    const baseDir = match[1] ?? '';
    const ext = match[2] ?? '';
    if (!ext) {
      return `${baseDir}/checkpoint`;
    }
    const checkpointExt = ext === '.mjs' ? '.js' : ext;
    return `${baseDir}/checkpoint/index${checkpointExt}`;
  }

  return `${normalized.replace(/\/+$/, '')}/checkpoint`;
}

function toImportSpecifier(targetFile: string, fromDir: string, stripTsJsExt = true): string {
  const canonicalFromDir = resolveCanonicalPath(fromDir);
  const canonicalTarget = resolveCanonicalPath(targetFile);
  const rel = relative(canonicalFromDir, canonicalTarget);
  return normalizeRelativeImportSpecifier(rel, stripTsJsExt, sep);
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
    const entryOutputPath = merged.entryOutputPath ? resolveFromCwd(cwd, merged.entryOutputPath) : undefined;

    const outputDir = dirname(outputPath);
    await fs.mkdir(outputDir, { recursive: true });
    if (entryOutputPath) {
      await fs.mkdir(dirname(entryOutputPath), { recursive: true });
    }

    // Never self-import generated output files if the caller placed `--out` or `--entry` inside `routesDir`.
    const selfPaths = new Set<string>([resolveCanonicalPath(outputPath)]);
    if (entryOutputPath) {
      selfPaths.add(resolveCanonicalPath(entryOutputPath));
    }

    const rawFiles = (await scanRouteFiles(routesDir, merged.routeExcludePatterns)).filter(
      (filePath) => !selfPaths.has(resolveCanonicalPath(filePath))
    );

    // Track stems that have both `.ts` and `.js` siblings so we preserve explicit extensions on collisions.
    const stemCounts = new Map<string, number>();
    for (const filePath of rawFiles) {
      const stem = resolveCanonicalPath(filePath).replace(/\.(ts|js)$/, '');
      stemCounts.set(stem, (stemCounts.get(stem) ?? 0) + 1);
    }

    const files: GeneratedRouteFileEntry[] = rawFiles.map((filePath) => {
      const routePath = relative(routesDir, filePath)
        .replace(/\.(ts|js)$/, '')
        .split(sep)
        .join('/');
      const stem = resolveCanonicalPath(filePath).replace(/\.(ts|js)$/, '');
      const hasStemCollision = (stemCounts.get(stem) ?? 0) > 1;
      return {
        filePath,
        importSpecifier: toImportSpecifier(filePath, outputDir, !hasStemCollision),
        defaultPath: `/${routePath}`,
      };
    });

    const manifestSource = this.renderRoutesManifest(files);
    await fs.writeFile(outputPath, manifestSource, 'utf-8');

    if (entryOutputPath) {
      const entryDir = dirname(entryOutputPath);
      const configPathCandidate = resolveFromCwd(cwd, merged.configPath || 'vector.config.ts');
      const configImportSpecifier = existsSync(configPathCandidate)
        ? toImportSpecifier(configPathCandidate, entryDir, true)
        : null;
      const routesImportSpecifier = toImportSpecifier(outputPath, entryDir, true);
      const vectorImport = merged.vectorImport || 'vector-framework/static';
      const includeCheckpointGateway =
        merged.includeCheckpointGateway !== undefined
          ? merged.includeCheckpointGateway
          : configImportSpecifier !== null
            ? shouldIncludeCheckpointGateway(readStaticConfigMetadata(configPathCandidate, cwd))
            : false;
      const checkpointImport = includeCheckpointGateway
        ? merged.checkpointImport || resolveCheckpointImportSpecifier(vectorImport)
        : null;

      const entrySource = this.renderCompiledEntrypoint({
        vectorImport,
        checkpointImport,
        configImportSpecifier,
        // Project-relative, so the generated file stays the same on every machine.
        configLabel: relative(cwd, configPathCandidate).split(sep).join('/'),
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
    checkpointImport: string | null;
    configImportSpecifier: string | null;
    configLabel: string;
    routesImportSpecifier: string;
  }): string {
    const { vectorImport, checkpointImport, configImportSpecifier, configLabel, routesImportSpecifier } = params;
    const vectorTypeImports = configImportSpecifier
      ? [
          '  type DefaultVectorTypes,',
          '  type StartedVectorApp,',
          '  type StartVectorConfigInput,',
          '  type StartVectorOptions,',
          '  startVector,',
          '  type VectorConfig,',
          '  type VectorConfigSchema,',
          '  type VectorTypes,',
        ]
      : [
          '  type DefaultVectorTypes,',
          '  type StartedVectorApp,',
          '  type StartVectorConfigInput,',
          '  type StartVectorOptions,',
          '  startVector,',
        ];

    const lines: string[] = [
      '// This file is auto-generated by Vector. Do not edit manually.',
      '// Re-generate with: vector generate --entry',
      '',
    ];

    if (checkpointImport) {
      lines.push(`import { createCheckpointGateway } from ${JSON.stringify(checkpointImport)};`);
    }

    lines.push('import {', ...vectorTypeImports, `} from ${JSON.stringify(vectorImport)};`);

    if (configImportSpecifier) {
      lines.push(`import * as userConfigModule from ${JSON.stringify(configImportSpecifier)};`);
    }

    lines.push(`import { routes } from ${JSON.stringify(routesImportSpecifier)};`, '');

    if (configImportSpecifier) {
      // Fail closed with the same checks and messages as `ConfigLoader.load()` (VEC-90): without a
      // config object the app would run with no auth or middleware.
      const notAConfig = `Config file ${configLabel} must default-export a config object`;
      lines.push(
        'type RawUserConfig = typeof userConfigModule extends { default: infer D } ? D : unknown;',
        '',
        'type InferConfigTypes<TConfig> = TConfig extends VectorConfigSchema<infer T>',
        '  ? T',
        '  : TConfig extends Partial<VectorConfig<infer T>>',
        '    ? T',
        '    : DefaultVectorTypes;',
        '',
        'type CompiledVectorTypes = InferConfigTypes<RawUserConfig> extends VectorTypes',
        '  ? InferConfigTypes<RawUserConfig>',
        '  : DefaultVectorTypes;',
        '',
        'const rawUserConfig: unknown = (userConfigModule as { default?: unknown }).default;',
        "if (rawUserConfig === null || typeof rawUserConfig !== 'object' || Array.isArray(rawUserConfig)) {",
        `  throw new Error(${JSON.stringify(notAConfig)});`,
        '}',
        "if (typeof (rawUserConfig as { then?: unknown }).then === 'function') {",
        `  throw new Error(${JSON.stringify(`${notAConfig}, not a Promise: await it at the top level (export default await ...)`)});`,
        '}',
        'const staticConfig = rawUserConfig as StartVectorConfigInput<CompiledVectorTypes>;',
        ''
      );
    } else {
      lines.push(
        'type CompiledVectorTypes = DefaultVectorTypes;',
        'const staticConfig: StartVectorConfigInput<CompiledVectorTypes> = {};',
        ''
      );
    }

    lines.push(
      'export function startCompiledVector(',
      '  overrides: Partial<StartVectorOptions<CompiledVectorTypes>> = {}',
      '): Promise<StartedVectorApp<CompiledVectorTypes>> {',
      '  const mergedConfig: StartVectorConfigInput<CompiledVectorTypes> = overrides.config',
      '    ? { ...staticConfig, ...overrides.config }',
      '    : staticConfig;',
      '  return startVector<CompiledVectorTypes>({',
      '    routes,',
      ...(checkpointImport ? ['    checkpointGateway: createCheckpointGateway,'] : []),
      '    ...overrides,',
      '    config: mergedConfig,',
      '  });',
      '}',
      '',
      'if (import.meta.main) {',
      '  // As `vector start`: exit 128 + N once the shutdown (hooks included) is done, 1 if it takes',
      '  // longer than shutdownTimeoutMs, and 128 + N at once on a second signal. The handlers are',
      '  // installed before the server starts: a signal during startup (the `startup` hook included)',
      '  // waits for it to finish and then shuts down, instead of killing the process.',
      '  const configuredTimeout: unknown = (staticConfig as { shutdownTimeoutMs?: unknown }).shutdownTimeoutMs;',
      '  // An invalid value fails startup; until then the default bounds a shutdown.',
      '  const shutdownTimeoutMs =',
      "    typeof configuredTimeout === 'number' &&",
      '    Number.isInteger(configuredTimeout) &&',
      '    configuredTimeout >= 1 &&',
      '    configuredTimeout <= 2_147_483_647',
      '      ? configuredTimeout',
      '      : 10_000;',
      '  let shuttingDown = false;',
      '  const shutdown = async (signalCode: number) => {',
      '    if (shuttingDown) {',
      '      process.exit(signalCode);',
      '    }',
      '    shuttingDown = true;',
      '    setTimeout(() => {',
      '      console.error(`[vector] Graceful shutdown did not finish within ${shutdownTimeoutMs}ms; forcing exit`);',
      '      process.exit(1);',
      '    }, shutdownTimeoutMs);',
      '    try {',
      '      await (await starting).shutdown();',
      '      process.exit(signalCode);',
      '    } catch (error) {',
      "      console.error('[vector] Graceful shutdown failed:', error);",
      '      process.exit(1);',
      '    }',
      '  };',
      "  process.on('SIGINT', () => {",
      '    void shutdown(130);',
      '  });',
      "  process.on('SIGTERM', () => {",
      '    void shutdown(143);',
      '  });',
      '  // The handlers above run on a later turn of the event loop, after `starting` is set.',
      '  const starting = startCompiledVector();',
      '  const app = await starting;',
      '  if (!shuttingDown) {',
      '    console.log(`Listening on http://${app.config.hostname}:${app.config.port}`);',
      '  }',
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
