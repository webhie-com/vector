// Explicit string cache keys and checkpoint versions (docs/checkpoints.md, "`cacheKeyOverride`
// Semantics"), through a real server and a real checkpoint child process. VEC-89 (CKPT-2): with the
// old default `cacheKeyOverride: false`, any client sending a valid version header on a cache miss
// chose what header-less requests to that route were served until the entry expired.
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { createCheckpointGateway } from '../../../src/checkpoint';
import { CheckpointManager } from '../../../src/checkpoint/manager';
import { type CacheOptions, type CheckpointConfig, route } from '../../../src/index';
import { startVector } from '../../../src/static';
import { cleanupDir } from '../../helpers/checkpoint';
import { withTempDir } from '../../helpers/tmp';

const STORAGE_DIR = await withTempDir('vec-ckpt-cache-key-storage-');
const ROUTES_DIR = await withTempDir('vec-ckpt-cache-key-routes-');
const INDEX_IMPORT = join(import.meta.dir, '../../../src/index.ts');
const VERSION = '1.0.0';

/** A live app with a cached `GET /catalog` next to the published checkpoint's `GET /catalog`. */
async function catalogApp(checkpoint: Partial<CheckpointConfig>, cache: CacheOptions) {
  const runs = { live: 0 };
  const app = await startVector({
    config: {
      port: 0,
      hostname: '127.0.0.1',
      openapi: false,
      experimental: { checkpoints: true },
      checkpoint: { enabled: true, storageDir: STORAGE_DIR, idleTimeoutMs: 60_000, ...checkpoint },
    },
    routes: [
      route({ method: 'GET', path: '/catalog', expose: true, cache }, () => {
        runs.live += 1;
        return { source: 'live' };
      }),
    ],
    checkpointGateway: createCheckpointGateway,
  });
  /** `source` of the `GET /catalog` response: `live` or `checkpoint <version>`. */
  const source = async (headers?: Record<string, string>) => {
    const response = await fetch(`http://127.0.0.1:${app.config.port}/catalog`, { headers });
    expect(response.status).toBe(200);
    return ((await response.json()) as { source: string }).source;
  };
  return { runs, source, [Symbol.asyncDispose]: () => app.shutdown() };
}

describe('checkpoint versions and explicit string cache keys (VEC-89)', () => {
  beforeAll(async () => {
    await mkdir(ROUTES_DIR, { recursive: true });
    await writeFile(
      join(ROUTES_DIR, 'catalog.ts'),
      `import { route } from ${JSON.stringify(INDEX_IMPORT)};
export const catalog = route({ method: 'GET', path: '/catalog' }, () => ({ source: ${JSON.stringify(`checkpoint ${VERSION}`)} }));
`
    );
    await new CheckpointManager({ storageDir: STORAGE_DIR }).publish({ version: VERSION, routesDir: ROUTES_DIR });
  }, 30_000);

  afterAll(async () => {
    await cleanupDir(STORAGE_DIR);
    await cleanupDir(ROUTES_DIR);
  });

  // The default header and its fallback alias select a version the same way.
  for (const header of ['x-vector-checkpoint-version', 'x-vector-checkpoint']) {
    for (const shared of [false, true]) {
      // @behaviour CKPT-CACHE-003
      test(`default config: a ${header} request does not fill the entry untagged requests read (string key${shared ? ', shared: true' : ''})`, async () => {
        await using app = await catalogApp({}, { ttl: 60, key: 'catalog', shared });

        expect(await app.source({ [header]: VERSION })).toBe(`checkpoint ${VERSION}`);
        expect(await app.source()).toBe('live');
        expect(await app.source()).toBe('live');
        expect(app.runs.live).toBe(1); // the untagged repeat came from the live entry
        expect(await app.source({ [header]: VERSION })).toBe(`checkpoint ${VERSION}`);
        expect(app.runs.live).toBe(1);
      }, 30_000);
    }
  }

  // @behaviour CKPT-CACHE-002
  test('cacheKeyOverride: false set explicitly: versions and untagged requests share the string-key entry', async () => {
    await using app = await catalogApp({ cacheKeyOverride: false }, { ttl: 60, key: 'catalog' });

    expect(await app.source({ 'x-vector-checkpoint-version': VERSION })).toBe(`checkpoint ${VERSION}`);
    expect(await app.source()).toBe(`checkpoint ${VERSION}`);
    expect(app.runs.live).toBe(0);
  }, 30_000);
});
