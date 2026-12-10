import { afterEach, describe, expect, it } from 'bun:test';
import { CheckpointCapacityError } from '../../../src/checkpoint/process-manager';
import {
  CheckpointInvalidVersionError,
  CheckpointResolver,
  CheckpointUnknownVersionError,
} from '../../../src/checkpoint/resolver';
import { CHECKPOINT_FORMAT_VERSION, type CheckpointManifest } from '../../../src/checkpoint/types';

function makeManifest(version: string, readyProtocol = 4): CheckpointManifest {
  return {
    formatVersion: CHECKPOINT_FORMAT_VERSION,
    version,
    createdAt: '2026-01-01T00:00:00.000Z',
    entrypoint: 'checkpoint.js',
    routes: [],
    assets: [],
    bundleHash: 'a'.repeat(64),
    bundleSize: 128,
    readyProtocol,
  };
}

function makeDeps(overrides: {
  running?: Record<string, { socketPath: string; secret: string; pid: number; contextProtocol?: number }>;
  readManifest?: (version: string) => Promise<CheckpointManifest>;
  spawn?: (
    manifest: CheckpointManifest,
    storageDir: string
  ) => Promise<{ socketPath: string; secret: string; pid: number; contextProtocol?: number }>;
}) {
  const markedUsed: string[] = [];
  const invalidated: Array<{ version: string; pid: number | undefined }> = [];
  const runningMap = new Map(Object.entries(overrides.running ?? {}));
  const exitListeners: Array<(version: string, code: number | null) => void> = [];

  const manager = {
    getStorageDir: () => '/tmp/ckpt-store',
    readManifest: overrides.readManifest ?? (async (version: string) => makeManifest(version)),
  };

  const processManager = {
    getRunning: (version: string) => runningMap.get(version),
    markUsed: (version: string) => {
      markedUsed.push(version);
    },
    invalidate: (version: string, pid?: number) => {
      invalidated.push({ version, pid });
      const entry = runningMap.get(version);
      if (entry && (pid === undefined || entry.pid === pid)) {
        runningMap.delete(version);
      }
    },
    onUnexpectedExit: (listener: (version: string, code: number | null) => void) => {
      exitListeners.push(listener);
    },
    spawn:
      overrides.spawn ??
      (async (manifest: CheckpointManifest) => {
        const entry = {
          socketPath: `/tmp/ckpt-${manifest.version}.sock`,
          secret: `secret-${manifest.version}`,
          pid: 1234,
          contextProtocol: manifest.readyProtocol,
        };
        runningMap.set(manifest.version, entry);
        return entry;
      }),
  };

  const emitUnexpectedExit = (version: string, code: number | null = 1) => {
    runningMap.delete(version);
    for (const listener of exitListeners) {
      listener(version, code);
    }
  };

  return { manager, processManager, markedUsed, invalidated, runningMap, emitUnexpectedExit };
}

function reqWithVersion(version?: string, header = 'x-vector-checkpoint-version'): Request {
  const headers = new Headers();
  if (version !== undefined) {
    headers.set(header, version);
  }
  return new Request('http://localhost/test', { headers });
}

