// Checkpoint routing, version validation, config headers, parent pipeline gating,
// live-route gating (including VEC-93 exact-pattern enforcement), frozen route options,
// body limits, and route groups — in both js and aot modes through the public API.
import { beforeAll, describe, expect, test } from 'bun:test';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { z } from 'zod';
import { createCheckpointGateway } from '../../../src/checkpoint/index';
import { route, routeGroup } from '../../../src/index';
import { startApp } from '../../harness';
import {
  CHECKPOINT_MODES,
  type CheckpointMode,
  publishCheckpoint,
  publishModePair,
  VECTOR_IMPORT,
} from '../../helpers/checkpoint-integration';
import { tempDir, withTempDir } from '../../helpers/tmp';

const workDir = await withTempDir('vec-ckpt-routing-');
const storageDir = join(workDir, 'storage');

let v1: Record<CheckpointMode, string>;
let v2: Record<CheckpointMode, string>;
const VALID_EDGE_VERSIONS = ['1.2.0', 'v1', '2026.04.1-rc.1', 'a'.repeat(64)] as const;
const MISMATCH_HEADER_VERSION = 'mismatch-dir';

beforeAll(async () => {
  const routesV1 = join(workDir, 'routes-v1');
  const routesV2 = join(workDir, 'routes-v2');
  await mkdir(routesV1, { recursive: true });
  await mkdir(routesV2, { recursive: true });

  await writeFile(
    join(routesV1, 'api.ts'),
    `import { appendFileSync } from 'node:fs';
import { route, routeGroup } from ${VECTOR_IMPORT};

const spawnLog = process.env.VEC_ROUTING_SPAWN_LOG;
if (spawnLog) appendFileSync(spawnLog, process.pid + '\\n');

let hits = 0;

export const info = route({ method: 'GET', path: '/api/info' }, () => {
  hits += 1;
  return { version: 'v1', pid: process.pid, hits };
});

export const removedOnly = route({ method: 'GET', path: '/api/old-only' }, () => ({
  version: 'v1',
  oldOnly: true,
}));

export const legacyLiteral = route({ method: 'GET', path: '/items/legacy' }, () =>
  Response.json({ version: 'v1', handler: 'legacy-literal' }, { headers: { 'x-handler': 'legacy-literal' } })
);

export const itemParam = route({ method: 'GET', path: '/items/:id' }, (ctx) =>
  Response.json(
    {
      version: 'v1',
      handler: 'item-param',
      id: ctx.params.id,
      seenRouteHeader: ctx.request.headers.get('x-vector-checkpoint-route'),
    },
    { headers: { 'x-handler': 'item-param' } }
  )
);

export const usersAdmin = route({ method: 'GET', path: '/users/admin' }, () =>
  Response.json({ version: 'v1', handler: 'users-admin' }, { headers: { 'x-handler': 'users-admin' } })
);

export const usersParam = route({ method: 'GET', path: '/users/:id' }, (ctx) =>
  Response.json(
    {
      version: 'v1',
      handler: 'users-param',
      id: ctx.params.id,
      seenRouteHeader: ctx.request.headers.get('x-vector-checkpoint-route'),
    },
    { headers: { 'x-handler': 'users-param' } }
  )
);

export const absentPatternSecret = route({ method: 'GET', path: '/absent-pattern/secret' }, () => ({
  version: 'v1',
  handler: 'absent-pattern-secret',
}));

export const filesSecret = route({ method: 'GET', path: '/files/secret/key' }, () => ({
  version: 'v1',
  handler: 'files-secret',
}));

export const filesGreedy = route({ method: 'GET', path: '/files/:rest+' }, (ctx) => ({
  version: 'v1',
  handler: 'files-greedy',
  rest: ctx.params.rest,
}));

export const gated = route({ method: 'POST', path: '/api/gated' }, (ctx) => {
  hits += 1;
  return { version: 'v1', hits, content: ctx.content, validated: ctx.validatedInput };
});

export const hidden = route({ method: 'GET', path: '/api/hidden' }, () => {
  hits += 1;
  return { version: 'v1', hits };
});

export const frozenOptions = route(
  {
    method: 'POST',
    path: '/api/frozen',
    rawRequest: true,
    rawResponse: true,
    responseContentType: 'text/plain; charset=utf-8',
    metadata: { frozenTag: 'v1-meta' },
  },
  async (ctx) => {
    const raw = await ctx.request.text();
    return JSON.stringify({
      version: 'v1',
      rawBody: raw,
      hasContent: ctx.content !== undefined,
      metadata: ctx.metadata,
    });
  }
);

export const frozenLimit = route(
  {
    method: 'POST',
    path: '/api/frozen-limit',
    bodyLimit: 32,
  },
  (ctx) => ({ version: 'v1', content: ctx.content })
);

export const frozenRawLimit = route(
  {
    method: 'POST',
    path: '/api/frozen-raw-limit',
    rawRequest: true,
    bodyLimit: 32,
  },
  async (ctx) => ({ version: 'v1', raw: await ctx.request.text() })
);

export const rawText = route(
  {
    method: 'GET',
    path: '/api/raw-text',
    rawResponse: true,
    responseContentType: 'text/plain; charset=utf-8',
  },
  () => 'hello-v1-raw'
);

export const grouped = routeGroup([
  route({ method: 'GET', path: '/api/group/:id' }, (ctx) => ({
    version: 'v1',
    group: 'real',
    id: ctx.params.id,
    authUser: ctx.authUser,
  })),
  route({ method: 'POST', path: '/api/group/items' }, (ctx) => ({
    version: 'v1',
    group: 'real',
    body: ctx.content,
    authUser: ctx.authUser,
  })),
]);

// Cross-bundle duck-typed routeGroup shape (no shared symbol required).
export const duckGroup = {
  kind: 'vector:route-group',
  routes: [
    route({ method: 'GET', path: '/api/duck/ping' }, () => ({ version: 'v1', group: 'duck' })),
  ],
};
`
  );

  await writeFile(
    join(routesV2, 'api.ts'),
    `import { route } from ${VECTOR_IMPORT};
export const info = route({ method: 'GET', path: '/api/info' }, () => ({ version: 'v2', pid: process.pid }));
`
  );

  const [pair1, pair2] = await Promise.all([
    publishModePair({ routesDir: routesV1, storageDir, baseVersion: '1.0.0', cwd: workDir }),
    publishModePair({ routesDir: routesV2, storageDir, baseVersion: '2.0.0', cwd: workDir }),
    // Publish valid edge-case version identifiers (`js` for speed; format check is mode-independent).
    ...VALID_EDGE_VERSIONS.map((version) =>
      publishCheckpoint({ version, routesDir: routesV2, storageDir, mode: 'js', cwd: workDir })
    ),
    publishCheckpoint({ version: MISMATCH_HEADER_VERSION, routesDir: routesV2, storageDir, mode: 'js', cwd: workDir }),
  ]);
  v1 = pair1;
  v2 = pair2;

  // Rewrite manifest.version inside MISMATCH_HEADER_VERSION so it differs case-sensitively from the directory name.
  const mismatchManifestPath = join(storageDir, MISMATCH_HEADER_VERSION, 'manifest.json');
  const mismatchManifest = JSON.parse(await readFile(mismatchManifestPath, 'utf8')) as Record<string, unknown>;
  mismatchManifest.version = MISMATCH_HEADER_VERSION.toUpperCase();
  await writeFile(mismatchManifestPath, JSON.stringify(mismatchManifest, null, 2));
}, 120_000);

