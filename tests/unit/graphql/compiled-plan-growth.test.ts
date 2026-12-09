// Regression tests for VEC-121. The compiled executor compiled a selection nested through a field
// that returns an interface or union once for every implementation at every level, so its plan
// grew as implementations^depth: `{ node { f0 kid { f0 kid { ... } } } }` with 5 implementations at
// depth 8 took 0.5 s and 2.6 GB on its first request, and with 50 at depth 3 it kept 3.7 GB. The
// query costs about 20, so no limit stopped it. Review found three more: a large enum leaf, a cache
// full of near-budget plans, and an argument literal read once per possible type.
// Documented contract (docs/graphql.md, "AOT-Safe Precompiled Execution Plan" and the
// `documentCache` option): a sub-plan is compiled once per type and selection set and shared by
// every path that reaches it, so compile time and plan memory grow with selections × possible
// types; a document whose plan would still be too large runs on graphql-js `execute()`, as with
// `compiledExecution: false`; and the document cache caps the plans it keeps.
// `compileOperationPlan` returns `null` for a document that must run on graphql-js. The CI
// graphql@16 job runs this file too.
import { describe, expect, test } from 'bun:test';
import { type GraphQLSchema, type OperationDefinitionNode, parse } from 'graphql';
import { createGraphQLHandler, type GraphQLLimits, requireGraphqlPeer } from '../../../src/graphql';
import { compileOperationPlan } from '../../../src/graphql/executor';
import {
  ALIASED_DATA,
  ALIASED_QUERY,
  checkCost,
  fanOutQuery,
  measureRequest,
  type RecursiveShape,
  recursiveQuery,
  recursiveSchema,
} from '../../helpers/recursive-abstract';

const gql = requireGraphqlPeer();
const IMPLEMENTATIONS = 50;
const DEPTH = 10;

async function post(handler: ReturnType<typeof createGraphQLHandler>, query: string) {
  const response = await handler({
    request: new Request('http://localhost/graphql', {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/graphql-response+json' },
      body: JSON.stringify({ query }),
    }),
  });
  return { status: response.status, body: await response.text() };
}

function compiles(schema: GraphQLSchema, query: string): boolean {
  const document = parse(query);
  const operation = document.definitions.find((d): d is OperationDefinitionNode => d.kind === 'OperationDefinition');
  return operation !== undefined && compileOperationPlan(gql, schema, document, operation) !== null;
}

// Every interface shape, and every union shape (a union has no fields to select directly); and a
// leaf of a large enum, which once took a lookup over all its values in every field plan.
const SHAPES: RecursiveShape[] = [
  ...(['interface', 'union'] as const).flatMap((abstract) =>
    (['nullable', 'nonNull', 'list'] as const).flatMap((wrap) =>
      (['fields', 'inline', 'named'] as const)
        .filter((style) => abstract === 'interface' || style !== 'fields')
        .map((style) => ({ implementations: IMPLEMENTATIONS, abstract, wrap, style }))
    )
  ),
  { implementations: IMPLEMENTATIONS, abstract: 'interface', wrap: 'nullable', style: 'fields', enumValues: 5000 },
];
const shapeName = (shape: RecursiveShape) =>
  [shape.abstract, shape.wrap, shape.style, ...(shape.enumValues ? [`enum of ${shape.enumValues}`] : [])].join(', ');

const chain = (implementations: number): RecursiveShape => ({
  implementations,
  abstract: 'interface',
  wrap: 'nullable',
  style: 'fields',
});

// The executor's own bound, whatever the limits: a list at every level costs 10^depth.
const NO_LIMITS: GraphQLLimits = { maxCost: false, depth: false };

