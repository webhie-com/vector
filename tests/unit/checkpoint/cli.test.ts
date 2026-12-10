import { describe, expect, it, spyOn } from 'bun:test';
import { type CheckpointCliManager, runCheckpointCli } from '../../../src/checkpoint/cli';
import { CHECKPOINT_FORMAT_VERSION, type CheckpointManifest } from '../../../src/checkpoint/types';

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