describe('CheckpointResolver.resolve() and error/backoff lifecycle', () => {
  const realDateNow = Date.now;
  afterEach(() => {
    Date.now = realDateNow;
  });

  it('constructs CheckpointUnknownVersionError and CheckpointInvalidVersionError with name, message, and version', () => {
    const unknown = new CheckpointUnknownVersionError('9.9.9');
    expect(unknown).toBeInstanceOf(Error);
    expect(unknown.name).toBe('CheckpointUnknownVersionError');
    expect(unknown.version).toBe('9.9.9');
    expect(unknown.message).toBe('Unknown checkpoint version "9.9.9"');

    const invalid = new CheckpointInvalidVersionError('../bad');
    expect(invalid).toBeInstanceOf(Error);
    expect(invalid.name).toBe('CheckpointInvalidVersionError');
    expect(invalid.version).toBe('../bad');
    expect(invalid.message).toBe('Invalid checkpoint version "../bad"');
  });

  it('returns null when no version header is present and throws CheckpointInvalidVersionError for invalid versions', async () => {
    const { manager, processManager } = makeDeps({});
    const resolver = new CheckpointResolver(manager as any, processManager as any, { versionHeader: '   ' });

    expect(await resolver.resolve(reqWithVersion())).toBeNull();
    await expect(resolver.resolve(reqWithVersion('../escape'))).rejects.toThrow(CheckpointInvalidVersionError);
    // Blank versionHeader falls back to default header name.
    expect(resolver.getRequestedVersion(reqWithVersion('1.0.0'))).toBe('1.0.0');
  });

  it('returns an already-running process, marks it used, and defaults missing contextProtocol to 1', async () => {
    const { manager, processManager, markedUsed } = makeDeps({
      running: {
        '1.0.0': { socketPath: '/tmp/v1.sock', secret: 's1', pid: 42 },
        '2.0.0': { socketPath: '/tmp/v2.sock', secret: 's2', pid: 43, contextProtocol: 4 },
      },
    });
    const resolver = new CheckpointResolver(manager as any, processManager as any);

    const target1 = await resolver.resolve(reqWithVersion('1.0.0'));
    expect(target1).toEqual({
      version: '1.0.0',
      socketPath: '/tmp/v1.sock',
      secret: 's1',
      pid: 42,
      contextProtocol: 1,
    });
    expect(resolver.getContextProtocol('1.0.0')).toBe(1);
    expect(resolver.getContextProtocol('2.0.0')).toBe(4);
    expect(resolver.getContextProtocol('3.0.0')).toBe(1);
    expect(markedUsed).toEqual(['1.0.0']);
  });

  it('spawns a cold version on demand and coalesces concurrent requests onto a single spawn', async () => {
    let releaseSpawn!: () => void;
    const spawnGate = new Promise<void>((resolve) => {
      releaseSpawn = resolve;
    });
    let spawnCalls = 0;

    const { manager, processManager, markedUsed } = makeDeps({
      spawn: async (manifest) => {
        spawnCalls += 1;
        await spawnGate;
        return {
          socketPath: `/tmp/${manifest.version}.sock`,
          secret: 'fresh-secret',
          pid: 555,
          contextProtocol: undefined,
        };
      },
    });
    const resolver = new CheckpointResolver(manager as any, processManager as any);

    const p1 = resolver.resolve(reqWithVersion('1.2.3'));
    const p2 = resolver.resolve(reqWithVersion('1.2.3'));
    releaseSpawn();

    const [t1, t2] = await Promise.all([p1, p2]);
    expect(spawnCalls).toBe(1);
    expect(t1).toEqual({
      version: '1.2.3',
      socketPath: '/tmp/1.2.3.sock',
      secret: 'fresh-secret',
      pid: 555,
      contextProtocol: 1,
    });
    expect(t2).toEqual(t1);
    expect(markedUsed).toEqual(['1.2.3', '1.2.3']);
  });

  it('coalesced concurrent requests both receive null when the shared cold spawn fails', async () => {
    let releaseFail!: () => void;
    const failGate = new Promise<void>((resolve) => {
      releaseFail = resolve;
    });
    const { manager, processManager, markedUsed } = makeDeps({
      spawn: async () => {
        await failGate;
        return Promise.reject('non-error-spawn-failure');
      },
    });
    const resolver = new CheckpointResolver(manager as any, processManager as any);

    const p1 = resolver.resolve(reqWithVersion('1.0.0'));
    const p2 = resolver.resolve(reqWithVersion('1.0.0'));
    releaseFail();

    expect(await Promise.all([p1, p2])).toEqual([null, null]);
    expect(markedUsed).toEqual([]);
  });

  it('throws CheckpointUnknownVersionError for ENOENT, explicit unknown error, or mismatched manifest.version', async () => {
    const enoentDeps = makeDeps({
      readManifest: async () => {
        throw Object.assign(new Error('missing'), { code: 'ENOENT' });
      },
    });
    await expect(
      new CheckpointResolver(enoentDeps.manager as any, enoentDeps.processManager as any).resolve(
        reqWithVersion('4.0.0')
      )
    ).rejects.toThrow(CheckpointUnknownVersionError);

    const rethrowDeps = makeDeps({
      readManifest: async (v) => {
        throw new CheckpointUnknownVersionError(v);
      },
    });
    await expect(
      new CheckpointResolver(rethrowDeps.manager as any, rethrowDeps.processManager as any).resolve(
        reqWithVersion('4.0.1')
      )
    ).rejects.toThrow(CheckpointUnknownVersionError);

    const mismatchDeps = makeDeps({
      readManifest: async () => makeManifest('different-version'),
    });
    await expect(
      new CheckpointResolver(mismatchDeps.manager as any, mismatchDeps.processManager as any).resolve(
        reqWithVersion('4.0.2')
      )
    ).rejects.toThrow(CheckpointUnknownVersionError);
  });

  it('applies exponential backoff after readManifest or spawn failures and clears backoff on recovery', async () => {
    let now = 10_000;
    Date.now = () => now;

    let readCalls = 0;
    let shouldFail = true;
    const { manager, processManager } = makeDeps({
      readManifest: async (version) => {
        readCalls += 1;
        if (shouldFail) {
          throw new Error('disk busy');
        }
        return makeManifest(version, 4);
      },
    });
    const resolver = new CheckpointResolver(manager as any, processManager as any);

    // Attempt 1 fails -> 1000ms backoff (until 11000)
    expect(await resolver.resolve(reqWithVersion('2.0.0'))).toBeNull();
    expect(readCalls).toBe(1);

    // Within backoff window -> returns null without reading manifest
    now = 10_500;
    expect(await resolver.resolve(reqWithVersion('2.0.0'))).toBeNull();
    expect(readCalls).toBe(1);

    // After backoff expires -> attempt 2 fails -> 2000ms backoff (until 13000)
    now = 11_000;
    expect(await resolver.resolve(reqWithVersion('2.0.0'))).toBeNull();
    expect(readCalls).toBe(2);

    now = 12_999;
    expect(await resolver.resolve(reqWithVersion('2.0.0'))).toBeNull();
    expect(readCalls).toBe(2);

    // After 2nd backoff expires -> recovery succeeds and clears backoff
    now = 13_000;
    shouldFail = false;
    const target = await resolver.resolve(reqWithVersion('2.0.0'));
    expect(target?.version).toBe('2.0.0');
    expect(target?.contextProtocol).toBe(4);
    expect(readCalls).toBe(3);
  });

  it('invalidate delegates to processManager.invalidate with version and optional pid', () => {
    const { manager, processManager, invalidated } = makeDeps({});
    const resolver = new CheckpointResolver(manager as any, processManager as any);
    resolver.invalidate('1.0.0', 777);
    resolver.invalidate('2.0.0');
    expect(invalidated).toEqual([
      { version: '1.0.0', pid: 777 },
      { version: '2.0.0', pid: undefined },
    ]);
  });

  it('applies exponential post-READY crash backoff, exposes Retry-After seconds, and resets after stability or fresh spawn recovery (CKPT-4)', async () => {
    let now = 10_000;
    Date.now = () => now;

    let spawnCalls = 0;
    let shouldFailSpawn = false;
    const { manager, processManager, emitUnexpectedExit } = makeDeps({
      spawn: async (manifest) => {
        spawnCalls += 1;
        if (shouldFailSpawn) {
          throw new Error('spawn failed');
        }
        return {
          socketPath: `/tmp/${manifest.version}-${spawnCalls}.sock`,
          secret: 'sec',
          pid: 100 + spawnCalls,
          contextProtocol: 4,
        };
      },
    });
    const resolver = new CheckpointResolver(manager as any, processManager as any);

    // Default retry-after when no failure is recorded is 1
    expect(resolver.getRetryAfterSeconds('1.0.0')).toBe(1);

    // Initial spawn succeeds
    const t1 = await resolver.resolve(reqWithVersion('1.0.0'));
    expect(t1?.pid).toBe(101);
    expect(spawnCalls).toBe(1);

    // Crash 1 after READY -> 1s backoff (until 11_000)
    emitUnexpectedExit('1.0.0', 137);
    now = 10_200;
    expect(await resolver.resolve(reqWithVersion('1.0.0'))).toBeNull();
    expect(spawnCalls).toBe(1);
    expect(resolver.getRetryAfterSeconds('1.0.0')).toBe(1);

    // After 1s backoff expires -> respawns successfully
    now = 11_000;
    expect(resolver.getRetryAfterSeconds('1.0.0')).toBe(1);
    const t2 = await resolver.resolve(reqWithVersion('1.0.0'));
    expect(t2?.pid).toBe(102);
    expect(spawnCalls).toBe(2);

    // Crash 2 shortly after READY (50ms < 60s stability window) -> escalates to 2s backoff (until 13_050)
    now = 11_050;
    emitUnexpectedExit('1.0.0', 1);
    expect(await resolver.resolve(reqWithVersion('1.0.0'))).toBeNull();
    expect(spawnCalls).toBe(2);
    expect(resolver.getRetryAfterSeconds('1.0.0')).toBe(2);

    // Still backing off at 13_049 -> no respawn
    now = 13_049;
    expect(await resolver.resolve(reqWithVersion('1.0.0'))).toBeNull();
    expect(spawnCalls).toBe(2);
    expect(resolver.getRetryAfterSeconds('1.0.0')).toBe(1);

    // After 2s backoff expires -> respawns successfully
    now = 13_050;
    const t3 = await resolver.resolve(reqWithVersion('1.0.0'));
    expect(t3?.pid).toBe(103);
    expect(spawnCalls).toBe(3);

    // Runs stably for >= 60s, then crashes -> backoff resets to 1s (attempt 1)
    now = 13_050 + 60_000;
    emitUnexpectedExit('1.0.0', 1);
    expect(resolver.getRetryAfterSeconds('1.0.0')).toBe(1);
    now += 1_000;
    const t4 = await resolver.resolve(reqWithVersion('1.0.0'));
    expect(t4?.pid).toBe(104);

    // If a subsequent spawn fails after a previous READY success, spawn-failure backoff starts fresh at 1s
    processManager.invalidate('1.0.0', 104);
    shouldFailSpawn = true;
    now += 100;
    expect(await resolver.resolve(reqWithVersion('1.0.0'))).toBeNull();
    expect(resolver.getRetryAfterSeconds('1.0.0')).toBe(1);

    // Crash 3x -> recover and run stably >= 60s -> intentional stop (idle/LRU) -> respawn -> crash 5s later resets to 1s (not 8s)
    shouldFailSpawn = false;
    now += 1_000;
    expect((await resolver.resolve(reqWithVersion('2.0.0')))?.version).toBe('2.0.0');
    emitUnexpectedExit('2.0.0', 1); // attempt 1 -> 1s
    now += 1_000;
    expect((await resolver.resolve(reqWithVersion('2.0.0')))?.version).toBe('2.0.0');
    now += 100;
    emitUnexpectedExit('2.0.0', 1); // attempt 2 -> 2s
    now += 2_000;
    expect((await resolver.resolve(reqWithVersion('2.0.0')))?.version).toBe('2.0.0');
    now += 100;
    emitUnexpectedExit('2.0.0', 1); // attempt 3 -> 4s
    expect(resolver.getRetryAfterSeconds('2.0.0')).toBe(4);
    now += 4_000;
    const stableTarget = await resolver.resolve(reqWithVersion('2.0.0'));
    expect(stableTarget?.version).toBe('2.0.0');

    // Runs stably >= 60s, then intentionally stopped (e.g. idle timeout or LRU eviction)
    now += 60_000;
    processManager.invalidate('2.0.0', stableTarget!.pid);
    // Respawns cleanly (clears stale attempts), then crashes 5s later -> resets to 1s (not 8s)
    const afterIdleTarget = await resolver.resolve(reqWithVersion('2.0.0'));
    expect(afterIdleTarget?.version).toBe('2.0.0');
    now += 5_000;
    emitUnexpectedExit('2.0.0', 1);
    expect(resolver.getRetryAfterSeconds('2.0.0')).toBe(1);
  });

  it('does not record failure backoff on CheckpointCapacityError (CKPT-3)', async () => {
    let atCapacity = true;
    let spawnCalls = 0;
    const { manager, processManager } = makeDeps({
      spawn: async (manifest) => {
        spawnCalls += 1;
        if (atCapacity) {
          throw new CheckpointCapacityError(manifest.version, 2);
        }
        return {
          socketPath: `/tmp/${manifest.version}.sock`,
          secret: 'sec',
          pid: 500,
          contextProtocol: 4,
        };
      },
    });
    const resolver = new CheckpointResolver(manager as any, processManager as any);

    // Capacity rejection returns null without entering backoff
    expect(await resolver.resolve(reqWithVersion('3.0.0'))).toBeNull();
    expect(spawnCalls).toBe(1);

    // As soon as capacity opens, next request spawns immediately (no 1s backoff wait)
    atCapacity = false;
    const target = await resolver.resolve(reqWithVersion('3.0.0'));
    expect(target?.pid).toBe(500);
    expect(spawnCalls).toBe(2);
  });
});
