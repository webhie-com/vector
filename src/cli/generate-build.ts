import { existsSync } from 'node:fs';
import { isAbsolute, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { ConfigLoader } from '../core/config-loader';
import { RouteGenerator } from '../dev/route-generator';
import { type BunCompilerCapabilities, buildCompileArgs, detectBunAotSupport } from '../utils/bun-compiler';
import { readStaticConfigMetadata } from './static-config-extract';

export interface BuildSpawnResult {
  exitCode: number;
}

export type BuildSpawnFn = (cmd: string[], options: { cwd: string }) => BuildSpawnResult | Promise<BuildSpawnResult>;

export interface GenerateBuildCliDeps {
  log?: (message: string, level?: 'info' | 'error') => void;
  cwd?: string;
  bunExecPath?: string;
  spawn?: BuildSpawnFn;
  /** Optional injectable Bun compiler capabilities (for deterministic unit tests). */
  capabilities?: BunCompilerCapabilities;
}

const GENERATE_USAGE = `
Usage: vector generate [options]

Generates a deterministic static route manifest (.vector/routes.generated.ts)
without importing route modules at generation time.

Options:
  -c, --config <path>         Path to config file (default: vector.config.ts)
  -r, --routes <dir>          Routes directory (overrides config routesDir)
  -o, --out <path>            Output path for routes manifest (default: .vector/routes.generated.ts)
  -e, --exclude <glob>        Additional exclude glob pattern (repeatable)
      --entry [path]          Also generate a compiled entrypoint (default: .vector/entry.generated.ts)
      --vector-import <spec>  Import specifier for generated entrypoint (default: vector-framework/static)
  -h, --help                  Show this help and exit
`;

const BUILD_USAGE = `
Usage: vector build [entry] [options] [-- <extra bun build flags>]

Generates the static route manifest and builds a standalone binary with \`bun build --compile\`.

Options:
  -c, --config <path>         Path to config file (default: vector.config.ts)
  -r, --routes <dir>          Routes directory (overrides config routesDir)
  -o, --outfile <path>        Output executable/bundle path (default: dist/server)
      --routes-out <path>     Generated routes manifest path (default: .vector/routes.generated.ts)
      --entry <path>          Custom entrypoint file (e.g. ./src/api.ts)
      --entry-out <path>      Generated entrypoint path when no custom entry is given (default: .vector/entry.generated.ts)
  -e, --exclude <glob>        Additional exclude glob pattern (repeatable)
      --compile               Compile standalone executable (default: true; use --no-compile to bundle JS only)
      --aot                   Pass --aot to bun build
      --trim                  Pass --trim to bun build
      --disallow-code-generation-from-strings
                              Pass --disallow-code-generation-from-strings to bun build
      --vector-import <spec>  Import specifier for generated entrypoint (default: vector-framework/static)
  -h, --help                  Show this help and exit

Extra flags (e.g. --external sharp, --asset ./public, --aot-allow-code-from-disk)
are forwarded directly to \`bun build\`.
`;

const COMPILE_USAGE = `
Usage: vector compile [entry] [options] [-- <extra bun compile flags>]

Generates the static route manifest and compiles a standalone executable using Bun's compiler
(\`bun compile\` / \`bun build --compile --aot\` on AOT-capable Bun, falling back to
\`bun build --compile\` on stable Bun).

Options:
  -c, --config <path>         Path to config file (default: vector.config.ts)
  -r, --routes <dir>          Routes directory (overrides config routesDir)
  -o, --outfile <path>        Output executable path (default: dist/server)
      --out <path>            Generated routes manifest path (default: .vector/routes.generated.ts)
      --routes-out <path>     Alias for --out
      --entry <path>          Custom entrypoint file (e.g. ./src/api.ts)
      --entry-out <path>      Generated entrypoint path when no custom entry is given (default: .vector/entry.generated.ts)
  -e, --exclude <glob>        Additional exclude glob pattern (repeatable)
      --aot / --no-aot        Require Bun AOT mode (--aot) or force non-AOT \`bun build --compile\` (--no-aot)
      --record-order          Record AOT execution order profile (--aot-record-order; requires AOT Bun)
      --order <file>          Apply execution order profile (--order on AOT Bun, --bytecode --format esm --bytecode-order on stable Bun)
      --explain[=<val>]       Emit AOT compiler explanations (requires AOT Bun)
      --vector-import <spec>  Import specifier for generated entrypoint (default: vector-framework/static)
  -h, --help                  Show this help and exit

Extra flags (e.g. --external sharp, --asset ./public, --minify, --target bun-linux-x64)
are forwarded directly to Bun's compiler.
`;

/**
 * Known `bun build` flags that consume the following argv token as a value when passed
 * without `=`. Identifying them prevents their argument from being misread as a positional
 * entrypoint while still allowing boolean forwarded flags like `--minify` before `[entry]`.
 */
const BUN_BUILD_VALUE_FLAGS = new Set([
  '--external',
  '--allow-unresolved',
  '--asset',
  '--outdir',
  '--target',
  '--format',
  '--root',
  '--min-chunk-size',
  '--public-path',
  '--define',
  '--loader',
  '--naming',
  '--entry-naming',
  '--chunk-naming',
  '--asset-naming',
  '--conditions',
  '--env',
  '--jsx',
  '--jsx-factory',
  '--jsx-fragment',
  '--jsx-import-source',
  '--jsx-runtime',
  '--tsconfig-override',
  '--banner',
  '--footer',
  '--drop',
  '--feature',
  '--metafile',
  '--metafile-md',
  '--packages',
  '--compile-exec-argv',
  '--compile-executable-path',
  '--bytecode-order',
  '--bytecode-depth',
  '--compile-jit-policy',
  '--windows-icon',
  '--windows-title',
  '--windows-publisher',
  '--windows-version',
  '--windows-description',
  '--windows-copyright',
]);

function defaultLog(message: string, level: 'info' | 'error' = 'info'): void {
  if (level === 'error') {
    console.error(message);
    return;
  }
  console.log(message);
}

function defaultSpawn(cmd: string[], options: { cwd: string }): BuildSpawnResult {
  const result = Bun.spawnSync(cmd, {
    cwd: options.cwd,
    stdout: 'inherit',
    stderr: 'inherit',
  });
  return { exitCode: result.exitCode };
}

interface ResolvedRouteGenConfig {
  routesDir: string;
  routeExcludePatterns?: string[];
}

async function resolveRouteGenConfig(params: {
  configPath?: string;
  cliRoutesDir?: string;
  cliExcludePatterns?: string[];
  cwd: string;
}): Promise<ResolvedRouteGenConfig> {
  const { configPath, cliRoutesDir, cliExcludePatterns, cwd } = params;
  const staticMeta = readStaticConfigMetadata(configPath, cwd);

  // If the user explicitly passed `--config <path>`, fail loudly when that file does not exist
  // instead of silently compiling with empty default config.
  if (configPath !== undefined && !staticMeta.exists) {
    throw new Error(`Config file not found: ${configPath}`);
  }

  let routesDir = cliRoutesDir ?? staticMeta.routesDir;
  let configExcludes = staticMeta.routeExcludePatterns;

  // Only fall back to dynamically loading the config file when a needed field is
  // explicitly present as a non-literal expression in the config source and was not
  // supplied via CLI flags (`--routes` / `--exclude`).
  const hasCliExcludes = (cliExcludePatterns?.length ?? 0) > 0;
  const needsDynamicRoutesDir = cliRoutesDir === undefined && staticMeta.routesDirDynamic;
  const needsDynamicExcludes = !hasCliExcludes && staticMeta.routeExcludePatternsDynamic;

  if (staticMeta.exists && (needsDynamicRoutesDir || needsDynamicExcludes)) {
    const loader = new ConfigLoader(staticMeta.resolvedPath);
    let loaded;
    try {
      loaded = await loader.load();
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      throw new Error(
        `Failed to evaluate dynamic config in ${staticMeta.resolvedPath}: ${msg}. Pass --routes / --exclude explicitly if needed.`
      );
    }
    if (loader.getConfigSource() !== 'user') {
      const neededFlags: string[] = [];
      if (needsDynamicRoutesDir) neededFlags.push('--routes <dir>');
      if (needsDynamicExcludes) neededFlags.push('--exclude <glob>');
      throw new Error(
        `Failed to evaluate dynamic config in ${staticMeta.resolvedPath}. Fix the config error or pass ${neededFlags.join(' and ')} explicitly.`
      );
    }
    if (needsDynamicRoutesDir && loaded.routesDir) {
      routesDir = loaded.routesDir;
    }
    if (needsDynamicExcludes && loaded.routeExcludePatterns) {
      configExcludes = loaded.routeExcludePatterns;
    }
  }

  const combinedExcludes = [...(configExcludes ?? []), ...(cliExcludePatterns ?? [])];

  return {
    routesDir: routesDir || './routes',
    routeExcludePatterns: combinedExcludes.length > 0 ? combinedExcludes : undefined,
  };
}

/**
 * Preprocesses optional `--entry [path]` so both bare `--entry` and `--entry ./path.ts`
 * (or `--entry=./path.ts`) work cleanly with strict `parseArgs`.
 */
function preprocessGenerateArgs(argv: string[]): { normalizedArgs: string[]; entryOutputPath?: string } {
  const normalizedArgs: string[] = [];
  let entryOutputPath: string | undefined;

  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i] ?? '';
    if (token === '--entry') {
      const next = argv[i + 1];
      if (next && !next.startsWith('-')) {
        entryOutputPath = next;
        i += 1;
      } else {
        entryOutputPath = '.vector/entry.generated.ts';
      }
      continue;
    }
    if (token.startsWith('--entry=')) {
      const value = token.slice('--entry='.length);
      entryOutputPath = value.length > 0 ? value : '.vector/entry.generated.ts';
      continue;
    }
    normalizedArgs.push(token);
  }

  return { normalizedArgs, entryOutputPath };
}

