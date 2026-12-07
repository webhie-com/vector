import { describe, expect, it } from 'bun:test';
import { join } from 'node:path';
import { getIntrospectionQuery, parse } from 'graphql';
import { Vector } from '../../../src/core/vector';
import { startVector } from '../../../src/start-vector';
import type { StartedVectorApp, StartVectorOptions } from '../../../src/types';
import { getLoaderBatchLog, api as graphqlApi, resetGraphQLFixtureState } from '../../fixtures/graphql-routes/graphql';
import { hiddenApi, publicApi, rawApi } from '../../fixtures/graphql-routes/public';

const FIXTURE_ROUTES_DIR = join(import.meta.dir, '../../fixtures/graphql-routes');
const AUTH_TOKEN = 'Bearer valid-gql-token';
const AUTH_USER_ID = 'user-42';
const ALLOWED_ORIGIN = 'https://gql-client.example';

interface GraphQLPayload<TData = Record<string, unknown>> {
  data?: TData | null;
  errors?: Array<{
    message: string;
    extensions?: Record<string, unknown>;
    path?: Array<string | number>;
  }>;
}

interface OpenAPISpec {
  paths: Record<
    string,
    {
      get?: {
        tags?: string[];
        parameters?: Array<{ name: string; in: string }>;
      };
      post?: {
        tags?: string[];
        requestBody?: {
          required?: boolean;
          content?: Record<string, unknown>;
        };
      };
    }
  >;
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
  throw new Error(`GraphQL server at ${baseUrl} did not become ready within ${timeoutMs}ms`);
}

async function postGraphQL<TData = Record<string, unknown>>(
  baseUrl: string,
  path: string,
  body: Record<string, unknown>,
  headers: Record<string, string> = {}
): Promise<{ status: number; headers: Headers; json: GraphQLPayload<TData> }> {
  const response = await fetch(`${baseUrl}${path}`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      ...headers,
    },
    body: JSON.stringify(body),
  });
  const json = (await response.json()) as GraphQLPayload<TData>;
  return { status: response.status, headers: response.headers, json };
}

function extractAssetUrls(html: string): { jsUrl: string; cssUrl: string } {
  const jsMatch = /<script[^>]+src="([^"]+explorer\.js)"/.exec(html);
  const cssMatch = /<link[^>]+href="([^"]+explorer\.css)"/.exec(html);
  if (!jsMatch?.[1] || !cssMatch?.[1]) {
    throw new Error('Could not extract Explorer asset URLs from HTML shell');
  }
  return { jsUrl: jsMatch[1], cssUrl: cssMatch[1] };
}

async function withGraphQLServer<T>(
  mode: 'autoDiscover' | 'static',
  options: { development: boolean },
  fn: (ctx: { app: StartedVectorApp; baseUrl: string; beforeHits: string[] }) => Promise<T>
): Promise<T> {
  Vector.resetInstance();
  resetGraphQLFixtureState();
  const beforeHits: string[] = [];

  const baseConfig: NonNullable<StartVectorOptions['config']> = {
    port: 0,
    hostname: '127.0.0.1',
    development: options.development,
    cors: {
      origin: ALLOWED_ORIGIN,
      credentials: true,
      allowHeaders: ['Content-Type', 'Authorization', 'Accept'],
      allowMethods: ['GET', 'POST', 'OPTIONS'],
    },
    openapi: {
      enabled: true,
      path: '/openapi.json',
      info: { title: 'Vector GraphQL Integration', version: '1.0.0' },
    },
    auth: async (ctx) => {
      if (ctx.request.headers.get('authorization') !== AUTH_TOKEN) {
        throw new Error('Unauthorized');
      }
      return { id: AUTH_USER_ID, role: 'member' };
    },
    before: [
      (ctx) => {
        const pathname = new URL(ctx.request.url).pathname;
        beforeHits.push(`${ctx.request.method}:${pathname}`);
        // Soft-auth for public routes (e.g. /graphql-public field-level auth: true)
        if (ctx.request.headers.get('authorization') === AUTH_TOKEN) {
          ctx.authUser = { id: AUTH_USER_ID, role: 'member' };
        }
      },
    ],
    after: [
      (res) => {
        const next = new Response(res.body, res);
        next.headers.set('x-vector-after', 'graphql-ok');
        return next;
      },
    ],
  };

  const app =
    mode === 'autoDiscover'
      ? await startVector({
          autoDiscover: true,
          config: {
            ...baseConfig,
            routesDir: FIXTURE_ROUTES_DIR,
          },
        })
      : await startVector({
          routes: [graphqlApi, publicApi, rawApi, hiddenApi],
          config: baseConfig,
        });

  const baseUrl = `http://127.0.0.1:${app.config.port}`;
  try {
    await waitForReady(baseUrl);
    return await fn({ app, baseUrl, beforeHits });
  } finally {
    await app.shutdown().catch(() => {});
    Vector.resetInstance();
  }
}

