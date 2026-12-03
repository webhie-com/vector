import { existsSync, promises as fs } from 'node:fs';
import { join } from 'node:path';
import { sha256Hex } from '../../src/checkpoint/artifacts/hasher';
import { AssetStore } from '../../src/checkpoint/asset-store';
import { CheckpointManager } from '../../src/checkpoint/manager';
import type { CheckpointManifest } from '../../src/checkpoint/types';

/** Remove a directory tree if it exists — the shared checkpoint-test cleanup. */
export async function cleanupDir(dir: string): Promise<void> {
  if (existsSync(dir)) {
    await fs.rm(dir, { recursive: true, force: true });
  }
}

/** `CheckpointManager` bound to a test storage directory. */
export function createManager(storageDir: string, config?: { maxCheckpoints?: number }): CheckpointManager {
  return new CheckpointManager({ storageDir, ...config });
}

export interface FakeCheckpointOptions {
  /** `manifest.createdAt` (defaults to now). */
  createdAt?: string;
  /** `manifest.routes` (defaults to one `GET /test` route). */
  routes?: CheckpointManifest['routes'];
  /** Code written to `checkpoint.js` (defaults to an inert comment bundle). */
  bundle?: string;
  /** Write `manifest.json` with `JSON.stringify(manifest, null, 2)` (default `true`). */
  pretty?: boolean;
}

/**
 * Write `manifest.json` + `checkpoint.js` for a version without running the
 * real publish pipeline. `bundleHash` is the sha256 of the written bundle.
 */
export async function createFakeCheckpoint(
  manager: CheckpointManager,
  version: string,
  {
    createdAt = new Date().toISOString(),
    routes = [{ method: 'GET', path: '/test' }],
    bundle = '// fake bundle',
    pretty = true,
  }: FakeCheckpointOptions = {}
): Promise<CheckpointManifest> {
  const versionDir = manager.versionDir(version);
  await fs.mkdir(versionDir, { recursive: true });

  const manifest = createManifestFromAssets(version, [], { createdAt, routes, bundle });
  const indent = pretty ? 2 : undefined;
  await fs.writeFile(join(versionDir, 'manifest.json'), JSON.stringify(manifest, null, indent), 'utf-8');
  await fs.writeFile(join(versionDir, 'checkpoint.js'), bundle, 'utf-8');

  return manifest;
}

export interface TestCheckpointOptions {
  /** Materialize one sidecar asset (`fixtures/<version>/config.json`) into the manifest. */
  includeAsset?: boolean;
  /** Ready-handshake protocol (`2` writes the JSON `{ type: 'ready', nonce }` line). */
  readyProtocol?: number;
  /** `manifest.createdAt` (defaults to now). */
  createdAt?: string;
  /** `manifest.routes` (defaults to one `GET /test` route). */
  routes?: CheckpointManifest['routes'];
  /** Override the generated live-server bundle code. */
  bundle?: string;
}

/**
 * Write a version directory (live-server bundle + manifest, optional single
 * sidecar asset) directly under `storageDir` — for process/gateway tests that
 * spawn or resolve without a real publish.
 */
