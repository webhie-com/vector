import { afterEach, describe, expect, it } from 'bun:test';
import { existsSync, promises as fs } from 'node:fs';
import { join } from 'node:path';
import { CheckpointManager, parseManifest } from '../../../src/checkpoint/manager';
import { CHECKPOINT_FORMAT_VERSION } from '../../../src/checkpoint/types';
import { makeTempDir } from '../../helpers/tmp';

const tempDirs: string[] = [];

async function createTmp(prefix: string): Promise<string> {
  const dir = await makeTempDir(prefix);
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await fs.rm(dir, { recursive: true, force: true });
  }
});

const VALID_SHA = 'a'.repeat(64);
const VALID_SHA_2 = 'b'.repeat(64);

describe('parseManifest', () => {
  it('validates manifest shape, version, entrypoint, bundleHash, compileMode, platform/arch, and assets', () => {
    expect(() => parseManifest(null)).toThrow(/expected a JSON object/);
    expect(() => parseManifest([])).toThrow(/expected a JSON object/);
    expect(() => parseManifest({})).toThrow(/missing version/);
    expect(() => parseManifest({ version: '../bad', bundleHash: VALID_SHA })).toThrow(/Invalid checkpoint version/);
    expect(() => parseManifest({ version: '1.0.0', entrypoint: '../evil.js', bundleHash: VALID_SHA })).toThrow(
      /unsafe entrypoint/
    );
    expect(() => parseManifest({ version: '1.0.0', bundleHash: 'not-a-sha' })).toThrow(/bundleHash/);
    expect(() => parseManifest({ version: '1.0.0', bundleHash: VALID_SHA, assets: 'nope' })).toThrow(
      /assets must be an array/
    );
    expect(() => parseManifest({ version: '1.0.0', bundleHash: VALID_SHA, compileMode: 'wasm' })).toThrow(
      /compileMode/
    );
    expect(() => parseManifest({ version: '1.0.0', bundleHash: VALID_SHA, platform: '   ' })).toThrow(/platform/);
    expect(() => parseManifest({ version: '1.0.0', bundleHash: VALID_SHA, arch: '' })).toThrow(/arch/);

    // Invalid asset entries
    expect(() => parseManifest({ version: '1.0.0', bundleHash: VALID_SHA, assets: [null] })).toThrow(
      /asset entry must be an object/
    );
    expect(() => parseManifest({ version: '1.0.0', bundleHash: VALID_SHA, assets: [{ logicalPath: '' }] })).toThrow(
      /logicalPath/
    );
    expect(() =>
      parseManifest({ version: '1.0.0', bundleHash: VALID_SHA, assets: [{ logicalPath: 'a.txt', hash: 'bad' }] })
    ).toThrow(/asset hash/);
    expect(() =>
      parseManifest({
        version: '1.0.0',
        bundleHash: VALID_SHA,
        assets: [{ logicalPath: 'a.txt', contentHash: 'bad' }],
      })
    ).toThrow(/asset contentHash/);
    expect(() =>
      parseManifest({
        version: '1.0.0',
        bundleHash: VALID_SHA,
        assets: [{ logicalPath: 'a.txt', hash: VALID_SHA, blobHash: 'bad' }],
      })
    ).toThrow(/asset blobHash/);
    expect(() =>
      parseManifest({ version: '1.0.0', bundleHash: VALID_SHA, assets: [{ logicalPath: 'a.txt' }] })
    ).toThrow(/missing a valid 64-character/);
  });

  it('normalizes legacy manifests and infers gzip vs none asset codecs', () => {
    const parsed = parseManifest({
      version: '1.0.0',
      bundleHash: VALID_SHA,
      assets: [
        { type: 'embedded', logicalPath: 'a.txt', storedPath: '_assets/blobs/foo.gz', hash: VALID_SHA, size: 10 },
        {
          type: 'sidecar',
          logicalPath: 'b.txt',
          storedPath: '_assets/blobs/bar.bin',
          contentHash: VALID_SHA_2,
          size: 20,
        },
        {
          type: 'embedded',
          logicalPath: 'c.txt',
          blobPath: '_assets/blobs/explicit',
          contentHash: VALID_SHA,
          codec: 'gzip',
        },
      ],
    });

    expect(parsed.formatVersion).toBe(CHECKPOINT_FORMAT_VERSION);
    expect(parsed.entrypoint).toBe('checkpoint.js');
    expect(parsed.routes).toEqual([]);
    expect(parsed.bundleSize).toBe(0);
    expect(parsed.assets.map((a) => a.codec)).toEqual(['gzip', 'none', 'gzip']);
    expect(parsed.assets[0]!.contentHash).toBe(VALID_SHA);
    expect(parsed.assets[0]!.blobPath).toBe('_assets/blobs/foo.gz');
  });
});

