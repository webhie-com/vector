import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { existsSync, promises as fs } from 'node:fs';
import { join, resolve } from 'node:path';
import { sha256Hex } from '../../../src/checkpoint/artifacts/hasher';
import { CheckpointManager } from '../../../src/checkpoint/manager';
import { CheckpointProcessManager } from '../../../src/checkpoint/process-manager';
import { withTempDir } from '../.././helpers/tmp';

const TEST_STORAGE_DIR = await withTempDir('vec-test-cli-checkpoints-');
const FAKE_BUNDLE_HASH = sha256Hex(new TextEncoder().encode('// bundle'));

async function cleanup() {
  if (existsSync(TEST_STORAGE_DIR)) {
    await fs.rm(TEST_STORAGE_DIR, { recursive: true, force: true });
  }
}

async function createFakeCheckpoint(manager: CheckpointManager, version: string) {
  const versionDir = manager.versionDir(version);
  await fs.mkdir(versionDir, { recursive: true });

  const manifest = {
    formatVersion: 1,
    version,
    createdAt: new Date().toISOString(),
    entrypoint: 'checkpoint.js',
    routes: [{ method: 'GET', path: '/test' }],
    assets: [],
    bundleHash: FAKE_BUNDLE_HASH,
    bundleSize: 1024,
  };

  await fs.writeFile(join(versionDir, 'manifest.json'), JSON.stringify(manifest, null, 2), 'utf-8');
  await fs.writeFile(join(versionDir, 'checkpoint.js'), '// bundle', 'utf-8');
  return manifest;
}

describe('Checkpoint CLI (via CheckpointManager)', () => {
  let manager: CheckpointManager;

  beforeEach(async () => {
    await cleanup();
    manager = new CheckpointManager({ storageDir: TEST_STORAGE_DIR });
  });

  afterEach(cleanup);

  describe('publish workflow', () => {
    it('publishes a checkpoint from fixture routes', async () => {
      const manifest = await manager.publish({
        version: '1.0.0',
        routesDir: './tests/fixtures/routes',
      });

      expect(manifest.version).toBe('1.0.0');
      expect(manifest.formatVersion).toBe(1);
      expect(manifest.bundleHash).toMatch(/^[a-f0-9]{64}$/);
      expect(manifest.bundleSize).toBeGreaterThan(0);
      expect(manifest.entrypoint).toBe('checkpoint.js');

      // Verify manifest file exists
      const readBack = await manager.readManifest('1.0.0');
      expect(readBack.version).toBe('1.0.0');

      // Verify bundle file exists
      const bundlePath = join(manager.versionDir('1.0.0'), 'checkpoint.js');
      expect(existsSync(bundlePath)).toBe(true);
    });

    it('rejects re-publishing an existing version without --force', async () => {
      await manager.publish({
        version: '1.0.0',
        routesDir: './tests/fixtures/routes',
      });

      await expect(
        manager.publish({
          version: '1.0.0',
          routesDir: './tests/fixtures/routes',
        })
      ).rejects.toThrow('Checkpoint version 1.0.0 already exists');
    });

    it('overwrites existing version on force re-publish', async () => {
      await manager.publish({
        version: '1.0.0',
        routesDir: './tests/fixtures/routes',
      });

      const manifest2 = await manager.publish({
        version: '1.0.0',
        routesDir: './tests/fixtures/routes',
        force: true,
      });

      expect(manifest2.version).toBe('1.0.0');
      const versions = await manager.listVersions();
      const v100Count = versions.filter((v) => v.version === '1.0.0').length;
      expect(v100Count).toBe(1);
    });
  });

  describe('asset flags (publish --embed/--sidecar end-to-end)', () => {
    it('spawned checkpoint routes read assets via resolveCheckpointAsset', async () => {
      // `--sidecar ./data.json` yields logicalPath `data.json` only for paths
      // relative to cwd, so publish runs from a scratch cwd holding the files.
      const originalCwd = process.cwd();
      const scratchCwd = join(TEST_STORAGE_DIR, 'publish-cwd');
      const routesDir = resolve(originalCwd, './tests/fixtures/routes-assets');
      await fs.mkdir(scratchCwd, { recursive: true });
      await fs.writeFile(join(scratchCwd, 'data.json'), JSON.stringify({ from: 'sidecar' }), 'utf-8');
      await fs.writeFile(join(scratchCwd, 'meta.json'), JSON.stringify({ from: 'embed' }), 'utf-8');

      const processManager = new CheckpointProcessManager();
      process.chdir(scratchCwd);
      try {
        const manifest = await manager.publish({
          version: '1.0.0',
          routesDir,
          embeddedAssetPaths: ['meta.json'],
          sidecarAssetPaths: ['data.json'],
        });

        expect(manifest.assets.map((a) => a.logicalPath).sort()).toEqual(['data.json', 'meta.json']);
        expect(manifest.assets.map((a) => a.type).sort()).toEqual(['embedded', 'sidecar']);

        const spawned = await processManager.spawn(manifest, TEST_STORAGE_DIR);
        const response = await fetch('http://localhost/asset', {
          unix: spawned.socketPath,
          headers: { 'x-vector-checkpoint-auth': spawned.secret },
        } as RequestInit & { unix: string });

        expect(response.status).toBe(200);
        const body = (await response.json()) as { data: { from: string }; meta: { from: string } };
        expect(body.data).toEqual({ from: 'sidecar' });
        expect(body.meta).toEqual({ from: 'embed' });
      } finally {
        await processManager.stopAll().catch(() => {});
        process.chdir(originalCwd);
      }
    });
  });

  describe('list workflow', () => {
    it('lists published checkpoints', async () => {
      await createFakeCheckpoint(manager, '1.0.0');
      await createFakeCheckpoint(manager, '2.0.0');

      const versions = await manager.listVersions();
      expect(versions).toHaveLength(2);
    });

    it('shows active indicator', async () => {
      await createFakeCheckpoint(manager, '1.0.0');
      await createFakeCheckpoint(manager, '2.0.0');
      await manager.setActive('1.0.0');

      const active = await manager.getActive();
      expect(active?.version).toBe('1.0.0');
    });
  });

  describe('rollback workflow', () => {
    it('sets active pointer to specified version', async () => {
      await createFakeCheckpoint(manager, '1.0.0');
      await createFakeCheckpoint(manager, '2.0.0');

      await manager.setActive('2.0.0');
      expect((await manager.getActive())?.version).toBe('2.0.0');

      await manager.setActive('1.0.0');
      expect((await manager.getActive())?.version).toBe('1.0.0');
    });

    it('rejects rollback to nonexistent version', async () => {
      await expect(manager.setActive('nonexistent')).rejects.toThrow('does not exist');
    });
  });

  describe('remove workflow', () => {
    it('removes a checkpoint', async () => {
      await createFakeCheckpoint(manager, '1.0.0');
      expect(existsSync(manager.versionDir('1.0.0'))).toBe(true);

      await manager.remove('1.0.0');
      expect(existsSync(manager.versionDir('1.0.0'))).toBe(false);
    });

    it('refuses to remove active checkpoint', async () => {
      await createFakeCheckpoint(manager, '1.0.0');
      await manager.setActive('1.0.0');

      await expect(manager.remove('1.0.0')).rejects.toThrow('Cannot remove active');
    });

    it('rejects removing nonexistent version', async () => {
      await manager.ensureStorageDir();
      await expect(manager.remove('nonexistent')).rejects.toThrow('does not exist');
    });
  });
});

