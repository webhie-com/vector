// VEC-95: `vector checkpoint *` commands load `vector.config.ts` (or `-c`/`--config <path>`) and
// apply `checkpoint.storageDir`, `checkpoint.maxCheckpoints`, `checkpoint.compileMode`, `routesDir`,
// and `routeExcludePatterns` with CLI flag > config > built-in default precedence, failing closed
// (VEC-90) against the BUILT `vector` CLI (`dist/cli.js`).
import { describe, expect, test } from 'bun:test';
import { existsSync, realpathSync } from 'node:fs';
import { mkdir, readFile, stat, symlink, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { tempDir } from '../harness';

const REPO_ROOT = join(import.meta.dir, '..', '..');
const CLI_PATH = join(REPO_ROOT, 'dist', 'cli.js');
const TEST_TIMEOUT_MS = 120_000;

function routeSource(path: string, body: Record<string, unknown>): string {
  return `import { route } from 'vector-framework';
export const handler = route({ method: 'GET', path: ${JSON.stringify(path)} }, () => (${JSON.stringify(body)}));
`;
}

interface CliRunResult {
  code: number;
  stdout: string;
  stderr: string;
}

async function createProject(dir: string, files: Record<string, string>): Promise<void> {
  const nodeModules = join(dir, 'node_modules');
  await mkdir(nodeModules, { recursive: true });
  await symlink(REPO_ROOT, join(nodeModules, 'vector-framework'), 'dir');

  for (const [relPath, content] of Object.entries(files)) {
    const absPath = join(dir, relPath);
    await mkdir(dirname(absPath), { recursive: true });
    await writeFile(absPath, content, 'utf8');
  }
}

async function runCheckpoint(dir: string, args: string[]): Promise<CliRunResult> {
  const proc = Bun.spawn([process.execPath, CLI_PATH, 'checkpoint', ...args], {
    cwd: dir,
    env: { ...process.env },
    stdout: 'pipe',
    stderr: 'pipe',
    timeout: 90_000,
  });
  const [stdout, stderr, code] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  return { code, stdout, stderr };
}

describe('vector checkpoint reads checkpoint and routes settings from config (VEC-95)', () => {
  // @behaviour CKPT-CLI-025 CKPT-CLI-006
  test(
    'with checkpoint.storageDir in vector.config.ts and no --storage flag, publish writes under it and list/activate/rollback/remove use it',
    async () => {
      await using project = await tempDir('vec-ckpt-cfg-storage-');
      await createProject(project.path, {
        'vector.config.ts': `export default {
          experimental: { checkpoints: true },
          checkpoint: {
            storageDir: './custom',
          },
        };\n`,
        'routes/hello.ts': routeSource('/hello', { from: 'default-routes' }),
      });

      const pub1 = await runCheckpoint(project.path, ['publish', '--version', '1.0.0']);
      expect(pub1.stderr).toBe('');
      expect(pub1.code).toBe(0);
      expect(existsSync(join(project.path, 'custom', '1.0.0', 'checkpoint.js'))).toBe(true);
      expect(existsSync(join(project.path, 'custom', '1.0.0', 'manifest.json'))).toBe(true);
      expect(existsSync(join(project.path, '.vector', 'checkpoints'))).toBe(false);

      const list1 = await runCheckpoint(project.path, ['list']);
      expect(list1.stderr).toBe('');
      expect(list1.code).toBe(0);
      expect(list1.stdout).toContain('1.0.0');

      const activate1 = await runCheckpoint(project.path, ['activate', '1.0.0']);
      expect(activate1.stderr).toBe('');
      expect(activate1.code).toBe(0);
      expect(JSON.parse(await readFile(join(project.path, 'custom', 'active.json'), 'utf8')).version).toBe('1.0.0');

      const pub2 = await runCheckpoint(project.path, ['publish', '--version', '2.0.0']);
      expect(pub2.code).toBe(0);

      const rollback = await runCheckpoint(project.path, ['rollback', '2.0.0']);
      expect(rollback.code).toBe(0);
      expect(rollback.stdout).toContain('"rollback" is deprecated; use "activate"');
      expect(JSON.parse(await readFile(join(project.path, 'custom', 'active.json'), 'utf8')).version).toBe('2.0.0');

      const remove = await runCheckpoint(project.path, ['remove', '1.0.0']);
      expect(remove.stderr).toBe('');
      expect(remove.code).toBe(0);
      expect(existsSync(join(project.path, 'custom', '1.0.0'))).toBe(false);
      expect(existsSync(join(project.path, 'custom', '2.0.0'))).toBe(true);
    },
    TEST_TIMEOUT_MS
  );

  // @behaviour CKPT-CLI-025 CKPT-CFG-003 CKPT-CFG-008
  test(
    '--storage overrides config; maxCheckpoints, compileMode, routesDir, and routeExcludePatterns from config apply when no flag is given (and --routes / --no-aot override them)',
    async () => {
      await using project = await tempDir('vec-ckpt-cfg-precedence-');
      await createProject(project.path, {
        'vector.config.ts': `export default {
          experimental: { checkpoints: true },
          routesDir: './api-routes',
          routeExcludePatterns: ['**/*.draft.ts'],
          checkpoint: {
            storageDir: './custom-store',
            maxCheckpoints: 2,
            compileMode: 'aot',
          },
        };\n`,
        'api-routes/live.ts': routeSource('/api/live', { from: 'api-routes' }),
        'api-routes/wip.draft.ts': routeSource('/api/draft', { from: 'draft' }),
        'flag-routes/alt.ts': routeSource('/flag/alt', { from: 'flag-routes' }),
      });

      // 1. No flags: uses config storageDir, routesDir, routeExcludePatterns, compileMode: 'aot', and maxCheckpoints: 2.
      const pubAot = await runCheckpoint(project.path, ['publish', '--version', '1.0.0']);
      expect(pubAot.stderr).toBe('');
      expect(pubAot.code).toBe(0);

      const aotManifestPath = join(project.path, 'custom-store', '1.0.0', 'manifest.json');
      const aotManifest = JSON.parse(await readFile(aotManifestPath, 'utf8'));
      expect(aotManifest.compileMode).toBe('aot');
      expect(aotManifest.entrypoint).toBe('checkpoint');
      expect(aotManifest.platform).toBe(process.platform);
      expect(aotManifest.arch).toBe(process.arch);
      expect(aotManifest.routes).toEqual([{ method: 'GET', path: '/api/live' }]);
      expect((await stat(join(project.path, 'custom-store', '1.0.0', 'checkpoint'))).mode & 0o111).not.toBe(0);

      // 2. Publish two more versions (using --no-aot to keep pruning fast and prove --no-aot overrides config compileMode: 'aot').
      const pub2 = await runCheckpoint(project.path, ['publish', '--version', '2.0.0', '--no-aot']);
      expect(pub2.stderr).toBe('');
      expect(pub2.code).toBe(0);
      const jsManifest = JSON.parse(
        await readFile(join(project.path, 'custom-store', '2.0.0', 'manifest.json'), 'utf8')
      );
      expect(jsManifest.compileMode).toBe('js');
      expect(jsManifest.entrypoint).toBe('checkpoint.js');

      const pub3 = await runCheckpoint(project.path, ['publish', '--version', '3.0.0', '--no-aot']);
      expect(pub3.stderr).toBe('');
      expect(pub3.code).toBe(0);

      // maxCheckpoints: 2 pruned the oldest version (1.0.0), keeping 2.0.0 and 3.0.0.
      expect(existsSync(join(project.path, 'custom-store', '1.0.0'))).toBe(false);
      expect(existsSync(join(project.path, 'custom-store', '2.0.0'))).toBe(true);
      expect(existsSync(join(project.path, 'custom-store', '3.0.0'))).toBe(true);

      // 3. --storage and --routes override config storageDir and routesDir.
      const pubOverride = await runCheckpoint(project.path, [
        'publish',
        '--version',
        '4.0.0',
        '--storage',
        './override-store',
        '--routes',
        './flag-routes',
        '--no-aot',
      ]);
      expect(pubOverride.stderr).toBe('');
      expect(pubOverride.code).toBe(0);
      expect(existsSync(join(project.path, 'override-store', '4.0.0', 'checkpoint.js'))).toBe(true);
      expect(existsSync(join(project.path, 'custom-store', '4.0.0'))).toBe(false);
      const overrideManifest = JSON.parse(
        await readFile(join(project.path, 'override-store', '4.0.0', 'manifest.json'), 'utf8')
      );
      expect(overrideManifest.routes).toEqual([{ method: 'GET', path: '/flag/alt' }]);

      const listOverride = await runCheckpoint(project.path, ['list', '--storage', './override-store']);
      expect(listOverride.code).toBe(0);
      expect(listOverride.stdout).toContain('4.0.0');
      expect(listOverride.stdout).not.toContain('3.0.0');
    },
    TEST_TIMEOUT_MS
  );

  // @behaviour CKPT-CLI-026 CKPT-OPTIN-017
  test(
    '--config / -c <path> is honoured by checkpoint commands for both opt-in and settings, and fails closed on missing/broken configs',
    async () => {
      await using project = await tempDir('vec-ckpt-cfg-flag-');
      await createProject(project.path, {
        // Default config does NOT opt into checkpoints and points at a different storage dir.
        'vector.config.ts': `export default {
          checkpoint: { storageDir: './default-store' },
        };\n`,
        'config/prod.config.ts': `export default {
          experimental: { checkpoints: true },
          routesDir: './prod-routes',
          checkpoint: { storageDir: './prod-store' },
        };\n`,
        'config/broken.config.ts': "throw new Error('prod config boom');\n",
        'prod-routes/status.ts': routeSource('/status', { ok: true }),
      });

      // Without --config, default vector.config.ts lacks experimental.checkpoints -> exits 1.
      const blocked = await runCheckpoint(project.path, ['list']);
      expect(blocked.code).toBe(1);
      expect(blocked.stderr).toContain('--experimental');

      // With --config / -c (in various forms, before or after subcommand), prod.config.ts opts in and selects prod-store + prod-routes.
      const pub = await runCheckpoint(project.path, ['publish', '--config', 'config/prod.config.ts', '-v', '1.0.0']);
      expect(pub.stderr).toBe('');
      expect(pub.code).toBe(0);
      expect(existsSync(join(project.path, 'prod-store', '1.0.0', 'checkpoint.js'))).toBe(true);
      const manifest = JSON.parse(await readFile(join(project.path, 'prod-store', '1.0.0', 'manifest.json'), 'utf8'));
      expect(manifest.routes).toEqual([{ method: 'GET', path: '/status' }]);

      for (const args of [
        ['list', '-c', 'config/prod.config.ts'],
        ['list', '-c=config/prod.config.ts'],
        ['list', '--config=config/prod.config.ts'],
        ['-c', 'config/prod.config.ts', 'list'],
      ]) {
        const listed = await runCheckpoint(project.path, args);
        expect(listed.stderr).toBe('');
        expect(listed.code).toBe(0);
        expect(listed.stdout).toContain('1.0.0');
      }

      const activated = await runCheckpoint(project.path, ['activate', '1.0.0', '-c', 'config/prod.config.ts']);
      expect(activated.code).toBe(0);
      expect(JSON.parse(await readFile(join(project.path, 'prod-store', 'active.json'), 'utf8')).version).toBe('1.0.0');

      // Nonexistent explicit --config fails closed (exit 1) even with --experimental.
      const missingPath = join(realpathSync(project.path), 'config', 'missing.config.ts');
      const missing = await runCheckpoint(project.path, [
        'list',
        '--experimental',
        '--config',
        'config/missing.config.ts',
      ]);
      expect(missing.code).toBe(1);
      expect(missing.stderr).toContain(`Config file not found: ${missingPath}`);

      // Broken explicit --config fails closed (exit 1) even with --experimental.
      const broken = await runCheckpoint(project.path, [
        'list',
        '--experimental',
        '--config',
        'config/broken.config.ts',
      ]);
      expect(broken.code).toBe(1);
      expect(broken.stderr).toContain('prod config boom');

      // Missing or empty --config value exits 2.
      for (const args of [
        ['list', '--config'],
        ['list', '-c'],
        ['list', '--config='],
        ['list', '-c='],
      ]) {
        const bad = await runCheckpoint(project.path, args);
        expect(bad.code).toBe(2);
        expect(bad.stderr).toContain('Error:');
      }

      // --help still exits 0 even with a nonexistent --config.
      const help = await runCheckpoint(project.path, ['list', '--config', 'config/missing.config.ts', '--help']);
      expect(help.code).toBe(0);
      expect(help.stdout).toContain('Usage: vector checkpoint <command>');
    },
    TEST_TIMEOUT_MS
  );
});
