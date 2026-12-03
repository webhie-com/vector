import { parseArgs } from 'node:util';
import { CheckpointManager } from './manager';
import { isValidCheckpointVersion } from './version';

export async function runCheckpointCli(argv: string[]): Promise<void> {
  const subcommand = argv[0];

  switch (subcommand) {
    case 'publish':
      return await cliPublish(argv.slice(1));
    case 'list':
      return await cliList(argv.slice(1));
    case 'activate':
      return await cliActivate(argv.slice(1), false);
    case 'rollback':
      return await cliActivate(argv.slice(1), true);
    case 'remove':
      return await cliRemove(argv.slice(1));
    default:
      printCheckpointHelp();
      if (subcommand) {
        console.error(`\nUnknown checkpoint command: ${subcommand}`);
      }
      process.exit(1);
  }
}

async function cliPublish(args: string[]): Promise<void> {
  const { values } = parseArgs({
    args,
    options: {
      version: { type: 'string', short: 'v' },
      routes: { type: 'string', short: 'r', default: './routes' },
      storage: { type: 'string', short: 's' },
      force: { type: 'boolean', default: false },
      embed: { type: 'string', multiple: true, default: [] },
      sidecar: { type: 'string', multiple: true, default: [] },
    },
    strict: true,
  });

  if (!values.version) {
    console.error('Error: --version is required for publish');
    console.error('Usage: vector checkpoint publish --version <ver> [--routes <dir>]');
    process.exit(1);
  }

  if (!isValidCheckpointVersion(values.version)) {
    console.error(`Error: invalid --version ${JSON.stringify(values.version)}.`);
    console.error(
      'Version must be 1-64 characters [A-Za-z0-9._-], start with a letter or digit, and not contain "..".'
    );
    console.error('Usage: vector checkpoint publish --version <ver> [--routes <dir>]');
    process.exit(1);
  }

  const manager = new CheckpointManager(values.storage ? { storageDir: values.storage } : undefined);

  try {
    console.log(`Publishing checkpoint ${values.version}...`);

    const manifest = await manager.publish({
      version: values.version,
      routesDir: values.routes!,
      force: values.force,
      embeddedAssetPaths: values.embed as string[],
      sidecarAssetPaths: values.sidecar as string[],
    });

    console.log(`Checkpoint ${manifest.version} published successfully.`);
    console.log(`  Bundle hash: ${manifest.bundleHash.slice(0, 12)}...`);
    console.log(`  Bundle size: ${formatBytes(manifest.bundleSize)}`);
    console.log(`  Routes: ${manifest.routes.length}`);
    console.log(`  Assets: ${manifest.assets.length}`);
  } catch (err: any) {
    console.error(`Failed to publish checkpoint: ${err.message}`);
    process.exit(1);
  }
}

async function cliList(args: string[]): Promise<void> {
  const { values } = parseArgs({
    args,
    options: {
      storage: { type: 'string', short: 's' },
    },
    strict: true,
  });

  const manager = new CheckpointManager(values.storage ? { storageDir: values.storage } : undefined);

  const manifests = await manager.listVersions();
  const active = await manager.getActive();

  if (manifests.length === 0) {
    console.log('No checkpoints found.');
    return;
  }

  console.log('');
  console.log('  Version      Created                    Bundle Hash     Size       Status');
  console.log('  ─────────────────────────────────────────────────────────────────────────');

  for (const m of manifests) {
    const isActive = active?.version === m.version;
    const status = isActive ? '● active' : '  ';
    const hash = m.bundleHash.slice(0, 12);
    const size = formatBytes(m.bundleSize).padEnd(10);
    const created = new Date(m.createdAt).toISOString().replace('T', ' ').slice(0, 19);

    console.log(`  ${m.version.padEnd(12)} ${created}   ${hash}...   ${size} ${status}`);
  }

  console.log('');
}

async function cliActivate(args: string[], deprecated: boolean): Promise<void> {
  const { positionals, values } = parseArgs({
    args,
    options: {
      storage: { type: 'string', short: 's' },
    },
    strict: true,
    allowPositionals: true,
  });

  const usage = `Usage: vector checkpoint ${deprecated ? 'rollback' : 'activate'} <version>`;
  const version = positionals[0];
  if (!version) {
    console.error('Error: version argument is required');
    console.error(usage);
    process.exit(1);
  }

  if (!isValidCheckpointVersion(version)) {
    console.error(`Error: invalid version ${JSON.stringify(version)}.`);
    console.error(
      'Version must be 1-64 characters [A-Za-z0-9._-], start with a letter or digit, and not contain "..".'
    );
    console.error(usage);
    process.exit(1);
  }

  if (deprecated) {
    console.log('"rollback" is deprecated; use "activate"');
  }

  const manager = new CheckpointManager(values.storage ? { storageDir: values.storage } : undefined);

  try {
    await manager.setActive(version);
    console.log(
      `Active checkpoint set to ${version}. On the next server start ${version} is pre-started and kept warm. ` +
        'Requests are served by a checkpoint only when they send the x-vector-checkpoint-version header.'
    );
  } catch (err: any) {
    console.error(`Failed to activate checkpoint: ${err.message}`);
    process.exit(1);
  }
}

async function cliRemove(args: string[]): Promise<void> {
  const { positionals, values } = parseArgs({
    args,
    options: {
      storage: { type: 'string', short: 's' },
    },
    strict: true,
    allowPositionals: true,
  });

  const version = positionals[0];
  if (!version) {
    console.error('Error: version argument is required');
    console.error('Usage: vector checkpoint remove <version>');
    process.exit(1);
  }

  if (!isValidCheckpointVersion(version)) {
    console.error(`Error: invalid version ${JSON.stringify(version)}.`);
    console.error(
      'Version must be 1-64 characters [A-Za-z0-9._-], start with a letter or digit, and not contain "..".'
    );
    console.error('Usage: vector checkpoint remove <version>');
    process.exit(1);
  }

  const manager = new CheckpointManager(values.storage ? { storageDir: values.storage } : undefined);

  try {
    await manager.remove(version);
    console.log(`Checkpoint ${version} removed.`);
  } catch (err: any) {
    console.error(`Failed to remove checkpoint: ${err.message}`);
    process.exit(1);
  }
}

function printCheckpointHelp(): void {
  console.log(`
Usage: vector checkpoint <command>

Commands:
  publish   --version <ver> [--routes <dir>] [--embed <path>] [--sidecar <path>] [--force]
                                              Build and store a checkpoint
  list                                          List all stored checkpoints
  activate  <version>                           Set the active checkpoint (pre-started and kept warm on next server start)
  rollback  <version>                           Deprecated alias for activate
  remove    <version>                           Delete a checkpoint

Options:
  -v, --version   Semver version string (e.g. 1.2.0)
  -r, --routes    Routes directory (default: ./routes)
  -s, --storage   Checkpoint storage dir (default: .vector/checkpoints)
      --force     Replace an existing version (dir + archive) instead of failing
      --embed     Embed an asset file (repeatable)
      --sidecar   Publish an asset as a sidecar blob (repeatable)
`);
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}
