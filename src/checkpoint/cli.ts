import { parseArgs } from 'node:util';
import { CHECKPOINTS_OPT_IN_REQUIRED } from '../constants';
import { ConfigLoader } from '../core/config-loader';
import type { VectorConfig } from '../types';
import { CheckpointManager } from './manager';
import type { CheckpointCompileMode, CheckpointConfig } from './types';
import { formatBytes } from './utils';
import { isValidCheckpointVersion } from './version';

export type CheckpointCliManager = Pick<
  CheckpointManager,
  'publish' | 'listVersions' | 'getActive' | 'setActive' | 'remove'
>;

export interface CheckpointCliDeps {
  /** Injectable for tests (VEC-41); defaults to `console.log`/`console.error`. */
  log?: (message: string, level?: 'info' | 'error') => void;
  /** Injectable manager factory for unit tests; defaults to `new CheckpointManager(config)`. */
  createManager?: (config?: CheckpointConfig) => CheckpointCliManager;
}

function defaultLog(message: string, level: 'info' | 'error' = 'info'): void {
  if (level === 'error') {
    console.error(message);
    return;
  }
  console.log(message);
}

function defaultCreateManager(config?: CheckpointConfig): CheckpointCliManager {
  return new CheckpointManager(config);
}

const SHORT_VALUE_FLAGS: Record<string, string> = {
  '-c': '--config',
  '-s': '--storage',
  '-r': '--routes',
  '-v': '--version',
};

/**
 * Rewrites `-x=<value>` to `--long=<value>` for short value flags because Node's `parseArgs`
 * otherwise includes the leading `=` in the parsed value.
 */
function normalizeShortEquals(args: string[]): string[] {
  const normalized: string[] = [];
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i] ?? '';
    if (arg === '--') {
      normalized.push(...args.slice(i));
      break;
    }
    const longFlag = arg.indexOf('=') === 2 ? SHORT_VALUE_FLAGS[arg.slice(0, 2)] : undefined;
    normalized.push(longFlag ? `${longFlag}${arg.slice(2)}` : arg);
  }
  return normalized;
}

function assertNonEmptyOption(value: string | undefined, name: string): void {
  if (value !== undefined && value.length === 0) {
    throw new Error(`Option '${name}' requires a non-empty value`);
  }
}

/**
 * Loads `vector.config.ts` (or `-c`/`--config <path>`) failing closed (VEC-90) and enforces the
 * experimental checkpoints opt-in (VEC-108).
 */
async function loadCheckpointCliConfig(
  configPath: string | undefined,
  optedInByFlag: boolean,
  log: NonNullable<CheckpointCliDeps['log']>
): Promise<VectorConfig | null> {
  let config: VectorConfig;
  try {
    config = await new ConfigLoader(configPath).load();
  } catch (error) {
    // A config that fails to load, does not default-export an object, or an explicit --config
    // that does not exist is reported as such, never as a missing opt-in (VEC-90).
    log(`Error: ${error instanceof Error ? error.message : String(error)}`, 'error');
    return null;
  }

  if (!optedInByFlag && config.experimental?.checkpoints !== true) {
    log(`Error: ${CHECKPOINTS_OPT_IN_REQUIRED}, or pass --experimental.`, 'error');
    return null;
  }

  return config;
}

function resolveManagerConfig(config: VectorConfig, cliStorageDir: string | undefined): CheckpointConfig | undefined {
  if (!config.checkpoint && cliStorageDir === undefined) {
    return undefined;
  }
  return {
    ...config.checkpoint,
    ...(cliStorageDir !== undefined ? { storageDir: cliStorageDir } : {}),
  };
}

