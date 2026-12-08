import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { existsSync, promises as fs } from 'node:fs';
import { join, resolve } from 'node:path';
import { runCheckpointCli } from '../../../src/checkpoint/cli';
import { CheckpointManager } from '../../../src/checkpoint/manager';
import { CheckpointProcessManager } from '../../../src/checkpoint/process-manager';
import { cleanupDir, createFakeCheckpoint } from '../../helpers/checkpoint';
import { makeTempDir, withTempDir } from '../../helpers/tmp';

const TEST_STORAGE_DIR = await withTempDir('vec-test-cli-checkpoints-');
describe('Checkpoint CLI (via CheckpointManager)', () => {
  let manager: CheckpointManager;
  beforeEach(async () => {
    await cleanupDir(TEST_STORAGE_DIR);
    manager = new CheckpointManager({ storageDir: TEST_STORAGE_DIR });
  });
  afterEach(() => cleanupDir(TEST_STORAGE_DIR));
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
    const proc = Bun.spawn([process.execPath, 'src/cli/index.ts', 'checkpoint', ...args, '--experimental'], {
      cwd: process.cwd(),
      stdout: 'pipe',
      stderr: 'pipe',
    });
    const [stdout, stderr] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text()]);
    return { exitCode: await proc.exited, stdout, stderr };
  }
  beforeEach(async () => {
    await cleanupDir(TEST_STORAGE_DIR);
    await fs.mkdir(CLI_STORAGE_DIR, { recursive: true });
    await createFakeCheckpoint(new CheckpointManager({ storageDir: CLI_STORAGE_DIR }), 'v1');
  });
  afterEach(() => cleanupDir(TEST_STORAGE_DIR));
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
  it('unknown flag on checkpoint subcommand prints clean error/usage to stderr and exits 2 without stack trace', async () => {
    const { exitCode, stdout, stderr } = await runCli(['publish', '--bogus']);
    expect(exitCode).toBe(2);
    expect(stdout).toBe('');
    expect(stderr).toContain("Unknown option '--bogus'");
    expect(stderr).toContain('Usage: vector checkpoint publish');
    expect(stderr).not.toMatch(/^\s+at\s/m);
  });
  it('--help prints checkpoint usage to stdout and exits 0', async () => {
    const { exitCode, stdout, stderr } = await runCli(['--help']);
    expect(exitCode).toBe(0);
    expect(stderr).toBe('');
    expect(stdout).toContain('Usage: vector checkpoint <command>');
  });
});

