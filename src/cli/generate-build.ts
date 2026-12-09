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
  -e, --exclude <glob>        Additional exclude glob pattern, added to the config's routeExcludePatterns (repeatable)
      --entry [path]          Also generate a compiled entrypoint (default: .vector/entry.generated.ts)
      --vector-import <spec>  Import specifier for generated entrypoint (default: vector-framework/static)
  -h, --help                  Show this help and exit

Option values follow the flag or an =, or attach to a short flag (-e <glob>, -e=<glob>, -e<glob>); a value starting with - needs the = form.
`;

const BUILD_USAGE = `
Usage: vector build [entry] [options] [-- <extra bun build flags>]

Generates the static route manifest and builds a standalone binary with \`bun build --compile\`.

Options:
  -c, --config <path>         Path to config file (default: vector.config.ts)
  -r, --routes <dir>          Routes directory (overrides config routesDir)
  -o, --outfile <path>        Output executable/bundle path (default: dist/server)
      --out <path>            Generated routes manifest path (default: .vector/routes.generated.ts)
      --routes-out <path>     Alias for --out
      --entry <path>          Custom entrypoint file (e.g. ./src/api.ts)
      --entry-out <path>      Generated entrypoint path when no custom entry is given (default: .vector/entry.generated.ts)
  -e, --exclude <glob>        Additional exclude glob pattern, added to the config's routeExcludePatterns (repeatable)
      --compile               Compile standalone executable (default: true; use --no-compile to bundle JS only)
      --aot                   Pass --aot to bun build
      --trim                  Pass --trim to bun build
      --disallow-code-generation-from-strings
                              Pass --disallow-code-generation-from-strings to bun build
      --vector-import <spec>  Import specifier for generated entrypoint (default: vector-framework/static)
  -h, --help                  Show this help and exit

Option values follow the flag or an =, or attach to a short flag (-e <glob>, -e=<glob>, -e<glob>); a value starting with - needs the = form.

Extra flags (e.g. --external sharp, --asset ./public, --aot-allow-code-from-disk)
are forwarded directly to \`bun build\`. Code in the output reads process.env.NODE_ENV when it runs,
unless you forward --define process.env.NODE_ENV=<value> (or an --env that inlines it).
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
  -e, --exclude <glob>        Additional exclude glob pattern, added to the config's routeExcludePatterns (repeatable)
      --aot / --no-aot        Require Bun AOT mode (--aot) or force non-AOT \`bun build --compile\` (--no-aot)
      --record-order          Record AOT execution order profile (--aot-record-order; requires AOT Bun)
      --order <file>          Apply execution order profile (--order on AOT Bun, --bytecode --format esm --bytecode-order on stable Bun)
      --explain[=<val>]       Emit AOT compiler explanations (requires AOT Bun)
      --vector-import <spec>  Import specifier for generated entrypoint (default: vector-framework/static)
  -h, --help                  Show this help and exit

Option values follow the flag or an =, or attach to a short flag (-e <glob>, -e=<glob>, -e<glob>); a value starting with - needs the = form.

Extra flags (e.g. --external sharp, --asset ./public, --minify, --target bun-linux-x64)
are forwarded directly to Bun's compiler. Code in the output reads process.env.NODE_ENV when it runs,
unless you forward --define process.env.NODE_ENV=<value> (or an --env that inlines it).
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

/**
 * Bun's bundler replaces `process.env.NODE_ENV` in the code it bundles with the NODE_ENV of the build
 * (or "development" when unset), so project code would not read the NODE_ENV the output runs with
 * (VEC-126). Defining it as itself leaves the read to run time, as Vector's own checks do. Bun applies
 * the last `--define` of a name, so a `--define process.env.NODE_ENV=...` forwarded after it still wins,
 * and so does a forwarded `--env` that inlines NODE_ENV.
 */
const RUNTIME_NODE_ENV = ['--define', 'process.env.NODE_ENV=process.env.NODE_ENV'];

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
  // instead of silently compiling with empty default config. Same message as `start` (VEC-90).
  if (configPath !== undefined && !staticMeta.exists) {
    throw new Error(`Config file not found: ${staticMeta.resolvedPath}`);
  }

  let routesDir = cliRoutesDir ?? staticMeta.routesDir;
  let configExcludes = staticMeta.routeExcludePatterns;

  // Import the config only for a value its source does not pin down. `--routes` replaces the config's
  // `routesDir`, but `--exclude` adds to its `routeExcludePatterns`, so those are always needed (VEC-101).
  const needsDynamicRoutesDir = cliRoutesDir === undefined && staticMeta.routesDirDynamic;
  const needsDynamicExcludes = staticMeta.routeExcludePatternsDynamic;

  if (staticMeta.exists && (needsDynamicRoutesDir || needsDynamicExcludes)) {
    let loaded;
    try {
      // `load()` fails closed and its error names the file and the cause (VEC-90).
      loaded = await new ConfigLoader(staticMeta.resolvedPath).load();
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      // `--routes` only avoids the import when `routesDir` is the one value it was needed for.
      throw new Error(needsDynamicExcludes ? msg : `${msg} (fix the config error, or pass --routes <dir> explicitly)`);
    }
    // `ConfigLoader` does not check types, and a wrong one would build the wrong routes or fail obscurely.
    const loadedRoutesDir: unknown = loaded.routesDir;
    const loadedExcludes: unknown = loaded.routeExcludePatterns;
    if (typeof loadedRoutesDir !== 'string') {
      throw new Error(`Config file ${staticMeta.resolvedPath}: routesDir must be a string`);
    }
    if (
      loadedExcludes !== undefined &&
      !(Array.isArray(loadedExcludes) && loadedExcludes.every((pattern) => typeof pattern === 'string'))
    ) {
      throw new Error(`Config file ${staticMeta.resolvedPath}: routeExcludePatterns must be an array of strings`);
    }
    // The loaded config is what `vector start` runs with, so both values come from it.
    routesDir = cliRoutesDir ?? loadedRoutesDir;
    configExcludes = loadedExcludes as string[] | undefined;
  }

  const combinedExcludes = [...(configExcludes ?? []), ...(cliExcludePatterns ?? [])];

  return {
    routesDir: routesDir || './routes',
    routeExcludePatterns: combinedExcludes.length > 0 ? combinedExcludes : undefined,
  };
}

/** `vector generate`'s value options, each mapped to the long name `parseArgs` is given for its `=` form. */
const GENERATE_VALUE_OPTIONS = new Map([
  ['-c', '--config'],
  ['--config', '--config'],
  ['-r', '--routes'],
  ['--routes', '--routes'],
  ['-o', '--out'],
  ['--out', '--out'],
  ['-e', '--exclude'],
  ['--exclude', '--exclude'],
  ['--entry-out', '--entry-out'],
  ['--vector-import', '--vector-import'],
]);

/**
 * Preprocesses optional `--entry [path]` so both bare `--entry` and `--entry ./path.ts`
 * (or `--entry=./path.ts`) work cleanly with strict `parseArgs`, and checks option values as
 * `build` does (`readNextOptionValue`). Throws on a missing or empty value.
 */
function preprocessGenerateArgs(argv: string[]): { normalizedArgs: string[]; entryOutputPath?: string } {
  const normalizedArgs: string[] = [];
  let entryOutputPath: string | undefined;

  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i] ?? '';
    if (token === '--') {
      normalizedArgs.push(...argv.slice(i));
      break;
    }
    if (GENERATE_VALUE_OPTIONS.has(token)) {
      normalizedArgs.push(token, readNextOptionValue(argv, i, token));
      i += 1;
      continue;
    }
    const equalsIndex = token.indexOf('=');
    const name = token.slice(0, equalsIndex);
    const longName = equalsIndex === -1 ? undefined : GENERATE_VALUE_OPTIONS.get(name);
    if (longName) {
      // `parseArgs` reads `-e=x` as the value `=x`, so the `=` form is passed on under the long name.
      normalizedArgs.push(`${longName}=${readEqualsOptionValue(token, `${name}=`, name)}`);
      continue;
    }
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
  let preprocessedEntryPath: string | undefined;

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
    const preprocessed = preprocessGenerateArgs(argv);
    preprocessedEntryPath = preprocessed.entryOutputPath;
    ({ values, positionals } = parseArgs({
      args: preprocessed.normalizedArgs,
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

/** The options `vector build` and `vector compile` share (see `parseSharedBuildArgs`). */
interface SharedBuildArgs {
  help: boolean;
  configPath?: string;
  routesDir?: string;
  outfile: string;
  routesOut: string;
  customEntry?: string;
  entryOut: string;
  exclude: string[];
  vectorImport?: string;
  forwardedFlags: string[];
}

interface ParsedBuildArgs extends SharedBuildArgs {
  outfileExplicit: boolean;
  compile: boolean;
  aot: boolean;
  trim: boolean;
  disallowCodeGenFromStrings: boolean;
}

/** The value options `vector build` and `vector compile` share: the field each sets, and its names. */
const SHARED_VALUE_OPTIONS = {
  configPath: ['-c', '--config'],
  routesDir: ['-r', '--routes'],
  outfile: ['-o', '--outfile'],
  routesOut: ['--out', '--routes-out'],
  customEntry: ['--entry'],
  entryOut: ['--entry-out'],
  exclude: ['-e', '--exclude'],
  vectorImport: ['--vector-import'],
} as const;

type SharedValueOption = keyof typeof SHARED_VALUE_OPTIONS;

/**
 * Reads the value of an option written as `<flag> <value>`. A value that starts with `-` is refused,
 * so a forgotten value (`--config --routes api`) fails instead of naming the config `--routes`; the
 * `<flag>=<value>` form takes any non-empty value.
 */
function readNextOptionValue(argv: readonly string[], index: number, flagName: string): string {
  const next = argv[index + 1];
  if (next === undefined || next.length === 0 || next.startsWith('-')) {
    throw new Error(`Option '${flagName}' requires a non-empty value`);
  }
  return next;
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

/**
 * Finds the shared value option `token` names, as `<flag>`, `<flag>=<value>`, or a short flag with its
 * value attached (`-epublic.ts`), which is how `vector generate` (`parseArgs`) reads it too.
 */
function matchSharedValueOption(
  token: string
): { option: SharedValueOption; name: string; inlineValue?: string } | undefined {
  for (const [option, names] of Object.entries(SHARED_VALUE_OPTIONS) as [SharedValueOption, readonly string[]][]) {
    for (const name of names) {
      if (token === name) {
        return { option, name };
      }
      if (token.startsWith(`${name}=`)) {
        return { option, name, inlineValue: readEqualsOptionValue(token, `${name}=`, name) };
      }
      if (name.length === 2 && token.startsWith(name)) {
        return { option, name, inlineValue: token.slice(name.length) };
      }
    }
  }
  return undefined;
}

/**
 * The option parser `vector build` and `vector compile` share: `-h/--help`, the value options in
 * `SHARED_VALUE_OPTIONS` (each as `<flag> <value>` or `<flag>=<value>`), a positional `[entry]`, and
 * flags forwarded to Bun (everything after `--`, and any flag neither knows). `readCommandFlag` reads
 * the flags only one command has: it returns the index of the last token it consumed, or `undefined`
 * for a token it does not know. Throws on an invalid option; returns the shared options given.
 */
function parseSharedBuildArgs(
  argv: readonly string[],
  parsed: SharedBuildArgs,
  readCommandFlag: (token: string, index: number) => number | undefined
): Set<SharedValueOption> {
  const given = new Set<SharedValueOption>();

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

    const shared = matchSharedValueOption(token);
    if (shared) {
      const { option } = shared;
      let value = shared.inlineValue;
      if (value === undefined) {
        value = readNextOptionValue(argv, i, shared.name);
        i += 1;
      }
      if (option === 'exclude') {
        parsed.exclude.push(value);
      } else {
        parsed[option] = value;
      }
      given.add(option);
      continue;
    }

    const lastConsumed = readCommandFlag(token, i);
    if (lastConsumed !== undefined) {
      i = lastConsumed;
      continue;
    }

    if (!token.startsWith('-') && parsed.customEntry === undefined) {
      parsed.customEntry = token;
      continue;
    }

    // Forward any extra Bun flags (e.g. --external sharp, --asset ./public, --minify, --define=FOO=bar)
    parsed.forwardedFlags.push(token);
    const next = argv[i + 1];
    if (BUN_BUILD_VALUE_FLAGS.has(token) && next !== undefined) {
      parsed.forwardedFlags.push(next);
      i += 1;
    }
  }

  return given;
}

/** `vector build`'s boolean flags (`--flag`, `--no-flag`, `--flag=true|false`) and the fields they set. */
const BUILD_BOOLEAN_FLAGS = {
  '--compile': 'compile',
  '--aot': 'aot',
  '--trim': 'trim',
  '--disallow-code-generation-from-strings': 'disallowCodeGenFromStrings',
} as const;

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

  const readBuildFlag = (token: string, index: number): number | undefined => {
    for (const [flag, field] of Object.entries(BUILD_BOOLEAN_FLAGS)) {
      if (token === flag || token === `--no-${flag.slice(2)}`) {
        parsed[field] = token === flag;
        return index;
      }
      if (token.startsWith(`${flag}=`)) {
        parsed[field] = parseBooleanOptionValue(token.slice(flag.length + 1), flag);
        return index;
      }
    }
    return undefined;
  };

  try {
    parsed.outfileExplicit = parseSharedBuildArgs(argv, parsed, readBuildFlag).has('outfile');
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

    cmd.push(...RUNTIME_NODE_ENV, ...parsed.forwardedFlags);
    cmd.push(buildEntry);

    const buildResult = await spawn(cmd, { cwd });
    return buildResult.exitCode;
  } catch (error) {
    log(`Error: ${error instanceof Error ? error.message : String(error)}`, 'error');
    return 1;
  }
}

export interface ParsedCompileArgs extends SharedBuildArgs {
  /** `undefined` = auto-detect AOT, `true` = require `--aot`, `false` = force non-AOT (`--no-aot`). */
  aot?: boolean;
  recordOrder: boolean;
  orderFile?: string;
  explain?: boolean | string;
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

  const readCompileFlag = (token: string, index: number): number | undefined => {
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
      return index;
    }
    if (token.startsWith('--compile=')) {
      const enabled = parseBooleanOptionValue(token.slice('--compile='.length), '--compile');
      if (!enabled) {
        throw new Error(
          "Option '--compile=false' is not supported by 'vector compile'; use 'vector build --no-compile' to bundle JS without compiling."
        );
      }
      return index;
    }

    if (token === '--aot') {
      parsed.aot = true;
      return index;
    }
    if (token === '--no-aot') {
      parsed.aot = false;
      return index;
    }
    if (token.startsWith('--aot=')) {
      parsed.aot = parseBooleanOptionValue(token.slice('--aot='.length), '--aot');
      return index;
    }

    if (token === '--record-order' || token === '--aot-record-order') {
      parsed.recordOrder = true;
      return index;
    }
    if (token === '--no-record-order' || token === '--no-aot-record-order') {
      parsed.recordOrder = false;
      return index;
    }
    if (token.startsWith('--record-order=')) {
      parsed.recordOrder = parseBooleanOptionValue(token.slice('--record-order='.length), '--record-order');
      return index;
    }
    if (token.startsWith('--aot-record-order=')) {
      parsed.recordOrder = parseBooleanOptionValue(token.slice('--aot-record-order='.length), '--aot-record-order');
      return index;
    }

    if (token === '--order' || token === '--aot-order') {
      parsed.orderFile = readNextOptionValue(argv, index, token);
      return index + 1;
    }
    if (token.startsWith('--order=')) {
      parsed.orderFile = readEqualsOptionValue(token, '--order=', '--order');
      return index;
    }
    if (token.startsWith('--aot-order=')) {
      parsed.orderFile = readEqualsOptionValue(token, '--aot-order=', '--aot-order');
      return index;
    }

    if (token === '--explain') {
      parsed.explain = true;
      return index;
    }
    if (token === '--no-explain') {
      parsed.explain = false;
      return index;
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
      return index;
    }

    return undefined;
  };

  try {
    parseSharedBuildArgs(argv, parsed, readCompileFlag);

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
    const forwardedFlags = [...RUNTIME_NODE_ENV, ...parsed.forwardedFlags];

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
        forwardedFlags,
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
        forwardedFlags,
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
