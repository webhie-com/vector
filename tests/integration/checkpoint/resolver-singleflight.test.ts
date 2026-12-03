import { describe, expect, it } from 'bun:test';
import { sha256Hex } from '../../../src/checkpoint/artifacts/hasher';
import { CheckpointResolver } from '../../../src/checkpoint/resolver';
import type { CheckpointManifest } from '../../../src/checkpoint/types';

describe('CheckpointResolver single-flight', () => {
  it('deduplicates concurrent cold-start resolve calls for the same version', async () => {
    expect.hasAssertions();
    const version = '1.0.0';
    const socketPath = `/tmp/vector-checkpoint-${version}.sock`;

    let readManifestCalls = 0;
    let spawnCalls = 0;
    let markUsedCalls = 0;

    const manifest: CheckpointManifest = {
      formatVersion: 1,
      version,
      createdAt: new Date().toISOString(),
      entrypoint: 'checkpoint.js',
      routes: [],
      assets: [],
      bundleHash: sha256Hex(new TextEncoder().encode('checkpoint')),
      bundleSize: 1,
    };

    const running = new Map<string, { socketPath: string }>();

    // Deferred gate: fakes block until the test releases them, so all 30
    // concurrent resolve() calls are guaranteed to be in flight before the
    // first manifest read completes — no timing-dependent sleeps.
    let releaseGate: () => void = () => {};
    const gate = new Promise<void>((resolve) => {
      releaseGate = resolve;
    });

    const manager = {
      async readManifest(requestedVersion: string) {
        readManifestCalls += 1;
        await gate;
        if (requestedVersion !== version) {
          throw new Error('unknown');
        }
        return manifest;
      },
      getStorageDir() {
        return '/tmp';
      },
    } as any;

    const processManager = {
      getRunning(requestedVersion: string) {
        return running.get(requestedVersion);
      },
      async spawn(requestedManifest: CheckpointManifest) {
        spawnCalls += 1;
        await gate;
        const spawned = {
          version: requestedManifest.version,
          socketPath,
          process: {} as any,
          pid: 1234,
          secret: 'a'.repeat(64),
        };
        running.set(requestedManifest.version, spawned);
        return spawned;
      },
      markUsed(requestedVersion: string) {
        if (requestedVersion === version) {
          markUsedCalls += 1;
        }
      },
    } as any;

    const resolver = new CheckpointResolver(manager, processManager);

    const request = new Request('http://localhost/test', {
      headers: {
        'x-vector-checkpoint-version': version,
      },
    });

    const concurrent = 30;
    const pending = Array.from({ length: concurrent }, () => resolver.resolve(request));
    await Bun.sleep(5);
    releaseGate();
    const results = await Promise.all(pending);

    expect(results.every((result) => result?.socketPath === socketPath)).toBe(true);
    expect(results.every((result) => result?.secret === 'a'.repeat(64))).toBe(true);
    expect(readManifestCalls).toBe(1);
    expect(spawnCalls).toBe(1);
    expect(markUsedCalls).toBe(concurrent);
  });
});