export async function runGenerateCli(argv: string[], deps: GenerateBuildCliDeps = {}): Promise<number> {
  const log = deps.log ?? defaultLog;
  const cwd = deps.cwd ? resolve(deps.cwd) : process.cwd();
  const { normalizedArgs, entryOutputPath: preprocessedEntryPath } = preprocessGenerateArgs(argv);

  let values: {
    config?: string;
    routes?: string;
    out?: string;
    exclude?: string[];
    'entry-out'?: string;
    'vector-import'?: string;
    help?: boolean;
  };
  let positionals: string[];

  try {
    ({ values, positionals } = parseArgs({
      args: normalizedArgs,
      options: {
        config: { type: 'string', short: 'c' },
        routes: { type: 'string', short: 'r' },
        out: { type: 'string', short: 'o', default: '.vector/routes.generated.ts' },
        exclude: { type: 'string', short: 'e', multiple: true, default: [] },
        'entry-out': { type: 'string' },
        'vector-import': { type: 'string' },
        help: { type: 'boolean', short: 'h', default: false },
      },
      strict: true,
      allowPositionals: true,
    }));
  } catch (error) {
    log(`Error: ${error instanceof Error ? error.message : String(error)}`, 'error');
    log(GENERATE_USAGE, 'error');
    return 2;
  }

  if (values.help) {
    log(GENERATE_USAGE);
    return 0;
  }

  if (positionals.length > 0) {
    log(`Error: unexpected argument: ${positionals[0]}`, 'error');
    log(GENERATE_USAGE, 'error');
    return 2;
  }

  try {
    const resolvedConfig = await resolveRouteGenConfig({
      configPath: values.config,
      cliRoutesDir: values.routes,
      cliExcludePatterns: values.exclude,
      cwd,
    });

    const entryOutputPath = values['entry-out'] ?? preprocessedEntryPath;
    const generator = new RouteGenerator({
      cwd,
      routesDir: resolvedConfig.routesDir,
      outputPath: values.out ?? '.vector/routes.generated.ts',
      routeExcludePatterns: resolvedConfig.routeExcludePatterns,
      entryOutputPath,
      configPath: values.config,
      vectorImport: values['vector-import'],
    });

    const result = await generator.generate();
    log(`Generated ${result.outputPath} (${result.files.length} route module${result.files.length === 1 ? '' : 's'})`);
    if (result.entryOutputPath) {
      log(`Generated ${result.entryOutputPath}`);
    }
    return 0;
  } catch (error) {
    log(`Error: ${error instanceof Error ? error.message : String(error)}`, 'error');
    return 1;
  }
}

