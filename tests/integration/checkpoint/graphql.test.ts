// GraphQL checkpoint integration in both `js` and `aot` modes through the public API.
// Runs in CI on both graphql@17 and graphql@16.12.0 (`.github/workflows/ci.yml`).
import { beforeAll, describe, expect, test } from 'bun:test';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { getIntrospectionQuery } from 'graphql';
import { createCheckpointGateway } from '../../../src/checkpoint/index';
import { route } from '../../../src/index';
import { startApp } from '../../harness';
import { CHECKPOINT_MODES, type CheckpointMode, publishModePair } from '../../helpers/checkpoint-integration';
import { withTempDir } from '../../helpers/tmp';

const FIXTURE_ROUTES_DIR = join(import.meta.dir, '../../fixtures/graphql-routes');
const AUTH_TOKEN = 'Bearer ckpt-gql-secret';
const AUTH_USER_ID = 'ckpt-user-99';

const workDir = await withTempDir('vec-ckpt-gql-');
const storageDir = join(workDir, 'storage');
let versions: Record<CheckpointMode, string>;

interface GraphQLPayload<TData = Record<string, unknown>> {
  data?: TData | null;
  errors?: Array<{
    message: string;
    extensions?: Record<string, unknown>;
  }>;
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

beforeAll(async () => {
  versions = await publishModePair({
    routesDir: FIXTURE_ROUTES_DIR,
    storageDir,
    baseVersion: '1.0.0',
    cwd: workDir,
  });
}, 120_000);

describe('GraphQL checkpoint bundle invariants', () => {
  test('publishes js and aot manifests and preserves a single graphql-js realm in the js bundle', async () => {
    const jsManifest = JSON.parse(await readFile(join(storageDir, versions.js, 'manifest.json'), 'utf8')) as {
      compileMode?: string;
      entrypoint: string;
    };
    expect(jsManifest.compileMode).toBe('js');
    expect(jsManifest.entrypoint).toBe('checkpoint.js');

    const aotManifest = JSON.parse(await readFile(join(storageDir, versions.aot, 'manifest.json'), 'utf8')) as {
      compileMode?: string;
      entrypoint: string;
    };
    expect(aotManifest.compileMode).toBe('aot');
    expect(aotManifest.entrypoint).toBe(process.platform === 'win32' ? 'checkpoint.exe' : 'checkpoint');

    // C1 single-realm static bundle check: `require('graphql')` inside `require-peer.ts` and
    // `import { GraphQLSchema } from 'graphql'` inside `public.ts` resolve into one graphql-js realm.
    const jsBundleSource = await readFile(join(storageDir, versions.js, jsManifest.entrypoint), 'utf8');
    const schemaTagGetterMatches =
      jsBundleSource.match(/get\s*\[Symbol\.toStringTag\]\s*\(\)\s*\{\s*return\s*["']GraphQLSchema["']\s*\}/g) ?? [];
    expect(schemaTagGetterMatches.length).toBe(1);
    const realmGuardMatches = jsBundleSource.match(/from another module or realm/g) ?? [];
    expect(realmGuardMatches.length).toBe(1);
  });
});

describe.each(CHECKPOINT_MODES)('GraphQL checkpoint runtime (%s)', (mode) => {
  // @behaviour CKPT-CTX-009 CKPT-ROUTE-013
  test('serves auth, DataLoaders, mutations, GET/405, raw GraphQLSchema single-realm, and development=false enforcement', async () => {
    const version = versions[mode];
    const previousNodeEnv = process.env.NODE_ENV;
    // C7 regression setup: NODE_ENV=development in env, but explicit development: false on parent.
    process.env.NODE_ENV = 'development';

    try {
      await using app = await startApp({
        routes: buildLiveSentinelRoutes(),
        config: {
          development: false,
          openapi: false,
          auth: async (ctx) => {
            if (ctx.request.headers.get('authorization') !== AUTH_TOKEN) {
              throw new Error('Unauthorized');
            }
            return { id: AUTH_USER_ID, role: 'admin' };
          },
          experimental: { checkpoints: true },
        },
        checkpointGateway: createCheckpointGateway({ storageDir, idleTimeoutMs: 600_000 }),
      });

      const baseUrl = app.url;
      const authHeaders = { authorization: AUTH_TOKEN };

      // 1. Unauthenticated /graphql is rejected at parent with 401 before forwarding.
      const unauthRes = await postCheckpointGraphQL(baseUrl, '/graphql', version, { query: '{ me }' });
      expect(unauthRes.status).toBe(401);

      // 2. Forwarded authUser (`me`) works inside the checkpoint child.
      const meRes = await postCheckpointGraphQL<{ me: string }>(
        baseUrl,
        '/graphql',
        version,
        { query: '{ me }' },
        authHeaders
      );
      expect(meRes.status).toBe(200);
      expect(meRes.json).toEqual({ data: { me: AUTH_USER_ID } });

      // 3. defineLoaders batching (`posts` + `author` collapses to 1 batch, plus `post(id)` + `author`).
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

      // 4. Raw POST body + variables (`createPost`) + Zod validation.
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

      // 5. GET query succeeds; GET mutation -> 405 with Allow: POST.
      const getQueryRes = await app.fetch(`/graphql?query=${encodeURIComponent('{ me }')}`, {
        headers: { ...authHeaders, 'x-vector-checkpoint-version': version },
      });
      expect(getQueryRes.status).toBe(200);
      expect(await getQueryRes.json()).toEqual({ data: { me: AUTH_USER_ID } });

      const getMutationRes = await app.fetch(
        `/graphql?query=${encodeURIComponent(
          'mutation { createPost(title: "NoGet", body: "Blocked", authorId: "u1") { id } }'
        )}`,
        { headers: { ...authHeaders, 'x-vector-checkpoint-version': version } }
      );
      expect(getMutationRes.status).toBe(405);
      expect(getMutationRes.headers.get('allow')).toBe('POST');

      // 6. C1 runtime verification: raw GraphQLSchema endpoint executes 200 inside the same bundle.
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

      // 7. C7 security regression: development=false overrides NODE_ENV=development in child.
      const introRes = await postCheckpointGraphQL(
        baseUrl,
        '/graphql',
        version,
        { query: getIntrospectionQuery() },
        { ...authHeaders, accept: 'application/graphql-response+json' }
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

      // Explorer disabled in child: Accept: text/html -> 406; distinct /graphql/explorer & assets -> 404.
      const pubHtmlRes = await app.fetch('/graphql-public', {
        headers: { accept: 'text/html', 'x-vector-checkpoint-version': version },
      });
      expect(pubHtmlRes.status).toBe(406);

      const distinctExplorerRes = await app.fetch('/graphql/explorer', {
        headers: { accept: 'text/html', 'x-vector-checkpoint-version': version },
      });
      expect(distinctExplorerRes.status).toBe(404);

      const assetRes = await app.fetch('/graphql/_explorer/0123456789abcdef/explorer.js', {
        headers: { 'x-vector-checkpoint-version': version },
      });
      expect(assetRes.status).toBe(404);
    } finally {
      if (previousNodeEnv === undefined) {
        delete process.env.NODE_ENV;
      } else {
        process.env.NODE_ENV = previousNodeEnv;
      }
    }
  }, 60_000);
});