describe('GraphQL full-stack server integration', () => {
  for (const mode of ['autoDiscover', 'static'] as const) {
    describe(`registration mode: ${mode}`, () => {
      it('runs before/after middleware, route-level auth, field-level auth, withArgs validation, CORS, OpenAPI, defineLoaders, Federation v2, and development: true features', async () => {
        await withGraphQLServer(mode, { development: true }, async ({ baseUrl, beforeHits }) => {
          // 1. Route-level auth: true on /graphql rejects unauthenticated BEFORE GraphQL execution
          const unauthRes = await postGraphQL(baseUrl, '/graphql', { query: '{ me }' });
          expect(unauthRes.status).toBe(401);
          expect(unauthRes.headers.get('x-vector-after')).toBe('graphql-ok');
          expect(beforeHits).toContain('POST:/graphql');

          // Valid token succeeds with ctx.authUser.id
          const authMeRes = await postGraphQL<{ me: string }>(
            baseUrl,
            '/graphql',
            { query: '{ me }' },
            { authorization: AUTH_TOKEN, origin: ALLOWED_ORIGIN }
          );
          expect(authMeRes.status).toBe(200);
          expect(authMeRes.headers.get('x-vector-after')).toBe('graphql-ok');
          expect(authMeRes.headers.get('access-control-allow-origin')).toBe(ALLOWED_ORIGIN);
          expect(authMeRes.headers.get('access-control-allow-credentials')).toBe('true');
          expect(authMeRes.json).toEqual({ data: { me: AUTH_USER_ID } });

          // GET query succeeds, and GET mutation returns 405 with Allow: POST
          const getMeRes = await fetch(`${baseUrl}/graphql?query=${encodeURIComponent('{ me }')}`, {
            headers: { authorization: AUTH_TOKEN },
          });
          expect(getMeRes.status).toBe(200);
          expect(await getMeRes.json()).toEqual({ data: { me: AUTH_USER_ID } });

          const getMutRes = await fetch(
            `${baseUrl}/graphql?query=${encodeURIComponent(
              'mutation { createPost(title: "NoGet", body: "Blocked", authorId: "u1") { id } }'
            )}`,
            { headers: { authorization: AUTH_TOKEN } }
          );
          expect(getMutRes.status).toBe(405);
          expect(getMutRes.headers.get('allow')).toBe('POST');

          // 2. Field-level auth: true on /graphql-public returns GraphQL UNAUTHENTICATED without token, succeeds with token
          const pubPing = await postGraphQL<{ ping: string }>(baseUrl, '/graphql-public', {
            query: '{ ping }',
          });
          expect(pubPing.status).toBe(200);
          expect(pubPing.json).toEqual({ data: { ping: 'pong' } });

          const pubUnauth = await postGraphQL(baseUrl, '/graphql-public', {
            query: '{ secretNote }',
          });
          expect(pubUnauth.status).toBe(200);
          expect(pubUnauth.json.errors?.[0]?.extensions?.code).toBe('UNAUTHENTICATED');

          const pubAuth = await postGraphQL<{ secretNote: string }>(
            baseUrl,
            '/graphql-public',
            { query: '{ secretNote }' },
            { authorization: AUTH_TOKEN }
          );
          expect(pubAuth.status).toBe(200);
          expect(pubAuth.json).toEqual({ data: { secretNote: `top-secret:${AUTH_USER_ID}` } });

          // 3. Auto-wired defineLoaders: 3 posts (authors u1, u2, u1) collapse into ONE batch per request
          resetGraphQLFixtureState();
          const postsRes = await postGraphQL<{
            posts: Array<{ id: string; title: string; author: { id: string; name: string } | null }>;
          }>(
            baseUrl,
            '/graphql',
            { query: '{ posts { id title author { id name } } }' },
            { authorization: AUTH_TOKEN }
          );
          expect(postsRes.status).toBe(200);
          expect(postsRes.json.errors).toBeUndefined();
          expect(postsRes.json.data?.posts).toEqual([
            { id: 'p1', title: 'First Post', author: { id: 'u1', name: 'Alice' } },
            { id: 'p2', title: 'Second Post', author: { id: 'u2', name: 'Bob' } },
            { id: 'p3', title: 'Third Post', author: { id: 'u1', name: 'Alice' } },
          ]);
          const singleLog = getLoaderBatchLog();
          expect(singleLog.userById).toEqual([['u1', 'u2']]);

          // Concurrent requests do NOT share loader caches (2 overlapping requests -> 2 distinct userById batches)
          resetGraphQLFixtureState();
          const [c1, c2] = await Promise.all([
            postGraphQL<{ post: { id: string; author: { id: string; name: string } } }>(
              baseUrl,
              '/graphql',
              { query: '{ post(id: "p1") { id author { id name } } }' },
              { authorization: AUTH_TOKEN }
            ),
            postGraphQL<{ post: { id: string; author: { id: string; name: string } } }>(
              baseUrl,
              '/graphql',
              { query: '{ post(id: "p1") { id author { id name } } }' },
              { authorization: AUTH_TOKEN }
            ),
          ]);
          expect(c1.status).toBe(200);
          expect(c2.status).toBe(200);
          expect(c1.json.data?.post.author.name).toBe('Alice');
          expect(c2.json.data?.post.author.name).toBe('Alice');
          const concurrentLog = getLoaderBatchLog();
          expect(concurrentLog.postById).toEqual([['p1'], ['p1']]);
          expect(concurrentLog.userById).toEqual([['u1'], ['u1']]);

          // 4. CORS preflight OPTIONS /graphql
          const preflight = await fetch(`${baseUrl}/graphql`, {
            method: 'OPTIONS',
            headers: {
              origin: ALLOWED_ORIGIN,
              'access-control-request-method': 'POST',
              'access-control-request-headers': 'Content-Type, Authorization',
            },
          });
          expect(preflight.status).toBe(204);
          expect(preflight.headers.get('access-control-allow-origin')).toBe(ALLOWED_ORIGIN);
          expect(preflight.headers.get('access-control-allow-credentials')).toBe('true');

          // 5. OpenAPI /openapi.json includes GET (parameters) and POST (requestBody) under tag 'GraphQL',
          //    while openapi: false (/graphql-hidden) is omitted yet still serves 200.
          const openapiRes = await fetch(`${baseUrl}/openapi.json`);
          expect(openapiRes.status).toBe(200);
          const spec = (await openapiRes.json()) as OpenAPISpec;
          const gqlPathItem = spec.paths['/graphql'];
          expect(gqlPathItem).toBeDefined();
          expect(gqlPathItem?.get?.tags).toContain('GraphQL');
          expect(gqlPathItem?.get?.parameters?.some((p) => p.name === 'query' && p.in === 'query')).toBe(true);
          expect(gqlPathItem?.post?.tags).toContain('GraphQL');
          expect(gqlPathItem?.post?.requestBody?.content?.['application/json']).toBeDefined();
          expect(spec.paths['/graphql-hidden']).toBeUndefined();

          const hiddenRes = await postGraphQL<{ status: string }>(baseUrl, '/graphql-hidden', {
            query: '{ status }',
          });
          expect(hiddenRes.status).toBe(200);
          expect(hiddenRes.json).toEqual({ data: { status: 'hidden-ok' } });

          // 6. Federation v2 `_service { sdl }` + batched `_entities` for BOTH `Post` and external `User` extension
          const sdlRes = await postGraphQL<{ _service: { sdl: string } }>(
            baseUrl,
            '/graphql',
            { query: '{ _service { sdl } }' },
            { authorization: AUTH_TOKEN }
          );
          expect(sdlRes.status).toBe(200);
          const sdl = sdlRes.json.data?._service.sdl ?? '';
          expect(() => parse(sdl)).not.toThrow();
          expect(sdl).toContain('extend schema @link(url: "https://specs.apollo.dev/federation/v2.7"');
          expect(sdl).toContain('"@key"');
          expect(sdl).toContain('"@external"');
          expect(sdl).toContain('type Post @key(fields: "id")');
          expect(sdl).toContain('type User @key(fields: "id")');
          expect(sdl).toContain('id: ID! @external');
          expect(sdl).not.toContain('type _Service');
          expect(sdl).not.toContain('union _Entity');
          expect(sdl).not.toContain('scalar _Any');
          expect(sdl).not.toContain('scalar _FieldSet');
          expect(sdl).not.toContain('directive @key');

          resetGraphQLFixtureState();
          const entitiesRes = await postGraphQL<{
            _entities: Array<Record<string, unknown>>;
          }>(
            baseUrl,
            '/graphql',
            {
              query: `query($reps: [_Any!]!) {
                _entities(representations: $reps) {
                  __typename
                  ... on Post { id title author { id name } }
                  ... on User { id name posts { id title } }
                }
              }`,
              variables: {
                reps: [
                  { __typename: 'Post', id: 'p1' },
                  { __typename: 'Post', id: 'p2' },
                  { __typename: 'User', id: 'u1' },
                  { __typename: 'User', id: 'u2' },
                ],
              },
            },
            { authorization: AUTH_TOKEN }
          );
          expect(entitiesRes.status).toBe(200);
          expect(entitiesRes.json.errors).toBeUndefined();
          expect(entitiesRes.json.data?._entities).toEqual([
            { __typename: 'Post', id: 'p1', title: 'First Post', author: { id: 'u1', name: 'Alice' } },
            { __typename: 'Post', id: 'p2', title: 'Second Post', author: { id: 'u2', name: 'Bob' } },
            {
              __typename: 'User',
              id: 'u1',
              name: 'Alice',
              posts: [
                { id: 'p1', title: 'First Post' },
                { id: 'p3', title: 'Third Post' },
              ],
            },
            {
              __typename: 'User',
              id: 'u2',
              name: 'Bob',
              posts: [{ id: 'p2', title: 'Second Post' }],
            },
          ]);
          const fedLog = getLoaderBatchLog();
          expect(fedLog.postById).toEqual([['p1', 'p2']]);
          expect(fedLog.postsByAuthorId).toEqual([['u1', 'u2']]);

          // 7. withArgs invalid input -> BAD_USER_INPUT with structured extensions.issues
          const badInputRes = await postGraphQL(
            baseUrl,
            '/graphql',
            {
              query: `mutation($title: String!, $body: String!, $authorId: ID!) {
                createPost(title: $title, body: $body, authorId: $authorId) { id title }
              }`,
              variables: { title: 'hi', body: '', authorId: 'u1' },
            },
            { authorization: AUTH_TOKEN }
          );
          expect(badInputRes.status).toBe(200);
          const badErr = badInputRes.json.errors?.[0];
          expect(badErr?.extensions?.code).toBe('BAD_USER_INPUT');
          const issues = badErr?.extensions?.issues as Array<{ path?: string[]; message?: string }> | undefined;
          expect(Array.isArray(issues)).toBe(true);
          expect(issues!.length).toBeGreaterThanOrEqual(2);

          // Valid mutation succeeds
          const validMutRes = await postGraphQL<{
            createPost: { id: string; title: string; author: { name: string } };
          }>(
            baseUrl,
            '/graphql',
            {
              query: `mutation($title: String!, $body: String!, $authorId: ID!) {
                createPost(title: $title, body: $body, authorId: $authorId) { id title author { name } }
              }`,
              variables: { title: 'Created Post', body: 'Body text', authorId: 'u2' },
            },
            { authorization: AUTH_TOKEN }
          );
          expect(validMutRes.status).toBe(200);
          expect(validMutRes.json.errors).toBeUndefined();
          expect(validMutRes.json.data?.createPost).toEqual({
            id: 'p4',
            title: 'Created Post',
            author: { name: 'Bob' },
          });

          // 8. development: true matrix checks
          // 8a. Full getIntrospectionQuery() returns 200
          const introRes = await postGraphQL<{ __schema: { queryType: { name: string } } }>(
            baseUrl,
            '/graphql',
            { query: getIntrospectionQuery() },
            { authorization: AUTH_TOKEN, accept: 'application/graphql-response+json' }
          );
          expect(introRes.status).toBe(200);
          expect(introRes.json.errors).toBeUndefined();
          expect(introRes.json.data?.__schema.queryType.name).toBe('Query');

          // 8b. boom returns unmasked error message in development
          const devBoomRes = await postGraphQL(
            baseUrl,
            '/graphql',
            { query: '{ boom }' },
            { authorization: AUTH_TOKEN }
          );
          expect(devBoomRes.status).toBe(200);
          expect(devBoomRes.json.errors?.[0]?.message).toBe('db secret failure');

          // 8c. Distinct /graphql/explorer loads WITHOUT auth token while POST /graphql still requires auth
          const distinctExplorerRes = await fetch(`${baseUrl}/graphql/explorer`, {
            headers: { accept: 'text/html' },
          });
          expect(distinctExplorerRes.status).toBe(200);
          expect(distinctExplorerRes.headers.get('content-type')).toContain('text/html');
          const distinctHtml = await distinctExplorerRes.text();
          expect(distinctHtml).toContain('data-endpoint="/graphql"');
          const distinctAssets = extractAssetUrls(distinctHtml);
          expect(distinctAssets.jsUrl).toMatch(/^\/graphql\/_explorer\/[a-f0-9]{16}\/explorer\.js$/);
          expect(distinctAssets.cssUrl).toMatch(/^\/graphql\/_explorer\/[a-f0-9]{16}\/explorer\.css$/);

          const distinctJsRes = await fetch(`${baseUrl}${distinctAssets.jsUrl}`);
          const distinctCssRes = await fetch(`${baseUrl}${distinctAssets.cssUrl}`);
          expect(distinctJsRes.status).toBe(200);
          expect(distinctJsRes.headers.get('content-type')).toContain('javascript');
          expect(distinctCssRes.status).toBe(200);
          expect(distinctCssRes.headers.get('content-type')).toContain('text/css');

          // POST /graphql without auth STILL returns 401
          const stillUnauth = await postGraphQL(baseUrl, '/graphql', { query: '{ me }' });
          expect(stillUnauth.status).toBe(401);

          // 8d. Multi-endpoint /graphql-public + /graphql-raw Explorer HTML + asset routes coexist with ZERO collision
          const pubExplorerRes = await fetch(`${baseUrl}/graphql-public`, {
            headers: { accept: 'text/html' },
          });
          const rawExplorerRes = await fetch(`${baseUrl}/graphql-raw`, {
            headers: { accept: 'text/html' },
          });
          expect(pubExplorerRes.status).toBe(200);
          expect(rawExplorerRes.status).toBe(200);
          const pubHtml = await pubExplorerRes.text();
          const rawHtml = await rawExplorerRes.text();
          expect(pubHtml).toContain('data-endpoint="/graphql-public"');
          expect(rawHtml).toContain('data-endpoint="/graphql-raw"');

          const pubAssets = extractAssetUrls(pubHtml);
          const rawAssets = extractAssetUrls(rawHtml);
          expect(pubAssets.jsUrl.startsWith('/graphql-public/_explorer/')).toBe(true);
          expect(rawAssets.jsUrl.startsWith('/graphql-raw/_explorer/')).toBe(true);
          expect((await fetch(`${baseUrl}${pubAssets.jsUrl}`)).status).toBe(200);
          expect((await fetch(`${baseUrl}${pubAssets.cssUrl}`)).status).toBe(200);
          expect((await fetch(`${baseUrl}${rawAssets.jsUrl}`)).status).toBe(200);
          expect((await fetch(`${baseUrl}${rawAssets.cssUrl}`)).status).toBe(200);

          // Raw GraphQLSchema endpoint executes cleanly alongside code-first endpoints
          const rawExecRes = await postGraphQL<{ rawHello: string; rawRealm: string }>(baseUrl, '/graphql-raw', {
            query: '{ rawHello(name: "vector") rawRealm }',
          });
          expect(rawExecRes.status).toBe(200);
          expect(rawExecRes.json).toEqual({
            data: { rawHello: 'raw:vector', rawRealm: 'raw-graphql-schema-ok' },
          });
        });
      }, 30_000);

      it('enforces development: false hardening (no introspection, no suggestions, masked errors, Explorer disabled)', async () => {
        await withGraphQLServer(mode, { development: false }, async ({ baseUrl }) => {
          // 1. Introspection returns 400 (INTROSPECTION_DISABLED) under GraphQL-over-HTTP negotiation
          const introRes = await postGraphQL(
            baseUrl,
            '/graphql',
            { query: getIntrospectionQuery() },
            { authorization: AUTH_TOKEN, accept: 'application/graphql-response+json' }
          );
          expect(introRes.status).toBe(400);
          expect(introRes.json.errors?.some((e) => e.extensions?.code === 'INTROSPECTION_DISABLED')).toBe(true);

          const pubIntroRes = await postGraphQL(
            baseUrl,
            '/graphql-public',
            { query: '{ __schema { queryType { name } } }' },
            { accept: 'application/graphql-response+json' }
          );
          expect(pubIntroRes.status).toBe(400);
          expect(pubIntroRes.json.errors?.[0]?.extensions?.code).toBe('INTROSPECTION_DISABLED');

          // 2. Field typo query contains ZERO "Did you mean"
          const typoRes = await postGraphQL(
            baseUrl,
            '/graphql',
            { query: '{ psts { id } }' },
            { authorization: AUTH_TOKEN, accept: 'application/graphql-response+json' }
          );
          expect(typoRes.status).toBe(400);
          const typoMessages = (typoRes.json.errors ?? []).map((e) => e.message).join('\n');
          expect(typoMessages.length).toBeGreaterThan(0);
          expect(typoMessages).not.toContain('Did you mean');

          // 3. Unexpected error `boom` is masked to "Unexpected error."
          const prodBoomRes = await postGraphQL(
            baseUrl,
            '/graphql',
            { query: '{ boom }' },
            { authorization: AUTH_TOKEN }
          );
          expect(prodBoomRes.status).toBe(200);
          expect(prodBoomRes.json.errors?.[0]?.message).toBe('Unexpected error.');
          expect(prodBoomRes.json.errors?.[0]?.message).not.toContain('db secret failure');

          const pubBoomRes = await postGraphQL(baseUrl, '/graphql-public', { query: '{ boom }' });
          expect(pubBoomRes.status).toBe(200);
          expect(pubBoomRes.json.errors?.[0]?.message).toBe('Unexpected error.');

          // 4. HTML-only Accept: text/html returns 406 (Explorer disabled on same-path endpoints)
          const pubHtmlRes = await fetch(`${baseUrl}/graphql-public`, {
            headers: { accept: 'text/html' },
          });
          expect(pubHtmlRes.status).toBe(406);

          const rawHtmlRes = await fetch(`${baseUrl}/graphql-raw`, {
            headers: { accept: 'text/html' },
          });
          expect(rawHtmlRes.status).toBe(406);

          // 5. Distinct /graphql/explorer and Explorer asset routes return 404
          const distinctRes = await fetch(`${baseUrl}/graphql/explorer`, {
            headers: { accept: 'text/html' },
          });
          expect(distinctRes.status).toBe(404);

          const assetRes = await fetch(`${baseUrl}/graphql/_explorer/0123456789abcdef/explorer.js`);
          expect(assetRes.status).toBe(404);

          const pubAssetRes = await fetch(`${baseUrl}/graphql-public/_explorer/0123456789abcdef/explorer.css`);
          expect(pubAssetRes.status).toBe(404);
        });
      }, 30_000);
    });
  }

  it('drains an in-flight ~300ms GraphQL query cleanly during graceful app.shutdown()', async () => {
    await withGraphQLServer('static', { development: false }, async ({ app, baseUrl }) => {
      const inFlightPromise = postGraphQL<{ slow: string }>(
        baseUrl,
        '/graphql',
        { query: '{ slow }' },
        { authorization: AUTH_TOKEN }
      );

      // Give the slow GraphQL resolver time to enter its ~300ms async delay before initiating shutdown.
      await Bun.sleep(60);
      await app.shutdown();

      const slowResult = await inFlightPromise;
      expect(slowResult.status).toBe(200);
      expect(slowResult.json.errors).toBeUndefined();
      expect(slowResult.json).toEqual({ data: { slow: 'slow-complete' } });
    });
  }, 30_000);
});