describe('CheckpointManager lifecycle (publish, list, active, remove, prune, gc)', () => {
  async function writeSampleRoute(routesDir: string, path: string, responseText: string): Promise<void> {
    const vectorImport = join(process.cwd(), 'src/index.ts');
    await fs.mkdir(routesDir, { recursive: true });
    await fs.writeFile(
      join(routesDir, 'ping.ts'),
      `import { route } from ${JSON.stringify(vectorImport)};
export const ping = route({ method: 'GET', path: ${JSON.stringify(path)} }, () => ({ msg: ${JSON.stringify(responseText)} }));
`
    );
  }

  it('publishes, reads, lists, activates, force-replaces, and removes checkpoints cleanly', async () => {
    const root = await createTmp('vec-mgr-life-');
    const storageDir = join(root, 'checkpoints');
    const routesDir = join(root, 'routes');
    const assetFile = join(root, 'hello.txt');
    await writeSampleRoute(routesDir, '/ping', 'v1');
    await fs.writeFile(assetFile, 'hello-asset-body');

    const manager = new CheckpointManager({ storageDir, maxCheckpoints: 10 });
    expect(manager.getStorageDir()).toBe(storageDir);
    expect(await manager.listVersions()).toEqual([]);
    expect(await manager.getActive()).toBeNull();

    // Publish v1.0.0 with an embedded asset
    const m1 = await manager.publish({
      version: '1.0.0',
      routesDir,
      embeddedAssetPaths: [assetFile],
    });
    expect(m1.version).toBe('1.0.0');
    expect(m1.readyProtocol).toBe(4);
    expect(m1.routes).toEqual([{ method: 'GET', path: '/ping' }]);
    expect(m1.assets).toHaveLength(1);
    expect(existsSync(join(storageDir, '_archives', '1.0.0.tar.gz'))).toBe(true);
    expect(existsSync(join(storageDir, '1.0.0', 'entrypoint.ts'))).toBe(false);

    // Duplicate publish without force fails
    await expect(manager.publish({ version: '1.0.0', routesDir })).rejects.toThrow(/already exists/);

    // Invalid compileMode fails
    await expect(manager.publish({ version: '1.0.1', routesDir, compileMode: 'invalid' as any })).rejects.toThrow(
      /Invalid checkpoint compileMode/
    );

    // readManifest & writeManifest round-trip
    const read1 = await manager.readManifest('1.0.0');
    expect(read1.bundleHash).toBe(m1.bundleHash);
    const updated1 = { ...read1, createdAt: '2026-01-01T00:00:00.000Z' };
    await manager.writeManifest('1.0.0', updated1);

    // Force-replace with a live spawn socket fails
    const liveSock = join(storageDir, '1.0.0', `run-${process.pid}-deadbeef.sock`);
    await fs.writeFile(liveSock, '');
    await expect(manager.publish({ version: '1.0.0', routesDir, force: true })).rejects.toThrow(
      /Cannot overwrite running checkpoint version 1.0.0/
    );
    await expect(manager.remove('1.0.0')).rejects.toThrow(/Cannot remove running checkpoint version 1.0.0/);
    await fs.unlink(liveSock);

    // Force-replace succeeds when no live spawn exists
    await writeSampleRoute(routesDir, '/ping', 'v1-rebuilt');
    const m1Rebuilt = await manager.publish({ version: '1.0.0', routesDir, force: true });
    expect(m1Rebuilt.bundleHash).not.toBe(m1.bundleHash);

    // Failed force-replace rolls back cleanly and preserves the existing version
    await fs.writeFile(
      join(routesDir, 'broken.ts'),
      `import { nope } from './missing-module-xyz';\nconsole.log(nope);\n`
    );
    await expect(manager.publish({ version: '1.0.0', routesDir, force: true })).rejects.toThrow(
      /Checkpoint bundle failed/
    );
    expect((await manager.readManifest('1.0.0')).bundleHash).toBe(m1Rebuilt.bundleHash);
    await fs.unlink(join(routesDir, 'broken.ts'));

    // Activate validation & pointer persistence
    await expect(manager.setActive('9.9.9')).rejects.toThrow(/does not exist/);
    await fs.mkdir(join(storageDir, '2.0.0-empty'), { recursive: true });
    await expect(manager.setActive('2.0.0-empty')).rejects.toThrow(/has no manifest/);
    await fs.rm(join(storageDir, '2.0.0-empty'), { recursive: true, force: true });

    await manager.setActive('1.0.0');
    const active = await manager.getActive();
    expect(active?.version).toBe('1.0.0');

    // Cannot remove active version or missing version
    await expect(manager.remove('1.0.0')).rejects.toThrow(/Cannot remove active checkpoint version/);
    await expect(manager.remove('9.9.9')).rejects.toThrow(/does not exist/);

    // Publish v2.0.0, activate it, then remove v1.0.0
    const m2 = await manager.publish({ version: '2.0.0', routesDir });
    await manager.writeManifest('1.0.0', { ...m1Rebuilt, createdAt: '2026-01-01T00:00:00.000Z' });
    await manager.writeManifest('2.0.0', { ...m2, createdAt: '2026-06-01T00:00:00.000Z' });

    // Invalid manifest dir is skipped by listVersions
    await fs.mkdir(join(storageDir, '3.0.0-corrupt'), { recursive: true });
    await fs.writeFile(join(storageDir, '3.0.0-corrupt', 'manifest.json'), '{bad-json');

    const listed = await manager.listVersions();
    expect(listed.map((m) => m.version)).toEqual(['2.0.0', '1.0.0']);

    await manager.setActive('2.0.0');
    await manager.remove('1.0.0');
    expect(existsSync(join(storageDir, '1.0.0'))).toBe(false);
    expect(existsSync(join(storageDir, '_archives', '1.0.0.tar.gz'))).toBe(false);

    // Corrupt active.json returns null from getActive()
    await fs.writeFile(join(storageDir, 'active.json'), '{bad');
    expect(await manager.getActive()).toBeNull();
  });

  it('pruneOld respects maxCheckpoints, protects active and live versions, and gcAssets sweeps only aged unreferenced files', async () => {
    const root = await createTmp('vec-mgr-prune-');
    const storageDir = join(root, 'checkpoints');
    await fs.mkdir(storageDir, { recursive: true });

    const manager = new CheckpointManager({ storageDir, maxCheckpoints: 1 });
    const blobsDir = join(storageDir, '_assets/blobs');
    const cacheDir = join(storageDir, '_assets/cache');
    await fs.mkdir(blobsDir, { recursive: true });
    await fs.mkdir(cacheDir, { recursive: true });

    // Create 3 synthetic versions: v3 (newest), v2 (active), v1 (oldest, prunable)
    const makeVersion = async (ver: string, createdAt: string, blobName?: string, contentHash?: string) => {
      const dir = join(storageDir, ver);
      await fs.mkdir(dir, { recursive: true });
      await fs.writeFile(join(dir, 'checkpoint.js'), '// stub');
      const assets =
        blobName && contentHash
          ? [
              {
                type: 'embedded' as const,
                logicalPath: 'keep.txt',
                storedPath: join(storageDir, '_assets/blobs', blobName),
                blobPath: `_assets/blobs/${blobName}`,
                hash: contentHash,
                contentHash,
                size: 4,
                contentSize: 4,
                codec: 'none' as const,
              },
            ]
          : [];
      await manager.writeManifest(ver, {
        formatVersion: CHECKPOINT_FORMAT_VERSION,
        version: ver,
        createdAt,
        entrypoint: 'checkpoint.js',
        routes: [],
        assets,
        bundleHash: VALID_SHA,
        bundleSize: 7,
        readyProtocol: 4,
      });
    };

    const keptBlob = join(blobsDir, 'kept.bin');
    const stagingBlob = join(blobsDir, 'staging.bin');
    const freshOrphan = join(blobsDir, 'fresh-orphan.bin');
    const agedOrphan = join(blobsDir, 'aged-orphan.bin');
    const keptCache = join(cacheDir, `${VALID_SHA}.txt`);
    const agedCacheOrphan = join(cacheDir, `${VALID_SHA_2}.txt`);

    await fs.writeFile(keptBlob, 'keep');
    await fs.writeFile(stagingBlob, 'stag');
    await fs.writeFile(freshOrphan, 'fres');
    await fs.writeFile(agedOrphan, 'aged');
    await fs.writeFile(keptCache, 'keep');
    await fs.writeFile(agedCacheOrphan, 'aged');

    // Age orphan files by 2 hours (> 1h GC retention window)
    const twoHoursAgo = new Date(Date.now() - 2 * 60 * 60 * 1000);
    await fs.utimes(agedOrphan, twoHoursAgo, twoHoursAgo);
    await fs.utimes(agedCacheOrphan, twoHoursAgo, twoHoursAgo);
    await fs.utimes(keptBlob, twoHoursAgo, twoHoursAgo);
    await fs.utimes(stagingBlob, twoHoursAgo, twoHoursAgo);
    await fs.utimes(keptCache, twoHoursAgo, twoHoursAgo);

    await makeVersion('3.0.0', '2026-03-01T00:00:00.000Z', 'kept.bin', VALID_SHA);
    await makeVersion('2.0.0', '2026-02-01T00:00:00.000Z');
    await makeVersion('1.0.0', '2026-01-01T00:00:00.000Z');
    await makeVersion('1.5.0', '2026-01-15T00:00:00.000Z');

    // Pin 2.0.0 as active and 1.5.0 as having a live spawn socket
    await manager.setActive('2.0.0');
    await fs.writeFile(join(storageDir, '1.5.0', `run-${process.pid}-12345678.sock`), '');

    // Create a `.staging-*` manifest referencing staging.bin so gcAssets preserves it
    const stagingDir = join(storageDir, '.staging-abc123');
    await fs.mkdir(stagingDir, { recursive: true });
    await fs.writeFile(
      join(stagingDir, 'manifest.json'),
      JSON.stringify({
        formatVersion: CHECKPOINT_FORMAT_VERSION,
        version: '4.0.0',
        createdAt: '2026-04-01T00:00:00.000Z',
        entrypoint: 'checkpoint.js',
        routes: [],
        assets: [
          {
            type: 'embedded',
            logicalPath: 's.txt',
            blobPath: '_assets/blobs/staging.bin',
            contentHash: VALID_SHA,
            codec: 'none',
          },
        ],
        bundleHash: VALID_SHA,
        bundleSize: 7,
      })
    );

    await manager.pruneOld();

    // 3.0.0 kept (newest), 2.0.0 kept (active), 1.5.0 kept (live PID), 1.0.0 pruned
    expect(existsSync(join(storageDir, '3.0.0'))).toBe(true);
    expect(existsSync(join(storageDir, '2.0.0'))).toBe(true);
    expect(existsSync(join(storageDir, '1.5.0'))).toBe(true);
    expect(existsSync(join(storageDir, '1.0.0'))).toBe(false);

    // GC kept reachable & fresh files, deleted aged orphans
    expect(existsSync(keptBlob)).toBe(true);
    expect(existsSync(stagingBlob)).toBe(true);
    expect(existsSync(freshOrphan)).toBe(true);
    expect(existsSync(keptCache)).toBe(true);
    expect(existsSync(agedOrphan)).toBe(false);
    expect(existsSync(agedCacheOrphan)).toBe(false);

    // Zero maxCheckpoints is a no-op
    const unlimited = new CheckpointManager({ storageDir, maxCheckpoints: 0 });
    await unlimited.pruneOld();
    expect(existsSync(join(storageDir, '3.0.0'))).toBe(true);
  });

  it('rejects publish when two asset inputs collide after logical path normalization and names both inputs (CKPT-10)', async () => {
    const root = await createTmp('vec-mgr-asset-collision-');
    const storageDir = join(root, 'checkpoints');
    const routesDir = join(root, 'routes');
    await writeSampleRoute(routesDir, '/ping', 'v1');

    const manager = new CheckpointManager({ storageDir });
    await expect(
      manager.publish({
        version: '1.0.0',
        routesDir,
        embeddedAssetPaths: ['../shared/a.json'],
        sidecarAssetPaths: ['shared/a.json'],
      })
    ).rejects.toThrow(
      /Checkpoint asset logical path collision: "\.\.\/shared\/a\.json" and "shared\/a\.json" both normalize to "shared\/a\.json"/
    );
    expect(existsSync(join(storageDir, '1.0.0'))).toBe(false);
  });
});