interface ParsedBuildArgs {
  help: boolean;
  configPath?: string;
  routesDir?: string;
  outfile: string;
  outfileExplicit: boolean;
  routesOut: string;
  customEntry?: string;
  entryOut: string;
  exclude: string[];
  compile: boolean;
  aot: boolean;
  trim: boolean;
  disallowCodeGenFromStrings: boolean;
  vectorImport?: string;
  forwardedFlags: string[];
}

function readNextOptionValue(argv: string[], index: number, flagName: string): { value: string; nextIndex: number } {
  const next = argv[index + 1];
  if (next === undefined || next.length === 0) {
    throw new Error(`Option '${flagName}' requires a non-empty value`);
  }
  return { value: next, nextIndex: index + 1 };
}

function readEqualsOptionValue(token: string, prefix: string, flagName: string): string {
  const value = token.slice(prefix.length);
  if (value.length === 0) {
    throw new Error(`Option '${flagName}' requires a non-empty value`);
  }
  return value;
}

function parseBooleanOptionValue(raw: string, flagName: string): boolean {
  if (raw === 'true') {
    return true;
  }
  if (raw === 'false') {
    return false;
  }
  throw new Error(`Invalid boolean value for '${flagName}': '${raw}' (expected 'true' or 'false')`);
}

export function parseBuildCliArgs(
  argv: string[]
): { ok: true; args: ParsedBuildArgs } | { ok: false; message: string } {
  const parsed: ParsedBuildArgs = {
    help: false,
    outfile: 'dist/server',
    outfileExplicit: false,
    routesOut: '.vector/routes.generated.ts',
    entryOut: '.vector/entry.generated.ts',
    exclude: [],
    compile: true,
    aot: false,
    trim: false,
    disallowCodeGenFromStrings: false,
    forwardedFlags: [],
  };

  try {
    for (let i = 0; i < argv.length; i += 1) {
      const token = argv[i] ?? '';

      if (token === '--') {
        parsed.forwardedFlags.push(...argv.slice(i + 1));
        break;
      }

      if (token === '-h' || token === '--help') {
        parsed.help = true;
        continue;
      }
      if (token === '--compile') {
        parsed.compile = true;
        continue;
      }
      if (token === '--no-compile') {
        parsed.compile = false;
        continue;
      }
      if (token.startsWith('--compile=')) {
        parsed.compile = parseBooleanOptionValue(token.slice('--compile='.length), '--compile');
        continue;
      }
      if (token === '--aot') {
        parsed.aot = true;
        continue;
      }
      if (token === '--no-aot') {
        parsed.aot = false;
        continue;
      }
      if (token.startsWith('--aot=')) {
        parsed.aot = parseBooleanOptionValue(token.slice('--aot='.length), '--aot');
        continue;
      }
      if (token === '--trim') {
        parsed.trim = true;
        continue;
      }
      if (token === '--no-trim') {
        parsed.trim = false;
        continue;
      }
      if (token.startsWith('--trim=')) {
        parsed.trim = parseBooleanOptionValue(token.slice('--trim='.length), '--trim');
        continue;
      }
      if (token === '--disallow-code-generation-from-strings') {
        parsed.disallowCodeGenFromStrings = true;
        continue;
      }
      if (token === '--no-disallow-code-generation-from-strings') {
        parsed.disallowCodeGenFromStrings = false;
        continue;
      }
      if (token.startsWith('--disallow-code-generation-from-strings=')) {
        parsed.disallowCodeGenFromStrings = parseBooleanOptionValue(
          token.slice('--disallow-code-generation-from-strings='.length),
          '--disallow-code-generation-from-strings'
        );
        continue;
      }

      if (token === '-c' || token === '--config') {
        const res = readNextOptionValue(argv, i, token);
        parsed.configPath = res.value;
        i = res.nextIndex;
        continue;
      }
      if (token.startsWith('--config=')) {
        parsed.configPath = readEqualsOptionValue(token, '--config=', '--config');
        continue;
      }

      if (token === '-r' || token === '--routes') {
        const res = readNextOptionValue(argv, i, token);
        parsed.routesDir = res.value;
        i = res.nextIndex;
        continue;
      }
      if (token.startsWith('--routes=')) {
        parsed.routesDir = readEqualsOptionValue(token, '--routes=', '--routes');
        continue;
      }

      if (token === '-o' || token === '--outfile') {
        const res = readNextOptionValue(argv, i, token);
        parsed.outfile = res.value;
        parsed.outfileExplicit = true;
        i = res.nextIndex;
        continue;
      }
      if (token.startsWith('--outfile=')) {
        parsed.outfile = readEqualsOptionValue(token, '--outfile=', '--outfile');
        parsed.outfileExplicit = true;
        continue;
      }

      if (token === '--routes-out') {
        const res = readNextOptionValue(argv, i, token);
        parsed.routesOut = res.value;
        i = res.nextIndex;
        continue;
      }
      if (token.startsWith('--routes-out=')) {
        parsed.routesOut = readEqualsOptionValue(token, '--routes-out=', '--routes-out');
        continue;
      }

      if (token === '--entry') {
        const res = readNextOptionValue(argv, i, token);
        parsed.customEntry = res.value;
        i = res.nextIndex;
        continue;
      }
      if (token.startsWith('--entry=')) {
        parsed.customEntry = readEqualsOptionValue(token, '--entry=', '--entry');
        continue;
      }

      if (token === '--entry-out') {
        const res = readNextOptionValue(argv, i, token);
        parsed.entryOut = res.value;
        i = res.nextIndex;
        continue;
      }
      if (token.startsWith('--entry-out=')) {
        parsed.entryOut = readEqualsOptionValue(token, '--entry-out=', '--entry-out');
        continue;
      }

      if (token === '-e' || token === '--exclude') {
        const res = readNextOptionValue(argv, i, token);
        parsed.exclude.push(res.value);
        i = res.nextIndex;
        continue;
      }
      if (token.startsWith('--exclude=')) {
        parsed.exclude.push(readEqualsOptionValue(token, '--exclude=', '--exclude'));
        continue;
      }

      if (token === '--vector-import') {
        const res = readNextOptionValue(argv, i, token);
        parsed.vectorImport = res.value;
        i = res.nextIndex;
        continue;
      }
      if (token.startsWith('--vector-import=')) {
        parsed.vectorImport = readEqualsOptionValue(token, '--vector-import=', '--vector-import');
        continue;
      }

      if (!token.startsWith('-') && parsed.customEntry === undefined) {
        parsed.customEntry = token;
        continue;
      }

      // Forward any extra bun build flags (e.g. --external sharp, --asset ./public, --minify, --define=FOO=bar)
      parsed.forwardedFlags.push(token);
      if (BUN_BUILD_VALUE_FLAGS.has(token) && i + 1 < argv.length) {
        const nextVal = argv[i + 1];
        if (nextVal !== undefined) {
          parsed.forwardedFlags.push(nextVal);
          i += 1;
        }
      }
    }
  } catch (error) {
    return { ok: false, message: error instanceof Error ? error.message : String(error) };
  }

  return { ok: true, args: parsed };
}