// VEC-41: `runCheckpointCli` itself (previously 0% — it called `process.exit`
// directly). It now returns the exit code and accepts an injected `log`.
describe('runCheckpointCli (in-process, exit codes + injected log)', () => {
  interface LogLine {
    message: string;
    level: string;
  }

  function makeLog() {
    const lines: LogLine[] = [];
    return {
      lines,
      log: (message: string, level: 'info' | 'error' = 'info') => {
        lines.push({ message, level });
      },
    };
  }

  async function withStorage<T>(fn: (dir: string) => Promise<T>): Promise<T> {
    const dir = await makeTempDir('vec-cli-run-');
    try {
      return await fn(dir);
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  }

  it('publish without --version returns 1 and prints the usage error', async () => {
    const { lines, log } = makeLog();

    expect(await runCheckpointCli(['publish', '--experimental'], { log })).toBe(1);
    expect(lines).toContainEqual({ message: 'Error: --version is required for publish', level: 'error' });
    expect(lines.some((l) => l.message.includes('Usage: vector checkpoint publish --version <ver>'))).toBe(true);
  });

  it('publish with an invalid --version returns 1 with the validation message', async () => {
    const { lines, log } = makeLog();

    expect(await runCheckpointCli(['publish', '--version', '../evil', '--experimental'], { log })).toBe(1);
    expect(lines.some((l) => l.level === 'error' && l.message.includes('invalid --version'))).toBe(true);
  });

  it('publish success publishes a checkpoint and returns 0', async () => {
    await withStorage(async (dir) => {
      const { lines, log } = makeLog();

      const code = await runCheckpointCli(['publish', '--version', '1.0.0', '--storage', dir, '--experimental'], {
        log,
      });

      expect(code).toBe(0);
      expect(lines.some((l) => l.message.includes('Checkpoint 1.0.0 published successfully.'))).toBe(true);
      expect(lines.some((l) => l.message.includes('  Routes:'))).toBe(true);
      expect(existsSync(join(dir, '1.0.0', 'manifest.json'))).toBe(true);
    });
  });

  it('list on empty storage returns 0 with "No checkpoints found."', async () => {
    await withStorage(async (dir) => {
      const { lines, log } = makeLog();

      expect(await runCheckpointCli(['list', '--storage', dir, '--experimental'], { log })).toBe(0);
      expect(lines).toEqual([{ message: 'No checkpoints found.', level: 'info' }]);
    });
  });

  it('list on non-empty storage returns 0 and marks the active version', async () => {
    await withStorage(async (dir) => {
      const manager = new CheckpointManager({ storageDir: dir });
      await createFakeCheckpoint(manager, '1.0.0');
      await createFakeCheckpoint(manager, '2.0.0');
      await manager.setActive('2.0.0');

      const { lines, log } = makeLog();
      expect(await runCheckpointCli(['list', '--storage', dir, '--experimental'], { log })).toBe(0);

      const printed = lines.map((l) => l.message).join('\n');
      expect(printed).toContain('1.0.0');
      expect(printed).toContain('2.0.0');
      expect(printed).toContain('● active');
      expect(printed.match(/● active/g)).toHaveLength(1);
    });
  });

  it('rollback <version> sets the active pointer and returns 0 (with deprecation notice)', async () => {
    await withStorage(async (dir) => {
      const manager = new CheckpointManager({ storageDir: dir });
      await createFakeCheckpoint(manager, 'v1');

      const { lines, log } = makeLog();
      expect(await runCheckpointCli(['rollback', 'v1', '--storage', dir, '--experimental'], { log })).toBe(0);

      expect((await manager.getActive())?.version).toBe('v1');
      expect(lines.some((l) => l.message.includes('"rollback" is deprecated; use "activate"'))).toBe(true);
      expect(lines.some((l) => l.message.includes('Active checkpoint set to v1.'))).toBe(true);
    });
  });

  it('activate without a version argument returns 1 with usage', async () => {
    const { lines, log } = makeLog();

    expect(await runCheckpointCli(['activate', '--experimental'], { log })).toBe(1);
    expect(lines).toContainEqual({ message: 'Error: version argument is required', level: 'error' });
    expect(lines.some((l) => l.message.includes('Usage: vector checkpoint activate <version>'))).toBe(true);
  });

  it('remove <version> deletes the checkpoint and returns 0', async () => {
    await withStorage(async (dir) => {
      const manager = new CheckpointManager({ storageDir: dir });
      await createFakeCheckpoint(manager, 'v1');

      const { lines, log } = makeLog();
      expect(await runCheckpointCli(['remove', 'v1', '--storage', dir, '--experimental'], { log })).toBe(0);

      expect(existsSync(manager.versionDir('v1'))).toBe(false);
      expect(lines.some((l) => l.message.includes('Checkpoint v1 removed.'))).toBe(true);
    });
  });

  it('remove of an unknown version returns 1 with the failure line', async () => {
    await withStorage(async (dir) => {
      const { lines, log } = makeLog();

      expect(await runCheckpointCli(['remove', 'missing', '--storage', dir, '--experimental'], { log })).toBe(1);
      expect(lines.some((l) => l.level === 'error' && l.message.includes('Failed to remove checkpoint'))).toBe(true);
    });
  });

  it('unknown subcommand prints help plus the error and returns 1', async () => {
    const { lines, log } = makeLog();

    expect(await runCheckpointCli(['warp'], { log })).toBe(1);
    expect(lines.some((l) => l.message.includes('Usage: vector checkpoint <command>'))).toBe(true);
    expect(lines).toContainEqual({ message: '\nUnknown checkpoint command: warp', level: 'error' });
  });

  it('no subcommand prints help and returns 1 without an unknown-command error', async () => {
    const { lines, log } = makeLog();

    expect(await runCheckpointCli([], { log })).toBe(1);
    expect(lines.some((l) => l.message.includes('Usage: vector checkpoint <command>'))).toBe(true);
    expect(lines.some((l) => l.level === 'error')).toBe(false);
  });

  it('supports -h and --help at top-level and on every subcommand with exit code 0', async () => {
    for (const argv of [
      ['-h'],
      ['--help'],
      ['publish', '-h'],
      ['publish', '--help'],
      ['list', '-h'],
      ['list', '--help'],
      ['activate', '-h'],
      ['activate', '--help'],
      ['rollback', '--help'],
      ['remove', '-h'],
      ['remove', '--help'],
    ]) {
      const { lines, log } = makeLog();
      expect(await runCheckpointCli([...argv, '--experimental'], { log })).toBe(0);
      expect(lines.some((l) => l.level === 'info' && l.message.includes('Usage: vector checkpoint <command>'))).toBe(
        true
      );
      expect(lines.some((l) => l.level === 'error')).toBe(false);
    }
  });

  it('catches parseArgs errors across all subcommands, returns 2 cleanly without stack traces', async () => {
    for (const argv of [
      ['publish', '--bogus'],
      ['publish', '--version'],
      ['list', '--bogus'],
      ['activate', 'v1', '--bogus'],
      ['rollback', 'v1', '--bogus'],
      ['remove', 'v1', '--bogus'],
    ]) {
      const { lines, log } = makeLog();
      expect(await runCheckpointCli([...argv, '--experimental'], { log })).toBe(2);
      expect(lines.some((l) => l.level === 'error' && l.message.startsWith('Error:'))).toBe(true);
      expect(lines.some((l) => l.level === 'error' && l.message.includes('Usage: vector checkpoint'))).toBe(true);
      expect(lines.every((l) => !/^\s+at\s/m.test(l.message))).toBe(true);
    }
  });

  it('list handles manifests with an invalid createdAt date without throwing RangeError', async () => {
    await withStorage(async (dir) => {
      const manager = new CheckpointManager({ storageDir: dir });
      await createFakeCheckpoint(manager, '1.0.0', { createdAt: 'not-a-valid-date' });

      const { lines, log } = makeLog();
      expect(await runCheckpointCli(['list', '--storage', dir, '--experimental'], { log })).toBe(0);
      const printed = lines.map((l) => l.message).join('\n');
      expect(printed).toContain('1.0.0');
      expect(printed).toContain('unknown');
    });
  });
});
