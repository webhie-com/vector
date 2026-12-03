import { existsSync } from 'node:fs';
import { chmod, mkdir, mkdtemp, readdir, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

export const PACKAGE_ROOT = join(import.meta.dir, '..', '..');
export const DIST_DIR = join(PACKAGE_ROOT, 'dist');

export const SPAWN_TIMEOUT_MS = 60_000;

export interface PackedConsumer {
  /** Temp consumer root, always OUTSIDE the repo (nothing resolves via repo src/). */
  root: string;
  /** Extracted tarball contents: <root>/node_modules/vector-framework. */
  packageDir: string;
  /** The single `npm pack` tarball produced for the whole suite. */
  tarball: string;
  /** <root>/node_modules/.bin/vector symlink into the packed dist/cli.js. */
  binPath: string;
}

let shared: Promise<PackedConsumer> | null = null;
let refCount = 0;

/**
 * Pack the built dist/ exactly once per test process and extract it into a
 * throwaway consumer layout, fully offline (no `bun install`; type deps are
 * symlinked from the repo's own node_modules).
 */
export function getConsumer(): Promise<PackedConsumer> {
  refCount += 1;
  if (!shared) {
    shared = buildConsumer();
  }
  return shared;
}

/** Cached handle for helpers inside a file whose `beforeAll` already held one. */
export function peekConsumer(): Promise<PackedConsumer> {
  if (!shared) {
    throw new Error('run bun run build first');
  }
  return shared;
}

/** Release one file's hold; the last `afterAll` removes the temp dir. */
export async function releaseConsumer(): Promise<void> {
  refCount = Math.max(0, refCount - 1);
  if (refCount > 0 || !shared) {
    return;
  }
  const promise = shared;
  shared = null;
  const consumer = await promise.catch(() => null);
  if (consumer) {
    await rm(consumer.root, { recursive: true, force: true });
  }
}

async function buildConsumer(): Promise<PackedConsumer> {
  if (!existsSync(DIST_DIR)) {
    throw new Error('run bun run build first');
  }

  const root = await mkdtemp(join(tmpdir(), 'vector-contract-consumer-'));
  try {
    return await populateConsumer(root);
  } catch (error) {
    await rm(root, { recursive: true, force: true });
    throw error;
  }
}

async function populateConsumer(root: string): Promise<PackedConsumer> {
  const packDir = join(root, 'pack');
  const nodeModules = join(root, 'node_modules');
  const packageDir = join(nodeModules, 'vector-framework');
  const binDir = join(nodeModules, '.bin');
  await mkdir(packDir, { recursive: true });
  await mkdir(packageDir, { recursive: true });
  await mkdir(binDir, { recursive: true });

  const pack = Bun.spawnSync(['npm', 'pack', '--pack-destination', packDir], {
    cwd: PACKAGE_ROOT,
    timeout: SPAWN_TIMEOUT_MS,
  });
  if (pack.exitCode !== 0) {
    throw new Error(`npm pack failed: ${pack.stderr.toString()}`);
  }
  const tarballs = (await readdir(packDir)).filter((name) => name.endsWith('.tgz'));
  if (tarballs.length === 0) {
    throw new Error(`npm pack produced no tarball in ${packDir}`);
  }
  const tarball = join(packDir, tarballs[0]!);

  const extract = Bun.spawnSync(['tar', '-xzf', tarball, '--strip-components=1', '-C', packageDir], {
    timeout: SPAWN_TIMEOUT_MS,
  });
  if (extract.exitCode !== 0) {
    throw new Error(`tar extraction failed: ${extract.stderr.toString()}`);
  }

  // Offline type deps: symlink from the repo instead of `bun install`.
  for (const name of ['@types/bun', 'bun-types', 'typescript', 'zod', '@arethetypeswrong', 'publint']) {
    const source = join(PACKAGE_ROOT, 'node_modules', name);
    if (!existsSync(source)) {
      continue;
    }
    const dest = join(nodeModules, name);
    await mkdir(dirname(dest), { recursive: true });
    await symlink(source, dest);
  }

  await writeFile(join(root, 'package.json'), JSON.stringify({ name: 'vector-contract-consumer', private: true }));

  // Mirror what `npm install` does for bin entries: mark the packed bin executable.
  const binPath = join(binDir, 'vector');
  await chmod(join(packageDir, 'dist', 'cli.js'), 0o755);
  await symlink(join('..', 'vector-framework', 'dist', 'cli.js'), binPath);

  return { root, packageDir, tarball, binPath };
}
