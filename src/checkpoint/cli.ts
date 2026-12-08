import { parseArgs } from 'node:util';
import { CHECKPOINTS_OPT_IN_REQUIRED } from '../constants';
import { ConfigLoader } from '../core/config-loader';
import { CheckpointManager } from './manager';
import type { CheckpointConfig } from './types';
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

const CHECKPOINT_COMMANDS = new Set(['publish', 'list', 'activate', 'rollback', 'remove']);

/** Checkpoints are experimental (VEC-108): commands need `--experimental` or the config flag. */
async function configOptsIntoCheckpoints(): Promise<boolean> {
  const config = await new ConfigLoader().load();
  return config.experimental?.checkpoints === true;
}

/** Runs `vector checkpoint ...`; resolves with the process exit code (VEC-41). */
export async function runCheckpointCli(argv: string[], deps: CheckpointCliDeps = {}): Promise<number> {
  const log = deps.log ?? defaultLog;
  const createManager = deps.createManager ?? defaultCreateManager;
  const optedInByFlag = argv.includes('--experimental');
  const args = argv.filter((arg) => arg !== '--experimental');
  const subcommand = args[0];
  const wantsHelp = args.includes('-h') || args.includes('--help');

  if (subcommand !== undefined && CHECKPOINT_COMMANDS.has(subcommand) && !wantsHelp && !optedInByFlag) {
    let optedIn: boolean;
    try {
      optedIn = await configOptsIntoCheckpoints();
    } catch (error) {
      // A config that fails to load is reported as such, not as a missing opt-in (VEC-90).
      log(`Error: ${error instanceof Error ? error.message : String(error)}`, 'error');
      return 1;
    }
    if (!optedIn) {
      log(`Error: ${CHECKPOINTS_OPT_IN_REQUIRED}, or pass --experimental.`, 'error');
      return 1;
    }
  }

  switch (subcommand) {
    case '-h':
    case '--help':
      printCheckpointHelp(log);
      return 0;
    case 'publish':
      return await cliPublish(args.slice(1), log, createManager);
    case 'list':
      return await cliList(args.slice(1), log, createManager);
    case 'activate':
      return await cliActivate(args.slice(1), false, log, createManager);
    case 'rollback':
      return await cliActivate(args.slice(1), true, log, createManager);
    case 'remove':
      return await cliRemove(args.slice(1), log, createManager);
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
  log: NonNullable<CheckpointCliDeps['log']>,
  createManager: NonNullable<CheckpointCliDeps['createManager']>
): Promise<number> {
  const usage =
    'Usage: vector checkpoint publish --version <ver> [--routes <dir>] [--storage <dir>] [--embed <path>] [--sidecar <path>] [--aot] [--force]';
  let values: {
    version?: string;
    routes?: string;
    storage?: string;
    aot?: boolean;
    force?: boolean;
    embed?: string[];
    sidecar?: string[];
    help?: boolean;
  };
  try {
    ({ values } = parseArgs({
      args,
      options: {
        version: { type: 'string', short: 'v' },
        routes: { type: 'string', short: 'r', default: './routes' },
        storage: { type: 'string', short: 's' },
        aot: { type: 'boolean', default: false },
        force: { type: 'boolean', default: false },
        embed: { type: 'string', multiple: true, default: [] },
        sidecar: { type: 'string', multiple: true, default: [] },
        help: { type: 'boolean', short: 'h', default: false },
      },
      strict: true,
    }));
  } catch (err) {
    return logParseArgsError(err, usage, log);
  }

  if (values.help) {
    printCheckpointHelp(log);
    return 0;
  }

  if (!values.version) {
    log('Error: --version is required for publish', 'error');
    log('Usage: vector checkpoint publish --version <ver> [--routes <dir>]', 'error');
    return 1;
  }

  if (!isValidCheckpointVersion(values.version)) {
    log(`Error: invalid --version ${JSON.stringify(values.version)}.`, 'error');
    log('Version must be 1-64 characters [A-Za-z0-9._-], start with a letter or digit, and not contain "..".', 'error');
    log('Usage: vector checkpoint publish --version <ver> [--routes <dir>]', 'error');
    return 1;
  }

  const manager = createManager(values.storage ? { storageDir: values.storage } : undefined);

  try {
    log(`Publishing checkpoint ${values.version}...`);

    const manifest = await manager.publish({
      version: values.version,
      routesDir: values.routes ?? './routes',
      force: values.force,
      compileMode: values.aot ? 'aot' : undefined,
      embeddedAssetPaths: values.embed as string[],
      sidecarAssetPaths: values.sidecar as string[],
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
  log: NonNullable<CheckpointCliDeps['log']>,
  createManager: NonNullable<CheckpointCliDeps['createManager']>
): Promise<number> {
  const usage = 'Usage: vector checkpoint list [--storage <dir>]';
  let values: { storage?: string; help?: boolean };
  try {
    ({ values } = parseArgs({
      args,
      options: {
        storage: { type: 'string', short: 's' },
        help: { type: 'boolean', short: 'h', default: false },
      },
      strict: true,
    }));
  } catch (err) {
    return logParseArgsError(err, usage, log);
  }

  if (values.help) {
    printCheckpointHelp(log);
    return 0;
  }

  const manager = createManager(values.storage ? { storageDir: values.storage } : undefined);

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
  log: NonNullable<CheckpointCliDeps['log']>,
  createManager: NonNullable<CheckpointCliDeps['createManager']>
): Promise<number> {
  const usage = `Usage: vector checkpoint ${deprecated ? 'rollback' : 'activate'} <version>`;
  let positionals: string[];
  let values: { storage?: string; help?: boolean };
  try {
    ({ positionals, values } = parseArgs({
      args,
      options: {
        storage: { type: 'string', short: 's' },
        help: { type: 'boolean', short: 'h', default: false },
      },
      strict: true,
      allowPositionals: true,
    }));
  } catch (err) {
    return logParseArgsError(err, usage, log);
  }

  if (values.help) {
    printCheckpointHelp(log);
    return 0;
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

  const manager = createManager(values.storage ? { storageDir: values.storage } : undefined);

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
  log: NonNullable<CheckpointCliDeps['log']>,
  createManager: NonNullable<CheckpointCliDeps['createManager']>
): Promise<number> {
  const usage = 'Usage: vector checkpoint remove <version>';
  let positionals: string[];
  let values: { storage?: string; help?: boolean };
  try {
    ({ positionals, values } = parseArgs({
      args,
      options: {
        storage: { type: 'string', short: 's' },
        help: { type: 'boolean', short: 'h', default: false },
      },
      strict: true,
      allowPositionals: true,
    }));
  } catch (err) {
    return logParseArgsError(err, usage, log);
  }

  if (values.help) {
    printCheckpointHelp(log);
    return 0;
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

  const manager = createManager(values.storage ? { storageDir: values.storage } : undefined);

  try {
    await manager.remove(version);
    log(`Checkpoint ${version} removed.`);
    return 0;
  } catch (err: unknown) {
    log(`Failed to remove checkpoint: ${err instanceof Error ? err.message : String(err)}`, 'error');
    return 1;
  }
}

function printCheckpointHelp(log: NonNullable<CheckpointCliDeps['log']>): void {
  log(`
Usage: vector checkpoint <command>

Checkpoints are experimental: pass --experimental or set \`experimental: { checkpoints: true }\`
in vector.config.ts. They may change or break in any release and are not covered by SECURITY.md.

Commands:
  publish   --version <ver> [--routes <dir>] [--embed <path>] [--sidecar <path>] [--aot] [--force]
                                              Build and store a checkpoint
  list                                          List all stored checkpoints
  activate  <version>                           Set the active checkpoint (pre-started and kept warm on next server start)
  rollback  <version>                           Deprecated alias for activate
  remove    <version>                           Delete a checkpoint

Options:
  -v, --version   Semver version string (e.g. 1.2.0)
  -r, --routes    Routes directory (default: ./routes)
  -s, --storage   Checkpoint storage dir (default: .vector/checkpoints)
      --aot       Compile checkpoint as a native standalone binary (compileMode: "aot")
      --force     Replace an existing version (dir + archive) instead of failing
      --embed     Embed an asset file (repeatable)
      --sidecar   Publish an asset as a sidecar blob (repeatable)
      --experimental  Opt in to checkpoints for this command
  -h, --help      Show this help and exit
`);
}
