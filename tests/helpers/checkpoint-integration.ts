import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { mkdir, readdir, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { isAbsolute, join, resolve } from 'node:path';

export const REPO_ROOT = resolve(import.meta.dir, '../..');
export const CLI_ENTRY = join(REPO_ROOT, 'src', 'cli', 'index.ts');
export const VECTOR_IMPORT = JSON.stringify(join(REPO_ROOT, 'src', 'index.ts'));
export const ERRORS_IMPORT = JSON.stringify(join(REPO_ROOT, 'src', 'errors', 'index.ts'));
export const GRAPHQL_IMPORT = JSON.stringify(join(REPO_ROOT, 'src', 'graphql', 'index.ts'));

export const CHECKPOINT_MODES = ['js', 'aot'] as const;
export type CheckpointMode = (typeof CHECKPOINT_MODES)[number];

export interface CliResult {
  exitCode: number | null;
  stdout: string;
  stderr: string;
}

/** Run `vector checkpoint <args...>` as a real CLI subprocess. */
export async function runCheckpointCli(
  args: string[],
  options: { cwd?: string; env?: Record<string, string | undefined>; timeoutMs?: number } = {}
): Promise<CliResult> {
  const proc = Bun.spawn([process.execPath, CLI_ENTRY, 'checkpoint', ...args], {
    cwd: options.cwd ?? REPO_ROOT,
    env: options.env ?? { ...process.env },
    stdout: 'pipe',
    stderr: 'pipe',
    timeout: options.timeoutMs ?? 60_000,
  });
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  return { exitCode, stdout, stderr };
}

export interface PublishCheckpointOptions {
  version: string;
  routesDir: string;
  storageDir: string;
  mode?: CheckpointMode;
  embed?: string[];
  sidecar?: string[];
  force?: boolean;
  cwd?: string;
  env?: Record<string, string | undefined>;
}

/** Publish a real checkpoint (`js` or `aot`) via `vector checkpoint publish --experimental`. */
export async function publishCheckpoint(options: PublishCheckpointOptions): Promise<void> {
  const args = [
    'publish',
    '--experimental',
    '--version',
    options.version,
    '--routes',
    options.routesDir,
    '--storage',
    options.storageDir,
  ];
  if (options.mode === 'aot') {
    args.push('--aot');
  }
  if (options.force) {
    args.push('--force');
  }
  for (const path of options.embed ?? []) {
    args.push('--embed', path);
  }
  for (const path of options.sidecar ?? []) {
    args.push('--sidecar', path);
  }
  const result = await runCheckpointCli(args, { cwd: options.cwd, env: options.env });
  if (result.exitCode !== 0 || result.stderr.trim() !== '') {
    throw new Error(
      `checkpoint publish (${options.version}, ${options.mode ?? 'js'}) failed ` +
        `(exit ${result.exitCode}): stderr=${result.stderr} stdout=${result.stdout}`
    );
  }
}

/** Publish a `js` and `aot` pair from the same route files in parallel. */
export async function publishModePair(options: {
  routesDir: string;
  storageDir: string;
  baseVersion: string;
  embed?: string[];
  sidecar?: string[];
  cwd?: string;
}): Promise<Record<CheckpointMode, string>> {
  const versions: Record<CheckpointMode, string> = {
    js: `${options.baseVersion}-js`,
    aot: `${options.baseVersion}-aot`,
  };
  await Promise.all(
    CHECKPOINT_MODES.map((mode) =>
      publishCheckpoint({
        version: versions[mode],
        routesDir: options.routesDir,
        storageDir: options.storageDir,
        mode,
        embed: options.embed,
        sidecar: options.sidecar,
        cwd: options.cwd,
      })
    )
  );
  return versions;
}

/** Activate a published checkpoint version via `vector checkpoint activate --experimental`. */
export async function activateCheckpoint(version: string, storageDir: string, cwd?: string): Promise<void> {
  const result = await runCheckpointCli(['activate', '--experimental', version, '--storage', storageDir], { cwd });
  if (result.exitCode !== 0 || result.stderr.trim() !== '') {
    throw new Error(
      `checkpoint activate (${version}) failed (exit ${result.exitCode}): stderr=${result.stderr} stdout=${result.stdout}`
    );
  }
}

export function sha256Hex(data: string | Uint8Array): string {
  const hasher = new Bun.CryptoHasher('sha256');
  hasher.update(typeof data === 'string' ? new TextEncoder().encode(data) : data);
  return hasher.digest('hex');
}

export interface FaultCheckpointOptions {
  storageDir: string;
  version: string;
  bundleCode: string;
  manifestOverrides?: Record<string, unknown>;
}

/**
 * Write a minimal runnable fault child script + `manifest.json` directly on disk
 * (pure fs + Bun.CryptoHasher, zero internal Vector imports) to exercise crash, hang,
 * dead-socket, legacy readyProtocol, and integrity-failure paths with real child processes.
 */
export async function writeFaultCheckpoint({
  storageDir,
  version,
  bundleCode,
  manifestOverrides = {},
}: FaultCheckpointOptions): Promise<{ versionDir: string; bundlePath: string; manifestPath: string }> {
  const versionDir = join(storageDir, version);
  await mkdir(versionDir, { recursive: true });
  const entrypoint = typeof manifestOverrides.entrypoint === 'string' ? manifestOverrides.entrypoint : 'checkpoint.js';
  const bundlePath = join(versionDir, entrypoint);
  await writeFile(bundlePath, bundleCode, 'utf8');

  const manifest: Record<string, unknown> = {
    formatVersion: 1,
    version,
    createdAt: new Date().toISOString(),
    entrypoint,
    compileMode: 'js',
    routes: [{ method: 'GET', path: '/test' }],
    assets: [],
    bundleHash: sha256Hex(bundleCode),
    bundleSize: Buffer.byteLength(bundleCode, 'utf8'),
    readyProtocol: 4,
    ...manifestOverrides,
  };
  const manifestPath = join(versionDir, 'manifest.json');
  await writeFile(manifestPath, JSON.stringify(manifest, null, 2), 'utf8');
  return { versionDir, bundlePath, manifestPath };
}

/** Check whether a PID is still alive (treating Linux zombie `Z` state as dead). */
export function isPidAlive(pid: number): boolean {
  if (!Number.isSafeInteger(pid) || pid <= 0) {
    return false;
  }
  try {
    process.kill(pid, 0);
  } catch {
    return false;
  }
  if (process.platform === 'linux') {
    try {
      const stat = readFileSync(`/proc/${pid}/stat`, 'utf8');
      const state = stat.slice(stat.lastIndexOf(')') + 2).split(' ')[0];
      return state !== 'Z';
    } catch {
      return false;
    }
  }
  return true;
}

/**
 * Find all live socket files for `(storageDir, version)` across BOTH `<storageDir>/<version>`
 * (`run-<pid>-<8hex>.sock`) and candidate fallback socket roots (`vector-<digest>-<pid>-<8hex>.sock`),
 * matching `resolveCheckpointSocketPath()` on macOS/long-`TMPDIR` hosts where the default path exceeds 103 bytes.
 */
export async function findVersionSockets(storageDir: string, version: string): Promise<string[]> {
  const resolvedStorage = resolve(storageDir);
  const found: string[] = [];

  try {
    const entries = await readdir(join(resolvedStorage, version));
    for (const entry of entries) {
      if (/^run-\d+-[0-9a-f]{8}\.sock$/.test(entry)) {
        found.push(join(resolvedStorage, version, entry));
      }
    }
  } catch {
    // Version dir may not exist or have no local sockets.
  }

  const digest = createHash('sha256').update(resolvedStorage).update('\0').update(version).digest('hex').slice(0, 16);
  const fallbackPattern = new RegExp(`^vector-${digest}-\\d+-[0-9a-f]{8}\\.sock$`);

  const roots = new Set<string>();
  const override = process.env.VECTOR_CHECKPOINT_SOCKET_DIR?.trim();
  if (override) {
    roots.add(resolve(override));
  }
  const xdgRuntimeDir = process.env.XDG_RUNTIME_DIR?.trim();
  if (xdgRuntimeDir && isAbsolute(xdgRuntimeDir)) {
    roots.add(join(resolve(xdgRuntimeDir), 'vector'));
  }
  const uid = typeof process.getuid === 'function' ? process.getuid() : undefined;
  const suffix = uid === undefined ? 'vector' : `vector-${uid}`;
  const osTmp = resolve(tmpdir().replace(/\/+$/, ''));
  roots.add(join(osTmp, suffix));
  if (process.platform !== 'win32' && osTmp !== '/tmp') {
    roots.add(join('/tmp', suffix));
  }

  for (const root of roots) {
    try {
      const entries = await readdir(root);
      for (const entry of entries) {
        if (fallbackPattern.test(entry)) {
          found.push(join(root, entry));
        }
      }
    } catch {
      // Fallback root may not exist.
    }
  }

  return found;
}
