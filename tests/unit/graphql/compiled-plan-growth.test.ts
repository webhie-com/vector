// Regression tests for VEC-121. The compiled executor compiled a selection nested through a field
// that returns an interface or union once for every implementation at every level, so its plan
// grew as implementations^depth: `{ node { f0 kid { f0 kid { ... } } } }` with 5 implementations at
// depth 8 took 0.5 s and 2.6 GB on its first request, and with 50 at depth 3 it kept 3.7 GB. The
// query costs about 20, so no limit stopped it.
// Documented contract (docs/graphql.md, "AOT-Safe Precompiled Execution Plan"): a sub-plan is
// compiled once per type and selection set and shared by every path that reaches it, so compile
// time and plan memory grow with selections × possible types; a document whose plan would still be
// too large runs on graphql-js `execute()`, with the same response. `compileOperationPlan` returns
// `null` for a document that must run on graphql-js. The CI graphql@16 job runs this file too.
import { describe, expect, test } from 'bun:test';
import { type GraphQLSchema, type OperationDefinitionNode, parse } from 'graphql';
import { createGraphQLHandler, type GraphQLLimits, requireGraphqlPeer } from '../../../src/graphql';
import { compileOperationPlan } from '../../../src/graphql/executor';
import {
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

// Every interface shape, and every union shape (a union has no fields to select directly).
const SHAPES: RecursiveShape[] = (['interface', 'union'] as const).flatMap((abstract) =>
  (['nullable', 'nonNull', 'list'] as const).flatMap((wrap) =>
    (['fields', 'inline', 'named'] as const)
      .filter((style) => abstract === 'interface' || style !== 'fields')
      .map((style) => ({ implementations: IMPLEMENTATIONS, abstract, wrap, style }))
  )
);

// The executor's own bound, whatever the limits: a list at every level costs 10^depth.
const NO_LIMITS: GraphQLLimits = { maxCost: false, depth: false };

describe('compiled plans grow with selections × possible types, not with paths', () => {
  // @behaviour GQL-HANDLER-003
  test.each(
    SHAPES.map((shape) => [`${shape.abstract}, ${shape.wrap}, ${shape.style}`, shape] as const)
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

  // Two ways past what a plan may take, each a short query within every default limit:
  // - 300 implementations, each selecting `kid` in its own fragment: 300 different selection sets,
  //   each over 300 possible types (cost about 600);
  // - `node` under four aliases over 3000 implementations: four selection sets over 3000 possible
  //   types, linear but large.
  const chain = (implementations: number): RecursiveShape => ({
    implementations,
    abstract: 'interface',
    wrap: 'nullable',
    style: 'fields',
  });
  const aliases = ['a0', 'a1', 'a2', 'a3'];
  const TOO_LARGE = [
    [
      'each of 300 implementations with its own selection',
      chain(300),
      fanOutQuery(300),
      { node: { kid: { f0: 'v1' } } },
    ],
    [
      'four aliases over 3000 implementations',
      chain(3000),
      `{ ${aliases.map((alias) => `${alias}: node { f0 }`).join(' ')} }`,
      Object.fromEntries(aliases.map((alias) => [alias, { f0: 'v0' }])),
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
