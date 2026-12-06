import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { existsSync, promises as fs } from 'node:fs';
import { join, resolve } from 'node:path';
import { CheckpointForwarder } from '../../../src/checkpoint/forwarder';
import { CheckpointGateway } from '../../../src/checkpoint/gateway';
import { CheckpointManager } from '../../../src/checkpoint/manager';
import { CheckpointProcessManager } from '../../../src/checkpoint/process-manager';
import { CheckpointResolver } from '../../../src/checkpoint/resolver';
import { cleanupDir } from '../../helpers/checkpoint';
import { makeTempDir, withTempDir } from '../../helpers/tmp';

const REPO_ROOT = resolve(import.meta.dir, '../../..');
const SRC_INDEX = join(REPO_ROOT, 'src', 'index.ts');
const TEST_STORAGE_DIR = await withTempDir('vec-int-aot-ckpt-');

async function createAotFixtureRoutes(): Promise<string> {
  const routesDir = await makeTempDir('vec-aot-ckpt-routes-');

  await fs.writeFile(
    join(routesDir, 'api.ts'),
    `
    import { route } from ${JSON.stringify(SRC_INDEX)};

    export const getPing = route(
      { method: 'GET', path: '/ping', metadata: { source: 'route-default' } },
      (ctx) => ({
        ok: true,
        query: ctx.query,
        metadata: ctx.metadata,
        authUser: ctx.authUser ?? null,
      })
    );

    export const getUser = route(
      { method: 'GET', path: '/users/:id' },
      (ctx) => ({
        id: ctx.params.id,
        authUser: ctx.authUser ?? null,
        metadata: ctx.metadata,
        validatedInput: ctx.validatedInput ?? null,
      })
    );

    export const createItem = route(
      { method: 'POST', path: '/items' },
      (ctx) => ({
        created: ctx.content,
        authUser: ctx.authUser ?? null,
        metadata: ctx.metadata,
        validatedInput: ctx.validatedInput ?? null,
      })
    );
    `,
    'utf-8'
  );

  return routesDir;
}

