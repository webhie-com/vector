import { describe, expect, it } from 'bun:test';
import { promises as fs } from 'node:fs';
import { join } from 'node:path';
import { getIntrospectionQuery } from 'graphql';
import { CheckpointManager } from '../../../src/checkpoint/manager';
import { Vector } from '../../../src/core/vector';
import { route } from '../../../src/http';
import { startVector } from '../../../src/start-vector';
import type { StartedVectorApp } from '../../../src/types';
import { makeTempDir } from '../../helpers/tmp';

const FIXTURE_ROUTES_DIR = join(import.meta.dir, '../../fixtures/graphql-routes');
const AUTH_TOKEN = 'Bearer ckpt-gql-secret';
const AUTH_USER_ID = 'ckpt-user-99';

interface GraphQLPayload<TData = Record<string, unknown>> {
  data?: TData | null;
  errors?: Array<{
    message: string;
    extensions?: Record<string, unknown>;
  }>;
}

async function waitForReady(baseUrl: string, timeoutMs = 15_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`${baseUrl}/__ready__`);
      await res.body?.cancel();
      return;
    } catch {
      await Bun.sleep(20);
    }
  }
  throw new Error(`Checkpoint parent server at ${baseUrl} did not become ready within ${timeoutMs}ms`);
}

function buildLiveSentinelRoutes() {
  const sentinel = () => Response.json({ error: 'unexpected live fallback' }, { status: 599 });
  return [
    route(
      { method: 'GET', path: '/graphql', auth: true, rawRequest: true, rawResponse: true, validate: false },
      sentinel
    ),
    route(
      { method: 'POST', path: '/graphql', auth: true, rawRequest: true, rawResponse: true, validate: false },
      sentinel
    ),
    route(
      { method: 'GET', path: '/graphql/explorer', auth: false, rawRequest: true, rawResponse: true, validate: false },
      sentinel
    ),
    route(
      {
        method: 'GET',
        path: '/graphql/_explorer/:hash/:file',
        auth: false,
        rawRequest: true,
        rawResponse: true,
        validate: false,
      },
      sentinel
    ),
    route(
      { method: 'GET', path: '/graphql-public', auth: false, rawRequest: true, rawResponse: true, validate: false },
      sentinel
    ),
    route(
      { method: 'POST', path: '/graphql-public', auth: false, rawRequest: true, rawResponse: true, validate: false },
      sentinel
    ),
    route(
      {
        method: 'GET',
        path: '/graphql-public/_explorer/:hash/:file',
        auth: false,
        rawRequest: true,
        rawResponse: true,
        validate: false,
      },
      sentinel
    ),
    route(
      { method: 'GET', path: '/graphql-raw', auth: false, rawRequest: true, rawResponse: true, validate: false },
      sentinel
    ),
    route(
      { method: 'POST', path: '/graphql-raw', auth: false, rawRequest: true, rawResponse: true, validate: false },
      sentinel
    ),
  ];
}

async function postCheckpointGraphQL<TData = Record<string, unknown>>(
  baseUrl: string,
  path: string,
  version: string,
  body: Record<string, unknown>,
  headers: Record<string, string> = {}
): Promise<{ status: number; headers: Headers; json: GraphQLPayload<TData> }> {
  const response = await fetch(`${baseUrl}${path}`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-vector-checkpoint-version': version,
      ...headers,
    },
    body: JSON.stringify(body),
  });
  const json = (await response.json()) as GraphQLPayload<TData>;
  return { status: response.status, headers: response.headers, json };
}

