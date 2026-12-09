// Regression tests for VEC-121, driven through a real server started by Vector. Before the fix, an
// endpoint with default options compiled a selection nested through an interface field once for
// every implementation at every level: `{ node { f0 kid { f0 kid { ... } } } }` (cost about 20,
// within every default limit) with 5 implementations at depth 8 took 0.5 s and 2.6 GB on its first
// request, and with 50 implementations at depth 3 it kept 3.7 GB.
// Documented contract (docs/graphql.md, "AOT-Safe Precompiled Execution Plan"): compile time and
// plan memory grow with selections × possible types, not with the number of paths; a document whose
// plan would still be too large runs on graphql-js `execute()`, as with `compiledExecution: false`;
// and the document cache caps the plans it keeps (`documentCache` row of the options table). The CI
// graphql@16 job runs this file too.
import { describe, expect, test } from 'bun:test';
import { graphql } from '../../../src/graphql/index';
import { startApp } from '../../harness';
import {
  ALIASED_DATA,
  ALIASED_QUERY,
  chainData,
  checkCost,
  fanOutQuery,
  measureRequest,
  type RecursiveShape,
  recursiveQuery,
  recursiveSchema,
} from '../../helpers/recursive-abstract';

const SHAPE: RecursiveShape = { implementations: 50, abstract: 'interface', wrap: 'nullable', style: 'fields' };

async function ask(app: Awaited<ReturnType<typeof startApp>>, query: string) {
  const res = await app.fetch('/graphql', {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'application/graphql-response+json' },
    body: JSON.stringify({ query }),
  });
  return { status: res.status, body: (await res.json()) as unknown };
}

describe('GraphQL endpoint with default options, nested interface selections (VEC-121)', () => {
  // @behaviour GQL-HANDLER-003
  test('a selection nested ten levels deep through an interface with 50 implementations is answered within the ceilings', async () => {
    await using app = await startApp({ routes: [graphql({ path: '/graphql', schema: recursiveSchema(SHAPE) })] });
    // One level deeper per request: each depth is a new document, so its first request compiles a
    // plan, and a plan that grows with the paths fails at a small depth instead of exhausting memory.
    for (let depth = 1; depth <= 10; depth += 1) {
      const cost = await measureRequest(() => ask(app, recursiveQuery(SHAPE, depth)));
      expect({ depth, ...checkCost(cost) }).toEqual({ depth, measured: expect.any(String), withinCeilings: true });
      expect({ depth, ...cost.result }).toEqual({ depth, status: 200, body: { data: { node: chainData(depth) } } });
    }
  });

  // @behaviour GQL-HANDLER-003
  test('a document whose plan would be too large is still answered, with the right data', async () => {
    // 300 implementations, each selecting `kid` in its own fragment (cost about 600).
    const schema = recursiveSchema({ ...SHAPE, implementations: 300 });
    await using app = await startApp({ routes: [graphql({ path: '/graphql', schema })] });
    const expected = { status: 200, body: { data: { node: { kid: { f0: 'v1' } } } } };
    const cost = await measureRequest(() => ask(app, fanOutQuery(300)));
    expect(checkCost(cost)).toEqual({ measured: expect.any(String), withinCeilings: true });
    expect(cost.result).toEqual(expected);
    expect(await ask(app, fanOutQuery(300))).toEqual(expected);
  });

  // @behaviour GQL-HANDLER-004
  test('a small document cache filled with near-budget documents keeps a few MB of plans and answers every one', async () => {
    // Each document, `ALIASED_QUERY` behind its own comment, compiles to a plan of about 19 000 steps
    // over 2400 implementations, about 5 MB. A 20-document cache keeps a weight of 20 000 (tokens,
    // compile steps and text): one such plan, not 20 (about 110 MB).
    const schema = recursiveSchema({ ...SHAPE, implementations: 2400 });
    await using app = await startApp({ routes: [graphql({ path: '/graphql', schema, documentCache: 20 })] });
    const document = (n: number) => `# ${n}\n${ALIASED_QUERY}`;
    const expected = { status: 200, body: { data: ALIASED_DATA } };

    const fill = await measureRequest(async () => {
      for (let n = 0; n < 60; n += 1) {
        expect({ n, ...(await ask(app, document(n))) }).toEqual({ n, ...expected });
      }
    });
    expect(fill.retainedBytes).toBeLessThan(40 * 1024 * 1024);
    // A dropped document is compiled again, with the same answer.
    expect(await ask(app, document(0))).toEqual(expected);
  });
});
