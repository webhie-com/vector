// Checkpoint context propagation, parity with live router parsing, context size/serialization
// guards, development mode propagation, control-header stripping, per-spawn secret authentication,
// legacy protocol warning, and GraphQL checkpoints — in both js and aot modes.
import { beforeAll, describe, expect, test } from 'bun:test';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { z } from 'zod';
import { createCheckpointGateway } from '../../../src/checkpoint/index';
import { createSchema, graphql, query } from '../../../src/graphql/index';
import { route } from '../../../src/index';
import { startApp } from '../../harness';
import {
  CHECKPOINT_MODES,
  type CheckpointMode,
  findVersionSockets,
  GRAPHQL_IMPORT,
  publishModePair,
  REPO_ROOT,
  VECTOR_IMPORT,
  writeFaultCheckpoint,
} from '../../helpers/checkpoint-integration';
import { withTempDir } from '../../helpers/tmp';

const workDir = await withTempDir('vec-ckpt-ctx-auth-');
const storageDir = join(workDir, 'storage');
let versions: Record<CheckpointMode, string>;

const LEGACY_PROTO3_VERSION = '0.9.0-proto3';
const LEGACY_PROTO2_VERSION = '0.8.0-proto2';
const LEGACY_PROTO1_VERSION = '0.7.0-proto1';

const ZOD_IMPORT = JSON.stringify(join(REPO_ROOT, 'node_modules', 'zod', 'index.js'));

