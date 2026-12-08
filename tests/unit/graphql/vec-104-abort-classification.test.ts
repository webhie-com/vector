// Regression test for VEC-104 (audit GQLX-6). A client that disconnected in the same tick the
// `limits.executionMs` timer fired was reported as `CLIENT_CLOSED`, because `request.signal` was
// already aborted when the response was built. Documented contract (docs/graphql.md, "Query Limits"):
// a client disconnect is `CLIENT_CLOSED`, but a timeout that fired first stays `TIMEOUT`. The HTTP
// cases (a disconnect alone, a timeout alone) are in tests/integration/graphql/vec-104-status-codes.test.ts.
// The CI graphql@16 job runs this file too.
import { describe, expect, test } from 'bun:test';
import { z } from 'zod';
import { createGraphQLHandler, createSchema, query } from '../../../src/graphql';

describe('VEC-104: a timeout that fired first stays TIMEOUT', () => {
  // @behaviour GQL-LIMIT-024
  test('a client that disconnects in the same tick the timeout fires still gets TIMEOUT', async () => {
    const release = Promise.withResolvers<void>();
    const schema = createSchema({
      query: {
        slow: query({
          schema: { output: z.string() },
          handler: async () => {
            await release.promise;
            return 'done';
          },
        }),
      },
    });
    const handler = createGraphQLHandler({ schema, limits: { executionMs: 25 } });
    const client = new AbortController();
    // Every timer the request schedules disconnects the client right after it fires, before the
    // response is built. (Bun's fake timers run queued microtasks after each timer, so they cannot.)
    const realSetTimeout = globalThis.setTimeout;
    globalThis.setTimeout = ((callback: (...args: unknown[]) => void, ms?: number, ...args: unknown[]) =>
      realSetTimeout(() => {
        callback(...args);
        client.abort();
      }, ms)) as unknown as typeof setTimeout;
    try {
      const res = await handler({
        request: new Request('http://localhost/graphql', {
          method: 'POST',
          headers: { 'content-type': 'application/json', accept: 'application/graphql-response+json' },
          body: JSON.stringify({ query: '{ slow }' }),
          signal: client.signal,
        }),
      });
      expect(client.signal.aborted).toBe(true);
      expect(res.status).toBe(504);
      const body = (await res.json()) as { errors: { extensions?: { code?: string } }[] };
      expect(body.errors.map((error) => error.extensions?.code)).toEqual(['TIMEOUT']);
    } finally {
      globalThis.setTimeout = realSetTimeout;
      release.resolve();
    }
  });
});
