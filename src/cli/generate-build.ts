import { existsSync } from 'node:fs';
import { isAbsolute, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { ConfigLoader } from '../core/config-loader';
import { RouteGenerator } from '../dev/route-generator';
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
  log: (message: string, level?: 'info' | 'error') => void;
}): Promise<ResolvedRouteGenConfig> {
  const { configPath, cliRoutesDir, cliExcludePatterns, cwd, log } = params;
  const staticMeta = readStaticConfigMetadata(configPath, cwd);

  let routesDir = cliRoutesDir ?? staticMeta.routesDir;
  let configExcludes = staticMeta.routeExcludePatterns;

  // Only fall back to dynamically loading the config file when a needed field is
  // explicitly present as a non-literal expression in the config source.
  const needsDynamicRoutesDir = cliRoutesDir === undefined && staticMeta.routesDirDynamic;
  const needsDynamicExcludes = staticMeta.routeExcludePatternsDynamic;

  if (staticMeta.exists && (needsDynamicRoutesDir || needsDynamicExcludes)) {
    try {
      const loader = new ConfigLoader(staticMeta.resolvedPath);
      const loaded = await loader.load();
      if (loader.getConfigSource() === 'user') {
        if (needsDynamicRoutesDir && loaded.routesDir) {
          routesDir = loaded.routesDir;
        }
        if (needsDynamicExcludes && loaded.routeExcludePatterns) {
          configExcludes = loaded.routeExcludePatterns;
        }
      }
    } catch {
      log(
        `Warning: could not evaluate dynamic config fields in ${staticMeta.resolvedPath}; pass --routes / --exclude explicitly if needed.`,
        'error'
      );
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
      log,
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
  if (next === undefined) {
    throw new Error(`Option '${flagName}' requires a value`);
  }
  return { value: next, nextIndex: index + 1 };
}

export function parseBuildCliArgs(
  argv: string[]
): { ok: true; args: ParsedBuildArgs } | { ok: false; message: string } {
  const parsed: ParsedBuildArgs = {
    help: false,
    outfile: 'dist/server',
    routesOut: '.vector/routes.generated.ts',
    entryOut: '.vector/entry.generated.ts',
    exclude: [],
    compile: true,
    aot: false,
    trim: false,
    disallowCodeGenFromStrings: false,
    forwardedFlags: [],
  };

  let seenForwardedFlag = false;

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
      if (token === '--aot') {
        parsed.aot = true;
        continue;
      }
      if (token === '--trim') {
        parsed.trim = true;
        continue;
      }
      if (token === '--disallow-code-generation-from-strings') {
        parsed.disallowCodeGenFromStrings = true;
        continue;
      }

      if (token === '-c' || token === '--config') {
        const res = readNextOptionValue(argv, i, token);
        parsed.configPath = res.value;
        i = res.nextIndex;
        continue;
      }
      if (token.startsWith('--config=')) {
        parsed.configPath = token.slice('--config='.length);
        continue;
      }

      if (token === '-r' || token === '--routes') {
        const res = readNextOptionValue(argv, i, token);
        parsed.routesDir = res.value;
        i = res.nextIndex;
        continue;
      }
      if (token.startsWith('--routes=')) {
        parsed.routesDir = token.slice('--routes='.length);
        continue;
      }

      if (token === '-o' || token === '--outfile') {
        const res = readNextOptionValue(argv, i, token);
        parsed.outfile = res.value;
        i = res.nextIndex;
        continue;
      }
      if (token.startsWith('--outfile=')) {
        parsed.outfile = token.slice('--outfile='.length);
        continue;
      }

      if (token === '--routes-out') {
        const res = readNextOptionValue(argv, i, token);
        parsed.routesOut = res.value;
        i = res.nextIndex;
        continue;
      }
      if (token.startsWith('--routes-out=')) {
        parsed.routesOut = token.slice('--routes-out='.length);
        continue;
      }

      if (token === '--entry') {
        const res = readNextOptionValue(argv, i, token);
        parsed.customEntry = res.value;
        i = res.nextIndex;
        continue;
      }
      if (token.startsWith('--entry=')) {
        parsed.customEntry = token.slice('--entry='.length);
        continue;
      }

      if (token === '--entry-out') {
        const res = readNextOptionValue(argv, i, token);
        parsed.entryOut = res.value;
        i = res.nextIndex;
        continue;
      }
      if (token.startsWith('--entry-out=')) {
        parsed.entryOut = token.slice('--entry-out='.length);
        continue;
      }

      if (token === '-e' || token === '--exclude') {
        const res = readNextOptionValue(argv, i, token);
        parsed.exclude.push(res.value);
        i = res.nextIndex;
        continue;
      }
      if (token.startsWith('--exclude=')) {
        parsed.exclude.push(token.slice('--exclude='.length));
        continue;
      }

      if (token === '--vector-import') {
        const res = readNextOptionValue(argv, i, token);
        parsed.vectorImport = res.value;
        i = res.nextIndex;
        continue;
      }
      if (token.startsWith('--vector-import=')) {
        parsed.vectorImport = token.slice('--vector-import='.length);
        continue;
      }

      if (!token.startsWith('-') && !seenForwardedFlag && parsed.customEntry === undefined) {
        parsed.customEntry = token;
        continue;
      }

      // Forward any extra bun build flags (e.g. --external sharp, --asset ./public, --aot-allow-code-from-disk)
      seenForwardedFlag = true;
      parsed.forwardedFlags.push(token);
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
      log,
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

    cmd.push('--outfile', parsed.outfile);
    cmd.push(...parsed.forwardedFlags);
    cmd.push(buildEntry);

    const buildResult = await spawn(cmd, { cwd });
    return buildResult.exitCode;
  } catch (error) {
    log(`Error: ${error instanceof Error ? error.message : String(error)}`, 'error');
    return 1;
  }
}