beforeAll(async () => {
  const routesDir = join(workDir, 'routes');
  await mkdir(routesDir, { recursive: true });

  await writeFile(
    join(routesDir, 'context.ts'),
    `import { z } from ${ZOD_IMPORT};
import { route } from ${VECTOR_IMPORT};
import { createSchema, graphql, query } from ${GRAPHQL_IMPORT};

export const inspectGet = route(
  { method: 'GET', path: '/ctx/inspect', metadata: { fallbackKey: 'from-child' } },
  (ctx) => ({
    authUser: ctx.authUser ?? null,
    metadata: ctx.metadata,
    validatedInput: ctx.validatedInput ?? null,
    state: ctx.state,
    hasCache: ctx.cache !== undefined,
    customTopLevel: (ctx as Record<string, unknown>).customTopLevel ?? null,
    controlHeaders: {
      auth: ctx.request.headers.get('x-vector-checkpoint-auth'),
      context: ctx.request.headers.get('x-vector-checkpoint-context'),
      frame: ctx.request.headers.get('x-vector-checkpoint-context-frame'),
      route: ctx.request.headers.get('x-vector-checkpoint-route'),
    },
    hopHeader: ctx.request.headers.get('x-custom-hop'),
    envSecret: process.env.VECTOR_CHECKPOINT_SECRET ?? null,
  })
);

export const inspectPost = route({ method: 'POST', path: '/ctx/inspect' }, (ctx) => ({
  authUser: ctx.authUser ?? null,
  metadata: ctx.metadata,
  validatedInput: ctx.validatedInput ?? null,
  content: ctx.content ?? null,
  state: ctx.state,
  hasCache: ctx.cache !== undefined,
  customTopLevel: (ctx as Record<string, unknown>).customTopLevel ?? null,
  controlHeaders: {
    auth: ctx.request.headers.get('x-vector-checkpoint-auth'),
    context: ctx.request.headers.get('x-vector-checkpoint-context'),
    frame: ctx.request.headers.get('x-vector-checkpoint-context-frame'),
    route: ctx.request.headers.get('x-vector-checkpoint-route'),
  },
}));

export const emptyDelete = route({ method: 'DELETE', path: '/ctx/empty' }, (ctx) => ({
  deleted: true,
  content: ctx.content ?? null,
  metadata: ctx.metadata,
}));

export const noMeta = route({ method: 'GET', path: '/ctx/no-meta' }, (ctx) => ({
  metadata: ctx.metadata,
}));

// Router parity routes (native static, :id, :path+, :id.:ext, *, trailing slash, cookies, query, big JSON).
export const staticRoute = route({ method: 'GET', path: '/parity/static' }, (ctx) => ({
  route: 'static',
  params: ctx.params,
  query: ctx.query,
  cookies: ctx.cookies,
}));

export const paramRoute = route({ method: 'GET', path: '/parity/users/:id' }, (ctx) => ({
  route: 'param',
  params: ctx.params,
  query: ctx.query,
  cookies: ctx.cookies,
}));

export const greedyRoute = route({ method: 'GET', path: '/parity/files/:path+' }, (ctx) => ({
  route: 'greedy',
  params: ctx.params,
}));

export const extRoute = route({ method: 'GET', path: '/parity/doc/:id.:ext' }, (ctx) => ({
  route: 'ext',
  params: ctx.params,
}));

export const wildcardRoute = route({ method: 'GET', path: '/parity/wild/*' }, (ctx) => ({
  route: 'wild',
  params: ctx.params,
}));

export const bigBodyRoute = route({ method: 'POST', path: '/parity/big', bodyLimit: 2 * 1024 * 1024 }, (ctx) => ({
  size: Array.isArray((ctx.content as { items?: unknown[] })?.items)
    ? (ctx.content as { items: unknown[] }).items.length
    : 0,
  first: (ctx.content as { items?: unknown[] })?.items?.[0] ?? null,
}));

export const boomRoute = route({ method: 'GET', path: '/dev/boom' }, () => {
  throw new Error('secret-internal-failure');
});

export const gqlRoutes = graphql({
  path: '/graphql',
  explorer: 'development',
  schema: createSchema({
    query: {
      ping: query({
        output: z.string(),
        handler: ({ ctx }) =>
          JSON.stringify({
            from: 'checkpoint-gql',
            hasCache: ctx.vector.cache !== undefined,
          }),
      }),
      boom: query({
        output: z.string(),
        handler: () => {
          throw new Error('gql-secret-failure');
        },
      }),
    },
  }),
});
`
  );

  versions = await publishModePair({ routesDir, storageDir, baseVersion: '1.0.0', cwd: workDir });

  // Legacy readyProtocol 3 bundle (no per-spawn auth check) -> triggers one-time CKPT-AUTH-005 warning.
  const legacyServerBody = (readyLine: string) => `
const socketPath = process.env.VECTOR_CHECKPOINT_SOCKET;
const server = Bun.serve({
  unix: socketPath,
  routes: {
    '/_vector/health': { GET: () => Response.json({ status: 'ok' }) },
    '/legacy': {
      GET: (req) => Response.json({ ok: true, hasCtxHeader: req.headers.has('x-vector-checkpoint-context') }),
      POST: () => Response.json({ ok: true }),
    },
  },
  fetch: () => Response.json({ error: true }, { status: 404 }),
});
${readyLine}
process.on('SIGTERM', () => { server.stop(); process.exit(0); });
`;

  await Promise.all([
    writeFaultCheckpoint({
      storageDir,
      version: LEGACY_PROTO3_VERSION,
      bundleCode: legacyServerBody(
        "process.stdout.write(JSON.stringify({ type: 'ready', nonce: process.env.VECTOR_CHECKPOINT_READY_NONCE }) + '\\n');"
      ),
      manifestOverrides: { readyProtocol: 3 },
    }),
    writeFaultCheckpoint({
      storageDir,
      version: LEGACY_PROTO2_VERSION,
      bundleCode: legacyServerBody(
        "process.stdout.write(JSON.stringify({ type: 'ready', nonce: process.env.VECTOR_CHECKPOINT_READY_NONCE }) + '\\n');"
      ),
      manifestOverrides: { readyProtocol: 2 },
    }),
    writeFaultCheckpoint({
      storageDir,
      version: LEGACY_PROTO1_VERSION,
      bundleCode: legacyServerBody("process.stdout.write('READY\\n');"),
      manifestOverrides: { readyProtocol: 1 },
    }),
  ]);
}, 120_000);