describe('GraphQL checkpoint integration (compileMode: "js" & "aot")', () => {
  it('publishes and serves GraphQL checkpoints in both js and aot modes with C1 single-realm identity and C7 development=false enforcement', async () => {
    const storageDir = await makeTempDir('vec-ckpt-gql-storage-');
    const previousNodeEnv = process.env.NODE_ENV;
    let app: StartedVectorApp | null = null;

    try {
      const manager = new CheckpointManager({ storageDir });

      // Publish the same GraphQL fixture routesDir in BOTH 'js' and 'aot' modes.
      const jsVersion = '1.0.0-js';
      const aotVersion = '1.0.0-aot';

      const jsManifest = await manager.publish({
        version: jsVersion,
        routesDir: FIXTURE_ROUTES_DIR,
        compileMode: 'js',
      });
      expect(jsManifest.compileMode).toBe('js');
      expect(jsManifest.entrypoint).toBe('checkpoint.js');

      const aotManifest = await manager.publish({
        version: aotVersion,
        routesDir: FIXTURE_ROUTES_DIR,
        compileMode: 'aot',
      });
      expect(aotManifest.compileMode).toBe('aot');
      expect(aotManifest.entrypoint).toBe(process.platform === 'win32' ? 'checkpoint.exe' : 'checkpoint');

      // C1 single-realm static bundle verification on the built 'js' checkpoint bundle:
      // `require('graphql')` inside `src/graphql/require-peer.ts` and `import { GraphQLSchema } from 'graphql'`
      // inside `public.ts` MUST resolve into ONE bundled `graphql-js` realm (exactly one GraphQLSchema
      // Symbol.toStringTag definition and one graphql-js realm guard).
      const jsBundlePath = join(manager.versionDir(jsVersion), jsManifest.entrypoint);
      const jsBundleSource = await fs.readFile(jsBundlePath, 'utf-8');
      const schemaTagGetterMatches =
        jsBundleSource.match(/get\s*\[Symbol\.toStringTag\]\s*\(\)\s*\{\s*return\s*["']GraphQLSchema["']\s*\}/g) ?? [];
      expect(schemaTagGetterMatches.length).toBe(1);
      const realmGuardMatches = jsBundleSource.match(/from another module or realm/g) ?? [];
      expect(realmGuardMatches.length).toBe(1);

      // C7 regression setup: explicitly set NODE_ENV=development in the parent environment,
      // while configuring explicit `config.development: false` on the Vector server!
      // The parent MUST forward `VECTOR_CHECKPOINT_DEVELOPMENT='false'` so checkpoint children
      // enforce production mode instead of inheriting NODE_ENV=development.
      process.env.NODE_ENV = 'development';
      Vector.resetInstance();

      app = await startVector({
        routes: buildLiveSentinelRoutes(),
        config: {
          port: 0,
          hostname: '127.0.0.1',
          development: false,
          openapi: false,
          auth: async (ctx) => {
            if (ctx.request.headers.get('authorization') !== AUTH_TOKEN) {
              throw new Error('Unauthorized');
            }
            return { id: AUTH_USER_ID, role: 'admin' };
          },
          experimental: { checkpoints: true },
          checkpoint: {
            enabled: true,
            storageDir,
            idleTimeoutMs: 600_000,
          },
        },
      });

      const baseUrl = `http://127.0.0.1:${app.config.port}`;
      await waitForReady(baseUrl);

      for (const version of [jsVersion, aotVersion] as const) {
        const authHeaders = { authorization: AUTH_TOKEN };

        // 1. Unauthenticated /graphql is rejected at parent with 401 before forwarding
        const unauthRes = await postCheckpointGraphQL(baseUrl, '/graphql', version, { query: '{ me }' });
        expect(unauthRes.status).toBe(401);

        // 2. Forwarded authUser (`me`) works inside the checkpoint child
        const meRes = await postCheckpointGraphQL<{ me: string }>(
          baseUrl,
          '/graphql',
          version,
          { query: '{ me }' },
          authHeaders
        );
        expect(meRes.status).toBe(200);
        expect(meRes.json).toEqual({ data: { me: AUTH_USER_ID } });

        // 3. defineLoaders batching (`posts` + `author` collapses to 1 batch, plus `post(id)` + `author`)
        const postsRes = await postCheckpointGraphQL<{
          posts: Array<{ id: string; title: string; author: { id: string; name: string } | null }>;
        }>(baseUrl, '/graphql', version, { query: '{ posts { id title author { id name } } }' }, authHeaders);
        expect(postsRes.status).toBe(200);
        expect(postsRes.json.errors).toBeUndefined();
        expect(postsRes.json.data?.posts).toEqual([
          { id: 'p1', title: 'First Post', author: { id: 'u1', name: 'Alice' } },
          { id: 'p2', title: 'Second Post', author: { id: 'u2', name: 'Bob' } },
          { id: 'p3', title: 'Third Post', author: { id: 'u1', name: 'Alice' } },
        ]);

        const statsRes = await postCheckpointGraphQL<{
          loaderStats: { userBatches: number; lastUserBatch: string[] };
        }>(baseUrl, '/graphql', version, { query: '{ loaderStats { userBatches lastUserBatch } }' }, authHeaders);
        expect(statsRes.status).toBe(200);
        expect(statsRes.json.data?.loaderStats.userBatches).toBe(1);
        expect(statsRes.json.data?.loaderStats.lastUserBatch).toEqual(['u1', 'u2']);

        const singlePostRes = await postCheckpointGraphQL<{
          post: { id: string; title: string; author: { id: string; name: string } };
        }>(
          baseUrl,
          '/graphql',
          version,
          {
            query: 'query($id: ID!) { post(id: $id) { id title author { id name } } }',
            variables: { id: 'p2' },
          },
          authHeaders
        );
        expect(singlePostRes.status).toBe(200);
        expect(singlePostRes.json).toEqual({
          data: {
            post: {
              id: 'p2',
              title: 'Second Post',
              author: { id: 'u2', name: 'Bob' },
            },
          },
        });

        // 4. Raw POST body + variables (`createPost`) + Zod validation
        const createRes = await postCheckpointGraphQL<{
          createPost: { id: string; title: string; body: string; author: { id: string; name: string } };
        }>(
          baseUrl,
          '/graphql',
          version,
          {
            query: `mutation Create($title: String!, $body: String!, $authorId: ID!) {
              createPost(title: $title, body: $body, authorId: $authorId) {
                id
                title
                body
                author { id name }
              }
            }`,
            operationName: 'Create',
            variables: {
              title: `Post from ${version}`,
              body: 'Forwarded body frame',
              authorId: 'u1',
            },
          },
          authHeaders
        );
        expect(createRes.status).toBe(200);
        expect(createRes.json.errors).toBeUndefined();
        expect(createRes.json.data?.createPost).toEqual({
          id: 'p4',
          title: `Post from ${version}`,
          body: 'Forwarded body frame',
          author: { id: 'u1', name: 'Alice' },
        });

        // 5. GET query succeeds; GET mutation -> 405 with Allow: POST
        const getQueryRes = await fetch(`${baseUrl}/graphql?query=${encodeURIComponent('{ me }')}`, {
          headers: {
            ...authHeaders,
            'x-vector-checkpoint-version': version,
          },
        });
        expect(getQueryRes.status).toBe(200);
        expect(await getQueryRes.json()).toEqual({ data: { me: AUTH_USER_ID } });

        const getMutationRes = await fetch(
          `${baseUrl}/graphql?query=${encodeURIComponent(
            'mutation { createPost(title: "NoGet", body: "Blocked", authorId: "u1") { id } }'
          )}`,
          {
            headers: {
              ...authHeaders,
              'x-vector-checkpoint-version': version,
            },
          }
        );
        expect(getMutationRes.status).toBe(405);
        expect(getMutationRes.headers.get('allow')).toBe('POST');

        // 6. C1 runtime verification: raw GraphQLSchema endpoint executes 200 inside the same bundle
        const rawRes = await postCheckpointGraphQL<{ rawHello: string; rawRealm: string }>(
          baseUrl,
          '/graphql-raw',
          version,
          { query: '{ rawHello(name: "realm") rawRealm }' }
        );
        expect(rawRes.status).toBe(200);
        expect(rawRes.json).toEqual({
          data: { rawHello: 'raw:realm', rawRealm: 'raw-graphql-schema-ok' },
        });

        // 7. C7 security regression: NODE_ENV=development in env, but parent has config.development: false
        //    -> child MUST enforce production mode via VECTOR_CHECKPOINT_DEVELOPMENT='false'!
        const introRes = await postCheckpointGraphQL(
          baseUrl,
          '/graphql',
          version,
          { query: getIntrospectionQuery() },
          {
            ...authHeaders,
            accept: 'application/graphql-response+json',
          }
        );
        expect(introRes.status).toBe(400);
        expect(introRes.json.errors?.some((e) => e.extensions?.code === 'INTROSPECTION_DISABLED')).toBe(true);

        const pubIntroRes = await postCheckpointGraphQL(
          baseUrl,
          '/graphql-public',
          version,
          { query: '{ __schema { queryType { name } } }' },
          { accept: 'application/graphql-response+json' }
        );
        expect(pubIntroRes.status).toBe(400);
        expect(pubIntroRes.json.errors?.[0]?.extensions?.code).toBe('INTROSPECTION_DISABLED');

        const boomRes = await postCheckpointGraphQL(baseUrl, '/graphql', version, { query: '{ boom }' }, authHeaders);
        expect(boomRes.status).toBe(200);
        expect(boomRes.json.errors?.[0]?.message).toBe('Unexpected error.');
        expect(boomRes.json.errors?.[0]?.message).not.toContain('db secret failure');

        const pubBoomRes = await postCheckpointGraphQL(baseUrl, '/graphql-public', version, { query: '{ boom }' });
        expect(pubBoomRes.status).toBe(200);
        expect(pubBoomRes.json.errors?.[0]?.message).toBe('Unexpected error.');

        // Explorer disabled in child: Accept: text/html -> 406; distinct /graphql/explorer & assets -> 404
        const pubHtmlRes = await fetch(`${baseUrl}/graphql-public`, {
          headers: {
            accept: 'text/html',
            'x-vector-checkpoint-version': version,
          },
        });
        expect(pubHtmlRes.status).toBe(406);

        const distinctExplorerRes = await fetch(`${baseUrl}/graphql/explorer`, {
          headers: {
            accept: 'text/html',
            'x-vector-checkpoint-version': version,
          },
        });
        expect(distinctExplorerRes.status).toBe(404);

        const assetRes = await fetch(`${baseUrl}/graphql/_explorer/0123456789abcdef/explorer.js`, {
          headers: {
            'x-vector-checkpoint-version': version,
          },
        });
        expect(assetRes.status).toBe(404);
      }
    } finally {
      if (previousNodeEnv === undefined) {
        delete process.env.NODE_ENV;
      } else {
        process.env.NODE_ENV = previousNodeEnv;
      }
      if (app) {
        await app.shutdown().catch(() => {});
      }
      Vector.resetInstance();
      await fs.rm(storageDir, { recursive: true, force: true }).catch(() => {});
    }
  }, 120_000);
});
