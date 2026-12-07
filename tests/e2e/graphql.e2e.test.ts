import { afterAll, beforeAll, describe, expect, it } from 'bun:test';
import type { Server } from 'bun';
import { type AuditFail, serverAudits } from 'graphql-http';
import { withRetry } from './support/http-client';
import { getGraphQLLoaderBatchCalls, resetState as resetGraphQLFixtureState } from './support/test-graphql-routes';
import testServer from './support/test-server';

interface GraphQLJsonResponse {
  data?: Record<string, unknown> | null;
  errors?: Array<{
    message: string;
    locations?: Array<{ line: number; column: number }>;
    path?: Array<string | number>;
    extensions?: Record<string, unknown>;
  }>;
}

function buildExponentialFragmentBomb(levels: number, aliased: boolean): string {
  const leaf = aliased ? 'x: hello' : 'hello';
  const lines = [`query { ...F${levels} }`, `fragment F1 on Query { ${leaf} }`];
  for (let i = 2; i <= levels; i += 1) {
    lines.push(`fragment F${i} on Query { ...F${i - 1} ...F${i - 1} }`);
  }
  return lines.join('\n');
}

describe('E2E GraphQL-over-HTTP Compliance & Real-HTTP Flows', () => {
  let server: Server<any> | null = null;
  let baseUrl = '';

  beforeAll(async () => {
    server = await testServer.serve({
      port: 0,
      hostname: '127.0.0.1',
      development: false,
    });

    baseUrl = `http://127.0.0.1:${server.port}`;

    await withRetry(
      async () => {
        const res = await fetch(`${baseUrl}/health`);
        if (res.status !== 200) {
          throw new Error('Server not ready');
        }
      },
      5,
      1000
    );
  });

  afterAll(() => {
    server?.stop();
  });

  describe('graphql-http serverAudits compliance', () => {
    it('passes every graphql-http serverAudit over real HTTP with 0 errors and 0 warnings', async () => {
      const audits = serverAudits({
        url: `${baseUrl}/graphql`,
        fetchFn: fetch,
      });

      expect(audits.length).toBeGreaterThan(50);

      const results = await Promise.all(audits.map((audit) => audit.fn()));
      const nonOk = results.filter((result): result is AuditFail => result.status !== 'ok');

      if (nonOk.length > 0) {
        for (const failure of nonOk) {
          console.error(`[serverAudit ${failure.status}] ${failure.id} — ${failure.name}: ${failure.reason}`);
        }
      }

      const errors = nonOk.filter((result) => result.status === 'error');
      const warns = nonOk.filter((result) => result.status === 'warn');

      expect(errors).toEqual([]);
      expect(warns).toEqual([]);
      expect(nonOk).toEqual([]);
      expect(results.filter((result) => result.status === 'ok').length).toBe(audits.length);
    });
  });

  describe('Real HTTP end-to-end flows', () => {
    it('handles variables across both application/json and application/graphql-response+json on POST and GET', async () => {
      const queryDoc = 'query Greet($name: String) { hello(name: $name) }';
      const variables = { name: 'Vector' };

      for (const accept of ['application/json', 'application/graphql-response+json'] as const) {
        const postRes = await fetch(`${baseUrl}/graphql`, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            accept,
          },
          body: JSON.stringify({ query: queryDoc, variables }),
        });

        expect(postRes.status).toBe(200);
        expect(postRes.headers.get('content-type')).toContain(accept);
        expect(await postRes.json()).toEqual({ data: { hello: 'Hello, Vector!' } });

        const url = new URL(`${baseUrl}/graphql`);
        url.searchParams.set('query', queryDoc);
        url.searchParams.set('variables', JSON.stringify(variables));

        const getRes = await fetch(url.toString(), {
          method: 'GET',
          headers: { accept },
        });

        expect(getRes.status).toBe(200);
        expect(getRes.headers.get('content-type')).toContain(accept);
        expect(await getRes.json()).toEqual({ data: { hello: 'Hello, Vector!' } });
      }
    });

    it('accepts variables: null cleanly on POST and GET for both media types', async () => {
      const queryDoc = 'query Greet($name: String) { hello(name: $name) }';

      for (const accept of ['application/json', 'application/graphql-response+json'] as const) {
        const postRes = await fetch(`${baseUrl}/graphql`, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            accept,
          },
          body: JSON.stringify({ query: queryDoc, variables: null }),
        });

        expect(postRes.status).toBe(200);
        expect(postRes.headers.get('content-type')).toContain(accept);
        expect(await postRes.json()).toEqual({ data: { hello: 'Hello, world!' } });

        const url = new URL(`${baseUrl}/graphql`);
        url.searchParams.set('query', queryDoc);
        url.searchParams.set('variables', 'null');

        const getRes = await fetch(url.toString(), {
          method: 'GET',
          headers: { accept },
        });

        expect(getRes.status).toBe(200);
        expect(getRes.headers.get('content-type')).toContain(accept);
        expect(await getRes.json()).toEqual({ data: { hello: 'Hello, world!' } });
      }
    });

    it('executes POST mutation (Mutation.add) with 200 and rejects GET mutation with 405 + Allow: POST', async () => {
      const mutationDoc = 'mutation AddNums($a: Int!, $b: Int!) { add(a: $a, b: $b) }';

      const postRes = await fetch(`${baseUrl}/graphql`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          accept: 'application/graphql-response+json',
        },
        body: JSON.stringify({
          query: mutationDoc,
          variables: { a: 17, b: 25 },
        }),
      });

      expect(postRes.status).toBe(200);
      expect(await postRes.json()).toEqual({ data: { add: 42 } });

      const getUrl = new URL(`${baseUrl}/graphql`);
      getUrl.searchParams.set('query', 'mutation { add(a: 1, b: 2) }');

      const getRes = await fetch(getUrl.toString(), {
        method: 'GET',
        headers: { accept: 'application/graphql-response+json' },
      });

      expect(getRes.status).toBe(405);
      expect(getRes.headers.get('allow')).toBe('POST');
    });

    it('maps APIError.notFound to GraphQL extensions.code === NOT_FOUND with HTTP 200 because data is present', async () => {
      for (const accept of ['application/json', 'application/graphql-response+json'] as const) {
        const res = await fetch(`${baseUrl}/graphql`, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            accept,
          },
          body: JSON.stringify({ query: '{ notFound }' }),
        });

        expect(res.status).toBe(200);
        expect(res.headers.get('content-type')).toContain(accept);

        const body = (await res.json()) as GraphQLJsonResponse;
        expect(body.data).toEqual({ notFound: null });
        expect(body.errors).toBeArrayOfSize(1);
        expect(body.errors?.[0]?.message).toBe('User not found');
        expect(body.errors?.[0]?.extensions?.code).toBe('NOT_FOUND');
        expect(body.errors?.[0]?.extensions?.http).toEqual({ status: 404 });
      }
    });

    it('returns 400 under Accept: application/graphql-response+json and 200 under Accept: application/json for parse errors', async () => {
      const gqlResponseRes = await fetch(`${baseUrl}/graphql`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          accept: 'application/graphql-response+json',
        },
        body: JSON.stringify({ query: 'query {' }),
      });

      expect(gqlResponseRes.status).toBe(400);
      expect(gqlResponseRes.headers.get('content-type')).toContain('application/graphql-response+json');
      const gqlResponseBody = (await gqlResponseRes.json()) as GraphQLJsonResponse;
      expect(gqlResponseBody.data).toBeUndefined();
      expect(gqlResponseBody.errors?.length).toBeGreaterThan(0);

      const jsonRes = await fetch(`${baseUrl}/graphql`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          accept: 'application/json',
        },
        body: JSON.stringify({ query: 'query {' }),
      });

      expect(jsonRes.status).toBe(200);
      expect(jsonRes.headers.get('content-type')).toContain('application/json');
      const jsonBody = (await jsonRes.json()) as GraphQLJsonResponse;
      expect(jsonBody.data).toBeUndefined();
      expect(jsonBody.errors?.length).toBeGreaterThan(0);
    });

    it('returns 413 for an oversized 1.1 MB POST body', async () => {
      const padding = 'a'.repeat(1_150_000);
      const oversizedBody = JSON.stringify({ query: `{ hello(name: "${padding}") }` });
      expect(Buffer.byteLength(oversizedBody, 'utf8')).toBeGreaterThan(1_100_000);

      const res = await fetch(`${baseUrl}/graphql`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          accept: 'application/graphql-response+json',
        },
        body: oversizedBody,
      });

      expect(res.status).toBe(413);
      const body = (await res.json()) as GraphQLJsonResponse;
      expect(body.errors?.length).toBeGreaterThan(0);
    });

    it('rejects batch array JSON body with 400', async () => {
      const res = await fetch(`${baseUrl}/graphql`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          accept: 'application/graphql-response+json',
        },
        body: JSON.stringify([{ query: '{ hello }' }]),
      });

      expect(res.status).toBe(400);
      const body = (await res.json()) as GraphQLJsonResponse;
      expect(body.errors?.length).toBeGreaterThan(0);
    });

    it('rejects 30-level exponential fragment-bomb DoS queries with 400 in < 50 ms', async () => {
      const unaliasedBomb = buildExponentialFragmentBomb(30, false);
      const aliasedBomb = buildExponentialFragmentBomb(30, true);

      const unaliasedStart = performance.now();
      const unaliasedRes = await fetch(`${baseUrl}/graphql`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          accept: 'application/graphql-response+json',
        },
        body: JSON.stringify({ query: unaliasedBomb }),
      });
      const unaliasedElapsedMs = performance.now() - unaliasedStart;
      const unaliasedBody = (await unaliasedRes.json()) as GraphQLJsonResponse;

      expect(unaliasedRes.status).toBe(400);
      expect(unaliasedBody.errors?.[0]?.extensions?.code).toBe('SELECTION_LIMIT_EXCEEDED');
      expect(unaliasedElapsedMs).toBeLessThan(50);

      const aliasedStart = performance.now();
      const aliasedRes = await fetch(`${baseUrl}/graphql`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          accept: 'application/graphql-response+json',
        },
        body: JSON.stringify({ query: aliasedBomb }),
      });
      const aliasedElapsedMs = performance.now() - aliasedStart;
      const aliasedBody = (await aliasedRes.json()) as GraphQLJsonResponse;

      expect(aliasedRes.status).toBe(400);
      expect(aliasedBody.errors?.[0]?.extensions?.code).toBe('ALIAS_LIMIT_EXCEEDED');
      expect(aliasedElapsedMs).toBeLessThan(50);
    });

    it('batches relational User.friends lookups via defineLoaders over real HTTP', async () => {
      resetGraphQLFixtureState();

      const singleRes = await fetch(`${baseUrl}/graphql`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          accept: 'application/graphql-response+json',
        },
        body: JSON.stringify({
          query: '{ user(id: "1") { id name friends { id name } } }',
        }),
      });

      expect(singleRes.status).toBe(200);
      expect(await singleRes.json()).toEqual({
        data: {
          user: {
            id: '1',
            name: 'User 1',
            friends: [
              { id: '2', name: 'User 2' },
              { id: '3', name: 'User 3' },
              { id: '4', name: 'User 4' },
            ],
          },
        },
      });
      expect(getGraphQLLoaderBatchCalls()).toEqual([['2', '3', '4']]);

      resetGraphQLFixtureState();

      const listRes = await fetch(`${baseUrl}/graphql`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          accept: 'application/graphql-response+json',
        },
        body: JSON.stringify({
          query: '{ users(limit: 5) { id name friends { id name } } }',
        }),
      });

      expect(listRes.status).toBe(200);
      const listBody = (await listRes.json()) as {
        data: { users: Array<{ id: string; name: string; friends: Array<{ id: string; name: string }> }> };
      };
      expect(listBody.data.users).toHaveLength(5);
      expect(listBody.data.users[0]?.friends).toHaveLength(3);
      // All 5 users' 15 friend lookups coalesce and deduplicate into a single microtask batch.
      expect(getGraphQLLoaderBatchCalls()).toEqual([['2', '3', '4', '5', '6', '7', '8']]);
    });

    it('serves matching REST baseline routes and 500-row user lists', async () => {
      const restUserRes = await fetch(`${baseUrl}/rest/user/1`);
      expect(restUserRes.status).toBe(200);
      expect(await restUserRes.json()).toEqual({
        id: '1',
        name: 'User 1',
        email: 'user1@example.com',
      });

      const restMissingRes = await fetch(`${baseUrl}/rest/user/9999`);
      expect(restMissingRes.status).toBe(404);

      const restUsersRes = await fetch(`${baseUrl}/rest/users?limit=500`);
      expect(restUsersRes.status).toBe(200);
      const restUsers = (await restUsersRes.json()) as Array<{ id: string; name: string; email: string }>;
      expect(restUsers).toHaveLength(500);

      const gqlUsersRes = await fetch(`${baseUrl}/graphql`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ query: '{ users(limit: 500) { id name email } }' }),
      });
      expect(gqlUsersRes.status).toBe(200);
      const gqlUsersBody = (await gqlUsersRes.json()) as {
        data: { users: Array<{ id: string; name: string; email: string }> };
      };
      expect(gqlUsersBody.data.users).toEqual(restUsers);
    });
  });
});