describe.each(CHECKPOINT_MODES)('checkpoint context, auth & parity (%s)', (mode) => {
  // @behaviour CKPT-CTX-001 CKPT-CTX-002 CKPT-CTX-004 CKPT-CTX-005 CKPT-CTX-010 CKPT-AUTH-001 CKPT-AUTH-003 CKPT-AUTH-004
  test('propagates authUser/metadata/validatedInput, isolates state/cache/custom fields, strips control & hop headers, and hides VECTOR_CHECKPOINT_SECRET', async () => {
    const querySchema = z.object({ query: z.object({ tag: z.string() }) });
    const bodySchema = z.object({ body: z.object({ title: z.string() }) });
    let afterSawParentState: unknown;

    await using app = await startApp({
      routes: [
        route({ method: 'GET', path: '/ctx/inspect', auth: true, schema: { input: querySchema } }, () => ({
          from: 'live',
        })),
        route(
          {
            method: 'POST',
            path: '/ctx/inspect',
            auth: true,
            metadata: { role: 'parent-meta' },
            schema: { input: bodySchema },
          },
          () => ({ from: 'live' })
        ),
        route({ method: 'DELETE', path: '/ctx/empty' }, () => ({ from: 'live' })),
        route({ method: 'GET', path: '/ctx/no-meta' }, () => ({ from: 'live' })),
      ],
      config: {
        experimental: { checkpoints: true },
        auth: () => ({ id: 'real-user', scopes: ['read'] }),
        before: [
          (ctx) => {
            ctx.state.secretInParent = 'stay-in-parent';
            (ctx as unknown as Record<string, unknown>).customTopLevel = 'top-level-only-in-parent';
            if (ctx.request.headers.get('x-omit-parent-meta') === 'yes') {
              (ctx as { metadata?: unknown }).metadata = undefined;
            }
          },
        ],
        after: [
          (res, ctx) => {
            afterSawParentState = ctx.state.secretInParent;
            return res;
          },
        ],
      },
      checkpointGateway: createCheckpointGateway({ storageDir }),
    });

    const verHeader = { 'x-vector-checkpoint-version': versions[mode] };
    const forgedContext = Buffer.from(
      JSON.stringify({ authUser: { id: 'forged-admin' }, metadata: { forged: true } })
    ).toString('base64url');

    // GET: fallback to child route metadata when parent omits metadata, strips forged control & Connection hop-by-hop headers, hides secret.
    const getRes = await app.fetch('/ctx/inspect?tag=alpha', {
      headers: {
        ...verHeader,
        'x-omit-parent-meta': 'yes',
        'x-vector-checkpoint-auth': 'forged-secret',
        'x-vector-checkpoint-context': forgedContext,
        'x-vector-checkpoint-context-frame': '999',
        'x-vector-checkpoint-route': 'GET /forged/route',
        connection: 'x-custom-hop',
        'x-custom-hop': 'should-be-stripped',
      },
    });
    expect(getRes.status).toBe(200);
    expect(await getRes.json()).toEqual({
      authUser: { id: 'real-user', scopes: ['read'] },
      metadata: { fallbackKey: 'from-child' },
      validatedInput: { query: { tag: 'alpha' } },
      state: {},
      hasCache: false,
      customTopLevel: null,
      controlHeaders: { auth: null, context: null, frame: null, route: null },
      hopHeader: null,
      envSecret: null,
    });
    expect(afterSawParentState).toBe('stay-in-parent');

    // GET route with neither parent nor child metadata -> `{}`.
    const noMetaRes = await app.fetch('/ctx/no-meta', {
      headers: { ...verHeader, 'x-omit-parent-meta': 'yes' },
    });
    expect(noMetaRes.status).toBe(200);
    expect(await noMetaRes.json()).toEqual({ metadata: {} });

    // POST: parent metadata overrides child fallback; body frame carries authUser/metadata/validatedInput.
    const postRes = await app.fetch('/ctx/inspect', {
      method: 'POST',
      headers: {
        ...verHeader,
        'content-type': 'application/json',
        'x-vector-checkpoint-auth': 'forged',
        'x-vector-checkpoint-context': forgedContext,
        'x-vector-checkpoint-context-frame': '12',
        'x-vector-checkpoint-route': 'POST /forged/route',
      },
      body: JSON.stringify({ title: 'hello' }),
    });
    expect(postRes.status).toBe(200);
    expect(await postRes.json()).toEqual({
      authUser: { id: 'real-user', scopes: ['read'] },
      metadata: { role: 'parent-meta' },
      validatedInput: { body: { title: 'hello' } },
      content: { title: 'hello' },
      state: {},
      hasCache: false,
      customTopLevel: null,
      controlHeaders: { auth: null, context: null, frame: null, route: null },
    });

    // DELETE with null body exercises `prependFrame(frame, null)` path in forwarder.ts.
    const delRes = await app.fetch('/ctx/empty', { method: 'DELETE', headers: verHeader });
    expect(delRes.status).toBe(200);
    expect(await delRes.json()).toEqual({ deleted: true, content: '', metadata: {} });
  }, 30_000);

  // @behaviour CKPT-CTX-006 CKPT-CTX-007 CKPT-CTX-008
  test('rejects non-serializable context with 500, >12 KiB GET/HEAD context with 413, and forwards >12 KiB POST context via body frame', async () => {
    const bigMeta = { blob: 'x'.repeat(16 * 1024) };
    const cyclic: { id: string; self?: unknown } = { id: 'loop' };
    cyclic.self = cyclic;

    await using app = await startApp({
      routes: [
        route({ method: 'GET', path: '/ctx/inspect', auth: true }, () => ({ from: 'live' })),
        route({ method: 'POST', path: '/ctx/inspect', metadata: bigMeta }, () => ({ from: 'live' })),
        route({ method: 'GET', path: '/ctx/no-meta', metadata: bigMeta }, () => ({ from: 'live' })),
      ],
      config: {
        experimental: { checkpoints: true },
        auth: (ctx) => {
          const kind = ctx.request.headers.get('x-auth-kind');
          if (kind === 'bigint') return { id: 'big', value: 1n };
          if (kind === 'cyclic') return cyclic;
          return { id: 'ok' };
        },
      },
      checkpointGateway: createCheckpointGateway({ storageDir }),
    });

    const verHeader = { 'x-vector-checkpoint-version': versions[mode] };

    // BigInt in authUser -> 500 Failed to serialize checkpoint context.
    const bigIntRes = await app.fetch('/ctx/inspect', { headers: { ...verHeader, 'x-auth-kind': 'bigint' } });
    expect(bigIntRes.status).toBe(500);
    expect(await bigIntRes.json()).toMatchObject({
      error: true,
      message: 'Failed to serialize checkpoint context',
      statusCode: 500,
    });

    // Circular reference in authUser -> 500 Failed to serialize checkpoint context.
    const cyclicRes = await app.fetch('/ctx/inspect', { headers: { ...verHeader, 'x-auth-kind': 'cyclic' } });
    expect(cyclicRes.status).toBe(500);
    expect(await cyclicRes.json()).toMatchObject({
      error: true,
      message: 'Failed to serialize checkpoint context',
      statusCode: 500,
    });

    // >12 KiB context on GET and HEAD -> 413 Checkpoint context too large.
    const largeGet = await app.fetch('/ctx/no-meta', { headers: verHeader });
    expect(largeGet.status).toBe(413);
    expect(await largeGet.json()).toMatchObject({
      error: true,
      message: 'Checkpoint context too large',
      statusCode: 413,
    });

    const largeHead = await app.fetch('/ctx/no-meta', { method: 'HEAD', headers: verHeader });
    expect(largeHead.status).toBe(413);

    // >12 KiB context on POST travels in the body frame and succeeds!
    const largePost = await app.fetch('/ctx/inspect', {
      method: 'POST',
      headers: { ...verHeader, 'content-type': 'application/json' },
      body: JSON.stringify({ title: 'large-ctx-ok' }),
    });
    expect(largePost.status).toBe(200);
    const largePostBody = (await largePost.json()) as { metadata: { blob: string }; content: { title: string } };
    expect(largePostBody.metadata.blob).toHaveLength(16 * 1024);
    expect(largePostBody.content).toEqual({ title: 'large-ctx-ok' });

    // Chunked POST without content-length header (ReadableStream body) also forwards cleanly with body frame.
    const streamBody = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode(JSON.stringify({ title: 'chunked-frame' })));
        controller.close();
      },
    });
    const chunkedPost = await app.fetch('/ctx/inspect', {
      method: 'POST',
      headers: { ...verHeader, 'content-type': 'application/json' },
      body: streamBody,
    });
    expect(chunkedPost.status).toBe(200);
    expect(await chunkedPost.json()).toMatchObject({ content: { title: 'chunked-frame' } });
  }, 30_000);

  // @behaviour CKPT-CTX-003
  test('matches live router on static, :param, :path+, :id.:ext, *, trailing slash, query, cookies, and 1 MB JSON bodies', async () => {
    const liveRoutes = [
      route({ method: 'GET', path: '/parity/static' }, (ctx) => ({
        route: 'static',
        params: ctx.params,
        query: ctx.query,
        cookies: ctx.cookies,
      })),
      route({ method: 'GET', path: '/parity/users/:id' }, (ctx) => ({
        route: 'param',
        params: ctx.params,
        query: ctx.query,
        cookies: ctx.cookies,
      })),
      route({ method: 'GET', path: '/parity/files/:path+' }, (ctx) => ({ route: 'greedy', params: ctx.params })),
      route({ method: 'GET', path: '/parity/doc/:id.:ext' }, (ctx) => ({ route: 'ext', params: ctx.params })),
      route({ method: 'GET', path: '/parity/wild/*' }, (ctx) => ({ route: 'wild', params: ctx.params })),
      route({ method: 'POST', path: '/parity/big', bodyLimit: 2 * 1024 * 1024 }, (ctx) => ({
        size: Array.isArray((ctx.content as { items?: unknown[] })?.items)
          ? (ctx.content as { items: unknown[] }).items.length
          : 0,
        first: (ctx.content as { items?: unknown[] })?.items?.[0] ?? null,
      })),
    ];

    await using app = await startApp({
      routes: liveRoutes,
      config: { experimental: { checkpoints: true }, maxRequestBodySize: 2 * 1024 * 1024 },
      checkpointGateway: createCheckpointGateway({ storageDir }),
    });

    const verHeader = { 'x-vector-checkpoint-version': versions[mode] };
    const paths = [
      '/parity/static?a=1&b=two',
      '/parity/static/?a=1&b=two',
      '/parity/users/alice%20smith?filter=active',
      '/parity/users/42/?filter=active',
      '/parity/files/a/b/c.txt',
      '/parity/doc/report.pdf',
      '/parity/wild/anything/here',
    ];

    for (const path of paths) {
      const headers = { cookie: 'session=abc123; theme=dark' };
      const liveBody = await (await app.fetch(path, { headers })).json();
      const ckptRes = await app.fetch(path, { headers: { ...headers, ...verHeader } });
      expect(ckptRes.status).toBe(200);
      expect(await ckptRes.json()).toEqual(liveBody);
    }

    // 1 MB JSON body forwarded through body frame.
    const bigPayload = { items: Array.from({ length: 1024 }, (_, i) => `item-${i}-${'z'.repeat(1000)}`) };
    const bigRes = await app.fetch('/parity/big', {
      method: 'POST',
      headers: { ...verHeader, 'content-type': 'application/json' },
      body: JSON.stringify(bigPayload),
    });
    expect(bigRes.status).toBe(200);
    expect(await bigRes.json()).toEqual({ size: 1024, first: bigPayload.items[0] });
  }, 30_000);

  // @behaviour CKPT-CTX-009 CKPT-CTX-005
  test('forwards parent development flag to child (error masking, GraphQL introspection, Explorer, and ctx.vector.cache=undefined)', async () => {
    const liveGql = graphql({
      path: '/graphql',
      explorer: 'development',
      schema: createSchema({
        query: { ping: query({ output: z.string(), handler: () => 'live' }) },
      }),
    });
    const liveBoom = route({ method: 'GET', path: '/dev/boom' }, () => {
      throw new Error('live-boom');
    });

    // development: false -> hides internal error details, disables introspection & Explorer even if NODE_ENV=development.
    const prevNodeEnv = process.env.NODE_ENV;
    process.env.NODE_ENV = 'development';
    try {
      await using prodApp = await startApp({
        routes: [liveGql, liveBoom],
        config: { experimental: { checkpoints: true }, development: false },
        checkpointGateway: createCheckpointGateway({ storageDir }),
      });

      const verHeader = { 'x-vector-checkpoint-version': versions[mode] };

      const gqlRes = await prodApp.fetch('/graphql', {
        method: 'POST',
        headers: { ...verHeader, 'content-type': 'application/json' },
        body: JSON.stringify({ query: '{ ping }' }),
      });
      expect(gqlRes.status).toBe(200);
      expect(await gqlRes.json()).toEqual({
        data: { ping: JSON.stringify({ from: 'checkpoint-gql', hasCache: false }) },
      });

      // Introspection blocked when parent development: false.
      const introspect = await prodApp.fetch('/graphql', {
        method: 'POST',
        headers: { ...verHeader, 'content-type': 'application/json' },
        body: JSON.stringify({ query: '{ __schema { queryType { name } } }' }),
      });
      const introspectBody = (await introspect.json()) as { errors?: { extensions?: { code?: string } }[] };
      expect(introspectBody.errors?.[0]?.extensions?.code).toBe('INTROSPECTION_DISABLED');

      // Explorer disabled when parent development: false -> Accept: text/html gets 406 on /graphql.
      const explorerProd = await prodApp.fetch('/graphql', {
        headers: { ...verHeader, accept: 'text/html' },
      });
      expect(explorerProd.status).toBe(406);

      // GraphQL resolver error masked when parent development: false.
      const gqlBoomProd = await prodApp.fetch('/graphql', {
        method: 'POST',
        headers: { ...verHeader, 'content-type': 'application/json' },
        body: JSON.stringify({ query: '{ boom }' }),
      });
      const gqlBoomProdBody = (await gqlBoomProd.json()) as { errors?: { message: string }[] };
      expect(gqlBoomProdBody.errors?.[0]?.message).toBe('Unexpected error.');

      // HTTP route error message masked when parent development: false.
      const boomProd = await prodApp.fetch('/dev/boom', { headers: verHeader });
      expect(boomProd.status).toBe(500);
      const boomProdBody = (await boomProd.json()) as { message: string };
      expect(boomProdBody.message).not.toContain('secret-internal-failure');

      // development: true -> enables introspection and unmasked GraphQL + HTTP errors even when NODE_ENV=production.
      process.env.NODE_ENV = 'production';
      await using devApp = await startApp({
        routes: [liveGql, liveBoom],
        config: { experimental: { checkpoints: true }, development: true },
        checkpointGateway: createCheckpointGateway({ storageDir }),
      });

      const introspectDev = await devApp.fetch('/graphql', {
        method: 'POST',
        headers: { ...verHeader, 'content-type': 'application/json' },
        body: JSON.stringify({ query: '{ __schema { queryType { name } } }' }),
      });
      expect(introspectDev.status).toBe(200);
      expect(await introspectDev.json()).toMatchObject({
        data: { __schema: { queryType: { name: 'Query' } } },
      });

      const gqlBoomDev = await devApp.fetch('/graphql', {
        method: 'POST',
        headers: { ...verHeader, 'content-type': 'application/json' },
        body: JSON.stringify({ query: '{ boom }' }),
      });
      const gqlBoomDevBody = (await gqlBoomDev.json()) as { errors?: { message: string }[] };
      expect(gqlBoomDevBody.errors?.[0]?.message).toBe('gql-secret-failure');

      const boomDev = await devApp.fetch('/dev/boom', { headers: verHeader });
      expect(boomDev.status).toBe(500);
      expect((await boomDev.json()) as { message: string }).toMatchObject({
        message: 'secret-internal-failure',
      });
    } finally {
      if (prevNodeEnv === undefined) {
        delete process.env.NODE_ENV;
      } else {
        process.env.NODE_ENV = prevNodeEnv;
      }
    }
  }, 30_000);

  // @behaviour CKPT-AUTH-002
  test('child rejects direct Unix socket requests (including /_vector/health) with missing or wrong x-vector-checkpoint-auth', async () => {
    await using app = await startApp({
      routes: [route({ method: 'GET', path: '/ctx/no-meta' }, () => ({ ok: true }))],
      config: { experimental: { checkpoints: true } },
      checkpointGateway: createCheckpointGateway({ storageDir }),
    });

    const ver = versions[mode];
    const warm = await app.fetch('/ctx/no-meta', { headers: { 'x-vector-checkpoint-version': ver } });
    expect(warm.status).toBe(200);

    const sockets = await findVersionSockets(storageDir, ver);
    expect(sockets.length).toBeGreaterThanOrEqual(1);
    const socketPath = sockets[0]!;

    // Missing auth header -> 403 on both /_vector/health and route.
    for (const path of ['/_vector/health', '/ctx/no-meta']) {
      const noAuth = await fetch(`http://localhost${path}`, { unix: socketPath } as RequestInit);
      expect(noAuth.status).toBe(403);

      const wrongAuth = await fetch(`http://localhost${path}`, {
        unix: socketPath,
        headers: { 'x-vector-checkpoint-auth': '0'.repeat(64) },
      } as RequestInit);
      expect(wrongAuth.status).toBe(403);
    }
  }, 30_000);
});

