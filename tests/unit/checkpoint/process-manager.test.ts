import { afterEach, describe, expect, it } from 'bun:test';
import { existsSync, promises as fs } from 'node:fs';
import { join } from 'node:path';
import { sha256Hex } from '../../../src/checkpoint/artifacts/hasher';
import {
  buildCheckpointChildEnv,
  CheckpointCapacityError,
  CheckpointProcessManager,
} from '../../../src/checkpoint/process-manager';
import { CHECKPOINT_FORMAT_VERSION, type CheckpointManifest } from '../../../src/checkpoint/types';
import { isPidAlive } from '../../helpers/checkpoint-integration';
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
  opts: { readyProtocol?: number; mode?: 'ok' | 'unhealthy' | 'hang' | 'ignore-sigterm' | 'hang-health' } = {}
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
      if (${mode === 'hang-health' ? 'true' : 'false'}) {
        return new Promise(() => {});
      }
      if (${mode === 'unhealthy' ? 'true' : 'false'}) {
        return new Response('unhealthy', { status: 503 });
      }
      if (secret && req.headers.get('x-vector-checkpoint-auth') !== secret) {
        return new Response('forbidden', { status: 403 });
      }
      return Response.json({ status: 'ok' });
    }
    return Response.json({
      pid: process.pid,
      maxBody: process.env.VECTOR_CHECKPOINT_MAX_REQUEST_BODY_SIZE ?? null,
    });
  },
});
if (${(opts.readyProtocol ?? 4) >= 2 ? 'true' : 'false'} && nonce) {
  process.stdout.write(JSON.stringify({ type: 'ready', nonce }) + '\\n');
} else {
  process.stdout.write('READY\\n');
}
process.on('SIGTERM', async () => {
  if (${mode === 'ignore-sigterm' ? 'true' : 'false'}) {
    return;
  }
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

  it('invalidate() escalates to SIGKILL after grace period, tracks dying child until exit, and does not trigger crash callback (CKPT-11)', async () => {
    const root = await createTmp('vec-pm-inv-sigkill-');
    const storageDir = join(root, 'storage');
    const stubbornManifest = await writeFakeChildBundle(storageDir, '1.0.0', { mode: 'ignore-sigterm' });

    const unexpectedExits: Array<{ version: string; code: number | null }> = [];
    const pm = new CheckpointProcessManager({
      readyTimeoutMs: 5_000,
      idleTimeoutMs: 0,
      stopTimeoutMs: 800,
    });
    managers.push(pm);
    pm.onUnexpectedExit((version, code) => unexpectedExits.push({ version, code }));

    const spawned = await pm.spawn(stubbornManifest, storageDir);
    expect(isPidAlive(spawned.pid)).toBe(true);

    // invalidate() removes from active map immediately so new requests can respawn right away,
    // while keeping the dying process tracked until SIGKILL completes.
    pm.invalidate('1.0.0', spawned.pid);
    expect(pm.isRunning('1.0.0')).toBe(false);
    // Still alive briefly during grace period because it ignores SIGTERM.
    expect(isPidAlive(spawned.pid)).toBe(true);

    // stop('1.0.0') and stopAll() both wait for the invalidated child to actually exit.
    let stopResolved = false;
    const stopPromise = pm.stop('1.0.0').then(() => {
      stopResolved = true;
    });
    await Promise.resolve();
    expect(stopResolved).toBe(false);
    expect(isPidAlive(spawned.pid)).toBe(true);

    await stopPromise;
    expect(stopResolved).toBe(true);
    expect(isPidAlive(spawned.pid)).toBe(false);
    expect(unexpectedExits).toEqual([]);

    // Also verify invalidate(version) without pid + stopAll() waits for SIGKILL escalation.
    const spawned2 = await pm.spawn(stubbornManifest, storageDir);
    pm.invalidate('1.0.0');
    expect(pm.isRunning('1.0.0')).toBe(false);
    await pm.stopAll();
    expect(isPidAlive(spawned2.pid)).toBe(false);
    expect(unexpectedExits).toEqual([]);
  });

  it('notifies onUnexpectedExit only for post-READY crashes and not for intentional stops (CKPT-4)', async () => {
    const root = await createTmp('vec-pm-crash-cb-');
    const storageDir = join(root, 'storage');
    const m1 = await writeFakeChildBundle(storageDir, '1.0.0');
    const m2 = await writeFakeChildBundle(storageDir, '2.0.0');

    const unexpectedExits: Array<{ version: string; code: number | null }> = [];
    const pm = new CheckpointProcessManager({ readyTimeoutMs: 5_000, idleTimeoutMs: 0 });
    managers.push(pm);
    pm.onUnexpectedExit((version, code) => unexpectedExits.push({ version, code }));

    // Intentional stop does not fire onUnexpectedExit
    const s1 = await pm.spawn(m1, storageDir);
    await pm.stop('1.0.0');
    expect(isPidAlive(s1.pid)).toBe(false);
    expect(unexpectedExits).toEqual([]);

    // Unexpected post-READY SIGKILL fires onUnexpectedExit
    const s2 = await pm.spawn(m2, storageDir);
    s2.process.kill('SIGKILL');
    await waitFor(() => unexpectedExits.length === 1, { timeoutMs: 2_000, intervalMs: 10 });
    expect(unexpectedExits[0]!.version).toBe('2.0.0');
    expect(pm.isRunning('2.0.0')).toBe(false);
  });

  it('enforces maxRunningChildren via LRU idle eviction, rejects with CheckpointCapacityError when none idle, and serializes concurrent spawns (CKPT-3)', async () => {
    const root = await createTmp('vec-pm-cap-');
    const storageDir = join(root, 'storage');
    const m1 = await writeFakeChildBundle(storageDir, '1.0.0');
    const m2 = await writeFakeChildBundle(storageDir, '2.0.0');
    const m3 = await writeFakeChildBundle(storageDir, '3.0.0');
    const m4 = await writeFakeChildBundle(storageDir, '4.0.0');

    const unexpectedExits: string[] = [];
    const pm = new CheckpointProcessManager({
      readyTimeoutMs: 5_000,
      idleTimeoutMs: 0,
      maxRunningChildren: 2,
    });
    managers.push(pm);
    pm.onUnexpectedExit((version) => unexpectedExits.push(version));

    const s1 = await pm.spawn(m1, storageDir);
    const s2 = await pm.spawn(m2, storageDir);
    // Touch 1.0.0 so 2.0.0 becomes the LRU idle child
    pm.markUsed('1.0.0');

    // Spawning 3.0.0 evicts LRU idle 2.0.0 (not 1.0.0) without triggering crash callback
    const s3 = await pm.spawn(m3, storageDir);
    expect(pm.isRunning('1.0.0')).toBe(true);
    expect(pm.isRunning('2.0.0')).toBe(false);
    expect(pm.isRunning('3.0.0')).toBe(true);
    expect(isPidAlive(s2.pid)).toBe(false);
    expect(unexpectedExits).toEqual([]);

    // Pin 1.0.0 and hold in-flight on 3.0.0 -> no idle child left -> spawning 4.0.0 throws CheckpointCapacityError
    pm.pin('1.0.0');
    pm.acquire('3.0.0', s3.pid);
    await expect(pm.spawn(m4, storageDir)).rejects.toThrow(CheckpointCapacityError);
    expect(pm.getRunningVersions().sort()).toEqual(['1.0.0', '3.0.0']);

    // Release 3.0.0 -> stop 3.0.0 so 1 slot is free (1.0.0 pinned) -> concurrent spawns of 2.0.0 and 4.0.0 race for the last slot
    pm.release('3.0.0', s3.pid);
    await pm.stop('3.0.0');
    expect(pm.getRunningVersions()).toEqual(['1.0.0']);

    const results = await Promise.allSettled([pm.spawn(m2, storageDir), pm.spawn(m4, storageDir)]);
    const fulfilled = results.filter((r) => r.status === 'fulfilled');
    const rejected = results.filter((r) => r.status === 'rejected') as PromiseRejectedResult[];
    expect(fulfilled).toHaveLength(1);
    expect(rejected).toHaveLength(1);
    expect(rejected[0]!.reason).toBeInstanceOf(CheckpointCapacityError);
    expect(pm.getRunningVersions()).toHaveLength(2);
    expect(pm.isRunning('1.0.0')).toBe(true);
    expect(isPidAlive(s1.pid)).toBe(true);

    // Fractional maxRunningChildren floors (1.9 -> 1); NaN / Infinity / <= 0 disable the cap
    const flooredPm = new CheckpointProcessManager({
      readyTimeoutMs: 5_000,
      idleTimeoutMs: 0,
      maxRunningChildren: 1.9,
    });
    managers.push(flooredPm);
    await flooredPm.spawn(m1, storageDir);
    await flooredPm.spawn(m2, storageDir);
    expect(flooredPm.getRunningVersions()).toEqual(['2.0.0']);

    const unboundedPm = new CheckpointProcessManager({
      readyTimeoutMs: 5_000,
      idleTimeoutMs: 0,
      maxRunningChildren: Number.NaN,
    });
    managers.push(unboundedPm);
    await unboundedPm.spawn(m1, storageDir);
    await unboundedPm.spawn(m2, storageDir);
    expect(unboundedPm.getRunningVersions().sort()).toEqual(['1.0.0', '2.0.0']);
  });

  it('supports healthTimeoutMs, pid-checked health(), and VECTOR_CHECKPOINT_MAX_REQUEST_BODY_SIZE env forwarding (CKPT-5, CKPT-6)', async () => {
    const root = await createTmp('vec-pm-env-health-');
    const storageDir = join(root, 'storage');

    // Env helper forwarding and stripping
    const withLimit = buildCheckpointChildEnv({
      socketPath: '/tmp/a.sock',
      version: '1.0.0',
      readyNonce: 'n',
      secret: 's',
      assetsDir: '/tmp/a',
      maxRequestBodySize: 150 * 1024 * 1024,
      baseEnv: { VECTOR_CHECKPOINT_MAX_REQUEST_BODY_SIZE: '999' },
    });
    expect(withLimit.VECTOR_CHECKPOINT_MAX_REQUEST_BODY_SIZE).toBe(String(150 * 1024 * 1024));

    const stripped = buildCheckpointChildEnv({
      socketPath: '/tmp/a.sock',
      version: '1.0.0',
      readyNonce: 'n',
      secret: 's',
      assetsDir: '/tmp/a',
      maxRequestBodySize: undefined,
      baseEnv: { VECTOR_CHECKPOINT_MAX_REQUEST_BODY_SIZE: '999' },
    });
    expect(stripped.VECTOR_CHECKPOINT_MAX_REQUEST_BODY_SIZE).toBeUndefined();

    // Child observes forwarded VECTOR_CHECKPOINT_MAX_REQUEST_BODY_SIZE
    const okManifest = await writeFakeChildBundle(storageDir, '1.0.0');
    const pm = new CheckpointProcessManager({
      readyTimeoutMs: 5_000,
      idleTimeoutMs: 0,
      healthTimeoutMs: 80,
      maxRunningChildren: 0,
    });
    managers.push(pm);
    pm.setMaxRequestBodySize(135 * 1024 * 1024);

    const spawned = await pm.spawn(okManifest, storageDir);
    expect(await pm.health('1.0.0', spawned.pid + 1)).toBe(false);
    expect(await pm.health('1.0.0', spawned.pid)).toBe(true);

    const childRes = await fetch('http://localhost/info', { unix: spawned.socketPath } as RequestInit);
    const body = (await childRes.json()) as { maxBody: string | null };
    expect(body.maxBody).toBe(String(135 * 1024 * 1024));

    // Hung /_vector/health times out cleanly within healthTimeoutMs
    const hangHealthManifest = await writeFakeChildBundle(storageDir, '2.0.0', { mode: 'hang-health' });
    const hung = await pm.spawn(hangHealthManifest, storageDir);
    const start = Date.now();
    expect(await pm.health('2.0.0', hung.pid)).toBe(false);
    expect(Date.now() - start).toBeLessThan(1_000);
  });
});