describe('checkpoint version validation and header configuration', () => {
  // @behaviour CKPT-VER-001 CKPT-VER-002 CKPT-VER-003 CKPT-ROUTE-003 CKPT-ROUTE-004
  test('accepts valid version identifiers and rejects invalid, reserved, unknown, and mismatched versions', async () => {
    await using app = await startApp({
      routes: [route({ method: 'GET', path: '/api/info' }, () => ({ version: 'live' }))],
      config: { experimental: { checkpoints: true } },
      checkpointGateway: createCheckpointGateway({ storageDir }),
    });

    for (const ver of VALID_EDGE_VERSIONS) {
      const res = await app.fetch('/api/info', { headers: { 'x-vector-checkpoint-version': ver } });
      expect(res.status).toBe(200);
      expect(await res.json()).toMatchObject({ version: 'v2' });
    }

    const invalidVersions = [
      '../1.0.0',
      '.1.0.0',
      '-1.0.0',
      '1..0',
      'v1/beta',
      'v1\\beta',
      'a'.repeat(65),
      'bad version',
      'active.json',
      'ACTIVE.JSON',
      '_assets',
      '_ASSETS',
      '_archives',
      '_ARCHIVES',
    ];
    for (const bad of invalidVersions) {
      const res = await app.fetch('/api/info', { headers: { 'x-vector-checkpoint-version': bad } });
      expect(res.status).toBe(400);
      expect(await res.json()).toMatchObject({ error: true, message: 'Invalid checkpoint version', statusCode: 400 });
    }

    // Missing manifest -> 404 JSON without spawning.
    const unknownRes = await app.fetch('/api/info', { headers: { 'x-vector-checkpoint-version': '9.9.9' } });
    expect(unknownRes.status).toBe(404);
    expect(await unknownRes.json()).toMatchObject({
      error: true,
      message: 'Unknown checkpoint version "9.9.9"',
      statusCode: 404,
    });

    // Manifest version differs case-sensitively from header -> 404 JSON without spawning.
    const mismatchRes = await app.fetch('/api/info', {
      headers: { 'x-vector-checkpoint-version': MISMATCH_HEADER_VERSION },
    });
    expect(mismatchRes.status).toBe(404);
    expect(await mismatchRes.json()).toMatchObject({
      error: true,
      message: `Unknown checkpoint version "${MISMATCH_HEADER_VERSION}"`,
      statusCode: 404,
    });
  }, 30_000);

  // @behaviour CKPT-CFG-002
  test('checkpoint.storageDir defaults to .vector/checkpoints resolved relative to process.cwd()', async () => {
    await using cwdDir = await tempDir('vec-ckpt-default-storage-');
    const defaultStorage = join(cwdDir.path, '.vector', 'checkpoints');
    const routesDir = join(cwdDir.path, 'routes');
    await mkdir(routesDir, { recursive: true });
    await writeFile(
      join(routesDir, 'ping.ts'),
      `import { route } from ${VECTOR_IMPORT};
export const ping = route({ method: 'GET', path: '/ping' }, () => ({ from: 'default-storage' }));
`
    );
    await writeFile(
      join(routesDir, 'ignored1.ts'),
      `import { route } from ${VECTOR_IMPORT};
export const ignored = route({ method: 'GET', path: '/ignored' }, () => ({ excluded: true }));
`
    );
    await publishCheckpoint({ version: '1.0.0', routesDir, storageDir: defaultStorage, mode: 'js', cwd: cwdDir.path });

    const prevCwd = process.cwd();
    process.chdir(cwdDir.path);
    try {
      await using app = await startApp({
        entry: 'root',
        config: {
          routesDir,
          routeExcludePatterns: ['**/**/ignored?.ts'],
          experimental: { checkpoints: true },
          checkpoint: {},
        },
      });
      const res = await app.fetch('/ping', { headers: { 'x-vector-checkpoint-version': '1.0.0' } });
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ from: 'default-storage' });
      expect((await app.fetch('/ignored')).status).toBe(404);
    } finally {
      process.chdir(prevCwd);
    }
  }, 30_000);
});

