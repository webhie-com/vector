import { afterEach, describe, expect, it } from 'bun:test';
import { existsSync, promises as fs } from 'node:fs';
import { join } from 'node:path';
import { sha256Hex } from '../../../src/checkpoint/artifacts/hasher';
import { CheckpointProcessManager } from '../../../src/checkpoint/process-manager';
import { CHECKPOINT_FORMAT_VERSION, type CheckpointManifest } from '../../../src/checkpoint/types';
import { makeTempDir } from '../../helpers/tmp';
import { waitFor } from '../../helpers/wait';

const tempDirs: string[] = [];
const managers: CheckpointProcessManager[] = [];

async function createTmp(prefix: string): Promise<string> {
  const dir = await makeTempDir(prefix);
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (managers.length > 0) {
    const pm = managers.pop()!;
    await pm.stopAll();
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await fs.rm(dir, { recursive: true, force: true });
  }
});

async function writeFakeChildBundle(
  storageDir: string,
  version: string,
  opts: { readyProtocol?: number; mode?: 'ok' | 'unhealthy' | 'hang' } = {}
): Promise<CheckpointManifest> {
  const versionDir = join(storageDir, version);
  await fs.mkdir(versionDir, { recursive: true });
  const bundlePath = join(versionDir, 'checkpoint.js');

  const mode = opts.mode ?? 'ok';
  const source =
    mode === 'hang'
      ? `setInterval(() => {}, 10_000);\n`
      : `const socketPath = process.env.VECTOR_CHECKPOINT_SOCKET;
const secret = process.env.VECTOR_CHECKPOINT_SECRET;
const nonce = process.env.VECTOR_CHECKPOINT_READY_NONCE;
const server = Bun.serve({
  unix: socketPath,
  fetch(req) {
    const url = new URL(req.url);
    if (url.pathname === '/_vector/health') {
      if (${mode === 'unhealthy' ? 'true' : 'false'}) {
        return new Response('unhealthy', { status: 503 });
      }
      if (secret && req.headers.get('x-vector-checkpoint-auth') !== secret) {
        return new Response('forbidden', { status: 403 });
      }
      return Response.json({ status: 'ok' });
    }
    return new Response('ok');
  },
});
if (${(opts.readyProtocol ?? 4) >= 2 ? 'true' : 'false'} && nonce) {
  process.stdout.write(JSON.stringify({ type: 'ready', nonce }) + '\\n');
} else {
  process.stdout.write('READY\\n');
}
process.on('SIGTERM', async () => {
  try { await server.stop(); } catch {}
  process.exit(0);
});
`;

  await fs.writeFile(bundlePath, source, 'utf-8');
  const bytes = new Uint8Array(await fs.readFile(bundlePath));
  return {
    formatVersion: CHECKPOINT_FORMAT_VERSION,
    version,
    createdAt: '2026-01-01T00:00:00.000Z',
    entrypoint: 'checkpoint.js',
    compileMode: 'js',
    routes: [],
    assets: [],
    bundleHash: sha256Hex(bytes),
    bundleSize: bytes.byteLength,
    readyProtocol: opts.readyProtocol ?? 4,
  };
}

