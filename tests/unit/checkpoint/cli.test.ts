import { afterEach, beforeEach, describe, expect, it, spyOn } from 'bun:test';
import { realpathSync } from 'node:fs';
import { mkdir, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { type CheckpointCliManager, runCheckpointCli } from '../../../src/checkpoint/cli';
import {
  CHECKPOINT_FORMAT_VERSION,
  type CheckpointConfig,
  type CheckpointManifest,
  type CheckpointPublishOptions,
} from '../../../src/checkpoint/types';
import { makeTempDir } from '../../helpers/tmp';

function makeManifest(version: string, overrides: Partial<CheckpointManifest> = {}): CheckpointManifest {
  return {
    formatVersion: CHECKPOINT_FORMAT_VERSION,
    version,
    createdAt: '2026-05-01T12:34:56.000Z',
    entrypoint: 'checkpoint.js',
    compileMode: 'js',
    routes: [{ method: 'GET', path: '/health' }],
    assets: [],
    bundleHash: 'abcdef0123456789'.repeat(4),
    bundleSize: 2048,
    readyProtocol: 4,
    ...overrides,
  };
}

function makeFakeManager(overrides: Partial<CheckpointCliManager> = {}): CheckpointCliManager {
  return {
    publish: async (opts) => makeManifest(opts.version, { compileMode: opts.compileMode ?? 'js' }),
    listVersions: async () => [],
    getActive: async () => null,
    setActive: async () => {},
    remove: async () => {},
    ...overrides,
  };
}

describe('runCheckpointCli subcommands', () => {
  it('prints help for --help / -h and returns 1 for missing or unknown subcommand', async () => {
    const logs: Array<{ message: string; level?: string }> = [];
    const log = (message: string, level?: 'info' | 'error') => logs.push({ message, level });

    expect(await runCheckpointCli(['--help'], { log })).toBe(0);
    expect(logs.some((l) => l.message.includes('Usage: vector checkpoint <command>'))).toBe(true);

    // Exercise default console logger (both info and error levels)
    const consoleLogSpy = spyOn(console, 'log').mockImplementation(() => {});
    const consoleErrSpy = spyOn(console, 'error').mockImplementation(() => {});
    try {
      expect(await runCheckpointCli(['-h'])).toBe(0);
      expect(await runCheckpointCli(['bogus-default-log'])).toBe(1);
      expect(consoleLogSpy).toHaveBeenCalled();
      expect(consoleErrSpy).toHaveBeenCalled();
    } finally {
      consoleLogSpy.mockRestore();
      consoleErrSpy.mockRestore();
    }

    logs.length = 0;
    expect(await runCheckpointCli([], { log })).toBe(1);
    expect(await runCheckpointCli(['bogus'], { log })).toBe(1);
    expect(logs.some((l) => l.message.includes('Unknown checkpoint command: bogus') && l.level === 'error')).toBe(true);
  });

  it('publish validates args, forwards options to manager.publish, and handles errors', async () => {
    const logs: Array<{ message: string; level?: string }> = [];
    const log = (message: string, level?: 'info' | 'error') => logs.push({ message, level });
    const receivedConfigs: unknown[] = [];
    const receivedPublishOpts: unknown[] = [];

    const createManager = (cfg?: unknown) => {
      receivedConfigs.push(cfg);
      return makeFakeManager({
        publish: async (opts) => {
          receivedPublishOpts.push(opts);
          return makeManifest(opts.version, { compileMode: opts.compileMode });
        },
      });
    };

    expect(await runCheckpointCli(['publish', '--help'], { log, createManager })).toBe(0);
    expect(await runCheckpointCli(['publish', '--experimental', '--unknown-flag'], { log, createManager })).toBe(2);
    expect(await runCheckpointCli(['publish', '--experimental'], { log, createManager })).toBe(1);
    expect(await runCheckpointCli(['publish', '--experimental', '-v', '../bad'], { log, createManager })).toBe(1);

    logs.length = 0;
    const code = await runCheckpointCli(
      [
        'publish',
        '--experimental',
        '--version',
        '1.2.3',
        '--routes',
        './api',
        '--storage',
        '/tmp/s',
        '--aot',
        '--force',
        '--embed',
        'a.txt',
        '--sidecar',
        'b.bin',
      ],
      { log, createManager }
    );
    expect(code).toBe(0);
    expect(receivedConfigs).toEqual([{ storageDir: '/tmp/s' }]);
    expect(receivedPublishOpts).toEqual([
      {
        version: '1.2.3',
        routesDir: './api',
        force: true,
        compileMode: 'aot',
        embeddedAssetPaths: ['a.txt'],
        sidecarAssetPaths: ['b.bin'],
      },
    ]);
    expect(logs.some((l) => l.message.includes('Checkpoint 1.2.3 published successfully.'))).toBe(true);

    // Manager failure returns 1
    const failCode = await runCheckpointCli(['publish', '--experimental', '-v', '1.2.4'], {
      log,
      createManager: () =>
        makeFakeManager({
          publish: async () => {
            throw new Error('disk full');
          },
        }),
    });
    expect(failCode).toBe(1);
    expect(logs.some((l) => l.message.includes('Failed to publish checkpoint: disk full') && l.level === 'error')).toBe(
      true
    );
  });

  it('list prints empty message or formatted table with active indicator and invalid date fallback', async () => {
    const logs: string[] = [];
    const log = (message: string) => logs.push(message);

    expect(await runCheckpointCli(['list', '--help'], { log })).toBe(0);
    expect(await runCheckpointCli(['list', '--experimental', '--bad-opt'], { log })).toBe(2);

    logs.length = 0;
    expect(await runCheckpointCli(['list', '--experimental'], { log, createManager: () => makeFakeManager() })).toBe(0);
    expect(logs).toContain('No checkpoints found.');

    logs.length = 0;
    const code = await runCheckpointCli(['list', '--experimental', '-s', '/tmp/s'], {
      log,
      createManager: () =>
        makeFakeManager({
          listVersions: async () => [
            makeManifest('2.0.0', { createdAt: '2026-05-01T12:34:56.000Z' }),
            makeManifest('1.0.0', { createdAt: 'not-a-date', bundleSize: 500 }),
          ],
          getActive: async () => ({ version: '2.0.0', activatedAt: '2026-05-01T12:35:00.000Z' }),
        }),
    });
    expect(code).toBe(0);
    expect(logs.some((line) => line.includes('2.0.0') && line.includes('● active'))).toBe(true);
    expect(logs.some((line) => line.includes('1.0.0') && line.includes('unknown'))).toBe(true);
  });

  it('activate and deprecated rollback validate arguments, call setActive, and report errors', async () => {
    const logs: Array<{ message: string; level?: string }> = [];
    const log = (message: string, level?: 'info' | 'error') => logs.push({ message, level });
    const activated: string[] = [];
    const createManager = () =>
      makeFakeManager({
        setActive: async (version) => {
          if (version === '9.9.9') {
            throw new Error('Checkpoint version 9.9.9 does not exist');
          }
          activated.push(version);
        },
      });

    expect(await runCheckpointCli(['activate', '--help'], { log, createManager })).toBe(0);
    expect(await runCheckpointCli(['activate', '--experimental', '--bad'], { log, createManager })).toBe(2);
    expect(await runCheckpointCli(['activate', '--experimental'], { log, createManager })).toBe(1);
    expect(await runCheckpointCli(['activate', '--experimental', '../evil'], { log, createManager })).toBe(1);

    expect(await runCheckpointCli(['activate', '--experimental', '1.0.0'], { log, createManager })).toBe(0);
    expect(
      await runCheckpointCli(['rollback', '--experimental', '1.0.0', '-s', '/tmp/s'], { log, createManager })
    ).toBe(0);
    expect(activated).toEqual(['1.0.0', '1.0.0']);
    expect(logs.some((l) => l.message.includes('"rollback" is deprecated; use "activate"'))).toBe(true);

    expect(await runCheckpointCli(['activate', '--experimental', '9.9.9'], { log, createManager })).toBe(1);
    expect(logs.some((l) => l.message.includes('Failed to activate checkpoint:') && l.level === 'error')).toBe(true);
  });

  it('remove validates arguments, calls manager.remove, and reports errors', async () => {
    const logs: Array<{ message: string; level?: string }> = [];
    const log = (message: string, level?: 'info' | 'error') => logs.push({ message, level });
    const removed: string[] = [];
    const createManager = () =>
      makeFakeManager({
        remove: async (version) => {
          if (version === 'active-ver') {
            throw new Error('Cannot remove active checkpoint version');
          }
          removed.push(version);
        },
      });

    expect(await runCheckpointCli(['remove', '--help'], { log, createManager })).toBe(0);
    expect(await runCheckpointCli(['remove', '--experimental', '--bad'], { log, createManager })).toBe(2);
    expect(await runCheckpointCli(['remove', '--experimental'], { log, createManager })).toBe(1);
    expect(await runCheckpointCli(['remove', '--experimental', '../evil'], { log, createManager })).toBe(1);

    expect(await runCheckpointCli(['remove', '--experimental', '1.0.0', '-s', '/tmp/s'], { log, createManager })).toBe(
      0
    );
    expect(removed).toEqual(['1.0.0']);
    expect(logs.some((l) => l.message.includes('Checkpoint 1.0.0 removed.'))).toBe(true);

    expect(await runCheckpointCli(['remove', '--experimental', 'active-ver'], { log, createManager })).toBe(1);
    expect(logs.some((l) => l.message.includes('Failed to remove checkpoint:') && l.level === 'error')).toBe(true);
  });
});

describe('runCheckpointCli config loading and option precedence', () => {
  let dir: string;
  let originalCwd: string;

  beforeEach(async () => {
    originalCwd = process.cwd();
    dir = realpathSync(await makeTempDir('vec-ckpt-cli-cfg-'));
    process.chdir(dir);
  });

  afterEach(async () => {
    process.chdir(originalCwd);
    await rm(dir, { recursive: true, force: true });
  });

  it('reads checkpoint.* / routesDir / routeExcludePatterns from vector.config.ts and applies CLI > config > default precedence', async () => {
    await writeFile(
      join(dir, 'vector.config.ts'),
      `export default {
        experimental: { checkpoints: true },
        routesDir: './custom-routes',
        routeExcludePatterns: ['**/*.draft.ts'],
        checkpoint: {
          storageDir: './custom-store',
          maxCheckpoints: 3,
          compileMode: 'aot',
        },
      };\n`
    );

    const managerConfigs: Array<CheckpointConfig | undefined> = [];
    const publishCalls: CheckpointPublishOptions[] = [];
    const createManager = (cfg?: CheckpointConfig) => {
      managerConfigs.push(cfg);
      return makeFakeManager({
        publish: async (opts) => {
          publishCalls.push(opts);
          return makeManifest(opts.version, { compileMode: opts.compileMode ?? cfg?.compileMode ?? 'js' });
        },
      });
    };
    const logs: Array<{ message: string; level?: string }> = [];
    const log = (message: string, level?: 'info' | 'error') => logs.push({ message, level });

    // No CLI flags: config values apply across publish, list, activate, rollback, remove.
    expect(await runCheckpointCli(['publish', '-v', '1.0.0'], { log, createManager })).toBe(0);
    expect(managerConfigs[0]).toEqual({ storageDir: './custom-store', maxCheckpoints: 3, compileMode: 'aot' });
    expect(publishCalls[0]).toEqual({
      version: '1.0.0',
      routesDir: './custom-routes',
      force: false,
      compileMode: 'aot',
      embeddedAssetPaths: [],
      sidecarAssetPaths: [],
      routeExcludePatterns: ['**/*.draft.ts'],
    });

    for (const argv of [['list'], ['activate', '1.0.0'], ['rollback', '1.0.0'], ['remove', '1.0.0']]) {
      managerConfigs.length = 0;
      expect(await runCheckpointCli(argv, { log, createManager })).toBe(0);
      expect(managerConfigs).toEqual([{ storageDir: './custom-store', maxCheckpoints: 3, compileMode: 'aot' }]);
    }

    // CLI flags override config while preserving other config checkpoint settings (e.g. maxCheckpoints).
    managerConfigs.length = 0;
    publishCalls.length = 0;
    expect(
      await runCheckpointCli(['publish', '-v=2.0.0', '-s=./override-store', '-r=./routes', '--no-aot'], {
        log,
        createManager,
      })
    ).toBe(0);
    expect(managerConfigs).toEqual([{ storageDir: './override-store', maxCheckpoints: 3, compileMode: 'aot' }]);
    expect(publishCalls[0]).toEqual({
      version: '2.0.0',
      routesDir: './routes',
      force: false,
      compileMode: 'js',
      embeddedAssetPaths: [],
      sidecarAssetPaths: [],
      routeExcludePatterns: ['**/*.draft.ts'],
    });
  });

  it('honours -c / --config in all forms (before or after subcommand) for both opt-in and checkpoint settings', async () => {
    await mkdir(join(dir, 'cfg'), { recursive: true });
    // Default config does NOT opt in and uses a different storageDir.
    await writeFile(
      join(dir, 'vector.config.ts'),
      `export default { checkpoint: { storageDir: './default-store' } };\n`
    );
    await writeFile(
      join(dir, 'cfg', 'alt.config.ts'),
      `export default {
        experimental: { checkpoints: true },
        routesDir: './alt-routes',
        checkpoint: { storageDir: './alt-store', maxCheckpoints: 5 },
      };\n`
    );

    const forms: string[][] = [
      ['list', '-c', 'cfg/alt.config.ts'],
      ['list', '-c=cfg/alt.config.ts'],
      ['list', '--config', './cfg/alt.config.ts'],
      ['list', '--config=cfg/alt.config.ts'],
      ['-c', 'cfg/alt.config.ts', 'list'],
      ['-c=cfg/alt.config.ts', 'list'],
      ['-ccfg/alt.config.ts', 'list'],
      ['--config', './cfg/alt.config.ts', 'list'],
      ['--config=cfg/alt.config.ts', 'list'],
      ['activate', '--config', 'cfg/alt.config.ts', '--', '1.0.0'],
    ];

    for (const argv of forms) {
      const configs: Array<CheckpointConfig | undefined> = [];
      const code = await runCheckpointCli(argv, {
        log: () => {},
        createManager: (cfg) => {
          configs.push(cfg);
          return makeFakeManager();
        },
      });
      expect(code).toBe(0);
      expect(configs).toEqual([{ storageDir: './alt-store', maxCheckpoints: 5 }]);
    }
  });

  it('fails closed on missing explicit --config or broken config (even with --experimental) and exits 2 on missing/empty flag values', async () => {
    const logs: Array<{ message: string; level?: string }> = [];
    const log = (message: string, level?: 'info' | 'error') => logs.push({ message, level });
    const createManager = () => makeFakeManager();

    // Missing or empty --config / --version / --storage / --routes value before or after subcommand -> exit 2
    // and every emitted line goes to stderr (`level: 'error'`), never stdout.
    for (const argv of [
      ['--config'],
      ['-c'],
      ['--config', ''],
      ['--config', '', '--help'],
      ['-c', '--experimental', 'list'],
      ['--config', '--help'],
      ['--config='],
      ['-c='],
      ['list', '--config'],
      ['list', '-c'],
      ['list', '--config='],
      ['list', '-c='],
      ['publish', '--version='],
      ['publish', '-v='],
      ['publish', '--version', ''],
      ['publish', '--storage='],
      ['publish', '--routes='],
    ]) {
      logs.length = 0;
      expect(await runCheckpointCli(argv, { log, createManager })).toBe(2);
      expect(logs.length).toBeGreaterThan(0);
      expect(logs.every((l) => l.level === 'error')).toBe(true);
      expect(logs.some((l) => l.message.includes('Error:'))).toBe(true);
    }

    // Leading --experimental combined with leading -c works in either order.
    await writeFile(join(dir, 'alt.config.ts'), 'export default { checkpoint: { storageDir: "./alt-exp" } };\n');
    for (const argv of [
      ['--experimental', '-c', 'alt.config.ts', 'list'],
      ['-c', 'alt.config.ts', '--experimental', 'list'],
    ]) {
      const received: Array<CheckpointConfig | undefined> = [];
      expect(
        await runCheckpointCli(argv, {
          log,
          createManager: (cfg) => {
            received.push(cfg);
            return makeFakeManager();
          },
        })
      ).toBe(0);
      expect(received).toEqual([{ storageDir: './alt-exp' }]);
    }

    // --help exits 0 without loading a missing config
    expect(await runCheckpointCli(['--config', './missing.config.ts', '--help'], { log, createManager })).toBe(0);
    expect(await runCheckpointCli(['list', '--config', './missing.config.ts', '--help'], { log, createManager })).toBe(
      0
    );

    // Nonexistent explicit --config exits 1 (with and without --experimental)
    for (const extra of [[], ['--experimental']]) {
      logs.length = 0;
      expect(
        await runCheckpointCli(['list', ...extra, '--config', './missing.config.ts'], { log, createManager })
      ).toBe(1);
      expect(logs.some((l) => l.level === 'error' && l.message.includes('Config file not found:'))).toBe(true);
    }

    // Invalid routesDir / routeExcludePatterns in config fail closed on publish without creating a manager.
    for (const badConfig of [
      {
        file: 'bad-routes-dir.config.ts',
        source: 'export default { experimental: { checkpoints: true }, routesDir: 123 };\n',
        expected: 'Invalid routesDir',
      },
      {
        file: 'bad-excludes-str.config.ts',
        source: 'export default { experimental: { checkpoints: true }, routeExcludePatterns: "*.ts" };\n',
        expected: 'Invalid routeExcludePatterns',
      },
      {
        file: 'bad-excludes-elem.config.ts',
        source: 'export default { experimental: { checkpoints: true }, routeExcludePatterns: [123] };\n',
        expected: 'Invalid routeExcludePatterns',
      },
    ]) {
      await writeFile(join(dir, badConfig.file), badConfig.source);
      logs.length = 0;
      let managerCreated = false;
      expect(
        await runCheckpointCli(['publish', '-v', '1.0.0', '-c', badConfig.file], {
          log,
          createManager: () => {
            managerCreated = true;
            return makeFakeManager();
          },
        })
      ).toBe(1);
      expect(managerCreated).toBe(false);
      expect(logs.some((l) => l.level === 'error' && l.message.includes(badConfig.expected))).toBe(true);
    }

    // Broken config fails closed even with --experimental across all subcommands
    await writeFile(join(dir, 'vector.config.ts'), "throw new Error('broken config');\n");
    for (const argv of [
      ['publish', '--experimental', '-v', '1.0.0'],
      ['list', '--experimental'],
      ['activate', '--experimental', '1.0.0'],
      ['rollback', '--experimental', '1.0.0'],
      ['remove', '--experimental', '1.0.0'],
    ]) {
      logs.length = 0;
      expect(await runCheckpointCli(argv, { log, createManager })).toBe(1);
      expect(logs.some((l) => l.level === 'error' && l.message.includes('broken config'))).toBe(true);
    }
  });
});