describe.each(CHECKPOINT_MODES)('checkpoint routing & parent pipeline (%s)', (mode) => {
  // @behaviour CKPT-ROUTE-001 CKPT-ROUTE-002 CKPT-CFG-004 CKPT-CFG-005
  test('routes untagged/blank to live, default & fallback headers to checkpoints, and respects custom trimmed/lowercased versionHeader', async () => {
    await using defaultApp = await startApp({
      routes: [route({ method: 'GET', path: '/api/info' }, () => ({ version: 'live' }))],
      config: { experimental: { checkpoints: true } },
      checkpointGateway: createCheckpointGateway({ storageDir }),
    });

    // No header or blank/whitespace header -> live handler.
    expect(await (await defaultApp.fetch('/api/info')).json()).toEqual({ version: 'live' });
    expect(
      await (await defaultApp.fetch('/api/info', { headers: { 'x-vector-checkpoint-version': '   ' } })).json()
    ).toEqual({
      version: 'live',
    });

    // Primary header routes to v1 and v2 independently.
    const r1 = await defaultApp.fetch('/api/info', { headers: { 'x-vector-checkpoint-version': v1[mode] } });
    expect(r1.status).toBe(200);
    expect(await r1.json()).toMatchObject({ version: 'v1' });

    const r2 = await defaultApp.fetch('/api/info', { headers: { 'x-vector-checkpoint-version': v2[mode] } });
    expect(r2.status).toBe(200);
    expect(await r2.json()).toMatchObject({ version: 'v2' });

    // Fallback alias `x-vector-checkpoint` works when versionHeader is unset.
    const fallback = await defaultApp.fetch('/api/info', { headers: { 'x-vector-checkpoint': v2[mode] } });
    expect(fallback.status).toBe(200);
    expect(await fallback.json()).toMatchObject({ version: 'v2' });

    // Custom versionHeader (with surrounding spaces & uppercase) disables default & fallback headers.
    await using customApp = await startApp({
      routes: [route({ method: 'GET', path: '/api/info' }, () => ({ version: 'live' }))],
      config: { experimental: { checkpoints: true } },
      checkpointGateway: createCheckpointGateway({ storageDir, versionHeader: '  X-App-Checkpoint  ' }),
    });

    expect(
      await (await customApp.fetch('/api/info', { headers: { 'x-vector-checkpoint-version': v1[mode] } })).json()
    ).toEqual({ version: 'live' });
    expect(await (await customApp.fetch('/api/info', { headers: { 'x-vector-checkpoint': v1[mode] } })).json()).toEqual(
      { version: 'live' }
    );
    const customHit = await customApp.fetch('/api/info', { headers: { 'x-app-checkpoint': v1[mode] } });
    expect(customHit.status).toBe(200);
    expect(await customHit.json()).toMatchObject({ version: 'v1' });
  }, 30_000);

  // @behaviour CKPT-ROUTE-006
  test('concurrent cold requests for the same version share a single child spawn', async () => {
    const spawnLog = join(workDir, `singleflight-${mode}-${Date.now()}.log`);
    process.env.VEC_ROUTING_SPAWN_LOG = spawnLog;
    try {
      await using app = await startApp({
        routes: [route({ method: 'GET', path: '/api/info' }, () => ({ version: 'live' }))],
        config: { experimental: { checkpoints: true } },
        checkpointGateway: createCheckpointGateway({ storageDir }),
      });

      const responses = await Promise.all(
        Array.from({ length: 8 }, () =>
          app.fetch('/api/info', { headers: { 'x-vector-checkpoint-version': v1[mode] } })
        )
      );
      const bodies = (await Promise.all(responses.map((r) => r.json()))) as { version: string; pid: number }[];
      for (const res of responses) {
        expect(res.status).toBe(200);
      }
      const uniquePids = new Set(bodies.map((b) => b.pid));
      expect(uniquePids.size).toBe(1);
      const loggedPids = (await readFile(spawnLog, 'utf8')).trim().split('\n').filter(Boolean);
      expect(loggedPids).toHaveLength(1);
    } finally {
      delete process.env.VEC_ROUTING_SPAWN_LOG;
    }
  }, 30_000);

  // @behaviour CKPT-ROUTE-007
  test('live-route gating returns 404 for a removed route without spawning the checkpoint child', async () => {
    const spawnLog = join(workDir, `live-gate-${mode}-${Date.now()}.log`);
    process.env.VEC_ROUTING_SPAWN_LOG = spawnLog;
    try {
      await using app = await startApp({
        routes: [route({ method: 'GET', path: '/api/info' }, () => ({ version: 'live' }))],
        config: { experimental: { checkpoints: true } },
        checkpointGateway: createCheckpointGateway({ storageDir }),
      });

      const res = await app.fetch('/api/old-only', { headers: { 'x-vector-checkpoint-version': v1[mode] } });
      expect(res.status).toBe(404);
      // Child was never spawned for an unmatched live path.
      expect(await Bun.file(spawnLog).exists()).toBe(false);
    } finally {
      delete process.env.VEC_ROUTING_SPAWN_LOG;
    }
  }, 30_000);

  // VEC-93: live app has only broader patterns (`GET /users/:id`, `GET /items/:id`, `GET /files/:rest+`)
  // while checkpoint v1 also has removed literal routes (`GET /users/admin`, `GET /items/legacy`,
  // `GET /files/secret/key`). Requests must reach v1's matched pattern handler — never the removed literal —
  // on GET, HEAD, trailing slash, percent-encoded params, greedy params, and cached live routes.
  // @behaviour CKPT-ROUTE-018
  test('removed old-only route is not reachable via a broader live pattern on GET and HEAD (VEC-93)', async () => {
    await using app = await startApp({
      routes: [
        route({ method: 'GET', path: '/users/:id' }, (ctx) => ({ version: 'live', id: ctx.params.id })),
        route({ method: 'GET', path: '/items/:id', cache: 60 }, (ctx) => ({ version: 'live', id: ctx.params.id })),
        route({ method: 'GET', path: '/files/:rest+' }, (ctx) => ({ version: 'live', rest: ctx.params.rest })),
      ],
      config: { experimental: { checkpoints: true } },
      checkpointGateway: createCheckpointGateway({ storageDir }),
    });

    const verHeader = { 'x-vector-checkpoint-version': v1[mode] };

    // GET /users/admin -> v1's GET /users/:id (NOT GET /users/admin).
    const userGet = await app.fetch('/users/admin', { headers: verHeader });
    expect(userGet.status).toBe(200);
    expect(userGet.headers.get('x-handler')).toBe('users-param');
    expect(await userGet.json()).toEqual({
      version: 'v1',
      handler: 'users-param',
      id: 'admin',
      seenRouteHeader: null,
    });

    // HEAD /users/admin on live GET /users/:id -> v1's GET /users/:id (NOT GET /users/admin, NOT 404).
    const userHead = await app.fetch('/users/admin', { method: 'HEAD', headers: verHeader });
    expect(userHead.status).toBe(200);
    expect(userHead.headers.get('x-handler')).toBe('users-param');
    expect(await userHead.text()).toBe('');

    // Trailing slash & percent-encoded params still dispatch to v1's GET /users/:id.
    const trailingRes = await app.fetch('/users/admin/', { headers: verHeader });
    expect(trailingRes.status).toBe(200);
    expect(await trailingRes.json()).toEqual({
      version: 'v1',
      handler: 'users-param',
      id: 'admin',
      seenRouteHeader: null,
    });

    const encodedRes = await app.fetch('/users/foo%20bar', { headers: verHeader });
    expect(encodedRes.status).toBe(200);
    expect(await encodedRes.json()).toEqual({
      version: 'v1',
      handler: 'users-param',
      id: 'foo bar',
      seenRouteHeader: null,
    });

    // Cached live route GET /items/:id also gates /items/legacy on both HEAD and GET.
    const itemHead = await app.fetch('/items/legacy', { method: 'HEAD', headers: verHeader });
    expect(itemHead.status).toBe(200);
    expect(itemHead.headers.get('x-handler')).toBe('item-param');

    const itemGet = await app.fetch('/items/legacy', { headers: verHeader });
    expect(itemGet.status).toBe(200);
    expect(itemGet.headers.get('x-handler')).toBe('item-param');
    expect(await itemGet.json()).toEqual({
      version: 'v1',
      handler: 'item-param',
      id: 'legacy',
      seenRouteHeader: null,
    });

    // Greedy `:rest+` live route dispatches to v1's `/files/:rest+`, not removed `/files/secret/key`.
    const greedyRes = await app.fetch('/files/secret/key', { headers: verHeader });
    expect(greedyRes.status).toBe(200);
    expect(await greedyRes.json()).toEqual({
      version: 'v1',
      handler: 'files-greedy',
      rest: 'secret/key',
    });
  }, 30_000);

  // @behaviour CKPT-ROUTE-018
  test('returns 404 when the matched live pattern is absent from the checkpoint even if an old literal matches the URL (VEC-93)', async () => {
    await using app = await startApp({
      routes: [
        route({ method: 'GET', path: '/absent-pattern/:id' }, (ctx) => ({ version: 'live', id: ctx.params.id })),
        route({ method: 'GET', path: '/catchall/*' }, () => ({ version: 'live' })),
      ],
      config: { experimental: { checkpoints: true } },
      checkpointGateway: createCheckpointGateway({ storageDir }),
    });

    const verHeader = { 'x-vector-checkpoint-version': v1[mode] };

    // Checkpoint v1 has `GET /absent-pattern/secret`, NOT `GET /absent-pattern/:id`.
    const getMissing = await app.fetch('/absent-pattern/secret', { headers: verHeader });
    expect(getMissing.status).toBe(404);
    expect(await getMissing.json()).toEqual({ error: true, message: 'Not Found', statusCode: 404 });

    const headMissing = await app.fetch('/absent-pattern/secret', { method: 'HEAD', headers: verHeader });
    expect(headMissing.status).toBe(404);

    // Wildcard catch-all absent from checkpoint -> 404.
    const catchallMissing = await app.fetch('/catchall/anything', { headers: verHeader });
    expect(catchallMissing.status).toBe(404);
    expect(await catchallMissing.json()).toEqual({ error: true, message: 'Not Found', statusCode: 404 });
  }, 30_000);

  // @behaviour CKPT-ROUTE-018 CKPT-AUTH-001 CKPT-AUTH-003
  test('strips client-supplied x-vector-checkpoint-route so clients cannot alter checkpoint dispatch (VEC-93)', async () => {
    await using app = await startApp({
      routes: [
        route({ method: 'GET', path: '/users/:id' }, (ctx) => ({ version: 'live', id: ctx.params.id })),
        route({ method: 'GET', path: '/absent-pattern/:id' }, (ctx) => ({ version: 'live', id: ctx.params.id })),
      ],
      config: { experimental: { checkpoints: true } },
      checkpointGateway: createCheckpointGateway({ storageDir }),
    });

    const verHeader = { 'x-vector-checkpoint-version': v1[mode] };

    // Spoofed header (mixed casing) attempting to reach removed `GET /users/admin`.
    const spoofedExisting = await app.fetch('/users/admin', {
      headers: {
        ...verHeader,
        'X-Vector-Checkpoint-Route': 'GET /users/admin',
      },
    });
    expect(spoofedExisting.status).toBe(200);
    expect(spoofedExisting.headers.get('x-handler')).toBe('users-param');
    expect(await spoofedExisting.json()).toEqual({
      version: 'v1',
      handler: 'users-param',
      id: 'admin',
      seenRouteHeader: null,
    });

    // Spoofed header (multi-value / whitespace) attempting to reach removed `GET /absent-pattern/secret`.
    const spoofedAbsent = await app.fetch('/absent-pattern/secret', {
      headers: {
        ...verHeader,
        'x-vector-checkpoint-route': '  GET /absent-pattern/secret, GET /users/admin  ',
      },
    });
    expect(spoofedAbsent.status).toBe(404);
    expect(await spoofedAbsent.json()).toEqual({ error: true, message: 'Not Found', statusCode: 404 });
  }, 30_000);

  // @behaviour CKPT-ROUTE-008 CKPT-ROUTE-012 CKPT-ROUTE-013 CKPT-ROUTE-014 CKPT-ROUTE-015 CKPT-ROUTE-009
  test('parent expose, before short-circuit, auth, malformed JSON, and schema.input run before forwarding; after & CORS apply to child responses', async () => {
    const spawnLog = join(workDir, `pipeline-gate-${mode}-${Date.now()}.log`);
    process.env.VEC_ROUTING_SPAWN_LOG = spawnLog;
    try {
      const schema = z.object({ body: z.object({ count: z.number().int().positive() }) });
      await using app = await startApp({
        routes: [
          route({ method: 'GET', path: '/api/hidden', expose: false }, () => ({ ok: true })),
          route({ method: 'POST', path: '/api/gated', auth: true, schema: { input: schema } }, () => ({
            version: 'live',
          })),
          route({ method: 'GET', path: '/api/info' }, () => ({ version: 'live' })),
        ],
        config: {
          experimental: { checkpoints: true },
          cors: { origin: 'https://client.example', allowHeaders: ['x-vector-checkpoint-version', 'authorization'] },
          auth: (ctx) => {
            if (ctx.request.headers.get('authorization') === 'Bearer good') {
              return { id: 'u1', role: 'admin' };
            }
            return null;
          },
          before: [
            (ctx) => {
              ctx.state.parentTrace = 'seen-in-before';
              if (ctx.request.headers.get('x-short-circuit') === 'yes') {
                return Response.json({ blockedBy: 'before' }, { status: 418 });
              }
              return undefined;
            },
          ],
          after: [
            (res, ctx) => {
              const headers = new Headers(res.headers);
              headers.set('x-after-trace', String(ctx.state.parentTrace ?? 'missing'));
              return new Response(res.body, { status: res.status, statusText: res.statusText, headers });
            },
          ],
        },
        checkpointGateway: createCheckpointGateway({ storageDir }),
      });

      const verHeader = { 'x-vector-checkpoint-version': v1[mode] };

      // 1. expose: false -> 403 without spawning child.
      const rExpose = await app.fetch('/api/hidden', { headers: verHeader });
      expect(rExpose.status).toBe(403);

      // 2. before short-circuit -> 418 without spawning child.
      const rBefore = await app.fetch('/api/info', { headers: { ...verHeader, 'x-short-circuit': 'yes' } });
      expect(rBefore.status).toBe(418);
      expect(await rBefore.json()).toEqual({ blockedBy: 'before' });

      // 3. auth failure -> 401 without spawning child.
      const rAuth = await app.fetch('/api/gated', {
        method: 'POST',
        headers: { ...verHeader, 'content-type': 'application/json' },
        body: JSON.stringify({ count: 1 }),
      });
      expect(rAuth.status).toBe(401);

      // 4. malformed JSON -> 400 without spawning child.
      const rBadJson = await app.fetch('/api/gated', {
        method: 'POST',
        headers: { ...verHeader, authorization: 'Bearer good', 'content-type': 'application/json' },
        body: '{not-valid-json',
      });
      expect(rBadJson.status).toBe(400);

      // 5. schema.input failure -> 422 without spawning child.
      const rSchema = await app.fetch('/api/gated', {
        method: 'POST',
        headers: { ...verHeader, authorization: 'Bearer good', 'content-type': 'application/json' },
        body: JSON.stringify({ count: -5 }),
      });
      expect(rSchema.status).toBe(422);

      // None of the 5 parent-rejected requests should have spawned the checkpoint child!
      expect(await Bun.file(spawnLog).exists()).toBe(false);

      // 6. Valid request forwards to child, and after middleware + CORS headers apply to the child's response.
      const rOk = await app.fetch('/api/gated', {
        method: 'POST',
        headers: {
          ...verHeader,
          authorization: 'Bearer good',
          origin: 'https://client.example',
          'content-type': 'application/json',
        },
        body: JSON.stringify({ count: 42 }),
      });
      expect(rOk.status).toBe(200);
      expect(rOk.headers.get('x-after-trace')).toBe('seen-in-before');
      expect(rOk.headers.get('access-control-allow-origin')).toBe('https://client.example');
      expect(await rOk.json()).toMatchObject({
        version: 'v1',
        hits: 1,
        content: { count: 42 },
        validated: { body: { count: 42 } },
      });
    } finally {
      delete process.env.VEC_ROUTING_SPAWN_LOG;
    }
  }, 30_000);

  // @behaviour CKPT-ROUTE-010 CKPT-ROUTE-011
  test('checkpoint keeps frozen static options (rawRequest, rawResponse, bodyLimit, responseContentType, fallback metadata) while parent enforces maxRequestBodySize', async () => {
    await using app = await startApp({
      routes: [
        // Live route deliberately changes options (no rawRequest, no rawResponse, large bodyLimit, no metadata).
        route({ method: 'POST', path: '/api/frozen', bodyLimit: 1024 }, () => ({ version: 'live' })),
        route({ method: 'POST', path: '/api/frozen-limit', bodyLimit: 1024 }, () => ({ version: 'live' })),
        route({ method: 'POST', path: '/api/frozen-raw-limit', rawRequest: true, bodyLimit: 1024 }, () => ({
          version: 'live',
        })),
        route({ method: 'GET', path: '/api/raw-text' }, () => ({ version: 'live' })),
      ],
      config: {
        experimental: { checkpoints: true },
        maxRequestBodySize: 64,
        before: [
          (ctx) => {
            // Omit parent metadata so the child's frozen fallback metadata option is exercised.
            (ctx as { metadata?: unknown }).metadata = undefined;
          },
        ],
      },
      checkpointGateway: createCheckpointGateway({ storageDir }),
    });

    const verHeader = { 'x-vector-checkpoint-version': v1[mode] };

    // Frozen rawResponse + responseContentType preserved despite live route returning JSON.
    const rawRes = await app.fetch('/api/raw-text', { headers: verHeader });
    expect(rawRes.status).toBe(200);
    expect(rawRes.headers.get('content-type')?.replace(/\s+/g, '')).toBe('text/plain;charset=utf-8');
    expect(await rawRes.text()).toBe('hello-v1-raw');

    // Frozen rawRequest + rawResponse + responseContentType + fallback metadata within 32-byte child bodyLimit.
    const okFrozen = await app.fetch('/api/frozen', {
      method: 'POST',
      headers: { ...verHeader, 'content-type': 'text/plain' },
      body: 'small-payload',
    });
    expect(okFrozen.status).toBe(200);
    expect(okFrozen.headers.get('content-type')?.replace(/\s+/g, '')).toBe('text/plain;charset=utf-8');
    expect(JSON.parse(await okFrozen.text())).toEqual({
      version: 'v1',
      rawBody: 'small-payload',
      hasContent: false,
      metadata: { frozenTag: 'v1-meta' },
    });

    // 48 bytes passes parent maxRequestBodySize (64) but fails child's frozen bodyLimit (32) -> 413.
    const childLimitRes = await app.fetch('/api/frozen-limit', {
      method: 'POST',
      headers: { ...verHeader, 'content-type': 'text/plain' },
      body: 'x'.repeat(48),
    });
    expect(childLimitRes.status).toBe(413);

    // 100 bytes fails parent's maxRequestBodySize (64) -> 413 from parent.
    const parentLimitRes = await app.fetch('/api/frozen-limit', {
      method: 'POST',
      headers: { ...verHeader, 'content-type': 'text/plain' },
      body: 'y'.repeat(100),
    });
    expect(parentLimitRes.status).toBe(413);

    // Frozen rawRequest: true route enforces bodyLimit (32) for within-limit, content-length > 32, and chunked > 32.
    const rawWithinRes = await app.fetch('/api/frozen-raw-limit', {
      method: 'POST',
      headers: { ...verHeader, 'content-type': 'text/plain' },
      body: 'r'.repeat(32),
    });
    expect(rawWithinRes.status).toBe(200);
    expect(await rawWithinRes.json()).toEqual({ version: 'v1', raw: 'r'.repeat(32) });

    const rawContentLengthOverRes = await app.fetch('/api/frozen-raw-limit', {
      method: 'POST',
      headers: { ...verHeader, 'content-type': 'text/plain' },
      body: 'r'.repeat(48),
    });
    expect(rawContentLengthOverRes.status).toBe(413);

    const chunkedOverBody = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode('a'.repeat(20)));
        controller.enqueue(new TextEncoder().encode('b'.repeat(20)));
        controller.close();
      },
    });
    const rawChunkedOverRes = await app.fetch('/api/frozen-raw-limit', {
      method: 'POST',
      headers: { ...verHeader, 'content-type': 'text/plain' },
      body: chunkedOverBody,
    });
    expect(rawChunkedOverRes.status).toBe(413);
  }, 30_000);

  test('rejects oversized IPC context frames (> 1 MiB) with 413 before forwarding to the checkpoint child', async () => {
    await using app = await startApp({
      routes: [route({ method: 'POST', path: '/api/frozen-limit' }, () => ({ version: 'live' }))],
      config: {
        experimental: { checkpoints: true },
        before: [
          (ctx) => {
            ctx.metadata.oversized = 'x'.repeat(1024 * 1024 + 1);
          },
        ],
      },
      checkpointGateway: createCheckpointGateway({ storageDir }),
    });

    const res = await app.fetch('/api/frozen-limit', {
      method: 'POST',
      headers: { 'x-vector-checkpoint-version': v1[mode], 'content-type': 'text/plain' },
      body: 'ok',
    });
    expect(res.status).toBe(413);
    expect(await res.json()).toEqual({
      error: true,
      message: 'Checkpoint context frame too large',
      statusCode: 413,
    });
  }, 30_000);

  // @behaviour CKPT-ROUTE-002
  test('serves routeGroup and cross-bundle duck-typed routeGroup members with parent auth', async () => {
    const liveGroup = routeGroup([
      route({ method: 'GET', path: '/api/group/:id', auth: true }, () => ({ version: 'live' })),
      route({ method: 'POST', path: '/api/group/items', auth: true }, () => ({ version: 'live' })),
    ]);
    const liveDuck = route({ method: 'GET', path: '/api/duck/ping' }, () => ({ version: 'live' }));

    await using app = await startApp({
      routes: [liveGroup, liveDuck],
      config: {
        experimental: { checkpoints: true },
        auth: (ctx) => (ctx.request.headers.get('authorization') === 'Bearer ok' ? { id: 'grp-user' } : null),
      },
      checkpointGateway: createCheckpointGateway({ storageDir }),
    });

    const verHeader = { 'x-vector-checkpoint-version': v1[mode] };
    expect((await app.fetch('/api/group/42', { headers: verHeader })).status).toBe(401);

    const getRes = await app.fetch('/api/group/42', {
      headers: { ...verHeader, authorization: 'Bearer ok' },
    });
    expect(getRes.status).toBe(200);
    expect(await getRes.json()).toEqual({
      version: 'v1',
      group: 'real',
      id: '42',
      authUser: { id: 'grp-user' },
    });

    const postRes = await app.fetch('/api/group/items', {
      method: 'POST',
      headers: { ...verHeader, authorization: 'Bearer ok', 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'widget' }),
    });
    expect(postRes.status).toBe(200);
    expect(await postRes.json()).toEqual({
      version: 'v1',
      group: 'real',
      body: { name: 'widget' },
      authUser: { id: 'grp-user' },
    });

    const duckRes = await app.fetch('/api/duck/ping', { headers: verHeader });
    expect(duckRes.status).toBe(200);
    expect(await duckRes.json()).toEqual({ version: 'v1', group: 'duck' });
  }, 30_000);
});