/** Runs `vector checkpoint ...`; resolves with the process exit code (VEC-41). */
export async function runCheckpointCli(argv: string[], deps: CheckpointCliDeps = {}): Promise<number> {
  const log = deps.log ?? defaultLog;
  const createManager = deps.createManager ?? defaultCreateManager;
  const args = normalizeShortEquals(argv);

  // Accept `--experimental` and `-c` / `--config` before the subcommand as well as after it.
  let optedInByFlag = false;
  const leadingConfigArgs: string[] = [];
  let idx = 0;
  while (idx < args.length) {
    const token = args[idx] ?? '';
    if (token === '--experimental') {
      optedInByFlag = true;
      idx += 1;
      continue;
    }
    if (token === '-c' || token === '--config') {
      const next = args[idx + 1];
      if (next === undefined || next.length === 0 || next.startsWith('-')) {
        log(`Error: Option '${token}' requires a non-empty value`, 'error');
        printCheckpointHelp(log, 'error');
        return 2;
      }
      leadingConfigArgs.push('--config', next);
      idx += 2;
      continue;
    }
    if (token.startsWith('--config=')) {
      if (token.length === '--config='.length) {
        log("Error: Option '--config' requires a non-empty value", 'error');
        printCheckpointHelp(log, 'error');
        return 2;
      }
      leadingConfigArgs.push(token);
      idx += 1;
      continue;
    }
    if (token.startsWith('-c') && token.length > 2) {
      leadingConfigArgs.push(`--config=${token.slice(2)}`);
      idx += 1;
      continue;
    }
    break;
  }

  const subcommand = args[idx];
  const subcommandArgs = [...leadingConfigArgs, ...args.slice(idx + 1)];

  switch (subcommand) {
    case '-h':
    case '--help':
      printCheckpointHelp(log);
      return 0;
    case 'publish':
      return await cliPublish(subcommandArgs, optedInByFlag, log, createManager);
    case 'list':
      return await cliList(subcommandArgs, optedInByFlag, log, createManager);
    case 'activate':
      return await cliActivate(subcommandArgs, false, optedInByFlag, log, createManager);
    case 'rollback':
      return await cliActivate(subcommandArgs, true, optedInByFlag, log, createManager);
    case 'remove':
      return await cliRemove(subcommandArgs, optedInByFlag, log, createManager);
    default:
      printCheckpointHelp(log);
      if (subcommand) {
        log(`\nUnknown checkpoint command: ${subcommand}`, 'error');
      }
      return 1;
  }
}

function logParseArgsError(err: unknown, usage: string, log: NonNullable<CheckpointCliDeps['log']>): number {
  const message = err instanceof Error ? err.message : String(err);
  log(`Error: ${message}`, 'error');
  log(usage, 'error');
  return 2;
}

function formatCreatedAt(raw: string): string {
  const parsed = new Date(raw);
  if (Number.isNaN(parsed.getTime())) {
    return 'unknown'.padEnd(19);
  }
  return parsed.toISOString().replace('T', ' ').slice(0, 19);
}

async function cliPublish(
  args: string[],
  optedInByFlag: boolean,
  log: NonNullable<CheckpointCliDeps['log']>,
  createManager: NonNullable<CheckpointCliDeps['createManager']>
): Promise<number> {
  const usage =
    'Usage: vector checkpoint publish --version <ver> [--routes <dir>] [--storage <dir>] [--config <path>] [--embed <path>] [--sidecar <path>] [--aot | --no-aot] [--force]';
  let values: {
    version?: string;
    routes?: string;
    storage?: string;
    config?: string;
    aot?: boolean;
    force?: boolean;
    embed?: string[];
    sidecar?: string[];
    experimental?: boolean;
    help?: boolean;
  };
  try {
    ({ values } = parseArgs({
      args,
      options: {
        version: { type: 'string', short: 'v' },
        routes: { type: 'string', short: 'r' },
        storage: { type: 'string', short: 's' },
        config: { type: 'string', short: 'c' },
        aot: { type: 'boolean' },
        force: { type: 'boolean', default: false },
        embed: { type: 'string', multiple: true, default: [] },
        sidecar: { type: 'string', multiple: true, default: [] },
        experimental: { type: 'boolean', default: false },
        help: { type: 'boolean', short: 'h', default: false },
      },
      allowNegative: true,
      strict: true,
    }));
    assertNonEmptyOption(values.version, '--version');
    assertNonEmptyOption(values.config, '--config');
    assertNonEmptyOption(values.storage, '--storage');
    assertNonEmptyOption(values.routes, '--routes');
  } catch (err) {
    return logParseArgsError(err, usage, log);
  }

  if (values.help) {
    printCheckpointHelp(log);
    return 0;
  }

  const config = await loadCheckpointCliConfig(values.config, optedInByFlag || Boolean(values.experimental), log);
  if (!config) {
    return 1;
  }

  if (!values.version) {
    log('Error: --version is required for publish', 'error');
    log(usage, 'error');
    return 1;
  }

  if (!isValidCheckpointVersion(values.version)) {
    log(`Error: invalid --version ${JSON.stringify(values.version)}.`, 'error');
    log('Version must be 1-64 characters [A-Za-z0-9._-], start with a letter or digit, and not contain "..".', 'error');
    log(usage, 'error');
    return 1;
  }

  const rawRoutesDir: unknown = config.routesDir;
  if (rawRoutesDir !== undefined && (typeof rawRoutesDir !== 'string' || rawRoutesDir.length === 0)) {
    log('Error: Invalid routesDir in config: it must be a non-empty string.', 'error');
    return 1;
  }

  const rawExcludes: unknown = config.routeExcludePatterns;
  if (
    rawExcludes !== undefined &&
    !(Array.isArray(rawExcludes) && rawExcludes.every((pattern) => typeof pattern === 'string'))
  ) {
    log('Error: Invalid routeExcludePatterns in config: it must be an array of glob strings.', 'error');
    return 1;
  }

  const manager = createManager(resolveManagerConfig(config, values.storage));
  const routesDir = values.routes ?? config.routesDir ?? './routes';
  const compileMode: CheckpointCompileMode | undefined =
    values.aot === true ? 'aot' : values.aot === false ? 'js' : config.checkpoint?.compileMode;

  try {
    log(`Publishing checkpoint ${values.version}...`);

    const manifest = await manager.publish({
      version: values.version,
      routesDir,
      force: values.force,
      compileMode,
      embeddedAssetPaths: values.embed as string[],
      sidecarAssetPaths: values.sidecar as string[],
      ...(config.routeExcludePatterns !== undefined ? { routeExcludePatterns: config.routeExcludePatterns } : {}),
    });

    log(`Checkpoint ${manifest.version} published successfully.`);
    log(`  Compile mode: ${manifest.compileMode ?? 'js'}`);
    log(`  Bundle hash: ${manifest.bundleHash.slice(0, 12)}...`);
    log(`  Bundle size: ${formatBytes(manifest.bundleSize)}`);
    log(`  Routes: ${manifest.routes.length}`);
    log(`  Assets: ${manifest.assets.length}`);
    return 0;
  } catch (err: unknown) {
    log(`Failed to publish checkpoint: ${err instanceof Error ? err.message : String(err)}`, 'error');
    return 1;
  }
}

