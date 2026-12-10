// HEAD on routes served from a checkpoint, on the wire (VEC-143), in both js and aot modes.
// Written against the public surface: `vector-framework` (src/index.ts) through the harness, and the
// `vector` CLI run as a real process to publish the checkpoints.
import { beforeAll, describe, expect, test } from 'bun:test';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { gunzipSync } from 'node:zlib';
import { route } from '../../../src/index';
import { type RouterKind, routerMatrix, startApp } from '../../harness';
import {
  CHECKPOINT_MODES,
  type CheckpointMode,
  publishModePair,
  VECTOR_IMPORT,
} from '../../helpers/checkpoint-integration';
import { withTempDir } from '../../helpers/tmp';
import { expectWireHeadLikeGet, wireHeader, wireRequest } from '../../helpers/wire';

const GZIPPED_TEXT = 'served from the checkpoint ✓ '.repeat(20);
const workDir = await withTempDir('vec-ckpt-head-');
const storageDir = join(workDir, 'storage');
let versions: Record<CheckpointMode, string>;

/**
 * The route `base` registers as, and the request path that reaches `router`. The child splits its
 * routes the same way: the trailing slash of the `js` path takes it to the child's fallback matcher.
 */
function on(base: string, router: RouterKind) {
  const variant = routerMatrix(base).find((v) => v.method === 'HEAD' && v.router === router)!;
  return { route: variant.route, path: variant.path('1') };
}

beforeAll(async () => {
  const routesDir = join(workDir, 'routes');
  await mkdir(routesDir, { recursive: true });
  await writeFile(
    join(routesDir, 'head.ts'),
    `import { gzipSync } from 'node:zlib';
import { APIError, route } from ${VECTOR_IMPORT};

export const json = route({ method: 'GET', path: '/json/:id' }, (ctx) => ({
  source: 'checkpoint',
  id: ctx.params.id,
  letters: ['α', 'β', '✓'],
}));
export const gzip = route({ method: 'GET', path: '/gzip/:id', rawResponse: true }, () =>
  new Response(gzipSync(${JSON.stringify(GZIPPED_TEXT)}), {
    headers: { 'content-type': 'text/plain; charset=utf-8', 'content-encoding': 'gzip' },
  }));
export const boom = route({ method: 'GET', path: '/boom/:id' }, () => {
  throw new Error('boom');
});
export const missing = route({ method: 'GET', path: '/missing/:id' }, () => {
  throw APIError.notFound('no such item');
});
export const cached = route({ method: 'GET', path: '/cached/:id' }, (ctx) => ({
  source: 'checkpoint',
  id: ctx.params.id,
  cached: true,
}));
export const stream = route({ method: 'GET', path: '/stream/:id', rawResponse: true }, () => {
  const encoder = new TextEncoder();
  const body = new ReadableStream({
    start(controller) {
      for (const chunk of ['a', 'bc', 'déf ✓']) controller.enqueue(encoder.encode(chunk));
      controller.close();
    },
  });
  return new Response(body, { headers: { 'content-type': 'text/plain; charset=utf-8', 'x-served-from': 'checkpoint' } });
});
`
  );
  versions = await publishModePair({ routesDir, storageDir, baseVersion: '1.0.0', cwd: workDir });
}, 120_000);

describe.each(CHECKPOINT_MODES)('HEAD on a %s checkpoint', (mode) => {
  describe.each(['native', 'js'] as const)('%s router', (router) => {
    // @behaviour CKPT-ROUTE-017 CKPT-ROUTE-002
    test('the checkpoint GET status, headers and Content-Length, gzip or not, and no body', async () => {
      const version = versions[mode];
      const live = (base: string, extra: Partial<Parameters<typeof route>[0]> = {}) =>
        route({ method: 'GET', path: on(base, router).route, ...extra }, () => ({ source: 'live' }));
      await using app = await startApp({
        entry: 'root',
        routes: [
          live('/json'),
          live('/gzip'),
          live('/boom'),
          live('/missing'),
          live('/cached', { cache: 60 }),
          live('/stream'),
        ],
        config: { experimental: { checkpoints: true }, checkpoint: { storageDir } },
      });

      // Cold HEAD on a cached checkpoint route must not poison the shared GET cache with an empty
      // body, and a warm HEAD after GET must keep matching GET's Content-Length (VEC-143).
      const cachedUrl = `${app.url}${on('/cached', router).path}`;
      const ckptHeaders = { 'x-vector-checkpoint-version': version };
      const coldHead = await wireRequest(cachedUrl, 'HEAD', ckptHeaders);
      const cachedGet = await wireRequest(cachedUrl, 'GET', ckptHeaders);
      const warmHead = await wireRequest(cachedUrl, 'HEAD', ckptHeaders);
      expect(cachedGet.status).toBe(200);
      expect(JSON.parse(cachedGet.body.toString())).toEqual({ source: 'checkpoint', id: '1', cached: true });
      for (const head of [coldHead, warmHead]) {
        expect(head.status).toBe(200);
        expect(head.body).toHaveLength(0);
        expect([null, String(cachedGet.body.length)]).toContain(wireHeader(head, 'content-length'));
      }

      for (const encoding of ['identity', 'gzip']) {
        const headers = { 'x-vector-checkpoint-version': version, 'accept-encoding': encoding };
        const head = (base: string) => expectWireHeadLikeGet(`${app.url}${on(base, router).path}`, headers);

        const json = await head('/json');
        expect(json.get.status).toBe(200);
        expect(JSON.parse(json.get.body.toString())).toEqual({
          source: 'checkpoint',
          id: '1',
          letters: ['α', 'β', '✓'],
        });

        // A compressed body passes through as the child sent it, so HEAD reports the gzipped length.
        const gzip = await head('/gzip');
        expect(gzip.get.status).toBe(200);
        expect(wireHeader(gzip.get, 'content-encoding')).toBe('gzip');
        expect(gunzipSync(gzip.get.body).toString()).toBe(GZIPPED_TEXT);

        const boom = await head('/boom');
        expect(boom.get.status).toBe(500);
        expect(JSON.parse(boom.get.body.toString())).toMatchObject({ error: true, statusCode: 500 });

        const missing = await head('/missing');
        expect(missing.get.status).toBe(404);
        expect(JSON.parse(missing.get.body.toString())).toMatchObject({ message: 'no such item' });

        // A streamed body is not read to measure it: its HEAD may have no Content-Length, but never `0`.
        const stream = await head('/stream');
        expect(stream.get.status).toBe(200);
        expect(wireHeader(stream.get, 'x-served-from')).toBe('checkpoint');
      }
    }, 30_000);
  });
});
