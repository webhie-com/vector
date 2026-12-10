// Checkpoint child process lifecycle, active pinning, idle shutdown, crash/respawn,
// dead-socket retry semantics, spawn-failure backoff, stdout forwarding, /_vector/health,
// and app.shutdown() cleanup — in both js and aot modes + real fault child bundles.
import { beforeAll, describe, expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { cp, mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { createCheckpointGateway } from '../../../src/checkpoint/index';
import { route } from '../../../src/index';
import { startApp } from '../../harness';
import {
  activateCheckpoint,
  CHECKPOINT_MODES,
  type CheckpointMode,
  findVersionSockets,
  isPidAlive,
  publishModePair,
  VECTOR_IMPORT,
  writeFaultCheckpoint,
} from '../../helpers/checkpoint-integration';
import { tempDir, withTempDir } from '../../helpers/tmp';
import { waitFor } from '../../helpers/wait';

const workDir = await withTempDir('vec-ckpt-lifecycle-');
const storageDir = join(workDir, 'storage');
let versions: Record<CheckpointMode, string>;

beforeAll(async () => {
  const routesDir = join(workDir, 'routes');
  await mkdir(routesDir, { recursive: true });
  await writeFile(
    join(routesDir, 'life.ts'),
    `import { route } from ${VECTOR_IMPORT};

export const pidRoute = route({ method: 'GET', path: '/pid' }, () => ({
  source: 'checkpoint',
  pid: process.pid,
}));

export const echoPost = route({ method: 'POST', path: '/echo' }, (ctx) => ({
  source: 'checkpoint',
  pid: process.pid,
  body: ctx.content,
}));

export const noisy = route({ method: 'GET', path: '/noisy' }, () => {
  console.log('child-log-line');
  return { ok: true, pid: process.pid };
});
`
  );
  versions = await publishModePair({ routesDir, storageDir, baseVersion: '1.0.0', cwd: workDir });
}, 120_000);

describe.each(CHECKPOINT_MODES)('checkpoint lifecycle, active pin, idle stop & shutdown (%s)', (mode) => {
  // @behaviour CKPT-ACTIVE-001 CKPT-ACTIVE-002 CKPT-ACTIVE-004 CKPT-PROC-001 CKPT-PROC-009
  test('active version pre-spawns, stays pinned across idleTimeoutMs and SIGKILL respawn, never serves untagged traffic, and stops on shutdown', async () => {
    await using local = await tempDir(`vec-ckpt-active-${mode}-`);
    const localStorage = join(local.path, 'storage');
    const ver = versions[mode];
    await mkdir(localStorage, { recursive: true });
    await cp(join(storageDir, ver), join(localStorage, ver), { recursive: true });
    await activateCheckpoint(ver, localStorage, local.path);

    let firstPid = -1;
    let respawnedPid = -1;

    await using app = await startApp({
      routes: [route({ method: 'GET', path: '/pid' }, () => ({ source: 'live', pid: process.pid }))],
      config: { experimental: { checkpoints: true } },
      checkpointGateway: createCheckpointGateway({ storageDir: localStorage, idleTimeoutMs: 150 }),
    });

    // Wait longer than idleTimeoutMs: the pre-started active child must stay warm (pinned).
    await Bun.sleep(280);
    const socketsBefore = await findVersionSockets(localStorage, ver);
    expect(socketsBefore.length).toBe(1);

    // Untagged request goes to live handler, never to the active checkpoint.
    const liveRes = await app.fetch('/pid');
    expect(liveRes.status).toBe(200);
    expect(await liveRes.json()).toEqual({ source: 'live', pid: process.pid });

    // Tagged request hits the already-pre-started active child (same socket, no new spawn).
    const r1 = await app.fetch('/pid', { headers: { 'x-vector-checkpoint-version': ver } });
    expect(r1.status).toBe(200);
    firstPid = ((await r1.json()) as { pid: number }).pid;
    expect(firstPid).toBeGreaterThan(0);
    expect(firstPid).not.toBe(process.pid);
    expect(socketsBefore[0]).toContain(`-${process.pid}-`);
    expect(await findVersionSockets(localStorage, ver)).toEqual(socketsBefore);

    // SIGKILL the pinned active child -> wait for parent's proc.exited crash detector.
    // CKPT-4: an unexpected post-READY exit records crash backoff (1s initial); requests during
    // the window get 503 + Retry-After without respawning, then the first request after backoff
    // expires respawns it with its active pin preserved.
    process.kill(firstPid, 'SIGKILL');
    await waitFor(
      () =>
        !isPidAlive(firstPid) &&
        app.logs.some((l) => l.level === 'error' && l.text.includes(`Checkpoint ${ver} exited with code`)),
      { timeoutMs: 3_000, intervalMs: 15 }
    );

    const duringBackoff = await app.fetch('/pid', { headers: { 'x-vector-checkpoint-version': ver } });
    expect(duringBackoff.status).toBe(503);
    expect(Number(duringBackoff.headers.get('retry-after'))).toBeGreaterThanOrEqual(1);
    expect(await findVersionSockets(localStorage, ver)).toEqual([]);

    // Wait for the 1s crash backoff to expire, then verify respawn succeeds and stays pinned.
    await Bun.sleep(1_050);
    const r2 = await app.fetch('/pid', { headers: { 'x-vector-checkpoint-version': ver } });
    expect(r2.status).toBe(200);
    respawnedPid = ((await r2.json()) as { pid: number }).pid;
    expect(respawnedPid).toBeGreaterThan(0);
    expect(respawnedPid).not.toBe(firstPid);

    // Wait past idleTimeoutMs again: respawned active child must still be alive (pin preserved).
    await Bun.sleep(280);
    expect(isPidAlive(respawnedPid)).toBe(true);

    // app.stop() / shutdown() terminates the child and cleans up its socket.
    await app.stop();
    await waitFor(() => !isPidAlive(respawnedPid), { timeoutMs: 3_000, intervalMs: 20 });
    expect(isPidAlive(respawnedPid)).toBe(false);
    expect(await findVersionSockets(localStorage, ver)).toEqual([]);
  }, 30_000);

  // @behaviour CKPT-CFG-006
  test('stops an unpinned child after idleTimeoutMs, and keeps it running when idleTimeoutMs <= 0', async () => {
    const ver = versions[mode];

    // 1. Positive idleTimeoutMs stops unpinned child when idle.
    await using idleApp = await startApp({
      routes: [
        route({ method: 'GET', path: '/pid' }, () => ({ source: 'live', pid: process.pid })),
        route({ method: 'GET', path: '/noisy' }, () => ({ ok: true })),
      ],
      config: { experimental: { checkpoints: true } },
      checkpointGateway: createCheckpointGateway({ storageDir, idleTimeoutMs: 150 }),
    });

    const r1 = await idleApp.fetch('/pid', { headers: { 'x-vector-checkpoint-version': ver } });
    expect(r1.status).toBe(200);
    const pid1 = ((await r1.json()) as { pid: number }).pid;
    expect(isPidAlive(pid1)).toBe(true);

    // Touch the child mid-window (including a noisy route that prints post-READY stdout) so the
    // idle timer reschedules with remainingMs > 0 before eventually stopping the child.
    await Bun.sleep(80);
    const noisyRes = await idleApp.fetch('/noisy', { headers: { 'x-vector-checkpoint-version': ver } });
    expect(noisyRes.status).toBe(200);
    expect(isPidAlive(pid1)).toBe(true);

    await waitFor(() => !isPidAlive(pid1), { timeoutMs: 3_000, intervalMs: 25 });
    expect(isPidAlive(pid1)).toBe(false);

    // 2. idleTimeoutMs: 0 disables idle shutdown.
    await using noIdleApp = await startApp({
      routes: [route({ method: 'GET', path: '/pid' }, () => ({ source: 'live', pid: process.pid }))],
      config: { experimental: { checkpoints: true } },
      checkpointGateway: createCheckpointGateway({ storageDir, idleTimeoutMs: 0 }),
    });

    const r2 = await noIdleApp.fetch('/pid', { headers: { 'x-vector-checkpoint-version': ver } });
    const pid2 = ((await r2.json()) as { pid: number }).pid;
    await Bun.sleep(220);
    expect(isPidAlive(pid2)).toBe(true);
  }, 30_000);

  // @behaviour CKPT-PROC-008
  test('published child exposes /_vector/health requiring its per-spawn auth secret', async () => {
    await using sockDir = await tempDir(`vec-ckpt-health-${mode}-`);
    const ver = versions[mode];
    const manifestPath = join(storageDir, ver, 'manifest.json');
    const manifest = JSON.parse(await readFile(manifestPath, 'utf8')) as { entrypoint: string; compileMode?: string };
    const bundlePath = join(storageDir, ver, manifest.entrypoint);
    const socketPath = join(sockDir.path, 'h.sock');
    const nonce = randomUUID();
    const secret = 'a'.repeat(64);

    const cmd = manifest.compileMode === 'aot' ? [bundlePath] : [process.execPath, 'run', bundlePath];
    const proc = Bun.spawn(cmd, {
      env: {
        ...process.env,
        VECTOR_CHECKPOINT_SOCKET: socketPath,
        VECTOR_CHECKPOINT_VERSION: ver,
        VECTOR_CHECKPOINT_READY_NONCE: nonce,
        VECTOR_CHECKPOINT_SECRET: secret,
        VECTOR_CHECKPOINT_ASSETS_DIR: join(storageDir, ver, '_materialized'),
      },
      stdin: 'pipe',
      stdout: 'pipe',
      stderr: 'pipe',
    });

    try {
      // Wait for READY nonce line on stdout.
      const reader = (proc.stdout as ReadableStream<Uint8Array>).getReader();
      const decoder = new TextDecoder();
      let buf = '';
      let ready = false;
      while (!ready) {
        const { done, value } = await reader.read();
        if (done) break;
        buf += decoder.decode(value, { stream: true });
        if (buf.includes(nonce)) ready = true;
      }
      reader.releaseLock();
      expect(ready).toBe(true);

      const unauth = await fetch('http://localhost/_vector/health', { unix: socketPath } as RequestInit);
      expect(unauth.status).toBe(403);

      const auth = await fetch('http://localhost/_vector/health', {
        unix: socketPath,
        headers: { 'x-vector-checkpoint-auth': secret },
      } as RequestInit);
      expect(auth.status).toBe(200);
      expect(await auth.json()).toMatchObject({ status: 'ok' });
    } finally {
      proc.kill('SIGTERM');
      await proc.exited;
    }
  }, 30_000);
});

describe('checkpoint dead sockets, fault children, backoff & stdout forwarding', () => {
  // @behaviour CKPT-PROC-002 CKPT-PROC-003 CKPT-PROC-004 CKPT-ROUTE-005
  test('dead socket retries GET/HEAD once after respawn, never retries POST/PUT/PATCH/DELETE, handles retry failure, and preserves healthy concurrent respawns', async () => {
    await using local = await tempDir('vec-ckpt-dead-sock-');
    const localStorage = join(local.path, 'storage');
    const counterFile = join(local.path, 'spawns.txt');

    // Fault child: serves /pid, /drop (stops its socket while keeping process alive for 2s so
    // `running` still holds the dead socket when the next request arrives), and /mutate.
    const dropChildCode = `
import { appendFileSync, unlinkSync } from 'node:fs';
const socketPath = process.env.VECTOR_CHECKPOINT_SOCKET;
const nonce = process.env.VECTOR_CHECKPOINT_READY_NONCE;
appendFileSync(${JSON.stringify(counterFile)}, process.pid + '\\n');

const server = Bun.serve({
  unix: socketPath,
  fetch(req) {
    const url = new URL(req.url);
    if (url.pathname === '/_vector/health') return Response.json({ status: 'ok' });
    if (url.pathname === '/drop') {
      // Close listening socket and unlink it while keeping process alive briefly so parent sees ECONNREFUSED/ENOENT.
      setTimeout(() => {
        server.stop(true);
        try { unlinkSync(socketPath); } catch {}
      }, 10);
      setTimeout(() => process.exit(0), 2000);
      return Response.json({ dropping: true, pid: process.pid });
    }
    return Response.json({ method: req.method, pid: process.pid });
  },
});
process.stdout.write(JSON.stringify({ type: 'ready', nonce }) + '\\n');
process.on('SIGTERM', () => { server.stop(true); process.exit(0); });
`;
    await writeFaultCheckpoint({ storageDir: localStorage, version: 'drop-1', bundleCode: dropChildCode });

    // Second fault child: spawn 1 works until /drop; spawn 2 emits READY and immediately stops its socket
    // so the GET retry itself also fails -> exercises retry catch -> 503.
    const doubleFailFile = join(local.path, 'double-fail.txt');
    const doubleFailCode = `
import { existsSync, unlinkSync, writeFileSync } from 'node:fs';
const socketPath = process.env.VECTOR_CHECKPOINT_SOCKET;
const nonce = process.env.VECTOR_CHECKPOINT_READY_NONCE;
const secondSpawn = existsSync(${JSON.stringify(doubleFailFile)});
writeFileSync(${JSON.stringify(doubleFailFile)}, 'spawned');

const server = Bun.serve({
  unix: socketPath,
  fetch(req) {
    const url = new URL(req.url);
    if (url.pathname === '/drop') {
      setTimeout(() => {
        server.stop(true);
        try { unlinkSync(socketPath); } catch {}
      }, 10);
      setTimeout(() => process.exit(0), 2000);
      return Response.json({ dropping: true });
    }
    return Response.json({ pid: process.pid });
  },
});
if (secondSpawn) {
  server.stop(true);
  try { unlinkSync(socketPath); } catch {}
  process.stdout.write(JSON.stringify({ type: 'ready', nonce }) + '\\n');
  setTimeout(() => process.exit(0), 2000);
} else {
  process.stdout.write(JSON.stringify({ type: 'ready', nonce }) + '\\n');
}
process.on('SIGTERM', () => { try { server.stop(true); } catch {} process.exit(0); });
`;
    await writeFaultCheckpoint({ storageDir: localStorage, version: 'double-fail', bundleCode: doubleFailCode });

    // Third fault child: closes the connection mid-request before returning headers -> forwarder 503.
    const crashMidCode = `
const socketPath = process.env.VECTOR_CHECKPOINT_SOCKET;
const nonce = process.env.VECTOR_CHECKPOINT_READY_NONCE;
const server = Bun.serve({
  unix: socketPath,
  fetch() {
    process.exit(1);
  },
});
process.stdout.write(JSON.stringify({ type: 'ready', nonce }) + '\\n');
process.on('SIGTERM', () => { server.stop(true); process.exit(0); });
`;
    await writeFaultCheckpoint({ storageDir: localStorage, version: 'crash-mid', bundleCode: crashMidCode });

    const routes = [
      route({ method: 'GET', path: '/test' }, () => ({ live: true })),
      route({ method: 'POST', path: '/test' }, () => ({ live: true })),
      route({ method: 'PUT', path: '/test' }, () => ({ live: true })),
      route({ method: 'PATCH', path: '/test' }, () => ({ live: true })),
      route({ method: 'DELETE', path: '/test' }, () => ({ live: true })),
      route({ method: 'GET', path: '/drop' }, () => ({ live: true })),
    ];

    await using app = await startApp({
      routes,
      config: { experimental: { checkpoints: true } },
      checkpointGateway: createCheckpointGateway({ storageDir: localStorage }),
    });

    const hDrop = { 'x-vector-checkpoint-version': 'drop-1' };

    // 1. Warm drop-1, drop its socket, wait until socket file is gone -> GET retries once after respawn!
    const init = (await (await app.fetch('/test', { headers: hDrop })).json()) as { pid: number };
    await app.fetch('/drop', { headers: hDrop });
    await waitFor(async () => (await findVersionSockets(localStorage, 'drop-1')).length === 0, {
      timeoutMs: 2_000,
      intervalMs: 10,
    });

    // Concurrent GET + HEAD hit dead socket -> invalidate stale pid, respawn once, succeed without stopping the healthy child!
    const [retryGet, retryHead] = await Promise.all([
      app.fetch('/test', { headers: hDrop }),
      app.fetch('/test', { method: 'HEAD', headers: hDrop }),
    ]);
    expect(retryGet.status).toBe(200);
    expect(retryHead.status).toBe(200);
    const afterRetry = (await retryGet.json()) as { pid: number };
    expect(afterRetry.pid).not.toBe(init.pid);
    expect(isPidAlive(afterRetry.pid)).toBe(true);

    // Verify the healthy respawned child still serves follow-up requests with the SAME pid (never killed by recovery).
    const followUp = (await (await app.fetch('/test', { headers: hDrop })).json()) as { pid: number };
    expect(followUp.pid).toBe(afterRetry.pid);

    // 2. Non-idempotent methods (POST, PUT, PATCH, DELETE) on dead socket -> 503 with retry-after: 1, NO retry.
    for (const method of ['POST', 'PUT', 'PATCH', 'DELETE'] as const) {
      await app.fetch('/test', { headers: hDrop }); // ensure running
      await app.fetch('/drop', { headers: hDrop });
      await waitFor(async () => (await findVersionSockets(localStorage, 'drop-1')).length === 0, {
        timeoutMs: 2_000,
        intervalMs: 10,
      });
      const res = await app.fetch('/test', { method, headers: hDrop });
      expect(res.status).toBe(503);
      expect(res.headers.get('retry-after')).toBe('1');
      expect(await res.json()).toMatchObject({
        error: true,
        message: 'Requested checkpoint version "drop-1" is unavailable',
        statusCode: 503,
      });
    }

    // 3. GET retry where respawned socket ALSO fails -> falls through to 503 with retry-after: 1.
    const hDouble = { 'x-vector-checkpoint-version': 'double-fail' };
    expect((await app.fetch('/test', { headers: hDouble })).status).toBe(200);
    await app.fetch('/drop', { headers: hDouble });
    await waitFor(async () => (await findVersionSockets(localStorage, 'double-fail')).length === 0, {
      timeoutMs: 2_000,
      intervalMs: 10,
    });
    const doubleFailRes = await app.fetch('/test', { headers: hDouble });
    expect(doubleFailRes.status).toBe(503);
    expect(doubleFailRes.headers.get('retry-after')).toBe('1');

    // 4. Child crashing mid-request (connection closed before response headers) -> 503 Checkpoint unavailable.
    const crashRes = await app.fetch('/test', { headers: { 'x-vector-checkpoint-version': 'crash-mid' } });
    expect(crashRes.status).toBe(503);
    expect(await crashRes.json()).toMatchObject({ error: true, statusCode: 503 });
  }, 30_000);

  // @behaviour CKPT-PROC-005 CKPT-ROUTE-005
  test('triggers per-version backoff on boot crash, JSON error before READY, corrupt manifest, and deduplicates failing concurrent spawns', async () => {
    await using local = await tempDir('vec-ckpt-backoff-');
    const localStorage = join(local.path, 'storage');
    const crashAttemptsFile = join(local.path, 'crash-attempts.txt');

    // 1. Boot crash: writes attempt line, prints pre-READY non-JSON & malformed-JSON lines, exits 1 before READY.
    await writeFaultCheckpoint({
      storageDir: localStorage,
      version: 'boot-crash',
      bundleCode: `
import { appendFileSync } from 'node:fs';
appendFileSync(${JSON.stringify(crashAttemptsFile)}, 'attempt\\n');
process.stdout.write('starting up before crash\\n{not-json\\n[]\\n{"type":"unknown"}\\ntrailing-no-newline');
await Bun.sleep(40);
process.exit(1);
`,
    });

    // 2. JSON IPC error line before READY (also tests early bare READY ignored for readyProtocol 4).
    await writeFaultCheckpoint({
      storageDir: localStorage,
      version: 'boot-error-json',
      bundleCode: `
process.stdout.write('READY\\n');
process.stdout.write(JSON.stringify({ type: 'error', message: 'db connection failed' }) + '\\n');
`,
    });

    // 3. Corrupt manifest.json (syntax error -> non-ENOENT readManifest failure -> 503 + backoff).
    await mkdir(join(localStorage, 'corrupt-manifest'), { recursive: true });
    await writeFile(join(localStorage, 'corrupt-manifest', 'manifest.json'), '{invalid-json');

    await using app = await startApp({
      routes: [route({ method: 'GET', path: '/test' }, () => ({ live: true }))],
      config: { experimental: { checkpoints: true } },
      checkpointGateway: createCheckpointGateway({ storageDir: localStorage }),
    });

    // Concurrent cold requests to boot-crash share a single failing spawn (resolver single-flight null path).
    const concurrent = await Promise.all([
      app.fetch('/test', { headers: { 'x-vector-checkpoint-version': 'boot-crash' } }),
      app.fetch('/test', { headers: { 'x-vector-checkpoint-version': 'boot-crash' } }),
      app.fetch('/test', { headers: { 'x-vector-checkpoint-version': 'boot-crash' } }),
    ]);
    for (const res of concurrent) {
      expect(res.status).toBe(503);
      expect(res.headers.get('retry-after')).toBe('1');
    }
    const attemptsAfterFirst = (await readFile(crashAttemptsFile, 'utf8')).trim().split('\n').filter(Boolean);
    expect(attemptsAfterFirst).toHaveLength(1);

    // Immediate follow-up request hits backoff without spawning a second child.
    const duringBackoff = await app.fetch('/test', { headers: { 'x-vector-checkpoint-version': 'boot-crash' } });
    expect(duringBackoff.status).toBe(503);
    expect(duringBackoff.headers.get('retry-after')).toBe('1');
    const attemptsDuringBackoff = (await readFile(crashAttemptsFile, 'utf8')).trim().split('\n').filter(Boolean);
    expect(attemptsDuringBackoff).toHaveLength(1);

    // JSON error line before READY -> 503 and logs error message.
    const errJsonRes = await app.fetch('/test', { headers: { 'x-vector-checkpoint-version': 'boot-error-json' } });
    expect(errJsonRes.status).toBe(503);
    expect(app.logs.some((l) => l.text.includes('db connection failed'))).toBe(true);

    // Corrupt manifest.json -> 503 (not 404).
    const corruptRes = await app.fetch('/test', { headers: { 'x-vector-checkpoint-version': 'corrupt-manifest' } });
    expect(corruptRes.status).toBe(503);
    expect(corruptRes.headers.get('retry-after')).toBe('1');
  }, 30_000);

  // @behaviour CKPT-PROC-006
  test('forwards child stdout lines prefixed with [checkpoint <version>] and inherits stderr', async () => {
    await using local = await tempDir('vec-ckpt-stdout-');
    const localStorage = join(local.path, 'storage');
    const ver = '1.0.0-log';

    await writeFaultCheckpoint({
      storageDir: localStorage,
      version: ver,
      bundleCode: `
const socketPath = process.env.VECTOR_CHECKPOINT_SOCKET;
const nonce = process.env.VECTOR_CHECKPOINT_READY_NONCE;
process.stdout.write('pre-ready-banner\\n');
const server = Bun.serve({
  unix: socketPath,
  fetch() {
    process.stdout.write('post-ready-request\\n');
    process.stderr.write('child-stderr-marker\\n');
    return Response.json({ ok: true });
  },
});
process.stdout.write(JSON.stringify({ type: 'ready', nonce }) + '\\n');
process.on('SIGTERM', () => { server.stop(true); process.exit(0); });
`,
    });

    const parentScript = join(local.path, 'parent.ts');
    await writeFile(
      parentScript,
      `import { route, startVector } from ${VECTOR_IMPORT};
const app = await startVector({
  config: {
    port: 0,
    hostname: '127.0.0.1',
    openapi: false,
    experimental: { checkpoints: true },
    checkpoint: { storageDir: ${JSON.stringify(localStorage)} },
  },
  routes: [route({ method: 'GET', path: '/log' }, () => ({ live: true }))],
});
try {
  const res = await fetch(\`http://127.0.0.1:\${app.config.port}/log\`, {
    headers: { 'x-vector-checkpoint-version': ${JSON.stringify(ver)} },
  });
  await res.json();
  await Bun.sleep(50);
} finally {
  await app.shutdown();
}
`
    );

    const proc = Bun.spawn([process.execPath, 'run', parentScript], {
      stdout: 'pipe',
      stderr: 'pipe',
      timeout: 20_000,
    });
    const [stdout, stderr, exitCode] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ]);
    expect(exitCode).toBe(0);
    expect(stdout).toContain(`[checkpoint ${ver}] pre-ready-banner`);
    expect(stdout).toContain(`[checkpoint ${ver}] post-ready-request`);
    expect(stderr).toContain('child-stderr-marker');
  }, 30_000);

  // @behaviour CKPT-PROC-009
  test('handles missing active version gracefully on startup and stop() called before start()', async () => {
    await using local = await tempDir('vec-ckpt-missing-active-');
    const localStorage = join(local.path, 'storage');
    await mkdir(localStorage, { recursive: true });
    await writeFile(
      join(localStorage, 'active.json'),
      JSON.stringify({ version: 'nonexistent-active', activatedAt: new Date().toISOString() })
    );

    // Server still starts when active.json points to a missing version, and logs an error.
    await using app = await startApp({
      routes: [route({ method: 'GET', path: '/ok' }, () => ({ ok: true }))],
      config: { experimental: { checkpoints: true } },
      checkpointGateway: createCheckpointGateway({ storageDir: localStorage }),
    });
    expect((await app.fetch('/ok')).status).toBe(200);
    expect(app.logs.some((l) => l.level === 'error' && l.text.includes('nonexistent-active'))).toBe(true);

    // Calling stop() before start() on a gateway is a safe no-op; requests after stop() return 503.
    const gw = createCheckpointGateway({ storageDir: localStorage });
    await gw.stop?.();
    await gw.start?.();
    const afterStopRes = await gw.handle(
      new Request('http://127.0.0.1/ok', { headers: { 'x-vector-checkpoint-version': versions.js } })
    );
    expect(afterStopRes?.status).toBe(404);

    const gw2 = createCheckpointGateway({ storageDir });
    await gw2.stop?.();
    const closedSpawnRes = await gw2.handle(
      new Request('http://127.0.0.1/pid', { headers: { 'x-vector-checkpoint-version': versions.js } })
    );
    expect(closedSpawnRes?.status).toBe(503);
  }, 20_000);

  // @behaviour CKPT-CFG-006 CKPT-PROC-009
  test('force-kills a child with SIGKILL when it ignores SIGTERM during shutdown', async () => {
    await using local = await tempDir('vec-ckpt-sigkill-');
    const localStorage = join(local.path, 'storage');

    await writeFaultCheckpoint({
      storageDir: localStorage,
      version: 'stubborn-1',
      bundleCode: `
const socketPath = process.env.VECTOR_CHECKPOINT_SOCKET;
const nonce = process.env.VECTOR_CHECKPOINT_READY_NONCE;
process.on('SIGTERM', () => { /* deliberately ignore SIGTERM */ });
Bun.serve({
  unix: socketPath,
  fetch: () => Response.json({ pid: process.pid }),
});
process.stdout.write(JSON.stringify({ type: 'ready', nonce }) + '\\n');
`,
    });

    let childPid = -1;
    await using app = await startApp({
      routes: [route({ method: 'GET', path: '/test' }, () => ({ live: true }))],
      config: { experimental: { checkpoints: true } },
      checkpointGateway: createCheckpointGateway({ storageDir: localStorage }),
    });

    const res = await app.fetch('/test', { headers: { 'x-vector-checkpoint-version': 'stubborn-1' } });
    expect(res.status).toBe(200);
    childPid = ((await res.json()) as { pid: number }).pid;
    expect(isPidAlive(childPid)).toBe(true);

    // stop() sends SIGTERM, waits STOP_TIMEOUT_MS (5s), then sends SIGKILL.
    await app.stop();
    expect(isPidAlive(childPid)).toBe(false);
  }, 20_000);

  // @behaviour CKPT-PROC-009
  test('app.shutdown() aborts and terminates a child that is still mid-boot before READY', async () => {
    await using local = await tempDir('vec-ckpt-stop-midboot-');
    const localStorage = join(local.path, 'storage');
    const pidFile = join(local.path, 'slow-boot.pid');

    await writeFaultCheckpoint({
      storageDir: localStorage,
      version: 'slow-boot-1',
      bundleCode: `
import { writeFileSync } from 'node:fs';
writeFileSync(${JSON.stringify(pidFile)}, String(process.pid));
const nonce = process.env.VECTOR_CHECKPOINT_READY_NONCE;
await Bun.sleep(400);
process.stdout.write(JSON.stringify({ type: 'ready', nonce }) + '\\n');
setInterval(() => {}, 1000);
`,
    });

    const app = await startApp({
      routes: [route({ method: 'GET', path: '/test' }, () => ({ live: true }))],
      config: { experimental: { checkpoints: true } },
      checkpointGateway: createCheckpointGateway({ storageDir: localStorage }),
    });

    const inflight = app
      .fetch('/test', { headers: { 'x-vector-checkpoint-version': 'slow-boot-1' } })
      .catch(() => null);
    await waitFor(async () => await Bun.file(pidFile).exists(), { timeoutMs: 3_000, intervalMs: 10 });
    const childPid = Number((await readFile(pidFile, 'utf8')).trim());

    await app.stop();
    await inflight;
    await waitFor(() => !isPidAlive(childPid), { timeoutMs: 3_000, intervalMs: 20 });
    expect(isPidAlive(childPid)).toBe(false);
  }, 20_000);

  // @behaviour CKPT-PROC-001 CKPT-PROC-005
  test('applies crash backoff after post-READY exit (503 + Retry-After, no respawn until expiry) while intentional idle stop does not back off (CKPT-4)', async () => {
    await using local = await tempDir('vec-ckpt-post-ready-backoff-');
    const localStorage = join(local.path, 'storage');
    const spawnLog = join(local.path, 'spawns.log');

    await writeFaultCheckpoint({
      storageDir: localStorage,
      version: 'crash-after-ready',
      bundleCode: `
import { appendFileSync } from 'node:fs';
const socketPath = process.env.VECTOR_CHECKPOINT_SOCKET;
const nonce = process.env.VECTOR_CHECKPOINT_READY_NONCE;
appendFileSync(${JSON.stringify(spawnLog)}, process.pid + '\\n');
const server = Bun.serve({
  unix: socketPath,
  fetch(req) {
    const url = new URL(req.url);
    if (url.pathname === '/_vector/health') return Response.json({ status: 'ok' });
    if (url.pathname === '/die') {
      setTimeout(() => process.exit(1), 15);
      return Response.json({ dying: true, pid: process.pid });
    }
    return Response.json({ ok: true, pid: process.pid });
  },
});
process.stdout.write(JSON.stringify({ type: 'ready', nonce }) + '\\n');
process.on('SIGTERM', () => { server.stop(true); process.exit(0); });
`,
    });

    await using app = await startApp({
      routes: [
        route({ method: 'GET', path: '/ok' }, () => ({ live: true })),
        route({ method: 'GET', path: '/die' }, () => ({ live: true })),
      ],
      config: { experimental: { checkpoints: true } },
      checkpointGateway: createCheckpointGateway({ storageDir: localStorage, idleTimeoutMs: 150 }),
    });

    const headers = { 'x-vector-checkpoint-version': 'crash-after-ready' };
    const r1 = await app.fetch('/ok', { headers });
    expect(r1.status).toBe(200);
    const pid1 = ((await r1.json()) as { pid: number }).pid;

    // 1. Intentional idle stop must NOT trigger crash backoff: immediate request respawns with 200.
    await waitFor(() => !isPidAlive(pid1), { timeoutMs: 3_000, intervalMs: 20 });
    const afterIdle = await app.fetch('/ok', { headers });
    expect(afterIdle.status).toBe(200);
    const pid2 = ((await afterIdle.json()) as { pid: number }).pid;
    expect(pid2).not.toBe(pid1);

    // 2. Unexpected exit after READY triggers crash backoff (1s): requests in window get 503 + Retry-After
    // and do NOT spawn a third child.
    expect((await app.fetch('/die', { headers })).status).toBe(200);
    await waitFor(
      () =>
        !isPidAlive(pid2) &&
        app.logs.some((l) => l.level === 'error' && l.text.includes('Checkpoint crash-after-ready exited with code')),
      { timeoutMs: 3_000, intervalMs: 15 }
    );

    const during1 = await app.fetch('/ok', { headers });
    const during2 = await app.fetch('/ok', { headers });
    expect(during1.status).toBe(503);
    expect(during1.headers.get('retry-after')).toBe('1');
    expect(during2.status).toBe(503);
    expect(during2.headers.get('retry-after')).toBe('1');

    const spawnsDuringBackoff = (await readFile(spawnLog, 'utf8')).trim().split('\n').filter(Boolean);
    expect(spawnsDuringBackoff).toHaveLength(2);

    // 3. After backoff expires (1s), next request respawns and serves 200.
    await Bun.sleep(1_050);
    const recovered = await app.fetch('/ok', { headers });
    expect(recovered.status).toBe(200);
    const pid3 = ((await recovered.json()) as { pid: number }).pid;
    expect(pid3).not.toBe(pid2);
    const spawnsAfterRecovery = (await readFile(spawnLog, 'utf8')).trim().split('\n').filter(Boolean);
    expect(spawnsAfterRecovery).toHaveLength(3);
  }, 20_000);

  // @behaviour CKPT-PROC-008 CKPT-CFG-007
  test('recycles a child that stops responding after forward timeout + failed health probe, deduplicates concurrent probes, and keeps a slow-but-healthy child alive (CKPT-5, CKPT-11)', async () => {
    await using local = await tempDir('vec-ckpt-hung-recycle-');
    const localStorage = join(local.path, 'storage');
    const healthHitsFile = join(local.path, 'health-hits.log');
    const modeFile = join(local.path, 'hung-mode.txt');

    // Child 1 ("slow-healthy"): /slow sleeps 350ms (> forwardTimeoutMs: 120) while /_vector/health responds 200 immediately.
    await writeFaultCheckpoint({
      storageDir: localStorage,
      version: 'slow-healthy',
      bundleCode: `
const socketPath = process.env.VECTOR_CHECKPOINT_SOCKET;
const secret = process.env.VECTOR_CHECKPOINT_SECRET;
const nonce = process.env.VECTOR_CHECKPOINT_READY_NONCE;
const server = Bun.serve({
  unix: socketPath,
  async fetch(req) {
    const url = new URL(req.url);
    if (url.pathname === '/_vector/health') {
      if (secret && req.headers.get('x-vector-checkpoint-auth') !== secret) {
        return new Response('forbidden', { status: 403 });
      }
      return Response.json({ status: 'ok' });
    }
    if (url.pathname === '/slow') {
      await Bun.sleep(350);
      return Response.json({ slow: true, pid: process.pid });
    }
    return Response.json({ pid: process.pid });
  },
});
process.stdout.write(JSON.stringify({ type: 'ready', nonce }) + '\\n');
process.on('SIGTERM', () => { server.stop(true); process.exit(0); });
`,
    });

    // Child 2 ("hung-child"): first spawn hangs on /hang AND returns 503 on /_vector/health after 80ms
    // (counting hits to prove concurrent probes are deduplicated), and ignores SIGTERM to also exercise
    // SIGKILL escalation + exit tracking via invalidate() (CKPT-11). Second spawn is healthy.
    await writeFaultCheckpoint({
      storageDir: localStorage,
      version: 'hung-child',
      bundleCode: `
import { appendFileSync, existsSync, writeFileSync } from 'node:fs';
const socketPath = process.env.VECTOR_CHECKPOINT_SOCKET;
const secret = process.env.VECTOR_CHECKPOINT_SECRET;
const nonce = process.env.VECTOR_CHECKPOINT_READY_NONCE;
const isFirstSpawn = !existsSync(${JSON.stringify(modeFile)});
writeFileSync(${JSON.stringify(modeFile)}, String(process.pid));
let hung = false;

const server = Bun.serve({
  unix: socketPath,
  async fetch(req) {
    const url = new URL(req.url);
    if (url.pathname === '/_vector/health') {
      if (secret && req.headers.get('x-vector-checkpoint-auth') !== secret) {
        return new Response('forbidden', { status: 403 });
      }
      appendFileSync(${JSON.stringify(healthHitsFile)}, process.pid + '\\n');
      if (isFirstSpawn && hung) {
        await Bun.sleep(80);
        return new Response('unhealthy', { status: 503 });
      }
      return Response.json({ status: 'ok' });
    }
    if (url.pathname === '/hang' && isFirstSpawn) {
      hung = true;
      return new Promise(() => {});
    }
    return Response.json({ pid: process.pid, healthy: true });
  },
});
process.stdout.write(JSON.stringify({ type: 'ready', nonce }) + '\\n');
process.on('SIGTERM', () => {
  if (isFirstSpawn) {
    // Deliberately ignore SIGTERM on the hung spawn so invalidate() must escalate to SIGKILL.
    return;
  }
  server.stop(true);
  process.exit(0);
});
`,
    });

    let hungPid = -1;
    let replacementPid = -1;

    await using app = await startApp({
      routes: [
        route({ method: 'GET', path: '/pid' }, () => ({ live: true })),
        route({ method: 'GET', path: '/slow' }, () => ({ live: true })),
        route({ method: 'GET', path: '/hang' }, () => ({ live: true })),
      ],
      config: { experimental: { checkpoints: true } },
      checkpointGateway: createCheckpointGateway({ storageDir: localStorage, forwardTimeoutMs: 120 }),
    });

    // 1. Slow-but-healthy child times out with 504, health probe succeeds, and SAME pid stays alive!
    const slowHeaders = { 'x-vector-checkpoint-version': 'slow-healthy' };
    const warmSlow = (await (await app.fetch('/pid', { headers: slowHeaders })).json()) as { pid: number };
    const timedOutSlow = await app.fetch('/slow', { headers: slowHeaders });
    expect(timedOutSlow.status).toBe(504);
    const afterSlow = (await (await app.fetch('/pid', { headers: slowHeaders })).json()) as { pid: number };
    expect(afterSlow.pid).toBe(warmSlow.pid);
    expect(isPidAlive(warmSlow.pid)).toBe(true);

    // 2. Hung child times out on two concurrent requests -> ONE deduplicated health probe fails -> child invalidated.
    const hungHeaders = { 'x-vector-checkpoint-version': 'hung-child' };
    const warmHung = (await (await app.fetch('/pid', { headers: hungHeaders })).json()) as { pid: number };
    hungPid = warmHung.pid;

    const [h1, h2] = await Promise.all([
      app.fetch('/hang', { headers: hungHeaders }),
      app.fetch('/hang', { headers: hungHeaders }),
    ]);
    expect(h1.status).toBe(504);
    expect(h2.status).toBe(504);

    // Health probe was deduplicated to a single /_vector/health call for the hung pid.
    const hits = (await readFile(healthHitsFile, 'utf8')).trim().split('\n').filter(Boolean);
    expect(hits).toEqual([String(hungPid)]);

    // Next request immediately respawns a fresh healthy child (even while old stubborn pid is in SIGTERM grace period).
    const fresh = await app.fetch('/pid', { headers: hungHeaders });
    expect(fresh.status).toBe(200);
    replacementPid = ((await fresh.json()) as { pid: number }).pid;
    expect(replacementPid).not.toBe(hungPid);
    expect(isPidAlive(replacementPid)).toBe(true);

    // app.stop() tracks the invalidated SIGTERM-ignoring hung child until SIGKILL kills it (CKPT-11).
    await app.stop();
    expect(isPidAlive(hungPid)).toBe(false);
    expect(isPidAlive(replacementPid)).toBe(false);
  }, 30_000);

  // @behaviour CKPT-CFG-009
  test('enforces maxRunningChildren: 2 by evicting LRU idle child and returning 503 when none is idle (CKPT-3)', async () => {
    await using local = await tempDir('vec-ckpt-max-children-');
    const localStorage = join(local.path, 'storage');

    const childBundle = (label: string) => `
const socketPath = process.env.VECTOR_CHECKPOINT_SOCKET;
const nonce = process.env.VECTOR_CHECKPOINT_READY_NONCE;
const server = Bun.serve({
  unix: socketPath,
  fetch(req) {
    const url = new URL(req.url);
    if (url.pathname === '/_vector/health') return Response.json({ status: 'ok' });
    if (url.pathname === '/hold') {
      const encoder = new TextEncoder();
      const body = new ReadableStream({
        start(controller) {
          controller.enqueue(encoder.encode('open\\n'));
          const timer = setInterval(() => {
            try { controller.enqueue(encoder.encode('tick\\n')); } catch { clearInterval(timer); }
          }, 50);
          req.signal.addEventListener('abort', () => {
            clearInterval(timer);
            try { controller.close(); } catch {}
          });
        },
      });
      return new Response(body, { headers: { 'content-type': 'text/plain' } });
    }
    return Response.json({ version: ${JSON.stringify(label)}, pid: process.pid });
  },
});
process.stdout.write(JSON.stringify({ type: 'ready', nonce }) + '\\n');
process.on('SIGTERM', () => { server.stop(true); process.exit(0); });
`;

    await writeFaultCheckpoint({ storageDir: localStorage, version: 'cap-1', bundleCode: childBundle('cap-1') });
    await writeFaultCheckpoint({ storageDir: localStorage, version: 'cap-2', bundleCode: childBundle('cap-2') });
    await writeFaultCheckpoint({ storageDir: localStorage, version: 'cap-3', bundleCode: childBundle('cap-3') });
    await activateCheckpoint('cap-1', localStorage, local.path);

    await using app = await startApp({
      routes: [
        route({ method: 'GET', path: '/info' }, () => ({ live: true })),
        route({ method: 'GET', path: '/hold' }, () => ({ live: true })),
      ],
      config: { experimental: { checkpoints: true } },
      checkpointGateway: createCheckpointGateway({ storageDir: localStorage, maxRunningChildren: 2 }),
    });

    // cap-1 is pre-started and pinned; spawn cap-2 so 2 children are running (cap-1 pinned, cap-2 idle).
    const r1 = (await (await app.fetch('/info', { headers: { 'x-vector-checkpoint-version': 'cap-1' } })).json()) as {
      pid: number;
    };
    const r2 = (await (await app.fetch('/info', { headers: { 'x-vector-checkpoint-version': 'cap-2' } })).json()) as {
      pid: number;
    };
    expect(isPidAlive(r1.pid)).toBe(true);
    expect(isPidAlive(r2.pid)).toBe(true);

    // 1. Hold an open stream on cap-2 (in-flight > 0) while cap-1 is pinned -> no idle child exists!
    // Requesting cap-3 must return 503 without evicting cap-1 or cap-2.
    const holdController = new AbortController();
    const holdRes = await app.fetch('/hold', {
      headers: { 'x-vector-checkpoint-version': 'cap-2' },
      signal: holdController.signal,
    });
    expect(holdRes.status).toBe(200);
    const holdReader = holdRes.body!.getReader();
    await holdReader.read();

    const rejected = await app.fetch('/info', { headers: { 'x-vector-checkpoint-version': 'cap-3' } });
    expect(rejected.status).toBe(503);
    expect(rejected.headers.get('retry-after')).toBe('1');
    expect(isPidAlive(r1.pid)).toBe(true);
    expect(isPidAlive(r2.pid)).toBe(true);

    // 2. Close the stream on cap-2 so cap-2 becomes idle -> requesting cap-3 evicts cap-2
    // (never pinned cap-1!) and succeeds with 200 (no backoff from the earlier capacity 503).
    holdController.abort();
    await holdReader.cancel().catch(() => {});

    let r3: { pid: number } | null = null;
    await waitFor(
      async () => {
        const res = await app.fetch('/info', { headers: { 'x-vector-checkpoint-version': 'cap-3' } });
        if (res.status !== 200) {
          return false;
        }
        r3 = (await res.json()) as { pid: number };
        return true;
      },
      { timeoutMs: 3_000, intervalMs: 25 }
    );
    expect(r3).not.toBeNull();
    expect(isPidAlive(r1.pid)).toBe(true);
    expect(isPidAlive(r3!.pid)).toBe(true);
    expect(isPidAlive(r2.pid)).toBe(false);
  }, 30_000);
});