async function cliList(
  args: string[],
  optedInByFlag: boolean,
  log: NonNullable<CheckpointCliDeps['log']>,
  createManager: NonNullable<CheckpointCliDeps['createManager']>
): Promise<number> {
  const usage = 'Usage: vector checkpoint list [--storage <dir>] [--config <path>]';
  let values: { storage?: string; config?: string; experimental?: boolean; help?: boolean };
  try {
    ({ values } = parseArgs({
      args,
      options: {
        storage: { type: 'string', short: 's' },
        config: { type: 'string', short: 'c' },
        experimental: { type: 'boolean', default: false },
        help: { type: 'boolean', short: 'h', default: false },
      },
      strict: true,
    }));
    assertNonEmptyOption(values.config, '--config');
    assertNonEmptyOption(values.storage, '--storage');
  } catch (err) {
    return logParseArgsError(err, usage, log);
  }

  if (values.help) {
    printCheckpointHelp(log);
    return 0;
  }

  const config = await loadCheckpointCliConfig(values.config, optedInByFlag || Boolean(values.experimental), log);
  if (!config) {
    return 1;
  }

  const manager = createManager(resolveManagerConfig(config, values.storage));

  const manifests = await manager.listVersions();
  const active = await manager.getActive();

  if (manifests.length === 0) {
    log('No checkpoints found.');
    return 0;
  }

  log('');
  log('  Version      Created                    Bundle Hash     Size       Status');
  log('  ────────────────────────────────────────────────────────────────────────');

  for (const m of manifests) {
    const isActive = active?.version === m.version;
    const status = isActive ? '● active' : '  ';
    const hash = m.bundleHash.slice(0, 12);
    const size = formatBytes(m.bundleSize).padEnd(10);
    const created = formatCreatedAt(m.createdAt);

    log(`  ${m.version.padEnd(12)} ${created}   ${hash}...   ${size} ${status}`);
  }

  log('');
  return 0;
}

