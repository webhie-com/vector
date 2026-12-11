// Checkpoint storage integrity, AOT platform/arch compatibility, asset materialization
// (--embed and --sidecar, 0444 cache, SHA-256 verification, cache repair, stale lock reclaim),
// socket path resolution/hardening/permissions/sweeping, multi-parent isolation, and Windows guard
// — in both js and aot modes through the public API.
import { beforeAll, describe, expect, test } from 'bun:test';
import { existsSync } from 'node:fs';
import { chmod, cp, mkdir, readdir, readFile, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { hostname, tmpdir } from 'node:os';
import { join } from 'node:path';
import { createCheckpointGateway } from '../../../src/checkpoint/index';
import { route } from '../../../src/index';
import { startApp } from '../../harness';
import {
  CHECKPOINT_MODES,
  type CheckpointMode,
  findVersionSockets,
  publishModePair,
  runCheckpointCli,
  sha256Hex,
  VECTOR_IMPORT,
  writeFaultCheckpoint,
} from '../../helpers/checkpoint-integration';
import { tempDir, withTempDir } from '../../helpers/tmp';

const SHORT_TMP_ROOT = process.platform === 'win32' ? tmpdir() : '/tmp';

const workDir = await withTempDir('vec-ckpt-store-');
const storageDir = join(workDir, 'storage');
const assetsSourceDir = join(workDir, 'assets');
let versions: Record<CheckpointMode, string>;

beforeAll(async () => {
  const routesDir = join(workDir, 'routes');
  await mkdir(routesDir, { recursive: true });
  await mkdir(assetsSourceDir, { recursive: true });

  const embedFile = join(assetsSourceDir, 'defaults.json');
  const sidecarFile = join(assetsSourceDir, 'template.txt');
  await writeFile(embedFile, JSON.stringify({ theme: 'midnight', count: 7 }), 'utf8');
  await writeFile(sidecarFile, 'sidecar-content-line-1\nsidecar-content-line-2\n', 'utf8');

  await writeFile(
    join(routesDir, 'assets.ts'),
    `import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { route } from ${VECTOR_IMPORT};

export const readAssets = route({ method: 'GET', path: '/assets' }, () => {
  const assetsDir = process.env.VECTOR_CHECKPOINT_ASSETS_DIR ?? '';
  const embedContent = JSON.parse(readFileSync(join(assetsDir, 'assets', 'defaults.json'), 'utf8'));
  const sidecarContent = readFileSync(join(assetsDir, 'assets', 'template.txt'), 'utf8');
  return {
    pid: process.pid,
    assetsDir,
    embedContent,
    sidecarContent,
  };
});
`
  );

  versions = await publishModePair({
    routesDir,
    storageDir,
    baseVersion: '1.0.0',
    embed: ['assets/defaults.json'],
    sidecar: ['assets/template.txt'],
    cwd: workDir,
  });
}, 120_000);

describe.each(CHECKPOINT_MODES)('checkpoint storage, assets & socket hardening (%s)', (mode) => {
  // @behaviour CKPT-STORE-004 CKPT-STORE-005 CKPT-SOCK-005
  test('materializes --embed/--sidecar assets with 0444 cache, repairs corrupt cache, reclaims stale lock, verifies blob SHA-256, and sets 0600 socket mode', async () => {
    await using local = await tempDir(`vec-ckpt-assets-${mode}-`);
    const localStorage = join(local.path, 'storage');
    const ver = versions[mode];
    await mkdir(localStorage, { recursive: true });
    await cp(join(storageDir, ver), join(localStorage, ver), { recursive: true });
    await cp(join(storageDir, '_assets'), join(localStorage, '_assets'), { recursive: true });

    // Pre-plant a stale dead-PID `.assets.lock` so materialization reclaims it cleanly.
    const lockDir = join(localStorage, ver, '.assets.lock');
    await mkdir(lockDir, { recursive: true });
    await writeFile(
      join(lockDir, 'owner.json'),
      JSON.stringify({ pid: 999_999_991, hostname: hostname(), createdAt: new Date().toISOString(), token: 'dead' })
    );

    await using app1 = await startApp({
      routes: [route({ method: 'GET', path: '/assets' }, () => ({ live: true }))],
      config: { experimental: { checkpoints: true } },
      checkpointGateway: createCheckpointGateway({ storageDir: localStorage }),
    });

    const headers = { 'x-vector-checkpoint-version': ver };
    const res1 = await app1.fetch('/assets', { headers });
    expect(res1.status).toBe(200);
    const body1 = (await res1.json()) as {
      assetsDir: string;
      embedContent: { theme: string; count: number };
      sidecarContent: string;
    };
    expect(body1.assetsDir).toBe(join(localStorage, ver, '_materialized'));
    expect(body1.embedContent).toEqual({ theme: 'midnight', count: 7 });
    expect(body1.sidecarContent).toContain('sidecar-content-line-1');

    // Child's Unix socket file has mode 0600.
    const sockets = await findVersionSockets(localStorage, ver);
    expect(sockets.length).toBe(1);
    expect((await stat(sockets[0]!)).mode & 0o777).toBe(0o600);

    // Decompressed cache files under _assets/cache/ have mode 0444 (read-only).
    const cacheDir = join(localStorage, '_assets', 'cache');
    const cacheFiles = await readdir(cacheDir);
    expect(cacheFiles.length).toBeGreaterThanOrEqual(2);
    for (const file of cacheFiles) {
      expect((await stat(join(cacheDir, file))).mode & 0o777).toBe(0o444);
    }

    await app1.stop();

    // Corrupt a cache file AND remove a materialized file -> next spawn repairs cache from blob and re-materializes!
    const targetCache = join(cacheDir, cacheFiles[0]!);
    await chmod(targetCache, 0o644);
    await writeFile(targetCache, 'corrupted-cache-bytes');
    await rm(join(localStorage, ver, '_materialized', 'assets', 'defaults.json'), { force: true });

    await using app2 = await startApp({
      routes: [route({ method: 'GET', path: '/assets' }, () => ({ live: true }))],
      config: { experimental: { checkpoints: true } },
      checkpointGateway: createCheckpointGateway({ storageDir: localStorage }),
    });
    const res2 = await app2.fetch('/assets', { headers });
    expect(res2.status).toBe(200);
    expect(await res2.json()).toMatchObject({ embedContent: { theme: 'midnight', count: 7 } });
    await app2.stop();

    // Tamper with a blob under _assets/blobs AND remove cache + ready marker -> SHA-256 verification fails -> 503!
    await rm(cacheDir, { recursive: true, force: true });
    await rm(join(localStorage, ver, '.assets.ready.json'), { force: true });
    const blobsDir = join(localStorage, '_assets', 'blobs');
    const blobs = await readdir(blobsDir);
    expect(blobs.length).toBeGreaterThanOrEqual(1);
    await writeFile(join(blobsDir, blobs[0]!), 'tampered-blob-bytes');

    await using app3 = await startApp({
      routes: [route({ method: 'GET', path: '/assets' }, () => ({ live: true }))],
      config: { experimental: { checkpoints: true } },
      checkpointGateway: createCheckpointGateway({ storageDir: localStorage }),
    });
    const res3 = await app3.fetch('/assets', { headers });
    expect(res3.status).toBe(503);
    expect(app3.logs.some((l) => l.level === 'error' && /checksum mismatch/i.test(l.text))).toBe(true);
  }, 30_000);

  // @behaviour CKPT-STORE-002
  test('rejects bundle size mismatch and same-size SHA-256 hash mismatch without spawning a child', async () => {
    await using local = await tempDir(`vec-ckpt-tamper-${mode}-`);
    const localStorage = join(local.path, 'storage');
    const ver = versions[mode];
    await mkdir(localStorage, { recursive: true });
    await cp(join(storageDir, ver), join(localStorage, ver), { recursive: true });
    await cp(join(storageDir, '_assets'), join(localStorage, '_assets'), { recursive: true });

    const manifestPath = join(localStorage, ver, 'manifest.json');
    const manifest = JSON.parse(await readFile(manifestPath, 'utf8')) as { entrypoint: string; bundleSize: number };
    const bundlePath = join(localStorage, ver, manifest.entrypoint);
    const originalBytes = await readFile(bundlePath);

    // 1. Same-size SHA-256 hash mismatch (flip last byte, keeping exact file size).
    const sameSizeTampered = Buffer.from(originalBytes);
    sameSizeTampered[sameSizeTampered.length - 1] = (sameSizeTampered[sameSizeTampered.length - 1]! ^ 0xff) & 0xff;
    await writeFile(bundlePath, sameSizeTampered);

    await using appHash = await startApp({
      routes: [route({ method: 'GET', path: '/assets' }, () => ({ live: true }))],
      config: { experimental: { checkpoints: true } },
      checkpointGateway: createCheckpointGateway({ storageDir: localStorage }),
    });
    const hashRes = await appHash.fetch('/assets', { headers: { 'x-vector-checkpoint-version': ver } });
    expect(hashRes.status).toBe(503);
    expect(appHash.logs.some((l) => l.text.includes(`Checkpoint bundle hash mismatch for ${ver}`))).toBe(true);
    expect(await findVersionSockets(localStorage, ver)).toEqual([]);
    await appHash.stop();

    // 2. File size mismatch (append extra bytes).
    await writeFile(bundlePath, Buffer.concat([originalBytes, Buffer.from('\n// extra')]));

    await using appSize = await startApp({
      routes: [route({ method: 'GET', path: '/assets' }, () => ({ live: true }))],
      config: { experimental: { checkpoints: true } },
      checkpointGateway: createCheckpointGateway({ storageDir: localStorage }),
    });
    const sizeRes = await appSize.fetch('/assets', { headers: { 'x-vector-checkpoint-version': ver } });
    expect(sizeRes.status).toBe(503);
    expect(appSize.logs.some((l) => l.text.includes(`Checkpoint bundle hash mismatch for ${ver}`))).toBe(true);
    expect(await findVersionSockets(localStorage, ver)).toEqual([]);
  }, 30_000);

  // @behaviour CKPT-SOCK-001
  test('two parent servers sharing a storageDir spawn children on distinct sockets without interfering', async () => {
    const routes = [route({ method: 'GET', path: '/assets' }, () => ({ live: true }))];
    await using appA = await startApp({
      routes,
      config: { experimental: { checkpoints: true } },
      checkpointGateway: createCheckpointGateway({ storageDir }),
    });
    await using appB = await startApp({
      routes,
      config: { experimental: { checkpoints: true } },
      checkpointGateway: createCheckpointGateway({ storageDir }),
    });

    const headers = { 'x-vector-checkpoint-version': versions[mode] };
    const [resA, resB] = await Promise.all([appA.fetch('/assets', { headers }), appB.fetch('/assets', { headers })]);
    expect(resA.status).toBe(200);
    expect(resB.status).toBe(200);
    const bodyA = (await resA.json()) as { pid: number };
    const bodyB = (await resB.json()) as { pid: number };
    expect(bodyA.pid).not.toBe(bodyB.pid);

    // Stopping appA must leave appB's child healthy.
    await appA.stop();
    const afterStopA = await appB.fetch('/assets', { headers });
    expect(afterStopA.status).toBe(200);
    expect(((await afterStopA.json()) as { pid: number }).pid).toBe(bodyB.pid);
  }, 30_000);
});

describe('AOT platform compatibility, unsafe manifests, socket fallback/sweeping & Windows guard', () => {
  // @behaviour CKPT-STORE-003
  test('refuses to spawn an AOT checkpoint whose platform/arch differ from host or are missing', async () => {
    await using local = await tempDir('vec-ckpt-aot-compat-');
    const localStorage = join(local.path, 'storage');
    await mkdir(localStorage, { recursive: true });

    const cases = [
      { ver: 'aot-wrong-platform', platform: 'freebsd', arch: process.arch },
      { ver: 'aot-wrong-arch', platform: process.platform, arch: 'mips64' },
      { ver: 'aot-missing-meta', platform: undefined, arch: undefined },
    ];

    for (const c of cases) {
      await cp(join(storageDir, versions.aot), join(localStorage, c.ver), { recursive: true });
      const manifestPath = join(localStorage, c.ver, 'manifest.json');
      const manifest = JSON.parse(await readFile(manifestPath, 'utf8')) as Record<string, unknown>;
      manifest.version = c.ver;
      if (c.platform === undefined) delete manifest.platform;
      else manifest.platform = c.platform;
      if (c.arch === undefined) delete manifest.arch;
      else manifest.arch = c.arch;
      await writeFile(manifestPath, JSON.stringify(manifest, null, 2));
    }

    await using app = await startApp({
      routes: [route({ method: 'GET', path: '/assets' }, () => ({ live: true }))],
      config: { experimental: { checkpoints: true } },
      checkpointGateway: createCheckpointGateway({ storageDir: localStorage }),
    });

    for (const c of cases) {
      const res = await app.fetch('/assets', { headers: { 'x-vector-checkpoint-version': c.ver } });
      expect(res.status).toBe(503);
      expect(app.logs.some((l) => l.text.includes(`Cannot spawn AOT checkpoint "${c.ver}": built for`))).toBe(true);
    }
  }, 30_000);

  // @behaviour CKPT-STORE-002
  test('rejects missing bundle file and unsafe manifest entrypoint without spawning', async () => {
    await using local = await tempDir('vec-ckpt-unsafe-');
    const localStorage = join(local.path, 'storage');

    // Missing bundle file.
    await writeFaultCheckpoint({ storageDir: localStorage, version: 'missing-bundle', bundleCode: '// gone' });
    await rm(join(localStorage, 'missing-bundle', 'checkpoint.js'));

    // Unsafe traversal entrypoint in manifest.json.
    await writeFaultCheckpoint({
      storageDir: localStorage,
      version: 'unsafe-entry',
      bundleCode: '// ok',
    });
    const unsafeManifestPath = join(localStorage, 'unsafe-entry', 'manifest.json');
    const unsafeManifest = JSON.parse(await readFile(unsafeManifestPath, 'utf8')) as Record<string, unknown>;
    unsafeManifest.entrypoint = '../escape.js';
    await writeFile(unsafeManifestPath, JSON.stringify(unsafeManifest, null, 2));

    await using app = await startApp({
      routes: [route({ method: 'GET', path: '/test' }, () => ({ live: true }))],
      config: { experimental: { checkpoints: true } },
      checkpointGateway: createCheckpointGateway({ storageDir: localStorage }),
    });

    expect((await app.fetch('/test', { headers: { 'x-vector-checkpoint-version': 'missing-bundle' } })).status).toBe(
      503
    );
    expect((await app.fetch('/test', { headers: { 'x-vector-checkpoint-version': 'unsafe-entry' } })).status).toBe(503);
  }, 20_000);

  // @behaviour CKPT-SOCK-002 CKPT-SOCK-004 CKPT-SOCK-006
  test('uses 0700 fallback socket dir when storageDir exceeds 103 bytes, rejects symlink/file roots, and sweeps stale dead-PID sockets', async () => {
    await using scratch = await tempDir('vec-ckpt-sock-');
    const shortRoot = join(SHORT_TMP_ROOT, `vs-${process.pid}-${Date.now().toString(36)}`);
    const longStorageDir = join(scratch.path, 'a'.repeat(55), 'b'.repeat(55));
    const ver = versions.js;

    await mkdir(longStorageDir, { recursive: true });
    await cp(join(storageDir, ver), join(longStorageDir, ver), { recursive: true });
    await cp(join(storageDir, '_assets'), join(longStorageDir, '_assets'), { recursive: true });

    const savedSocketDir = process.env.VECTOR_CHECKPOINT_SOCKET_DIR;
    const savedXdg = process.env.XDG_RUNTIME_DIR;

    try {
      // 1. Pre-create a loose-mode fallback directory with a stale dead-PID socket and a live-PID socket.
      await mkdir(shortRoot, { recursive: true, mode: 0o755 });
      await chmod(shortRoot, 0o755);
      const staleRootSock = join(shortRoot, `vector-${'0'.repeat(16)}-999999991-deadbeef.sock`);
      const liveRootSock = join(shortRoot, `vector-${'0'.repeat(16)}-${process.pid}-cafebabe.sock`);
      const staleVersionSock = join(longStorageDir, ver, 'run-999999992-deadbeef.sock');
      await writeFile(staleRootSock, '');
      await writeFile(liveRootSock, '');
      await writeFile(staleVersionSock, '');

      process.env.VECTOR_CHECKPOINT_SOCKET_DIR = shortRoot;
      delete process.env.XDG_RUNTIME_DIR;

      await using app = await startApp({
        routes: [route({ method: 'GET', path: '/assets' }, () => ({ live: true }))],
        config: { experimental: { checkpoints: true } },
        checkpointGateway: createCheckpointGateway({ storageDir: longStorageDir }),
      });

      // Stale dead-PID socket in fallback root was swept on startup; live-PID socket preserved!
      expect(existsSync(staleRootSock)).toBe(false);
      expect(existsSync(liveRootSock)).toBe(true);

      const res = await app.fetch('/assets', { headers: { 'x-vector-checkpoint-version': ver } });
      expect(res.status).toBe(200);

      // Fallback dir was hardened to 0700, stale versionDir socket was swept, and new socket lives in shortRoot.
      expect((await stat(shortRoot)).mode & 0o777).toBe(0o700);
      expect(existsSync(staleVersionSock)).toBe(false);
      const rootEntries = await readdir(shortRoot);
      expect(rootEntries.some((e) => e.startsWith('vector-') && e.endsWith('.sock') && !e.includes('cafebabe'))).toBe(
        true
      );
      await app.stop();

      // 2. Symlink and regular file as VECTOR_CHECKPOINT_SOCKET_DIR are rejected without clobbering target permissions.
      const realTarget = join(shortRoot, 't');
      const symlinkPath = join(shortRoot, 'l');
      const regularFile = join(shortRoot, 'f');
      await mkdir(realTarget, { mode: 0o755 });
      await chmod(realTarget, 0o755);
      await symlink(realTarget, symlinkPath);
      await writeFile(regularFile, 'not-a-dir');
      await chmod(regularFile, 0o644);

      for (const badRoot of [symlinkPath, regularFile]) {
        process.env.VECTOR_CHECKPOINT_SOCKET_DIR = badRoot;
        await using badApp = await startApp({
          routes: [route({ method: 'GET', path: '/assets' }, () => ({ live: true }))],
          config: { experimental: { checkpoints: true } },
          checkpointGateway: createCheckpointGateway({ storageDir: longStorageDir }),
        });
        const badRes = await badApp.fetch('/assets', { headers: { 'x-vector-checkpoint-version': ver } });
        expect(badRes.status).toBe(503);
        expect(badApp.logs.some((l) => /must be a real directory, not a symlink or file/.test(l.text))).toBe(true);
      }
      expect((await stat(realTarget)).mode & 0o777).toBe(0o755);
      expect((await stat(regularFile)).mode & 0o777).toBe(0o644);

      // 3. Squatted TMPDIR/vector-<uid> falls back cleanly to another valid 0700 socket root.
      const savedTmpdir = process.env.TMPDIR;
      const squatRoot = join(SHORT_TMP_ROOT, `vq-${process.pid}-${Date.now().toString(36)}`);
      const uid = typeof process.getuid === 'function' ? process.getuid() : undefined;
      const squatSuffix = uid === undefined ? 'vector' : `vector-${uid}`;
      try {
        await mkdir(squatRoot, { recursive: true });
        await writeFile(join(squatRoot, squatSuffix), 'squatted');
        delete process.env.VECTOR_CHECKPOINT_SOCKET_DIR;
        delete process.env.XDG_RUNTIME_DIR;
        process.env.TMPDIR = squatRoot;

        await using squatApp = await startApp({
          routes: [route({ method: 'GET', path: '/assets' }, () => ({ live: true }))],
          config: { experimental: { checkpoints: true } },
          checkpointGateway: createCheckpointGateway({ storageDir: longStorageDir }),
        });
        const squatRes = await squatApp.fetch('/assets', { headers: { 'x-vector-checkpoint-version': ver } });
        expect(squatRes.status).toBe(200);
      } finally {
        if (savedTmpdir === undefined) delete process.env.TMPDIR;
        else process.env.TMPDIR = savedTmpdir;
        await rm(squatRoot, { recursive: true, force: true });
      }
    } finally {
      if (savedSocketDir === undefined) delete process.env.VECTOR_CHECKPOINT_SOCKET_DIR;
      else process.env.VECTOR_CHECKPOINT_SOCKET_DIR = savedSocketDir;
      if (savedXdg === undefined) delete process.env.XDG_RUNTIME_DIR;
      else process.env.XDG_RUNTIME_DIR = savedXdg;
      await rm(shortRoot, { recursive: true, force: true });
    }
  }, 30_000);

  // @behaviour CKPT-SOCK-003
  test('fails with 103-byte socket path advice when no candidate socket root fits within 103 bytes', async () => {
    await using scratch = await tempDir('vec-ckpt-sock-overflow-');
    const longStorageDir = join(scratch.path, 'x'.repeat(55), 'y'.repeat(55));
    const ver = versions.js;
    await mkdir(longStorageDir, { recursive: true });
    await cp(join(storageDir, ver), join(longStorageDir, ver), { recursive: true });
    await cp(join(storageDir, '_assets'), join(longStorageDir, '_assets'), { recursive: true });

    const savedSocketDir = process.env.VECTOR_CHECKPOINT_SOCKET_DIR;
    const savedXdg = process.env.XDG_RUNTIME_DIR;
    const savedGetuid = process.getuid;
    // Simulate a uid whose string pushes every default `<tmp>/vector-<uid>` candidate past 103 bytes
    // while VECTOR_CHECKPOINT_SOCKET_DIR is also > 103 bytes.
    process.env.VECTOR_CHECKPOINT_SOCKET_DIR = join(scratch.path, 'z'.repeat(90));
    process.env.XDG_RUNTIME_DIR = join(scratch.path, 'w'.repeat(90));
    (process as { getuid: () => number }).getuid = () => '9'.repeat(80) as unknown as number;

    try {
      await using app = await startApp({
        routes: [route({ method: 'GET', path: '/assets' }, () => ({ live: true }))],
        config: { experimental: { checkpoints: true } },
        checkpointGateway: createCheckpointGateway({ storageDir: longStorageDir }),
      });

      const res = await app.fetch('/assets', { headers: { 'x-vector-checkpoint-version': ver } });
      expect(res.status).toBe(503);
      expect(
        app.logs.some(
          (l) =>
            l.text.includes('Unable to resolve a checkpoint socket path within 103 bytes') &&
            l.text.includes('VECTOR_CHECKPOINT_SOCKET_DIR')
        )
      ).toBe(true);
    } finally {
      (process as { getuid?: () => number }).getuid = savedGetuid;
      if (savedSocketDir === undefined) delete process.env.VECTOR_CHECKPOINT_SOCKET_DIR;
      else process.env.VECTOR_CHECKPOINT_SOCKET_DIR = savedSocketDir;
      if (savedXdg === undefined) delete process.env.XDG_RUNTIME_DIR;
      else process.env.XDG_RUNTIME_DIR = savedXdg;
    }
  }, 20_000);

  // @behaviour CKPT-STORE-002 CKPT-STORE-005
  test('rejects invalid manifests, bad asset records, missing/corrupt blobs, uncompressed & edge-path assets, corrupt markers, and aged locks', async () => {
    await using local = await tempDir('vec-ckpt-manifest-edge-');
    const localStorage = join(local.path, 'storage');
    await mkdir(localStorage, { recursive: true });

    // Corrupt active.json -> getActive() returns null gracefully on startup.
    await writeFile(join(localStorage, 'active.json'), '{not-valid-json');

    const okBundle = `
const socketPath = process.env.VECTOR_CHECKPOINT_SOCKET;
const nonce = process.env.VECTOR_CHECKPOINT_READY_NONCE;
const server = Bun.serve({
  unix: socketPath,
  fetch: () => Response.json({ ok: true, assetsDir: process.env.VECTOR_CHECKPOINT_ASSETS_DIR }),
});
process.stdout.write(JSON.stringify({ type: 'ready', nonce }) + '\\n');
process.on('SIGTERM', () => { server.stop(true); process.exit(0); });
`;
    const okHash = sha256Hex(okBundle);

    // Invalid manifests covering parseManifest + normalizeAndValidateAsset + assertValidCheckpointVersion branches.
    const invalidManifests: [string, unknown][] = [
      ['bad-non-obj', 'not-an-object'],
      ['bad-no-ver', { bundleHash: okHash }],
      ['bad-ver-fmt', { version: '../invalid', bundleHash: okHash }],
      ['bad-hash', { version: 'bad-hash', bundleHash: 'not-a-sha' }],
      ['bad-assets-type', { version: 'bad-assets-type', bundleHash: okHash, assets: 'nope' }],
      ['bad-compile-mode', { version: 'bad-compile-mode', bundleHash: okHash, compileMode: 'wasm' }],
      ['bad-platform', { version: 'bad-platform', bundleHash: okHash, platform: '' }],
      ['bad-arch', { version: 'bad-arch', bundleHash: okHash, arch: '' }],
      ['bad-asset-entry', { version: 'bad-asset-entry', bundleHash: okHash, assets: ['not-obj'] }],
      ['bad-asset-path', { version: 'bad-asset-path', bundleHash: okHash, assets: [{ logicalPath: '' }] }],
      [
        'bad-asset-hash',
        { version: 'bad-asset-hash', bundleHash: okHash, assets: [{ logicalPath: 'a.txt', hash: 'xyz' }] },
      ],
      [
        'bad-asset-chash',
        { version: 'bad-asset-chash', bundleHash: okHash, assets: [{ logicalPath: 'a.txt', contentHash: 'xyz' }] },
      ],
      [
        'bad-asset-bhash',
        {
          version: 'bad-asset-bhash',
          bundleHash: okHash,
          assets: [{ logicalPath: 'a.txt', contentHash: okHash, blobHash: 'xyz' }],
        },
      ],
      ['bad-asset-nohash', { version: 'bad-asset-nohash', bundleHash: okHash, assets: [{ logicalPath: 'a.txt' }] }],
    ];
    for (const [ver, manifest] of invalidManifests) {
      await mkdir(join(localStorage, ver), { recursive: true });
      await writeFile(join(localStorage, ver, 'manifest.json'), JSON.stringify(manifest));
    }

    // Valid bundle with uncompressed (`codec: 'none'`) assets covering extensionless, absolute, Windows-drive, and UNC logicalPaths.
    const rawBlobContent = 'plain-uncompressed-asset-data';
    const rawBlobHash = sha256Hex(rawBlobContent);
    const blobsDir = join(localStorage, '_assets', 'blobs');
    await mkdir(blobsDir, { recursive: true });
    await writeFile(join(blobsDir, `${rawBlobHash}.bin`), rawBlobContent, 'utf8');

    await writeFaultCheckpoint({
      storageDir: localStorage,
      version: 'raw-assets',
      bundleCode: okBundle,
      manifestOverrides: {
        assets: [
          {
            type: 'sidecar',
            logicalPath: 'README',
            storedPath: `_assets/blobs/${rawBlobHash}.bin`,
            hash: rawBlobHash,
            size: Buffer.byteLength(rawBlobContent),
          },
          {
            type: 'sidecar',
            logicalPath: 'C:/win/dir/file.txt',
            blobPath: `_assets/blobs/${rawBlobHash}.bin`,
            contentHash: rawBlobHash,
            contentSize: Buffer.byteLength(rawBlobContent),
            codec: 'none',
          },
          {
            type: 'sidecar',
            logicalPath: '//server/share/unc.txt',
            blobPath: `_assets/blobs/${rawBlobHash}.bin`,
            contentHash: rawBlobHash,
            contentSize: Buffer.byteLength(rawBlobContent),
            codec: 'none',
          },
          {
            type: 'sidecar',
            logicalPath: join(local.path, 'abs.txt'),
            blobPath: `_assets/blobs/${rawBlobHash}.bin`,
            contentHash: rawBlobHash,
            contentSize: Buffer.byteLength(rawBlobContent),
            codec: 'none',
          },
        ],
      },
    });

    // Missing blob, content checksum mismatch (no blobHash), empty blobPath, and escaping blobPath.
    await writeFaultCheckpoint({
      storageDir: localStorage,
      version: 'missing-blob',
      bundleCode: okBundle,
      manifestOverrides: {
        assets: [
          {
            type: 'sidecar',
            logicalPath: 'm.txt',
            blobPath: '_assets/blobs/missing.bin',
            contentHash: rawBlobHash,
            codec: 'none',
          },
        ],
      },
    });
    await writeFaultCheckpoint({
      storageDir: localStorage,
      version: 'bad-content-hash',
      bundleCode: okBundle,
      manifestOverrides: {
        assets: [
          {
            type: 'sidecar',
            logicalPath: 'm.txt',
            blobPath: `_assets/blobs/${rawBlobHash}.bin`,
            contentHash: 'f'.repeat(64),
            codec: 'none',
          },
        ],
      },
    });
    await writeFaultCheckpoint({
      storageDir: localStorage,
      version: 'empty-blob-path',
      bundleCode: okBundle,
      manifestOverrides: {
        assets: [{ type: 'sidecar', logicalPath: 'm.txt', blobPath: '   ', contentHash: rawBlobHash, codec: 'none' }],
      },
    });
    await writeFaultCheckpoint({
      storageDir: localStorage,
      version: 'escape-blob-path',
      bundleCode: okBundle,
      manifestOverrides: {
        assets: [
          {
            type: 'sidecar',
            logicalPath: 'm.txt',
            blobPath: '../../outside.bin',
            contentHash: rawBlobHash,
            codec: 'none',
          },
        ],
      },
    });

    // Plant an aged lock (>60s) and corrupt ready marker on `raw-assets` to cover reclaim & marker recovery.
    const agedLock = join(localStorage, 'raw-assets', '.assets.lock');
    await mkdir(agedLock, { recursive: true });
    await writeFile(
      join(agedLock, 'owner.json'),
      JSON.stringify({ pid: process.pid, hostname: hostname(), createdAt: new Date(0).toISOString(), token: 'old' })
    );
    await writeFile(join(localStorage, 'raw-assets', '.assets.ready.json'), '{corrupt');

    await using app = await startApp({
      routes: [route({ method: 'GET', path: '/test' }, () => ({ live: true }))],
      config: { experimental: { checkpoints: true } },
      checkpointGateway: createCheckpointGateway({ storageDir: localStorage }),
    });

    for (const [ver] of invalidManifests) {
      expect((await app.fetch('/test', { headers: { 'x-vector-checkpoint-version': ver } })).status).toBe(503);
    }
    for (const ver of ['missing-blob', 'bad-content-hash', 'empty-blob-path', 'escape-blob-path']) {
      expect((await app.fetch('/test', { headers: { 'x-vector-checkpoint-version': ver } })).status).toBe(503);
    }

    const okRes = await app.fetch('/test', { headers: { 'x-vector-checkpoint-version': 'raw-assets' } });
    expect(okRes.status).toBe(200);
    await app.stop();

    // Same-size corrupted cache file + truncated materialized file -> repairs cache and re-materializes!
    const cachePath = join(localStorage, '_assets', 'cache', `${rawBlobHash}.bin`);
    await chmod(cachePath, 0o644);
    await writeFile(cachePath, 'X'.repeat(Buffer.byteLength(rawBlobContent)), 'utf8');
    const matPath = join(localStorage, 'raw-assets', '_materialized', 'README');
    await chmod(matPath, 0o644);
    await writeFile(matPath, 'short', 'utf8');

    await using app2 = await startApp({
      routes: [route({ method: 'GET', path: '/test' }, () => ({ live: true }))],
      config: { experimental: { checkpoints: true } },
      checkpointGateway: createCheckpointGateway({ storageDir: localStorage }),
    });
    expect((await app2.fetch('/test', { headers: { 'x-vector-checkpoint-version': 'raw-assets' } })).status).toBe(200);
    expect(await readFile(matPath, 'utf8')).toBe(rawBlobContent);
    await app2.stop();

    // Defensive hardening: gzip decompression bomb (128 KiB zeros claiming contentSize 64) and
    // symlinks planted in _assets/blobs, _assets/cache, and _materialized pointing outside storageDir.
    const bombRaw = new Uint8Array(128 * 1024);
    const bombGz = Bun.gzipSync(bombRaw);
    const bombBlobHash = sha256Hex(bombGz);
    const bombContentHash = sha256Hex(bombRaw);
    await writeFile(join(blobsDir, `${bombBlobHash}.gz`), bombGz);
    await writeFaultCheckpoint({
      storageDir: localStorage,
      version: 'gzip-bomb',
      bundleCode: okBundle,
      manifestOverrides: {
        assets: [
          {
            type: 'embedded',
            logicalPath: 'bomb.bin',
            blobPath: `_assets/blobs/${bombBlobHash}.gz`,
            blobHash: bombBlobHash,
            blobSize: bombGz.byteLength,
            contentHash: bombContentHash,
            contentSize: 64,
            codec: 'gzip',
          },
        ],
      },
    });

    const outsideSecret = join(local.path, 'outside-secret.txt');
    await writeFile(outsideSecret, 'S'.repeat(Buffer.byteLength(rawBlobContent)), 'utf8');
    const symlinkBlobName = `${'e'.repeat(64)}.bin`;
    await symlink(outsideSecret, join(blobsDir, symlinkBlobName));
    await writeFaultCheckpoint({
      storageDir: localStorage,
      version: 'symlink-blob',
      bundleCode: okBundle,
      manifestOverrides: {
        assets: [
          {
            type: 'sidecar',
            logicalPath: 'leak.txt',
            blobPath: `_assets/blobs/${symlinkBlobName}`,
            contentHash: sha256Hex('S'.repeat(Buffer.byteLength(rawBlobContent))),
            contentSize: Buffer.byteLength(rawBlobContent),
            codec: 'none',
          },
        ],
      },
    });

    await using appHardened = await startApp({
      routes: [route({ method: 'GET', path: '/test' }, () => ({ live: true }))],
      config: { experimental: { checkpoints: true } },
      checkpointGateway: createCheckpointGateway({ storageDir: localStorage }),
    });
    expect((await appHardened.fetch('/test', { headers: { 'x-vector-checkpoint-version': 'gzip-bomb' } })).status).toBe(
      503
    );
    expect(existsSync(join(localStorage, '_assets', 'cache', `${bombContentHash}.bin`))).toBe(false);
    expect(existsSync(join(localStorage, 'gzip-bomb', '_materialized', 'bomb.bin'))).toBe(false);

    expect(
      (await appHardened.fetch('/test', { headers: { 'x-vector-checkpoint-version': 'symlink-blob' } })).status
    ).toBe(503);

    // Replace materialized file with external symlink of matching length -> isReady() returns false and materialize() rejects!
    await rm(matPath, { force: true });
    await symlink(outsideSecret, matPath);
    expect(
      (await appHardened.fetch('/test', { headers: { 'x-vector-checkpoint-version': 'raw-assets' } })).status
    ).toBe(503);

    // Uncompressed (codec: 'none') size mismatch, invalid negative contentSize, and _assets/cache symlink -> 503!
    await writeFaultCheckpoint({
      storageDir: localStorage,
      version: 'raw-size-mismatch',
      bundleCode: okBundle,
      manifestOverrides: {
        assets: [
          {
            type: 'sidecar',
            logicalPath: 'over.txt',
            blobPath: `_assets/blobs/${rawBlobHash}.bin`,
            contentHash: rawBlobHash,
            contentSize: 4,
            codec: 'none',
          },
        ],
      },
    });
    await writeFaultCheckpoint({
      storageDir: localStorage,
      version: 'bad-asset-size',
      bundleCode: okBundle,
      manifestOverrides: {
        assets: [
          {
            type: 'sidecar',
            logicalPath: 'neg.txt',
            blobPath: `_assets/blobs/${rawBlobHash}.bin`,
            contentHash: rawBlobHash,
            contentSize: -1,
            codec: 'none',
          },
        ],
      },
    });
    const symlinkCacheHash = 'c'.repeat(64);
    await writeFile(join(blobsDir, `${symlinkCacheHash}.bin`), rawBlobContent, 'utf8');
    await symlink(outsideSecret, join(localStorage, '_assets', 'cache', `${symlinkCacheHash}.txt`));
    await writeFaultCheckpoint({
      storageDir: localStorage,
      version: 'symlink-cache',
      bundleCode: okBundle,
      manifestOverrides: {
        assets: [
          {
            type: 'sidecar',
            logicalPath: 'cached.txt',
            blobPath: `_assets/blobs/${symlinkCacheHash}.bin`,
            contentHash: symlinkCacheHash,
            contentSize: Buffer.byteLength(rawBlobContent),
            codec: 'none',
          },
        ],
      },
    });
    const uncachedBlobHash = 'd'.repeat(64);
    await writeFile(join(blobsDir, `${uncachedBlobHash}.bin`), rawBlobContent, 'utf8');
    await writeFaultCheckpoint({
      storageDir: localStorage,
      version: 'blob-size-mismatch',
      bundleCode: okBundle,
      manifestOverrides: {
        assets: [
          {
            type: 'sidecar',
            logicalPath: 'blob.txt',
            blobPath: `_assets/blobs/${uncachedBlobHash}.bin`,
            contentHash: uncachedBlobHash,
            blobSize: 3,
            contentSize: Buffer.byteLength(rawBlobContent),
            codec: 'none',
          },
        ],
      },
    });
    await writeFaultCheckpoint({
      storageDir: localStorage,
      version: 'oversized-asset',
      bundleCode: okBundle,
      manifestOverrides: {
        assets: [
          {
            type: 'sidecar',
            logicalPath: 'huge.txt',
            blobPath: `_assets/blobs/${rawBlobHash}.bin`,
            contentHash: rawBlobHash,
            contentSize: 100 * 1024 * 1024,
            codec: 'none',
          },
        ],
      },
    });
    await writeFaultCheckpoint({
      storageDir: localStorage,
      version: 'nested-dir-symlink',
      bundleCode: okBundle,
      manifestOverrides: {
        assets: [
          {
            type: 'sidecar',
            logicalPath: 'nested/sub/file.txt',
            blobPath: `_assets/blobs/${rawBlobHash}.bin`,
            contentHash: rawBlobHash,
            contentSize: Buffer.byteLength(rawBlobContent),
            codec: 'none',
          },
        ],
      },
    });
    await mkdir(join(localStorage, 'nested-dir-symlink', '_materialized'), { recursive: true });
    await symlink(local.path, join(localStorage, 'nested-dir-symlink', '_materialized', 'nested'));
    for (const ver of [
      'raw-size-mismatch',
      'bad-asset-size',
      'symlink-cache',
      'blob-size-mismatch',
      'oversized-asset',
      'nested-dir-symlink',
    ]) {
      expect((await appHardened.fetch('/test', { headers: { 'x-vector-checkpoint-version': ver } })).status).toBe(503);
    }
  }, 30_000);

  // @behaviour CKPT-SOCK-007
  test('fails with the Windows unsupported message when process.platform is win32', async () => {
    const originalDescriptor = Object.getOwnPropertyDescriptor(process, 'platform');
    await using app = await startApp({
      routes: [route({ method: 'GET', path: '/assets' }, () => ({ live: true }))],
      config: { experimental: { checkpoints: true } },
      checkpointGateway: createCheckpointGateway({ storageDir }),
    });

    Object.defineProperty(process, 'platform', { value: 'win32', configurable: true });
    try {
      const res = await app.fetch('/assets', { headers: { 'x-vector-checkpoint-version': versions.js } });
      expect(res.status).toBe(503);
      expect(app.logs.some((l) => l.text.includes('Checkpoints are not supported on Windows yet'))).toBe(true);
    } finally {
      if (originalDescriptor) {
        Object.defineProperty(process, 'platform', originalDescriptor);
      }
    }
  }, 20_000);

  // @behaviour CKPT-STORE-007
  test('rejects publishing assets whose logical paths collide after normalization and names both paths (CKPT-10)', async () => {
    await using local = await tempDir('vec-ckpt-asset-collision-');
    const localStorage = join(local.path, 'storage');
    const routesDir = join(local.path, 'routes');
    const workspaceDir = join(local.path, 'app');
    const parentSharedDir = join(local.path, 'shared');
    const innerSharedDir = join(workspaceDir, 'shared');

    await mkdir(routesDir, { recursive: true });
    await mkdir(parentSharedDir, { recursive: true });
    await mkdir(innerSharedDir, { recursive: true });
    await writeFile(
      join(routesDir, 'ping.ts'),
      `import { route } from ${VECTOR_IMPORT};
export const ping = route({ method: 'GET', path: '/ping' }, () => ({ ok: true }));
`
    );
    await writeFile(join(parentSharedDir, 'a.json'), '{"from":"parent"}', 'utf8');
    await writeFile(join(innerSharedDir, 'a.json'), '{"from":"inner"}', 'utf8');
    await writeFile(join(workspaceDir, 'dup.json'), '{"from":"dup"}', 'utf8');

    const res1 = await runCheckpointCli(
      [
        'publish',
        '--experimental',
        '--version',
        '1.0.0',
        '--routes',
        routesDir,
        '--storage',
        localStorage,
        '--embed',
        '../shared/a.json',
        '--sidecar',
        'shared/a.json',
      ],
      { cwd: workspaceDir }
    );
    expect(res1.exitCode).toBe(1);
    const combined1 = `${res1.stdout}\n${res1.stderr}`;
    expect(combined1).toContain('../shared/a.json');
    expect(combined1).toContain('shared/a.json');
    expect(existsSync(join(localStorage, '1.0.0'))).toBe(false);

    const res2 = await runCheckpointCli(
      [
        'publish',
        '--experimental',
        '--version',
        '1.0.1',
        '--routes',
        routesDir,
        '--storage',
        localStorage,
        '--embed',
        './dup.json',
        '--embed',
        'dup.json',
      ],
      { cwd: workspaceDir }
    );
    expect(res2.exitCode).toBe(1);
    const combined2 = `${res2.stdout}\n${res2.stderr}`;
    expect(combined2).toContain('./dup.json');
    expect(combined2).toContain('dup.json');
    expect(existsSync(join(localStorage, '1.0.1'))).toBe(false);
  }, 30_000);
});