describe('legacy checkpoint protocols (readyProtocol < 4)', () => {
  // @behaviour CKPT-AUTH-005
  test('logs a one-time warning when spawning readyProtocol < 4 bundles and supports legacy header context & bare READY', async () => {
    await using app = await startApp({
      routes: [
        route({ method: 'GET', path: '/legacy', metadata: { k: 'v' } }, () => ({ from: 'live' })),
        route({ method: 'POST', path: '/legacy' }, () => ({ from: 'live' })),
      ],
      config: { experimental: { checkpoints: true } },
      checkpointGateway: createCheckpointGateway({ storageDir }),
    });

    // Spawn proto 3, proto 2, and proto 1 (bare READY) sequentially through the same gateway.
    const r3 = await app.fetch('/legacy', { headers: { 'x-vector-checkpoint-version': LEGACY_PROTO3_VERSION } });
    expect(r3.status).toBe(200);

    const r2 = await app.fetch('/legacy', { headers: { 'x-vector-checkpoint-version': LEGACY_PROTO2_VERSION } });
    expect(r2.status).toBe(200);
    expect(await r2.json()).toEqual({ ok: true, hasCtxHeader: true });

    const r1 = await app.fetch('/legacy', { headers: { 'x-vector-checkpoint-version': LEGACY_PROTO1_VERSION } });
    expect(r1.status).toBe(200);

    // Warning logged exactly once across all three legacy spawns.
    const legacyWarnings = app.logs.filter((entry) => entry.level === 'warn' && entry.text.includes('context auth'));
    expect(legacyWarnings).toHaveLength(1);
  }, 30_000);
});
