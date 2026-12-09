import { afterEach, describe, expect, it } from 'bun:test';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { getVectorInstance, Vector } from '../../src/core/vector';
import { startVector } from '../../src/start-vector';
import { tempDir } from '../helpers/tmp';

const repoRoot = join(import.meta.dir, '../..');
const httpImport = JSON.stringify(join(repoRoot, 'src', 'http.ts'));
const zodImport = JSON.stringify(join(repoRoot, 'node_modules', 'zod', 'index.js'));

afterEach(() => {
  Vector.resetInstance();
});

describe('Route groups integration (autoDiscover + middleware + auth + defaults + duplicates)', () => {
  it('serves GET and POST from routeGroup, returns 405 for PUT, and applies before/after/auth/defaults/validation/cache identically to plain routes', async () => {
    await using tmp = await tempDir('vec-route-groups-int-');
    const root = tmp.path;
    const routesDir = join(root, 'routes');
    await mkdir(routesDir, { recursive: true });

    await writeFile(
      join(routesDir, 'endpoint.ts'),
      `
import { z } from ${zodImport};
import { route, routeGroup } from ${httpImport};

let getHits = 0;

export const multi = routeGroup([
  route(
    { method: 'GET', path: '/x', cache: 60 },
    (ctx) => {
      getHits += 1;
      return {
        method: 'GET',
        user: ctx.authUser?.id ?? null,
        trace: ctx.state.trace ?? null,
        hits: getHits,
      };
    }
  ),
  route(
    {
      method: 'POST',
      path: '/x',
      schema: { input: z.object({ body: z.object({ query: z.string() }) }) },
    },
    (ctx) => ({
      method: 'POST',
      user: ctx.authUser?.id ?? null,
      trace: ctx.state.trace ?? null,
      query: ctx.validatedInput.body.query,
    })
  ),
]);

// Plain route alongside the routeGroup in the same file
export const plain = route({ method: 'GET', path: '/plain' }, (ctx) => ({
  plain: true,
  user: ctx.authUser?.id ?? null,
  trace: ctx.state.trace ?? null,
}));

// Cross-bundle duck-typed group (e.g. from vector-framework/graphql)
export const crossBundle = {
  kind: 'vector:route-group',
  routes: [
    route({ method: 'GET', path: '/gql', auth: false }, (ctx) => ({
      bundle: 'external',
      method: 'GET',
      trace: ctx.state.trace ?? null,
    })),
    route({ method: 'POST', path: '/gql', auth: false }, (ctx) => ({
      bundle: 'external',
      method: 'POST',
      body: ctx.content,
      trace: ctx.state.trace ?? null,
    })),
  ],
};
`
    );

    const cacheStore = new Map<string, unknown>();
    const app = await startVector({
      autoDiscover: true,
      config: {
        port: 0,
        hostname: '127.0.0.1',
        routesDir,
        defaults: { route: { auth: true, expose: true } },
        auth: async (ctx) => {
          if (ctx.request.headers.get('authorization') !== 'Bearer valid') {
            throw new Error('denied');
          }
          return { id: 'user-42' };
        },
        cache: async (key, factory) => {
          if (cacheStore.has(key)) {
            return cacheStore.get(key);
          }
          const value = await factory();
          cacheStore.set(key, value);
          return value;
        },
        before: [
          (ctx) => {
            if (ctx.request.headers.get('x-block') === '1') {
              return new Response('blocked', { status: 418 });
            }
            ctx.state.trace = 'mw-trace';
            return undefined;
          },
        ],
        after: [
          (res) => {
            const copy = new Response(res.body, res);
            copy.headers.set('x-after', 'applied');
            return copy;
          },
        ],
        openapi: { enabled: true },
      },
    });

    const base = `http://127.0.0.1:${app.config.port}`;
    try {
      // Unauthenticated requests to both group members and plain route are rejected (defaults.route.auth = true)
      const unauthGet = await fetch(`${base}/x`);
      expect(unauthGet.status).toBe(401);
      expect(unauthGet.headers.get('x-after')).toBe('applied');

      const unauthPost = await fetch(`${base}/x`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ query: '{ hi }' }),
      });
      expect(unauthPost.status).toBe(401);
      expect(unauthPost.headers.get('x-after')).toBe('applied');

      const unauthPlain = await fetch(`${base}/plain`);
      expect(unauthPlain.status).toBe(401);

      // `before` short-circuit applies to group members too
      const blocked = await fetch(`${base}/x`, { headers: { 'x-block': '1' } });
      expect(blocked.status).toBe(418);
      expect(blocked.headers.get('x-after')).toBe('applied');

      // Authenticated GET /x succeeds and caches
      const authHeaders = { authorization: 'Bearer valid' };
      const get1 = await fetch(`${base}/x`, { headers: authHeaders });
      expect(get1.status).toBe(200);
      expect(get1.headers.get('x-after')).toBe('applied');
      expect(await get1.json()).toEqual({ method: 'GET', user: 'user-42', trace: 'mw-trace', hits: 1 });

      const get2 = await fetch(`${base}/x`, { headers: authHeaders });
      expect(get2.status).toBe(200);
      expect(await get2.json()).toEqual({ method: 'GET', user: 'user-42', trace: 'mw-trace', hits: 1 });

      // Authenticated POST /x runs validation + before + auth + after
      const badPost = await fetch(`${base}/x`, {
        method: 'POST',
        headers: { ...authHeaders, 'content-type': 'application/json' },
        body: JSON.stringify({ query: 123 }),
      });
      expect(badPost.status).toBe(422);
      expect(badPost.headers.get('x-after')).toBe('applied');

      const goodPost = await fetch(`${base}/x`, {
        method: 'POST',
        headers: { ...authHeaders, 'content-type': 'application/json' },
        body: JSON.stringify({ query: '{ ping }' }),
      });
      expect(goodPost.status).toBe(200);
      expect(goodPost.headers.get('x-after')).toBe('applied');
      expect(await goodPost.json()).toEqual({
        method: 'POST',
        user: 'user-42',
        trace: 'mw-trace',
        query: '{ ping }',
      });

      // Unregistered method PUT /x returns 405 with Allow header listing GET and POST
      const putRes = await fetch(`${base}/x`, { method: 'PUT', headers: authHeaders });
      expect(putRes.status).toBe(405);
      const allow = putRes.headers.get('allow') ?? '';
      expect(allow).toContain('GET');
      expect(allow).toContain('POST');

      // Plain route in the same file works identically
      const plainRes = await fetch(`${base}/plain`, { headers: authHeaders });
      expect(plainRes.status).toBe(200);
      expect(plainRes.headers.get('x-after')).toBe('applied');
      expect(await plainRes.json()).toEqual({ plain: true, user: 'user-42', trace: 'mw-trace' });

      // Cross-bundle duck-typed group works with explicit `auth: false` override
      const gqlGet = await fetch(`${base}/gql`);
      expect(gqlGet.status).toBe(200);
      expect(gqlGet.headers.get('x-after')).toBe('applied');
      expect(await gqlGet.json()).toEqual({ bundle: 'external', method: 'GET', trace: 'mw-trace' });

      const gqlPost = await fetch(`${base}/gql`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ query: '{ me }' }),
      });
      expect(gqlPost.status).toBe(200);
      expect(await gqlPost.json()).toEqual({
        bundle: 'external',
        method: 'POST',
        body: { query: '{ me }' },
        trace: 'mw-trace',
      });

      // OpenAPI spec documents both GET and POST on /x and /gql
      const specRes = await fetch(`${base}/openapi.json`);
      expect(specRes.status).toBe(200);
      const spec = (await specRes.json()) as { paths: Record<string, Record<string, unknown>> };
      expect(Object.keys(spec.paths['/x'] ?? {}).sort()).toEqual(['get', 'post']);
      expect(Object.keys(spec.paths['/gql'] ?? {}).sort()).toEqual(['get', 'post']);
      expect(Object.keys(spec.paths['/plain'] ?? {}).sort()).toEqual(['get']);
    } finally {
      await app.shutdown();
    }
  });

  it('applies identical duplicate-route handling for duplicates inside a group and colliding with plain routes', async () => {
    await using tmp = await tempDir('vec-route-groups-dup-');
    const root = tmp.path;
    const routesDir = join(root, 'routes');
    await mkdir(routesDir, { recursive: true });

    await writeFile(
      join(routesDir, 'duplicates.ts'),
      `
import { route, routeGroup } from ${httpImport};

export const withinGroup = routeGroup([
  route({ method: 'GET', path: '/dup-in-group', deprecated: false }, () => ({ version: 'first' })),
  route({ method: 'get', path: '/dup-in-group', deprecated: true }, () => ({ version: 'second' })),
]);

// Named ESM exports enumerate lexicographically: aPlainFirst registers before bGroupSecond.
export const aPlainFirst = route({ method: 'POST', path: '/dup-cross' }, () => ({ winner: 'plain' }));

export const bGroupSecond = routeGroup([
  route({ method: 'POST', path: '/dup-cross' }, () => ({ winner: 'group' })),
]);
`
    );

    const app = await startVector({
      autoDiscover: true,
      config: {
        port: 0,
        hostname: '127.0.0.1',
        routesDir,
        openapi: false,
      },
    });

    const base = `http://127.0.0.1:${app.config.port}`;
    try {
      const definitions = getVectorInstance().getRouter().getRouteDefinitions();
      expect(definitions).toHaveLength(2);
      expect(definitions.map((d) => `${d.method} ${d.path}`).sort()).toEqual(['GET /dup-in-group', 'POST /dup-cross']);

      const dupInGroupDef = definitions.find((d) => d.path === '/dup-in-group');
      expect(dupInGroupDef?.options.deprecated).toBe(true);

      const inGroupRes = await fetch(`${base}/dup-in-group`);
      expect(inGroupRes.status).toBe(200);
      expect(await inGroupRes.json()).toEqual({ version: 'second' });

      const crossRes = await fetch(`${base}/dup-cross`, { method: 'POST' });
      expect(crossRes.status).toBe(200);
      expect(await crossRes.json()).toEqual({ winner: 'group' });
    } finally {
      await app.shutdown();
    }
  });

  it('fails fast at startup when a group member has auth enabled (directly or via defaults.route) without an auth handler', async () => {
    await using tmp = await tempDir('vec-route-groups-noauth-');
    const root = tmp.path;
    const routesDir = join(root, 'routes');
    await mkdir(routesDir, { recursive: true });

    await writeFile(
      join(routesDir, 'protected-group.ts'),
      `
import { route, routeGroup } from ${httpImport};

export const secured = routeGroup([
  route({ method: 'GET', path: '/sec', auth: false }, () => ({ open: true })),
  route({ method: 'POST', path: '/sec', auth: true }, () => ({ closed: true })),
]);
`
    );

    await expect(
      startVector({
        autoDiscover: true,
        config: {
          port: 0,
          hostname: '127.0.0.1',
          routesDir,
          openapi: false,
        },
      })
    ).rejects.toThrow('Route POST /sec has auth enabled but no auth handler is configured');
  });
});