async function cliActivate(
  args: string[],
  deprecated: boolean,
  optedInByFlag: boolean,
  log: NonNullable<CheckpointCliDeps['log']>,
  createManager: NonNullable<CheckpointCliDeps['createManager']>
): Promise<number> {
  const usage = `Usage: vector checkpoint ${deprecated ? 'rollback' : 'activate'} <version> [--storage <dir>] [--config <path>]`;
  let positionals: string[];
  let values: { storage?: string; config?: string; experimental?: boolean; help?: boolean };
  try {
    ({ positionals, values } = parseArgs({
      args,
      options: {
        storage: { type: 'string', short: 's' },
        config: { type: 'string', short: 'c' },
        experimental: { type: 'boolean', default: false },
        help: { type: 'boolean', short: 'h', default: false },
      },
      strict: true,
      allowPositionals: true,
    }));
    assertNonEmptyOption(values.config, '--config');
    assertNonEmptyOption(values.storage, '--storage');
  } catch (err) {
    return logParseArgsError(err, usage, log);
  }

  if (values.help) {
    printCheckpointHelp(log);
    return 0;
  }

  const config = await loadCheckpointCliConfig(values.config, optedInByFlag || Boolean(values.experimental), log);
  if (!config) {
    return 1;
  }

  const version = positionals[0];
  if (!version) {
    log('Error: version argument is required', 'error');
    log(usage, 'error');
    return 1;
  }

  if (!isValidCheckpointVersion(version)) {
    log(`Error: invalid version ${JSON.stringify(version)}.`, 'error');
    log('Version must be 1-64 characters [A-Za-z0-9._-], start with a letter or digit, and not contain "..".', 'error');
    log(usage, 'error');
    return 1;
  }

  if (deprecated) {
    log('"rollback" is deprecated; use "activate"');
  }

  const manager = createManager(resolveManagerConfig(config, values.storage));

  try {
    await manager.setActive(version);
    log(
      `Active checkpoint set to ${version}. On the next server start ${version} is pre-started and kept warm. ` +
        'Requests are served by a checkpoint only when they send the x-vector-checkpoint-version header.'
    );
    return 0;
  } catch (err: unknown) {
    log(`Failed to activate checkpoint: ${err instanceof Error ? err.message : String(err)}`, 'error');
    return 1;
  }
}

async function cliRemove(
  args: string[],
  optedInByFlag: boolean,
  log: NonNullable<CheckpointCliDeps['log']>,
  createManager: NonNullable<CheckpointCliDeps['createManager']>
): Promise<number> {
  const usage = 'Usage: vector checkpoint remove <version> [--storage <dir>] [--config <path>]';
  let positionals: string[];
  let values: { storage?: string; config?: string; experimental?: boolean; help?: boolean };
  try {
    ({ positionals, values } = parseArgs({
      args,
      options: {
        storage: { type: 'string', short: 's' },
        config: { type: 'string', short: 'c' },
        experimental: { type: 'boolean', default: false },
        help: { type: 'boolean', short: 'h', default: false },
      },
      strict: true,
      allowPositionals: true,
    }));
    assertNonEmptyOption(values.config, '--config');
    assertNonEmptyOption(values.storage, '--storage');
  } catch (err) {
    return logParseArgsError(err, usage, log);
  }

  if (values.help) {
    printCheckpointHelp(log);
    return 0;
  }

  const config = await loadCheckpointCliConfig(values.config, optedInByFlag || Boolean(values.experimental), log);
  if (!config) {
    return 1;
  }

  const version = positionals[0];
  if (!version) {
    log('Error: version argument is required', 'error');
    log(usage, 'error');
    return 1;
  }

  if (!isValidCheckpointVersion(version)) {
    log(`Error: invalid version ${JSON.stringify(version)}.`, 'error');
    log('Version must be 1-64 characters [A-Za-z0-9._-], start with a letter or digit, and not contain "..".', 'error');
    log(usage, 'error');
    return 1;
  }

  const manager = createManager(resolveManagerConfig(config, values.storage));

  try {
    await manager.remove(version);
    log(`Checkpoint ${version} removed.`);
    return 0;
  } catch (err: unknown) {
    log(`Failed to remove checkpoint: ${err instanceof Error ? err.message : String(err)}`, 'error');
    return 1;
  }
}

function printCheckpointHelp(log: NonNullable<CheckpointCliDeps['log']>, level: 'info' | 'error' = 'info'): void {
  log(
    `
Usage: vector checkpoint <command>

Checkpoints are experimental: pass --experimental or set \`experimental: { checkpoints: true }\`
in vector.config.ts. They may change or break in any release and are not covered by SECURITY.md.

Commands:
  publish   --version <ver> [--routes <dir>] [--storage <dir>] [--config <path>] [--embed <path>] [--sidecar <path>] [--aot] [--force]
                                              Build and store a checkpoint
  list                                          List all stored checkpoints
  activate  <version>                           Set the active checkpoint (pre-started and kept warm on next server start)
  rollback  <version>                           Deprecated alias for activate
  remove    <version>                           Delete a checkpoint

Options:
  -v, --version   Semver version string (e.g. 1.2.0)
  -c, --config    Path to config file (default: vector.config.ts)
  -r, --routes    Routes directory (default: config routesDir, or ./routes)
  -s, --storage   Checkpoint storage dir (default: config checkpoint.storageDir, or .vector/checkpoints)
      --aot       Compile checkpoint as a native standalone binary (compileMode: "aot"; use --no-aot for "js")
      --force     Replace an existing version (dir + archive) instead of failing
      --embed     Embed an asset file (repeatable)
      --sidecar   Publish an asset as a sidecar blob (repeatable)
      --experimental  Opt in to checkpoints for this command
  -h, --help      Show this help and exit
`,
    level
  );
}