export async function runBuildCli(argv: string[], deps: GenerateBuildCliDeps = {}): Promise<number> {
  const log = deps.log ?? defaultLog;
  const cwd = deps.cwd ? resolve(deps.cwd) : process.cwd();
  const bunExecPath = deps.bunExecPath ?? process.execPath;
  const spawn = deps.spawn ?? defaultSpawn;

  const parsedResult = parseBuildCliArgs(argv);
  if (!parsedResult.ok) {
    log(`Error: ${parsedResult.message}`, 'error');
    log(BUILD_USAGE, 'error');
    return 2;
  }

  const parsed = parsedResult.args;
  if (parsed.help) {
    log(BUILD_USAGE);
    return 0;
  }

  try {
    if (parsed.customEntry !== undefined) {
      const resolvedCustomEntry = isAbsolute(parsed.customEntry)
        ? parsed.customEntry
        : resolve(cwd, parsed.customEntry);
      if (!existsSync(resolvedCustomEntry)) {
        log(`Error: entrypoint not found: ${parsed.customEntry}`, 'error');
        return 1;
      }
    }

    const resolvedConfig = await resolveRouteGenConfig({
      configPath: parsed.configPath,
      cliRoutesDir: parsed.routesDir,
      cliExcludePatterns: parsed.exclude,
      cwd,
    });

    const generator = new RouteGenerator({
      cwd,
      routesDir: resolvedConfig.routesDir,
      outputPath: parsed.routesOut,
      routeExcludePatterns: resolvedConfig.routeExcludePatterns,
      entryOutputPath: parsed.customEntry === undefined ? parsed.entryOut : undefined,
      configPath: parsed.configPath,
      vectorImport: parsed.vectorImport,
    });

    const manifest = await generator.generate();
    log(
      `Generated ${manifest.outputPath} (${manifest.files.length} route module${manifest.files.length === 1 ? '' : 's'})`
    );
    if (manifest.entryOutputPath) {
      log(`Generated ${manifest.entryOutputPath}`);
    }

    const buildEntry = parsed.customEntry ?? manifest.entryOutputPath ?? parsed.entryOut;
    const cmd: string[] = [bunExecPath, 'build'];

    if (parsed.compile) {
      cmd.push('--compile');
    } else {
      const hasTargetFlag = parsed.forwardedFlags.some((flag) => flag === '--target' || flag.startsWith('--target='));
      if (!hasTargetFlag) {
        cmd.push('--target', 'bun');
      }
    }

    if (parsed.aot) {
      cmd.push('--aot');
    }
    if (parsed.trim) {
      cmd.push('--trim');
    }
    if (parsed.disallowCodeGenFromStrings) {
      cmd.push('--disallow-code-generation-from-strings');
    }

    const hasOutdirFlag = parsed.forwardedFlags.some((flag) => flag === '--outdir' || flag.startsWith('--outdir='));
    if (parsed.outfileExplicit || !hasOutdirFlag) {
      cmd.push('--outfile', parsed.outfile);
    }

    cmd.push(...parsed.forwardedFlags);
    cmd.push(buildEntry);

    const buildResult = await spawn(cmd, { cwd });
    return buildResult.exitCode;
  } catch (error) {
    log(`Error: ${error instanceof Error ? error.message : String(error)}`, 'error');
    return 1;
  }
}