describe('Checkpoint CLI (real process)', async () => {
  const CLI_STORAGE_DIR = await withTempDir('vec-test-cli-activate-');

  async function runCli(args: string[]): Promise<{ exitCode: number; stdout: string; stderr: string }> {
    const proc = Bun.spawn([process.execPath, 'src/cli/index.ts', 'checkpoint', ...args], {
      cwd: process.cwd(),
      stdout: 'pipe',
      stderr: 'pipe',
    });
    const [stdout, stderr] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text()]);
    return { exitCode: await proc.exited, stdout, stderr };
  }

  beforeEach(async () => {
    await cleanup();
    await fs.mkdir(CLI_STORAGE_DIR, { recursive: true });
    await createFakeCheckpoint(new CheckpointManager({ storageDir: CLI_STORAGE_DIR }), 'v1');
  });

  afterEach(cleanup);

  it('activate sets the active pointer and states the real semantics', async () => {
    const { exitCode, stdout } = await runCli(['activate', 'v1', '--storage', CLI_STORAGE_DIR]);

    expect(exitCode).toBe(0);
    const pointer = JSON.parse(await fs.readFile(join(CLI_STORAGE_DIR, 'active.json'), 'utf-8'));
    expect(pointer.version).toBe('v1');

    expect(stdout).toContain('Active checkpoint set to v1.');
    expect(stdout).toContain('pre-started and kept warm');
    expect(stdout).toContain('only when they send the x-vector-checkpoint-version header');
    expect(stdout.toLowerCase()).not.toContain('zero-downtime');
    expect(stdout).not.toContain('deprecated');
  });

  it('rollback still works but prints a deprecation line and no default-traffic claim', async () => {
    const { exitCode, stdout } = await runCli(['rollback', 'v1', '--storage', CLI_STORAGE_DIR]);

    expect(exitCode).toBe(0);
    const pointer = JSON.parse(await fs.readFile(join(CLI_STORAGE_DIR, 'active.json'), 'utf-8'));
    expect(pointer.version).toBe('v1');

    expect(stdout).toContain('"rollback" is deprecated; use "activate"');
    expect(stdout).toContain('Active checkpoint set to v1.');
    expect(stdout).toContain('only when they send the x-vector-checkpoint-version header');
    expect(stdout.toLowerCase()).not.toContain('zero-downtime');
  });
});