export async function createTestCheckpoint(
  storageDir: string,
  version: string,
  {
    includeAsset = false,
    readyProtocol,
    createdAt = new Date().toISOString(),
    routes = [{ method: 'GET', path: '/test' }],
    bundle,
  }: TestCheckpointOptions = {}
): Promise<CheckpointManifest> {
  const nonceReady = (readyProtocol ?? 1) >= 2;
  const checkpointCode =
    bundle ??
    `
const socketPath = process.env.VECTOR_CHECKPOINT_SOCKET;

const server = Bun.serve({
  unix: socketPath,
  routes: {
    '/_vector/health': {
      GET: () => Response.json({ status: 'ok', version: '${version}' }),
    },
    '/test': {
      GET: () => Response.json({ message: 'hello from checkpoint ${version}' }),
    },
  },
  fetch(req) {
    return Response.json({ error: true, message: 'Not Found' }, { status: 404 });
  },
});

${
  nonceReady
    ? `const readyNonce = process.env.VECTOR_CHECKPOINT_READY_NONCE;
process.stdout.write(JSON.stringify({ type: 'ready', nonce: readyNonce }) + '\\n');`
    : "process.stdout.write('READY\\n');"
}

process.on('SIGTERM', () => {
  server.stop();
  process.exit(0);
});
`;

  const versionDir = join(storageDir, version);
  await fs.mkdir(versionDir, { recursive: true });
  await fs.writeFile(join(versionDir, 'checkpoint.js'), checkpointCode, 'utf-8');

  const assets: CheckpointManifest['assets'] = [];
  if (includeAsset) {
    const fixtureDir = join(storageDir, 'fixtures', version);
    await fs.mkdir(fixtureDir, { recursive: true });
    const fixtureFile = join(fixtureDir, 'config.json');
    await fs.writeFile(fixtureFile, JSON.stringify({ version, feature: 'asset-materialization' }), 'utf-8');
    const store = new AssetStore(storageDir);
    assets.push(await store.addSidecar(`fixtures/${version}/config.json`, fixtureFile));
  }

  const manifest: CheckpointManifest = {
    formatVersion: 1,
    version,
    createdAt,
    entrypoint: 'checkpoint.js',
    routes,
    assets,
    bundleHash: sha256Hex(new TextEncoder().encode(checkpointCode)),
    bundleSize: Buffer.byteLength(checkpointCode),
    readyProtocol,
  };
  await fs.writeFile(join(versionDir, 'manifest.json'), JSON.stringify(manifest, null, 2), 'utf-8');

  return manifest;
}

export interface CreateManifestOptions {
  /** `manifest.createdAt` (defaults to now). */
  createdAt?: string;
  /** `manifest.routes` (defaults to none). */
  routes?: CheckpointManifest['routes'];
  /** Code written to `checkpoint.js` (defaults to a mocked spawn target). */
  bundle?: string;
}

/** Write `checkpoint.js` for a version and return its plain manifest. */
export async function createManifest(
  version: string,
  storageDir: string,
  { bundle = '// mocked spawn target', ...options }: CreateManifestOptions = {}
): Promise<CheckpointManifest> {
  return writeManifest(version, storageDir, [], { bundle, ...options });
}

export interface ManifestFromAssetsOptions {
  createdAt?: string;
  routes?: CheckpointManifest['routes'];
  bundle?: string;
  /** Override `manifest.bundleSize` (defaults to the bundle's byte length). */
  bundleSize?: number;
}

/** Build a `CheckpointManifest` value referencing already-stored assets. */
export function createManifestFromAssets(
  version: string,
  assets: CheckpointManifest['assets'],
  {
    createdAt = new Date().toISOString(),
    routes = [],
    bundle = '',
    bundleSize = Buffer.byteLength(bundle),
  }: ManifestFromAssetsOptions = {}
): CheckpointManifest {
  return {
    formatVersion: 1,
    version,
    createdAt,
    entrypoint: 'checkpoint.js',
    routes,
    assets,
    bundleHash: sha256Hex(new TextEncoder().encode(bundle)),
    bundleSize,
  };
}

async function writeManifest(
  version: string,
  storageDir: string,
  assets: CheckpointManifest['assets'],
  { createdAt, routes, bundle }: { createdAt?: string; routes?: CheckpointManifest['routes']; bundle: string }
): Promise<CheckpointManifest> {
  const versionDir = join(storageDir, version);
  await fs.mkdir(versionDir, { recursive: true });
  await fs.writeFile(join(versionDir, 'checkpoint.js'), bundle, 'utf-8');

  const manifest = createManifestFromAssets(version, assets, { createdAt, routes, bundle });
  await fs.writeFile(join(versionDir, 'manifest.json'), JSON.stringify(manifest), 'utf-8');

  return manifest;
}
