import { afterAll, beforeAll, describe, expect, it } from 'bun:test';
import { promises as fs } from 'node:fs';
import { join } from 'node:path';
import { CheckpointManager } from '../../../src/checkpoint/manager';
import { Vector } from '../../../src/core/vector';
import { startVector } from '../../../src/start-vector';
import type { StartedVectorApp } from '../../../src/types';
import { makeTempDir } from '../../helpers/tmp';

const repoRoot = join(import.meta.dir, '../../..');
const httpImport = JSON.stringify(join(repoRoot, 'src', 'http.ts'));
const VERSION = '1.0.0';

describe('Checkpoint child route groups integration (Unix socket + parent middleware/auth)', () => {
  let storageDir: string;
  let ckptRoutesDir: string;
  let liveRoutesDir: string;
  let app: StartedVectorApp;

  beforeAll(async () => {
    Vector.resetInstance();
    storageDir = await makeTempDir('vec-ckpt-rg-storage-');
    ckptRoutesDir = await makeTempDir('vec-ckpt-rg-routes-');
    liveRoutesDir = await makeTempDir('vec-ckpt-rg-live-');

    // Checkpoint v1.0.0 routes: exports a multi-method routeGroup + duck-typed group + plain route
    await fs.writeFile(
      join(ckptRoutesDir, 'gql.ts'),
      `
import { route, routeGroup } from ${httpImport};

export const graphql = routeGroup([
  route({ method: 'GET', path: '/gql' }, (ctx) => ({
    source: 'checkpoint',
    method: 'GET',
    authUser: ctx.authUser ?? null,
    metadata: ctx.metadata,
  })),
  route({ method: 'POST', path: '/gql' }, (ctx) => ({
    source: 'checkpoint',
    method: 'POST',
    body: ctx.content,
    authUser: ctx.authUser ?? null,
    metadata: ctx.metadata,
  })),
]);

export const duckGroup = {
  kind: 'vector:route-group',
  routes: [
    route({ method: 'GET', path: '/duck-ckpt', auth: false }, () => ({ source: 'checkpoint-duck', method: 'GET' })),
    route({ method: 'POST', path: '/duck-ckpt', auth: false }, (ctx) => ({
      source: 'checkpoint-duck',
      method: 'POST',
      body: ctx.content,
    })),
  ],
};

export const plain = route({ method: 'GET', path: '/plain-ckpt', auth: false }, () => ({
  source: 'checkpoint-plain',
}));
`,
      'utf-8'
    );

    const manager = new CheckpointManager({ storageDir });
    const manifest = await manager.publish({ version: VERSION, routesDir: ckptRoutesDir });

    expect(manifest.routes.map((r) => `${r.method} ${r.path}`).sort()).toEqual([
      'GET /duck-ckpt',
      'GET /gql',
      'GET /plain-ckpt',
      'POST /duck-ckpt',
      'POST /gql',
    ]);

    // Separate live routesDir to distinguish live responses from checkpoint child responses
    await fs.writeFile(
      join(liveRoutesDir, 'gql.ts'),
      `
import { route, routeGroup } from ${httpImport};

export const graphql = routeGroup([
  route({ method: 'GET', path: '/gql' }, (ctx) => ({
    source: 'live',
    method: 'GET',
    authUser: ctx.authUser ?? null,
    metadata: ctx.metadata,
  })),
  route({ method: 'POST', path: '/gql' }, (ctx) => ({
    source: 'live',
    method: 'POST',
    body: ctx.content,
    authUser: ctx.authUser ?? null,
    metadata: ctx.metadata,
  })),
]);

export const duckGroup = {
  kind: 'vector:route-group',
  routes: [
    route({ method: 'GET', path: '/duck-ckpt', auth: false }, () => ({ source: 'live-duck', method: 'GET' })),
    route({ method: 'POST', path: '/duck-ckpt', auth: false }, (ctx) => ({
      source: 'live-duck',
      method: 'POST',
      body: ctx.content,
    })),
  ],
};

export const plain = route({ method: 'GET', path: '/plain-ckpt', auth: false }, () => ({
  source: 'live-plain',
}));
`,
      'utf-8'
    );

    app = await startVector({
      autoDiscover: true,
      config: {
        port: 0,
        hostname: '127.0.0.1',
        routesDir: liveRoutesDir,
        openapi: false,
        defaults: { route: { auth: true, expose: true } },
        auth: async (ctx) => {
          if (ctx.request.headers.get('authorization') !== 'Bearer ckpt-token') {
            throw new Error('unauthorized');
          }
          return { id: 'ckpt-user', role: 'admin' };
        },
        before: [
          (ctx) => {
            ctx.metadata = { ...ctx.metadata, traceFromParent: 'before-ok' };
          },
        ],
        after: [
          (res) => {
            const copy = new Response(res.body, res);
            copy.headers.set('x-parent-after', 'yes');
            return copy;
          },
        ],
        experimental: { checkpoints: true },
        checkpoint: {
          enabled: true,
          storageDir,
          idleTimeoutMs: 600_000,
        },
      },
    });
  }, 30_000);

  afterAll(async () => {
    if (app) {
      await app.shutdown();
    }
    Vector.resetInstance();
    await fs.rm(storageDir, { recursive: true, force: true });
    await fs.rm(ckptRoutesDir, { recursive: true, force: true });
    await fs.rm(liveRoutesDir, { recursive: true, force: true });
  });

  it('enforces parent auth on both GET and POST group members before forwarding to checkpoint child', async () => {
    const base = `http://127.0.0.1:${app.config.port}`;

    const unauthGet = await fetch(`${base}/gql`, {
      headers: { 'x-vector-checkpoint-version': VERSION },
    });
    expect(unauthGet.status).toBe(401);
    expect(unauthGet.headers.get('x-parent-after')).toBe('yes');

    const unauthPost = await fetch(`${base}/gql`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-vector-checkpoint-version': VERSION,
      },
      body: JSON.stringify({ query: '{ me }' }),
    });
    expect(unauthPost.status).toBe(401);
    expect(unauthPost.headers.get('x-parent-after')).toBe('yes');
  });

  it('serves both GET and POST routeGroup members from the checkpoint child over Unix socket with parent middleware and auth', async () => {
    const base = `http://127.0.0.1:${app.config.port}`;
    const headers = {
      authorization: 'Bearer ckpt-token',
      'x-vector-checkpoint-version': VERSION,
    };

    const getRes = await fetch(`${base}/gql`, { headers });
    expect(getRes.status).toBe(200);
    expect(getRes.headers.get('x-parent-after')).toBe('yes');
    expect(await getRes.json()).toEqual({
      source: 'checkpoint',
      method: 'GET',
      authUser: { id: 'ckpt-user', role: 'admin' },
      metadata: { traceFromParent: 'before-ok' },
    });

    const postRes = await fetch(`${base}/gql`, {
      method: 'POST',
      headers: { ...headers, 'content-type': 'application/json' },
      body: JSON.stringify({ query: '{ version }' }),
    });
    expect(postRes.status).toBe(200);
    expect(postRes.headers.get('x-parent-after')).toBe('yes');
    expect(await postRes.json()).toEqual({
      source: 'checkpoint',
      method: 'POST',
      body: { query: '{ version }' },
      authUser: { id: 'ckpt-user', role: 'admin' },
      metadata: { traceFromParent: 'before-ok' },
    });

    // Unregistered method PUT /gql returns 405
    const putRes = await fetch(`${base}/gql`, { method: 'PUT', headers });
    expect(putRes.status).toBe(405);

    // Without version header, requests hit the live parent handlers
    const liveGet = await fetch(`${base}/gql`, { headers: { authorization: 'Bearer ckpt-token' } });
    expect(liveGet.status).toBe(200);
    expect(await liveGet.json()).toEqual({
      source: 'live',
      method: 'GET',
      authUser: { id: 'ckpt-user', role: 'admin' },
      metadata: { traceFromParent: 'before-ok' },
    });
  });

  it('serves cross-bundle duck-typed routeGroup members and plain routes from the checkpoint child', async () => {
    const base = `http://127.0.0.1:${app.config.port}`;
    const headers = { 'x-vector-checkpoint-version': VERSION };

    const duckGet = await fetch(`${base}/duck-ckpt`, { headers });
    expect(duckGet.status).toBe(200);
    expect(await duckGet.json()).toEqual({ source: 'checkpoint-duck', method: 'GET' });

    const duckPost = await fetch(`${base}/duck-ckpt`, {
      method: 'POST',
      headers: { ...headers, 'content-type': 'application/json' },
      body: JSON.stringify({ ping: true }),
    });
    expect(duckPost.status).toBe(200);
    expect(await duckPost.json()).toEqual({
      source: 'checkpoint-duck',
      method: 'POST',
      body: { ping: true },
    });

    const plainRes = await fetch(`${base}/plain-ckpt`, { headers });
    expect(plainRes.status).toBe(200);
    expect(await plainRes.json()).toEqual({ source: 'checkpoint-plain' });
  });
});