export interface ParsedCompileArgs {
  help: boolean;
  configPath?: string;
  routesDir?: string;
  outfile: string;
  routesOut: string;
  customEntry?: string;
  entryOut: string;
  exclude: string[];
  /** `undefined` = auto-detect AOT, `true` = require `--aot`, `false` = force non-AOT (`--no-aot`). */
  aot?: boolean;
  recordOrder: boolean;
  orderFile?: string;
  explain?: boolean | string;
  vectorImport?: string;
  forwardedFlags: string[];
}

function readNextCompileOptionValue(
  argv: string[],
  index: number,
  flagName: string
): { value: string; nextIndex: number } {
  const next = argv[index + 1];
  if (next === undefined || next.length === 0 || next.startsWith('-')) {
    throw new Error(`Option '${flagName}' requires a non-empty value`);
  }
  return { value: next, nextIndex: index + 1 };
}

export function parseCompileCliArgs(
  argv: string[]
): { ok: true; args: ParsedCompileArgs } | { ok: false; message: string } {
  const parsed: ParsedCompileArgs = {
    help: false,
    outfile: 'dist/server',
    routesOut: '.vector/routes.generated.ts',
    entryOut: '.vector/entry.generated.ts',
    exclude: [],
    recordOrder: false,
    forwardedFlags: [],
  };

  try {
    for (let i = 0; i < argv.length; i += 1) {
      const token = argv[i] ?? '';

      if (token === '--') {
        parsed.forwardedFlags.push(...argv.slice(i + 1));
        break;
      }

      if (token === '-h' || token === '--help') {
        parsed.help = true;
        continue;
      }

      if (token === '--outdir' || token.startsWith('--outdir=')) {
        throw new Error(
          "Option '--outdir' is not supported by 'vector compile' (standalone compilation outputs a single executable); use '-o, --outfile <path>' instead."
        );
      }

      if (token === '--no-compile') {
        throw new Error(
          "Option '--no-compile' is not supported by 'vector compile'; use 'vector build --no-compile' to bundle JS without compiling."
        );
      }
      if (token === '--compile') {
        continue;
      }
      if (token.startsWith('--compile=')) {
        const enabled = parseBooleanOptionValue(token.slice('--compile='.length), '--compile');
        if (!enabled) {
          throw new Error(
            "Option '--compile=false' is not supported by 'vector compile'; use 'vector build --no-compile' to bundle JS without compiling."
          );
        }
        continue;
      }

      if (token === '--aot') {
        parsed.aot = true;
        continue;
      }
      if (token === '--no-aot') {
        parsed.aot = false;
        continue;
      }
      if (token.startsWith('--aot=')) {
        parsed.aot = parseBooleanOptionValue(token.slice('--aot='.length), '--aot');
        continue;
      }

      if (token === '--record-order' || token === '--aot-record-order') {
        parsed.recordOrder = true;
        continue;
      }
      if (token === '--no-record-order' || token === '--no-aot-record-order') {
        parsed.recordOrder = false;
        continue;
      }
      if (token.startsWith('--record-order=')) {
        parsed.recordOrder = parseBooleanOptionValue(token.slice('--record-order='.length), '--record-order');
        continue;
      }
      if (token.startsWith('--aot-record-order=')) {
        parsed.recordOrder = parseBooleanOptionValue(token.slice('--aot-record-order='.length), '--aot-record-order');
        continue;
      }

      if (token === '--order' || token === '--aot-order') {
        const res = readNextCompileOptionValue(argv, i, token);
        parsed.orderFile = res.value;
        i = res.nextIndex;
        continue;
      }
      if (token.startsWith('--order=')) {
        parsed.orderFile = readEqualsOptionValue(token, '--order=', '--order');
        continue;
      }
      if (token.startsWith('--aot-order=')) {
        parsed.orderFile = readEqualsOptionValue(token, '--aot-order=', '--aot-order');
        continue;
      }

      if (token === '--explain') {
        parsed.explain = true;
        continue;
      }
      if (token === '--no-explain') {
        parsed.explain = false;
        continue;
      }
      if (token.startsWith('--explain=')) {
        const rawExplain = readEqualsOptionValue(token, '--explain=', '--explain');
        if (rawExplain === 'true') {
          parsed.explain = true;
        } else if (rawExplain === 'false') {
          parsed.explain = false;
        } else {
          parsed.explain = rawExplain;
        }
        continue;
      }

      if (token === '-c' || token === '--config') {
        const res = readNextCompileOptionValue(argv, i, token);
        parsed.configPath = res.value;
        i = res.nextIndex;
        continue;
      }
      if (token.startsWith('--config=')) {
        parsed.configPath = readEqualsOptionValue(token, '--config=', '--config');
        continue;
      }
      if (token.startsWith('-c=')) {
        parsed.configPath = readEqualsOptionValue(token, '-c=', '-c');
        continue;
      }

      if (token === '-r' || token === '--routes') {
        const res = readNextCompileOptionValue(argv, i, token);
        parsed.routesDir = res.value;
        i = res.nextIndex;
        continue;
      }
      if (token.startsWith('--routes=')) {
        parsed.routesDir = readEqualsOptionValue(token, '--routes=', '--routes');
        continue;
      }
      if (token.startsWith('-r=')) {
        parsed.routesDir = readEqualsOptionValue(token, '-r=', '-r');
        continue;
      }

      if (token === '-o' || token === '--outfile') {
        const res = readNextCompileOptionValue(argv, i, token);
        parsed.outfile = res.value;
        i = res.nextIndex;
        continue;
      }
      if (token.startsWith('--outfile=')) {
        parsed.outfile = readEqualsOptionValue(token, '--outfile=', '--outfile');
        continue;
      }
      if (token.startsWith('-o=')) {
        parsed.outfile = readEqualsOptionValue(token, '-o=', '-o');
        continue;
      }

      if (token === '--out' || token === '--routes-out') {
        const res = readNextCompileOptionValue(argv, i, token);
        parsed.routesOut = res.value;
        i = res.nextIndex;
        continue;
      }
      if (token.startsWith('--out=')) {
        parsed.routesOut = readEqualsOptionValue(token, '--out=', '--out');
        continue;
      }
      if (token.startsWith('--routes-out=')) {
        parsed.routesOut = readEqualsOptionValue(token, '--routes-out=', '--routes-out');
        continue;
      }

      if (token === '--entry') {
        const res = readNextCompileOptionValue(argv, i, token);
        parsed.customEntry = res.value;
        i = res.nextIndex;
        continue;
      }
      if (token.startsWith('--entry=')) {
        parsed.customEntry = readEqualsOptionValue(token, '--entry=', '--entry');
        continue;
      }

      if (token === '--entry-out') {
        const res = readNextCompileOptionValue(argv, i, token);
        parsed.entryOut = res.value;
        i = res.nextIndex;
        continue;
      }
      if (token.startsWith('--entry-out=')) {
        parsed.entryOut = readEqualsOptionValue(token, '--entry-out=', '--entry-out');
        continue;
      }

      if (token === '-e' || token === '--exclude') {
        const res = readNextCompileOptionValue(argv, i, token);
        parsed.exclude.push(res.value);
        i = res.nextIndex;
        continue;
      }
      if (token.startsWith('--exclude=')) {
        parsed.exclude.push(readEqualsOptionValue(token, '--exclude=', '--exclude'));
        continue;
      }
      if (token.startsWith('-e=')) {
        parsed.exclude.push(readEqualsOptionValue(token, '-e=', '-e'));
        continue;
      }

      if (token === '--vector-import') {
        const res = readNextCompileOptionValue(argv, i, token);
        parsed.vectorImport = res.value;
        i = res.nextIndex;
        continue;
      }
      if (token.startsWith('--vector-import=')) {
        parsed.vectorImport = readEqualsOptionValue(token, '--vector-import=', '--vector-import');
        continue;
      }

      if (!token.startsWith('-') && parsed.customEntry === undefined) {
        parsed.customEntry = token;
        continue;
      }

      // Forward any extra Bun compiler flags (e.g. --external sharp, --asset ./public, --minify, --target bun-linux-x64)
      parsed.forwardedFlags.push(token);
      if (BUN_BUILD_VALUE_FLAGS.has(token) && i + 1 < argv.length) {
        const nextVal = argv[i + 1];
        if (nextVal !== undefined) {
          parsed.forwardedFlags.push(nextVal);
          i += 1;
        }
      }
    }

    if (!parsed.help && parsed.recordOrder && parsed.orderFile) {
      return {
        ok: false,
        message:
          "Cannot combine '--record-order' with '--order': record an order file first with '--record-order', then recompile with '--order <file>'.",
      };
    }

    if (!parsed.help && parsed.aot === false) {
      if (parsed.recordOrder) {
        return {
          ok: false,
          message: "Cannot combine '--record-order' with '--no-aot': '--record-order' requires AOT compilation.",
        };
      }
      if (parsed.explain !== undefined && parsed.explain !== false) {
        return {
          ok: false,
          message: "Cannot combine '--explain' with '--no-aot': '--explain' requires AOT compilation.",
        };
      }
    }
  } catch (error) {
    return { ok: false, message: error instanceof Error ? error.message : String(error) };
  }

  return { ok: true, args: parsed };
}