describe('CheckpointProcessManager lifecycle', () => {
  it('validates entrypoint/bundle integrity, spawns, coalesces, health-checks, pins, tracks in-flight, and stops', async () => {
    const root = await createTmp('vec-pm-life-');
    const storageDir = join(root, 'storage');
    const manifest = await writeFakeChildBundle(storageDir, '1.0.0');

    const pm = new CheckpointProcessManager({ readyTimeoutMs: 5_000, idleTimeoutMs: 0, development: false });
    managers.push(pm);
    pm.setDevelopmentMode(true);

    // Rejects unsafe entrypoint, missing bundle, size mismatch, hash mismatch
    await expect(pm.spawn({ ...manifest, entrypoint: '../bad.js' }, storageDir)).rejects.toThrow(
      /Invalid checkpoint entrypoint/
    );
    await expect(pm.spawn({ ...manifest, entrypoint: 'missing.js' }, storageDir)).rejects.toThrow(
      /Checkpoint bundle not found/
    );
    await expect(pm.spawn({ ...manifest, bundleSize: manifest.bundleSize + 1 }, storageDir)).rejects.toThrow(
      /Checkpoint bundle hash mismatch/
    );
    await expect(pm.spawn({ ...manifest, bundleHash: '0'.repeat(64) }, storageDir)).rejects.toThrow(
      /Checkpoint bundle hash mismatch/
    );

    // Concurrent spawn coalesces to one child
    const [s1, s2] = await Promise.all([pm.spawn(manifest, storageDir), pm.spawn(manifest, storageDir)]);
    expect(s1.pid).toBe(s2.pid);
    expect(pm.isRunning('1.0.0')).toBe(true);
    expect(pm.getRunning('1.0.0')?.pid).toBe(s1.pid);
    expect(pm.getRunningVersions()).toEqual(['1.0.0']);

    // Already-running fast path
    const s3 = await pm.spawn(manifest, storageDir);
    expect(s3.pid).toBe(s1.pid);

    // Health check passes for running child and returns false for unknown version
    expect(await pm.health('1.0.0')).toBe(true);
    expect(await pm.health('9.9.9')).toBe(false);

    // Pin/unpin
    pm.pin('1.0.0');
    expect(pm.isPinned('1.0.0')).toBe(true);
    pm.unpin('1.0.0');
    expect(pm.isPinned('1.0.0')).toBe(false);

    // Concurrent stop coalesces cleanly; stopping unknown version is no-op
    await Promise.all([pm.stop('1.0.0'), pm.stop('1.0.0'), pm.stop('9.9.9')]);
    expect(pm.isRunning('1.0.0')).toBe(false);

    // Re-spawning hits bundle integrity cache (re-hashes only if evicted; we evicted on stop, so verify second spawn succeeds)
    const respawned = await pm.spawn(manifest, storageDir);
    expect(respawned.pid).not.toBe(s1.pid);

    // Invalidate ignores wrong pid, kills matching pid
    pm.invalidate('1.0.0', respawned.pid + 1);
    expect(pm.isRunning('1.0.0')).toBe(true);
    pm.invalidate('1.0.0', respawned.pid);
    expect(pm.isRunning('1.0.0')).toBe(false);
    await respawned.process.exited;

    // stopAll closes manager and blocks future spawns
    await pm.stopAll();
    await expect(pm.spawn(manifest, storageDir)).rejects.toThrow(/is closed/);
  });

  it('handles idle timeout with pinning and in-flight deferral, legacy protocol warning, crash cleanup, and stale socket sweeping', async () => {
    const root = await createTmp('vec-pm-idle-');
    const storageDir = join(root, 'storage');

    // Create stale socket files (dead PID) and a live PID file in versionDir before spawn
    const versionDir = join(storageDir, '1.0.0');
    await fs.mkdir(versionDir, { recursive: true });
    const staleSock = join(versionDir, 'run-999999999-deadbeef.sock');
    const liveSock = join(versionDir, `run-${process.pid}-deadbeef.sock`);
    const otherFile = join(versionDir, 'unrelated.txt');
    await fs.writeFile(staleSock, '');
    await fs.writeFile(liveSock, '');
    await fs.writeFile(otherFile, 'keep');

    const legacyManifest = await writeFakeChildBundle(storageDir, '1.0.0', { readyProtocol: 1 });
    const pm = new CheckpointProcessManager({ readyTimeoutMs: 5_000, idleTimeoutMs: 40 });
    managers.push(pm);

    // Pin before spawn so the 40ms idle timer fires and skips stopping the pinned child
    pm.pin('1.0.0');
    const spawned = await pm.spawn(legacyManifest, storageDir);
    expect(spawned.contextProtocol).toBe(1);
    // Stale socket was swept during spawn, live socket and unrelated file preserved
    expect(existsSync(staleSock)).toBe(false);
    expect(existsSync(liveSock)).toBe(true);
    expect(existsSync(otherFile)).toBe(true);

    const pinnedStart = Date.now();
    await waitFor(() => Date.now() - pinnedStart >= 80, { timeoutMs: 1_000, intervalMs: 10 });
    expect(pm.isRunning('1.0.0')).toBe(true);

    // Acquire an in-flight slot and unpin; unknown versions and wrong-PID releases must not drop the slot
    pm.markUsed('9.9.9');
    pm.acquire('9.9.9');
    pm.acquire('1.0.0', spawned.pid + 1);
    pm.acquire('1.0.0', spawned.pid);
    pm.unpin('1.0.0');
    pm.release('1.0.0', spawned.pid + 1);

    // Wait past the 40ms idle window: in-flight deferral must keep the child alive
    const unpinnedStart = Date.now();
    await waitFor(() => Date.now() - unpinnedStart >= 80, { timeoutMs: 1_000, intervalMs: 10 });
    expect(pm.isRunning('1.0.0')).toBe(true);

    // Release the real slot (plus an extra no-op release) -> idle check now stops the child
    pm.release('1.0.0', spawned.pid);
    pm.release('1.0.0');

    await waitFor(() => !pm.isRunning('1.0.0'), { timeoutMs: 2_000, intervalMs: 10 });
    expect(pm.isRunning('1.0.0')).toBe(false);

    // Crash detection: spawn an unhealthy child, verify health() -> false, kill -9 -> auto-removed from running
    const unhealthyManifest = await writeFakeChildBundle(storageDir, '2.0.0', { mode: 'unhealthy' });
    const pmNoIdle = new CheckpointProcessManager(5_000);
    managers.push(pmNoIdle);
    const crashed = await pmNoIdle.spawn(unhealthyManifest, storageDir);
    expect(await pmNoIdle.health('2.0.0')).toBe(false);
    crashed.process.kill('SIGKILL');
    await waitFor(() => !pmNoIdle.isRunning('2.0.0'), { timeoutMs: 2_000, intervalMs: 10 });
    expect(pmNoIdle.isRunning('2.0.0')).toBe(false);

    // Ready timeout terminates hanging child cleanly
    const hangManifest = await writeFakeChildBundle(storageDir, '3.0.0', { mode: 'hang' });
    const shortPm = new CheckpointProcessManager({ readyTimeoutMs: 60, idleTimeoutMs: 0 });
    managers.push(shortPm);
    await expect(shortPm.spawn(hangManifest, storageDir)).rejects.toThrow(/did not become ready within/i);
  });
});
