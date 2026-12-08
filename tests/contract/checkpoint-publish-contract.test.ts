import { afterAll, beforeAll, describe, expect, it } from 'bun:test';
import { existsSync } from 'node:fs';
import { chmod, mkdir, mkdtemp, readdir, rename, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const PACKAGE_ROOT = join(import.meta.dir, '..', '..');
const DIST_CLI = join(PACKAGE_ROOT, 'dist', 'cli.js');
const FIXTURE_ROUTES = join(PACKAGE_ROOT, 'tests', 'fixtures', 'checkpoint-contract');

describe('checkpoint publish contract (extracted tarball)', () => {
  let workDir: string;
  let consumerDir: string;
  let storageDir: string;

  beforeAll(async () => {
    if (!existsSync(DIST_CLI)) {
      throw new Error('run bun run build first');
    }
    workDir = await mkdtemp(join(tmpdir(), 'vector-contract-'));
    const packDir = join(workDir, 'pack');
    await mkdir(packDir, { recursive: true });

    const pack = Bun.spawnSync(['bun', 'pm', 'pack', '--destination', packDir], { cwd: PACKAGE_ROOT });
    if (pack.exitCode !== 0) {
      throw new Error(`bun pm pack failed: ${pack.stderr.toString()}`);
    }

    const tarballs = await readdir(packDir);
    const tarball = tarballs.find((name) => name.endsWith('.tgz'));
    if (!tarball) {
      throw new Error(`No tarball produced by bun pm pack in ${packDir}`);
    }

    const extracted = join(workDir, 'extracted');
    await mkdir(extracted, { recursive: true });
    const untar = Bun.spawnSync(['tar', '-xzf', join(packDir, tarball), '-C', extracted]);
    if (untar.exitCode !== 0) {
      throw new Error(`tar extraction failed: ${untar.stderr.toString()}`);
    }

    // Minimal consumer layout: node_modules/vector-framework + node_modules/.bin/vector.
    const nodeModules = join(workDir, 'consumer', 'node_modules');
    await mkdir(join(nodeModules, '.bin'), { recursive: true });
    await rename(join(extracted, 'package'), join(nodeModules, 'vector-framework'));

    const shimPath = join(nodeModules, '.bin', 'vector');
    await writeFile(shimPath, '#!/bin/sh\nexec bun "$(dirname "$0")/../vector-framework/dist/cli.js" "$@"\n', 'utf-8');
    await chmod(shimPath, 0o755);

    consumerDir = join(workDir, 'consumer');
    storageDir = join(consumerDir, 'store');

    await symlink(FIXTURE_ROUTES, join(consumerDir, 'fixtures'));
  }, 60000);

  afterAll(async () => {
    if (workDir) {
      await Bun.spawn(['rm', '-rf', workDir]).exited;
    }
  });

  it('publishes from node_modules/.bin/vector and the spawned bundle answers over its socket', async () => {
    const version = '9.9.9';
    const publish = Bun.spawnSync(
      [
        join(consumerDir, 'node_modules', '.bin', 'vector'),
        'checkpoint',
        'publish',
        '--experimental',
        '--version',
        version,
        '--routes',
        'fixtures',
        '--storage',
        storageDir,
      ],
      { cwd: consumerDir }
    );

    expect(publish.stderr.toString()).toBe('');
    expect(publish.exitCode).toBe(0);
    expect(publish.stdout.toString()).toContain('published successfully');

    const manifestPath = join(storageDir, version, 'manifest.json');
    expect(existsSync(manifestPath)).toBe(true);
    const manifest = await Bun.file(manifestPath).json();
    expect(manifest.routes).toEqual([{ method: 'POST', path: '/ping' }]);
    expect(manifest.readyProtocol).toBe(4);

    const bundlePath = join(storageDir, version, 'checkpoint.js');
    expect(existsSync(bundlePath)).toBe(true);

    const socketPath = join(storageDir, version, 'run.sock');
    const child = Bun.spawn(['bun', 'run', bundlePath], {
      env: { ...process.env, VECTOR_CHECKPOINT_SOCKET: socketPath },
      // VEC-20 children treat stdin EOF as parent death; a direct-spawn test
      // runner must hold the pipe open like CheckpointProcessManager does.
      stdin: 'pipe',
      stdout: 'pipe',
      stderr: 'inherit',
    });

    try {
      const reader = (child.stdout as ReadableStream<Uint8Array>).getReader();
      const decoder = new TextDecoder();
      let stdout = '';
      const deadline = Date.now() + 20000;
      while (!stdout.includes('READY') && Date.now() < deadline) {
        const { value, done } = await reader.read();
        if (done) break;
        stdout += decoder.decode(value, { stream: true });
      }
      expect(stdout).toContain('READY');

      const health = await fetch('http://localhost/_vector/health', { unix: socketPath } as any);
      expect(health.status).toBe(200);
      expect(await health.json()).toEqual({ status: 'ok', version });

      const pong = await fetch('http://localhost/ping', {
        method: 'POST',
        unix: socketPath,
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ from: 'contract' }),
      } as any);
      expect(pong.status).toBe(200);
      expect(await pong.json()).toEqual({ pong: { from: 'contract' } });
    } finally {
      try {
        child.kill('SIGTERM');
      } catch {
        // Already exited.
      }
      await child.exited;
    }
  }, 60000);
});