describe('AOT compiled checkpoints integration', () => {
  let processManager: CheckpointProcessManager;

  beforeEach(async () => {
    await cleanupDir(TEST_STORAGE_DIR);
    processManager = new CheckpointProcessManager({ readyTimeoutMs: 15_000 });
  });

  afterEach(async () => {
    await processManager.stopAll();
    await cleanupDir(TEST_STORAGE_DIR);
  });

  it('publishes an AOT checkpoint, serves routes via CheckpointGateway, detects SHA-256 tampering, and shuts down cleanly', async () => {
    const routesDir = await createAotFixtureRoutes();
    const extractDir = await makeTempDir('vec-aot-ckpt-extract-');
    try {
      const manager = new CheckpointManager({ storageDir: TEST_STORAGE_DIR });

      const manifest = await manager.publish({
        version: '1.0.0',
        routesDir,
        compileMode: 'aot',
      });

      const expectedEntrypoint = process.platform === 'win32' ? 'checkpoint.exe' : 'checkpoint';
      expect(manifest.compileMode).toBe('aot');
      expect(manifest.platform).toBe(process.platform);
      expect(manifest.arch).toBe(process.arch);
      expect(manifest.entrypoint).toBe(expectedEntrypoint);
      expect(manifest.bundleHash).toMatch(/^[a-f0-9]{64}$/);
      expect(manifest.bundleSize).toBeGreaterThan(0);
      expect(manifest.readyProtocol).toBe(4);

      // Verify manifest.json persisted to disk round-trips identically through readManifest().
      const persisted = await manager.readManifest('1.0.0');
      expect(persisted.compileMode).toBe('aot');
      expect(persisted.platform).toBe(process.platform);
      expect(persisted.arch).toBe(process.arch);
      expect(persisted.entrypoint).toBe(expectedEntrypoint);
      expect(persisted.bundleHash).toBe(manifest.bundleHash);
      expect(persisted.bundleSize).toBe(manifest.bundleSize);

      const binaryPath = join(manager.versionDir('1.0.0'), expectedEntrypoint);
      expect(existsSync(binaryPath)).toBe(true);
      const binStats = await fs.stat(binaryPath);
      expect(binStats.mode & 0o111).toBeGreaterThan(0);

      // Verify packaged archive preserves executable permissions for the native binary
      // (extract + stat is portable across GNU tar and macOS bsdtar regardless of entry ordering).
      const archivePath = join(manager.getStorageDir(), manifest.checkpointArchivePath!);
      expect(existsSync(archivePath)).toBe(true);
      const untar = Bun.spawnSync(['tar', '-xzf', archivePath, '-C', extractDir], { stdout: 'pipe', stderr: 'pipe' });
      expect(untar.exitCode).toBe(0);
      const extractedBinary = join(extractDir, expectedEntrypoint);
      expect(existsSync(extractedBinary)).toBe(true);
      const extractedStats = await fs.stat(extractedBinary);
      expect(extractedStats.mode & 0o111).toBeGreaterThan(0);
      expect(extractedStats.size).toBe(manifest.bundleSize);
      // Free extracted 100+ MB copy right away.
      await fs.rm(extractDir, { recursive: true, force: true });

      // Wire CheckpointResolver + CheckpointForwarder + CheckpointGateway over Unix socket.
      const resolver = new CheckpointResolver(manager, processManager);
      const forwarder = new CheckpointForwarder();
      const gateway = new CheckpointGateway(resolver, forwarder, processManager);

      // 1. GET with query + forwarded auth/metadata context (cold-spawns the native binary).
      const getRes = await gateway.handle(
        new Request('http://localhost/ping?env=prod', {
          headers: { 'x-vector-checkpoint-version': '1.0.0' },
        }),
        {
          authUser: { id: 'u-1', role: 'admin' },
          metadata: { traceId: 'trace-get' },
        }
      );
      expect(getRes).not.toBeNull();
      expect(getRes!.status).toBe(200);
      expect(await getRes!.json()).toEqual({
        ok: true,
        query: { env: 'prod' },
        metadata: { traceId: 'trace-get' },
        authUser: { id: 'u-1', role: 'admin' },
      });

      // Verify health check passes on the running AOT child.
      expect(processManager.isRunning('1.0.0')).toBe(true);
      expect(await processManager.health('1.0.0')).toBe(true);
      const running = processManager.getRunning('1.0.0')!;
      const socketPath = running.socketPath;

      // 2. Direct unauthorized request over Unix socket is rejected with 403 (x-vector-checkpoint-auth enforced).
      const unauthDirect = await fetch('http://localhost/ping', {
        unix: socketPath,
      } as RequestInit & { unix: string });
      expect(unauthDirect.status).toBe(403);

      // 3. GET with path param + validatedInput.
      const paramRes = await gateway.handle(
        new Request('http://localhost/users/usr-99', {
          headers: { 'x-vector-checkpoint-version': '1.0.0' },
        }),
        {
          authUser: { id: 'u-2' },
          metadata: { scope: 'users' },
          validatedInput: { params: { id: 'usr-99' } },
        }
      );
      expect(paramRes!.status).toBe(200);
      expect(await paramRes!.json()).toEqual({
        id: 'usr-99',
        authUser: { id: 'u-2' },
        metadata: { scope: 'users' },
        validatedInput: { params: { id: 'usr-99' } },
      });

      // 4. POST JSON body + body-framed forwarded context.
      const postRes = await gateway.handle(
        new Request('http://localhost/items', {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            'x-vector-checkpoint-version': '1.0.0',
          },
          body: JSON.stringify({ sku: 'widget-1', qty: 3 }),
        }),
        {
          authUser: { id: 'u-3', role: 'writer' },
          metadata: { op: 'create-item' },
          validatedInput: { body: { sku: 'widget-1', qty: 3 } },
        }
      );
      expect(postRes!.status).toBe(200);
      expect(await postRes!.json()).toEqual({
        created: { sku: 'widget-1', qty: 3 },
        authUser: { id: 'u-3', role: 'writer' },
        metadata: { op: 'create-item' },
        validatedInput: { body: { sku: 'widget-1', qty: 3 } },
      });

      // 5. Graceful SIGTERM shutdown stops the child and unlinks its Unix socket.
      await processManager.stop('1.0.0');
      expect(processManager.isRunning('1.0.0')).toBe(false);
      expect(existsSync(socketPath)).toBe(false);

      // 6. SHA-256 tamper detection refuses to spawn a modified native binary
      // (same-size 1-byte flip via temp+rename avoids Linux ETXTBSY on just-exited executables
      // and proves the SHA-256 digest check—not only bundleSize—catches tampering).
      const originalBytes = await fs.readFile(binaryPath);
      const tamperedBytes = Buffer.from(originalBytes);
      tamperedBytes[tamperedBytes.length - 1] = (tamperedBytes[tamperedBytes.length - 1] ?? 0) ^ 0xff;
      const tamperedTmp = `${binaryPath}.tampered`;
      await fs.writeFile(tamperedTmp, tamperedBytes);
      await fs.chmod(tamperedTmp, 0o755);
      await fs.rename(tamperedTmp, binaryPath);
      await expect(processManager.spawn(persisted, TEST_STORAGE_DIR)).rejects.toThrow(
        /Checkpoint bundle hash mismatch for 1\.0\.0/
      );
    } finally {
      await fs.rm(extractDir, { recursive: true, force: true }).catch(() => {});
      await fs.rm(routesDir, { recursive: true, force: true }).catch(() => {});
    }
  }, 60_000);

  it('propagates config compileMode and preserves default compileMode: "js" behavior unchanged', async () => {
    const routesDir = await createAotFixtureRoutes();
    try {
      // Default manager publishes `checkpoint.js` (`compileMode: 'js'`).
      const defaultManager = new CheckpointManager({ storageDir: TEST_STORAGE_DIR });
      const jsManifest = await defaultManager.publish({
        version: '1.0.0-js',
        routesDir,
      });
      expect(jsManifest.compileMode).toBe('js');
      expect(jsManifest.entrypoint).toBe('checkpoint.js');
      expect(jsManifest.platform).toBeUndefined();
      expect(jsManifest.arch).toBeUndefined();

      const jsSpawned = await processManager.spawn(jsManifest, TEST_STORAGE_DIR);
      expect(await processManager.health('1.0.0-js')).toBe(true);
      const jsRes = await fetch('http://localhost/ping', {
        unix: jsSpawned.socketPath,
        headers: { 'x-vector-checkpoint-auth': jsSpawned.secret },
      } as RequestInit & { unix: string });
      expect(jsRes.status).toBe(200);
      expect(((await jsRes.json()) as { ok: boolean }).ok).toBe(true);

      // Config-level `compileMode: 'aot'` propagates to publish() when options omit compileMode.
      const aotConfigManager = new CheckpointManager({ storageDir: TEST_STORAGE_DIR, compileMode: 'aot' });
      const aotManifest = await aotConfigManager.publish({
        version: '1.0.0-aot',
        routesDir,
      });
      expect(aotManifest.compileMode).toBe('aot');
      expect(aotManifest.platform).toBe(process.platform);
      expect(aotManifest.arch).toBe(process.arch);
      expect(aotManifest.entrypoint).toBe(process.platform === 'win32' ? 'checkpoint.exe' : 'checkpoint');

      // Explicit `compileMode: 'js'` on publish options overrides config-level `'aot'`.
      const overridden = await aotConfigManager.publish({
        version: '1.0.0-override',
        routesDir,
        compileMode: 'js',
      });
      expect(overridden.compileMode).toBe('js');
      expect(overridden.entrypoint).toBe('checkpoint.js');
    } finally {
      await fs.rm(routesDir, { recursive: true, force: true }).catch(() => {});
    }
  }, 60_000);
});
