// A subgraph schema built by `@apollo/subgraph` (docs/graphql.md, "`@apollo/subgraph` Interop"),
// served through `graphql({ schema })` by a real server on both engines. `buildSubgraphSchema` takes
// a DocumentNode or an array of modules; a lone `{ typeDefs, resolvers }` object is not accepted.
// `@apollo/subgraph` is a devDependency only. The CI graphql@16 job runs this file too.
import { describe, expect, test } from 'bun:test';
import { buildSubgraphSchema } from '@apollo/subgraph';
import { parse } from 'graphql';
import { graphql } from '../../../src/graphql/index';
import { startApp } from '../../harness';

const ENGINES = [
  { engine: 'compiled plan', compiledExecution: true },
  { engine: 'graphql-js execute()', compiledExecution: false },
] as const;

interface Product {
  id: string;
  name: string;
}

const PRODUCTS = new Map<string, Product>([
  ['p1', { id: 'p1', name: 'Desk lamp' }],
  ['p2', { id: 'p2', name: 'Monitor arm' }],
]);

const TYPE_DEFS = `
  extend schema @link(url: "https://specs.apollo.dev/federation/v2.7", import: ["@key", "@shareable"])

  type Query {
    product(id: ID!): Product
  }

  type Product @key(fields: "id") {
    id: ID!
    name: String! @shareable
  }
`;

function subgraphSchema() {
  return buildSubgraphSchema([
    {
      typeDefs: parse(TYPE_DEFS),
      resolvers: {
        Query: { product: (_parent: unknown, args: { id: string }) => PRODUCTS.get(args.id) ?? null },
        Product: { __resolveReference: (reference: { id: string }) => PRODUCTS.get(reference.id) ?? null },
      },
    },
  ]);
}

async function post(app: { fetch: (path: string, init?: RequestInit) => Promise<Response> }, query: string) {
  const res = await app.fetch('/graphql', {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'application/graphql-response+json' },
    body: JSON.stringify({ query }),
  });
  return { status: res.status, body: (await res.json()) as { data?: Record<string, unknown>; errors?: unknown[] } };
}

describe('a buildSubgraphSchema() schema served by graphql({ schema })', () => {
  // @behaviour GQL-FED-013
  test.each(ENGINES)('$engine: _service { sdl }, _entities and a root query', async ({ compiledExecution }) => {
    await using app = await startApp({
      routes: [graphql({ schema: subgraphSchema(), compiledExecution })],
      config: { development: false },
    });

    // Apollo's own `_service` resolver: the SDL with the federation directives, outside development too.
    const service = await post(app, '{ _service { sdl } }');
    expect(service.status).toBe(200);
    const sdl = (service.body.data?._service as { sdl?: string } | undefined)?.sdl ?? '';
    expect(sdl).toContain('type Product @key(fields: "id")');
    expect(sdl).toContain('name: String! @shareable');

    const entities = await post(
      app,
      `{ _entities(representations: [
           { __typename: "Product", id: "p2" },
           { __typename: "Product", id: "missing" },
           { __typename: "Product", id: "p1" }
         ]) { ... on Product { id name } } }`
    );
    expect(entities).toEqual({
      status: 200,
      body: { data: { _entities: [{ id: 'p2', name: 'Monitor arm' }, null, { id: 'p1', name: 'Desk lamp' }] } },
    });

    expect(await post(app, '{ product(id: "p1") { name } }')).toEqual({
      status: 200,
      body: { data: { product: { name: 'Desk lamp' } } },
    });
  });
});
