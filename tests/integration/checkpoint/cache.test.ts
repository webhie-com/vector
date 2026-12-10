// Checkpoint interaction with route caching and version headers in both js and aot modes.
import { beforeAll, describe, expect, test } from 'bun:test';
import { cp, mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { createCheckpointGateway } from '../../../src/checkpoint/index';
import { route } from '../../../src/index';
import { startApp } from '../../harness';
import {
  CHECKPOINT_MODES,
  type CheckpointMode,
  publishModePair,
  VECTOR_IMPORT,
} from '../../helpers/checkpoint-integration';
import { tempDir, withTempDir } from '../../helpers/tmp';

const workDir = await withTempDir('vec-ckpt-cache-');
const storageDir = join(workDir, 'storage');
let v1: Record<CheckpointMode, string>;
let v2: Record<CheckpointMode, string>;

beforeAll(async () => {
  const routesV1 = join(workDir, 'routes-v1');
  const routesV2 = join(workDir, 'routes-v2');
  await mkdir(routesV1, { recursive: true });
  await mkdir(routesV2, { recursive: true });

  const makeRoutes = (label: string) => `import { route } from ${VECTOR_IMPORT};
let defaultHits = 0;
let fnHits = 0;
let stringHits = 0;
let sharedA = 0;
let sharedB = 0;

export const defaultKey = route({ method: 'GET', path: '/cache/default' }, () => {
  defaultHits += 1;
  return { source: '${label}', hits: defaultHits };
});

export const fnKey = route({ method: 'GET', path: '/cache/fn' }, () => {
  fnHits += 1;
  return { source: '${label}', hits: fnHits };
});

export const strKey = route({ method: 'GET', path: '/cache/string' }, () => {
  stringHits += 1;
  return { source: '${label}', hits: stringHits };
});

export const collideA = route({ method: 'GET', path: '/cache/collide-a' }, () => {
  sharedA += 1;
  return { source: '${label}', route: 'a', hits: sharedA };
});

export const collideB = route({ method: 'GET', path: '/cache/collide-b' }, () => {
  sharedB += 1;
  return { source: '${label}', route: 'b', hits: sharedB };
});
`;

  await writeFile(join(routesV1, 'cache.ts'), makeRoutes('v1'));
  await writeFile(join(routesV2, 'cache.ts'), makeRoutes('v2'));

  [v1, v2] = await Promise.all([
    publishModePair({ routesDir: routesV1, storageDir, baseVersion: '1.0.0', cwd: workDir }),
    publishModePair({ routesDir: routesV2, storageDir, baseVersion: '2.0.0', cwd: workDir }),
  ]);
}, 120_000);

describe.each(CHECKPOINT_MODES)('checkpoint cache interaction (%s)', (mode) => {
  // @behaviour CKPT-ROUTE-016 CKPT-CACHE-001 CKPT-CACHE-003
  test('default cacheKeyOverride isolates default, function, and explicit string keys by version without replacing the key or contacting child on hit', async () => {
    const seenKeys: string[] = [];
    const store = new Map<string, unknown>();
    let liveHits = 0;

    await using app = await startApp({
      routes: [
        route({ method: 'GET', path: '/cache/default', cache: 60 }, () => ({ source: 'live', hits: ++liveHits })),
        route({ method: 'GET', path: '/cache/fn', cache: { ttl: 60, key: () => 'custom-fn-key' } }, () => ({
          source: 'live',
          hits: ++liveHits,
        })),
        route({ method: 'GET', path: '/cache/string', cache: { ttl: 60, key: 'shared-str-key' } }, () => ({
          source: 'live',
          hits: ++liveHits,
        })),
        route({ method: 'GET', path: '/cache/collide-a', cache: { ttl: 60, key: 'key-a' } }, () => ({
          source: 'live',
          route: 'a',
        })),
        route({ method: 'GET', path: '/cache/collide-b', cache: { ttl: 60, key: 'key-b' } }, () => ({
          source: 'live',
          route: 'b',
        })),
      ],
      config: {
        experimental: { checkpoints: true },
        cache: async (key, factory) => {
          seenKeys.push(key);
          if (store.has(key)) {
            return store.get(key);
          }
          const value = await factory();
          store.set(key, value);
          return value;
        },
      },
      checkpointGateway: createCheckpointGateway({ storageDir }),
    });

    const h1 = { 'x-vector-checkpoint-version': v1[mode] };
    const h2 = { 'x-vector-checkpoint-version': v2[mode] };

    // 1. Default key: v1, v2, and live each get distinct entries; second hit never contacts child (hits stays 1).
    expect(await (await app.fetch('/cache/default', { headers: h1 })).json()).toEqual({ source: 'v1', hits: 1 });
    expect(await (await app.fetch('/cache/default', { headers: h1 })).json()).toEqual({ source: 'v1', hits: 1 });
    expect(await (await app.fetch('/cache/default', { headers: h2 })).json()).toEqual({ source: 'v2', hits: 1 });
    expect(await (await app.fetch('/cache/default')).json()).toMatchObject({ source: 'live' });
    expect(seenKeys.some((k) => k.includes(`:checkpoint=${v1[mode]}`))).toBe(true);
    expect(seenKeys.some((k) => k.includes(`:checkpoint=${v2[mode]}`))).toBe(true);

    // 2. Function key: `:checkpoint=<version>` always appended.
    expect(await (await app.fetch('/cache/fn', { headers: h1 })).json()).toEqual({ source: 'v1', hits: 1 });
    expect(await (await app.fetch('/cache/fn', { headers: h1 })).json()).toEqual({ source: 'v1', hits: 1 });
    expect(await (await app.fetch('/cache/fn', { headers: h2 })).json()).toEqual({ source: 'v2', hits: 1 });
    expect(await (await app.fetch('/cache/fn')).json()).toMatchObject({ source: 'live' });
    expect(seenKeys.some((k) => k.includes('custom-fn-key') && k.endsWith(`:checkpoint=${v1[mode]}`))).toBe(true);

    // 3. Explicit string key with default cacheKeyOverride (true): version appended to parts (never replaces key),
    // so v1/v2/live and two routes with distinct string keys never collide.
    expect(await (await app.fetch('/cache/string', { headers: h1 })).json()).toEqual({ source: 'v1', hits: 1 });
    expect(await (await app.fetch('/cache/string', { headers: h1 })).json()).toEqual({ source: 'v1', hits: 1 });
    expect(await (await app.fetch('/cache/string', { headers: h2 })).json()).toEqual({ source: 'v2', hits: 1 });
    expect(await (await app.fetch('/cache/string')).json()).toMatchObject({ source: 'live' });

    // Distinct explicit string keys on two routes for the same checkpoint version never collide.
    expect(await (await app.fetch('/cache/collide-a', { headers: h1 })).json()).toEqual({
      source: 'v1',
      route: 'a',
      hits: 1,
    });
    expect(await (await app.fetch('/cache/collide-b', { headers: h1 })).json()).toEqual({
      source: 'v1',
      route: 'b',
      hits: 1,
    });
  }, 30_000);

  // @behaviour CKPT-CACHE-001 CKPT-CACHE-002
  test('cacheKeyOverride: false shares explicit string keys across versions and untagged requests, while default & function keys stay version-isolated', async () => {
    let liveDefaultHits = 0;
    let liveFnHits = 0;
    let liveStrHits = 0;

    await using app = await startApp({
      routes: [
        route({ method: 'GET', path: '/cache/default', cache: 60 }, () => ({
          source: 'live',
          hits: ++liveDefaultHits,
        })),
        route({ method: 'GET', path: '/cache/fn', cache: { ttl: 60, key: () => 'fn-shared' } }, () => ({
          source: 'live',
          hits: ++liveFnHits,
        })),
        route({ method: 'GET', path: '/cache/string', cache: { ttl: 60, key: 'explicit-shared' } }, () => ({
          source: 'live',
          hits: ++liveStrHits,
        })),
      ],
      config: { experimental: { checkpoints: true } },
      checkpointGateway: createCheckpointGateway({ storageDir, cacheKeyOverride: false }),
    });

    const h1 = { 'x-vector-checkpoint-version': v1[mode] };
    const h2 = { 'x-vector-checkpoint-version': v2[mode] };

    // Explicit string key is shared across v1, v2, and untagged live requests.
    expect(await (await app.fetch('/cache/string', { headers: h1 })).json()).toEqual({ source: 'v1', hits: 1 });
    expect(await (await app.fetch('/cache/string', { headers: h2 })).json()).toEqual({ source: 'v1', hits: 1 });
    expect(await (await app.fetch('/cache/string')).json()).toEqual({ source: 'v1', hits: 1 });
    expect(liveStrHits).toBe(0);

    // Default and function keys STILL append `:checkpoint=<version>` even with cacheKeyOverride: false.
    expect(await (await app.fetch('/cache/default', { headers: h1 })).json()).toEqual({ source: 'v1', hits: 1 });
    expect(await (await app.fetch('/cache/default', { headers: h2 })).json()).toEqual({ source: 'v2', hits: 1 });
    expect(await (await app.fetch('/cache/default')).json()).toEqual({ source: 'live', hits: 1 });

    expect(await (await app.fetch('/cache/fn', { headers: h1 })).json()).toEqual({ source: 'v1', hits: 1 });
    expect(await (await app.fetch('/cache/fn', { headers: h2 })).json()).toEqual({ source: 'v2', hits: 1 });
    expect(await (await app.fetch('/cache/fn')).json()).toEqual({ source: 'live', hits: 1 });
  }, 30_000);

  // @behaviour CKPT-CACHE-004
  test('checkpoint gateway 503 responses are never cached; once available, the 200 is cached', async () => {
    await using local = await tempDir(`vec-ckpt-cache-503-${mode}-`);
    const localStorage = join(local.path, 'storage');
    const targetVer = v1[mode];
    await mkdir(localStorage, { recursive: true });
    await cp(join(storageDir, targetVer), join(localStorage, targetVer), { recursive: true });

    // Temporarily corrupt manifest.json bundleHash so first request fails spawn -> 503.
    const manifestPath = join(localStorage, targetVer, 'manifest.json');
    const originalManifest = await readFile(manifestPath, 'utf8');
    const brokenManifest = JSON.parse(originalManifest) as Record<string, unknown>;
    brokenManifest.bundleHash = '0'.repeat(64);
    await writeFile(manifestPath, JSON.stringify(brokenManifest, null, 2));

    await using app = await startApp({
      routes: [route({ method: 'GET', path: '/cache/default', cache: 60 }, () => ({ source: 'live', hits: 0 }))],
      config: { experimental: { checkpoints: true } },
      checkpointGateway: createCheckpointGateway({ storageDir: localStorage }),
    });

    const headers = { 'x-vector-checkpoint-version': targetVer };
    const first = await app.fetch('/cache/default', { headers });
    expect(first.status).toBe(503);
    expect(first.headers.get('retry-after')).toBe('1');

    // Restore valid manifest and wait past the initial 1 s backoff window.
    await writeFile(manifestPath, originalManifest);
    await Bun.sleep(1_150);

    // Next request must NOT serve a cached 503; it spawns and caches 200 (hits stays 1).
    const recovered = await app.fetch('/cache/default', { headers });
    expect(recovered.status).toBe(200);
    expect(await recovered.json()).toEqual({ source: 'v1', hits: 1 });

    const cached = await app.fetch('/cache/default', { headers });
    expect(cached.status).toBe(200);
    expect(await cached.json()).toEqual({ source: 'v1', hits: 1 });
  }, 45_000);
});