describe('compiled plans grow with selections × possible types, not with paths', () => {
  // @behaviour GQL-HANDLER-003
  test.each(
    SHAPES.map((shape) => [shapeName(shape), shape] as const)
  )('%s: depth 1 to 10 over 50 implementations compiles and runs within the ceilings, as graphql-js answers', async (_name, shape) => {
    const schema = recursiveSchema(shape);
    // Depth goes up one level at a time, each on a new handler so the first request compiles the
    // plan: a plan that grows with the paths fails at a small depth instead of exhausting memory.
    for (let depth = 1; depth <= DEPTH; depth += 1) {
      const query = recursiveQuery(shape, depth);
      const handler = createGraphQLHandler({ schema, limits: NO_LIMITS });
      const cost = await measureRequest(() => post(handler, query));
      expect({ depth, ...checkCost(cost) }).toEqual({ depth, measured: expect.any(String), withinCeilings: true });
      const reference = await post(
        createGraphQLHandler({ schema, limits: NO_LIMITS, compiledExecution: false }),
        query
      );
      expect({ depth, ...cost.result }).toEqual({ depth, ...reference });
      expect(cost.result.status).toBe(200);
      // The plan the handler cached answers the next request the same way.
      expect({ depth, ...(await post(handler, query)) }).toEqual({ depth, ...reference });
      // Answered by a compiled plan, not by the graphql-js fallback.
      expect({ depth, compiles: compiles(schema, query) }).toEqual({ depth, compiles: true });
    }
  });

  // Three ways past what a plan may take, each a short query within every default limit:
  // - 300 implementations, each selecting `kid` in its own fragment: 300 different selection sets,
  //   each over 300 possible types (cost about 600);
  // - `node` under four aliases over 3000 implementations: four selection sets over 3000 possible
  //   types, linear but large;
  // - an argument literal of 4000 items on a field of an interface with 2000 implementations: the
  //   literal is read once for each of them.
  const TOO_LARGE = [
    [
      'each of 300 implementations with its own selection',
      chain(300),
      fanOutQuery(300),
      { node: { kid: { f0: 'v1' } } },
    ],
    ['four aliases over 3000 implementations', chain(3000), ALIASED_QUERY, ALIASED_DATA],
    [
      'an argument literal of 4000 items over 2000 implementations',
      chain(2000),
      `{ node { size(of: [${Array.from({ length: 4000 }, (_, i) => i).join(',')}]) } }`,
      { node: { size: 4000 } },
    ],
  ] as const;

  // @behaviour GQL-HANDLER-003
  test.each(
    TOO_LARGE
  )('a document whose plan would be too large is answered by graphql-js execute(): %s', async (_name, shape, query, data) => {
    const schema = recursiveSchema(shape);
    const compiled = createGraphQLHandler({ schema });
    const reference = await post(createGraphQLHandler({ schema, compiledExecution: false }), query);

    const first = await measureRequest(() => post(compiled, query));
    expect(checkCost(first)).toEqual({ measured: expect.any(String), withinCeilings: true });
    expect(first.result).toEqual(reference);
    // The handler keeps answering it the same way once the document is cached.
    expect(await post(compiled, query)).toEqual(reference);

    expect(reference.status).toBe(200);
    expect(JSON.parse(reference.body)).toEqual({ data });
    expect(compiles(schema, query)).toBe(false);
  });
});

describe('the document cache bounds the plans it keeps', () => {
  // @behaviour GQL-HANDLER-004
  test('unique documents with near-budget plans do not pile up in a full cache', async () => {
    // Each document, `ALIASED_QUERY` behind its own comment, compiles to a plan of about 19 000 steps
    // (four selection sets over 2400 possible types), about 5 MB. A cache keeps a weight of 1000 per
    // document it holds (tokens, compile steps and text), so this 20-document cache keeps one such
    // plan, not all 20 (about 110 MB). The default 1000-document cache works the same way, at
    // 1 000 000.
    const schema = recursiveSchema(chain(2400));
    const handler = createGraphQLHandler({ schema, documentCache: 20 });
    const document = (n: number) => `# ${n}\n${ALIASED_QUERY}`;

    const fill = await measureRequest(async () => {
      const statuses = new Set<number>();
      for (let n = 0; n < 60; n += 1) {
        statuses.add((await post(handler, document(n))).status);
      }
      return statuses;
    });
    expect([...fill.result]).toEqual([200]);
    expect(fill.retainedBytes).toBeLessThan(40 * 1024 * 1024);

    // The plans are compiled ones, not the graphql-js fallback.
    expect(compiles(schema, ALIASED_QUERY)).toBe(true);
    // A dropped document is compiled again with the same answer, and the latest one is still cached.
    for (const n of [0, 59]) {
      expect(JSON.parse((await post(handler, document(n))).body)).toEqual({ data: ALIASED_DATA });
    }
  });
});