export async function runCompileCli(argv: string[], deps: GenerateBuildCliDeps = {}): Promise<number> {
  const log = deps.log ?? defaultLog;
  const cwd = deps.cwd ? resolve(deps.cwd) : process.cwd();
  const bunExecPath = deps.bunExecPath ?? process.execPath;
  const spawn = deps.spawn ?? defaultSpawn;

  const parsedResult = parseCompileCliArgs(argv);
  if (!parsedResult.ok) {
    log(`Error: ${parsedResult.message}`, 'error');
    log(COMPILE_USAGE, 'error');
    return 2;
  }

  const parsed = parsedResult.args;
  if (parsed.help) {
    log(COMPILE_USAGE);
    return 0;
  }

  try {
    const capabilities = deps.capabilities ?? detectBunAotSupport(bunExecPath);

    // Fail fast on unsupported AOT-only flags before generating files or spawning Bun.
    buildCompileArgs(
      {
        bunExecPath,
        entrypoint: parsed.customEntry ?? parsed.entryOut,
        outfile: parsed.outfile,
        aot: parsed.aot,
        recordOrder: parsed.recordOrder,
        orderFile: parsed.orderFile,
        explain: parsed.explain,
        forwardedFlags: parsed.forwardedFlags,
      },
      capabilities
    );

    if (parsed.customEntry !== undefined) {
      const resolvedCustomEntry = isAbsolute(parsed.customEntry)
        ? parsed.customEntry
        : resolve(cwd, parsed.customEntry);
      if (!existsSync(resolvedCustomEntry)) {
        log(`Error: entrypoint not found: ${parsed.customEntry}`, 'error');
        return 1;
      }
    }

    const resolvedConfig = await resolveRouteGenConfig({
      configPath: parsed.configPath,
      cliRoutesDir: parsed.routesDir,
      cliExcludePatterns: parsed.exclude,
      cwd,
    });

    const generator = new RouteGenerator({
      cwd,
      routesDir: resolvedConfig.routesDir,
      outputPath: parsed.routesOut,
      routeExcludePatterns: resolvedConfig.routeExcludePatterns,
      entryOutputPath: parsed.customEntry === undefined ? parsed.entryOut : undefined,
      configPath: parsed.configPath,
      vectorImport: parsed.vectorImport,
    });

    const manifest = await generator.generate();
    log(
      `Generated ${manifest.outputPath} (${manifest.files.length} route module${manifest.files.length === 1 ? '' : 's'})`
    );
    if (manifest.entryOutputPath) {
      log(`Generated ${manifest.entryOutputPath}`);
    }

    const compileEntry = parsed.customEntry ?? manifest.entryOutputPath ?? parsed.entryOut;
    const cmd = buildCompileArgs(
      {
        bunExecPath,
        entrypoint: compileEntry,
        outfile: parsed.outfile,
        aot: parsed.aot,
        recordOrder: parsed.recordOrder,
        orderFile: parsed.orderFile,
        explain: parsed.explain,
        forwardedFlags: parsed.forwardedFlags,
      },
      capabilities
    );

    const compileResult = await spawn(cmd, { cwd });
    return compileResult.exitCode;
  } catch (error) {
    log(`Error: ${error instanceof Error ? error.message : String(error)}`, 'error');
    return 1;
  }
}
