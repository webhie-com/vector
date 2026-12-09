// Apollo Federation v2 subgraphs built with `createSchema({ federation })`, served by a real server.
// Written from docs/graphql.md ("Apollo Federation v2 and External Fields"): `_entities` validates
// every representation and enforces `maxRepresentations` before any `resolveReference` runs,
// dispatches all `resolveReference` calls in one tick so `ctx.loaders` batches them, never mutates
// the objects they return, and `_service { sdl }` returns the directive-preserving subgraph SDL even
// with introspection off. Apps run outside development (introspection off, errors masked).
// The CI graphql@16 job runs this file too.
import { describe, expect, test } from 'bun:test';
import { GraphQLScalarType, GraphQLString } from 'graphql';
import { z } from 'zod';
import {
  createSchema,
  type DefaultGraphQLSchemaContext,
  defineLoaders,
  gqlId,
  graphql,
  type Loaders,
  listOf,
  object,
  query,
} from '../../../src/graphql/index';
import { startApp } from '../../harness';

const ENGINES = [
  { engine: 'compiled plan', compiledExecution: true },
  { engine: 'graphql-js execute()', compiledExecution: false },
] as const;

interface GraphQLBody {
  data?: Record<string, unknown> | null;
  errors?: { message: string; path?: (string | number)[]; extensions?: Record<string, unknown> }[];
}

interface ProductRecord {
  id: string;
  sku: string;
  weight: number;
  price: number;
  internalMargin: number;
}

/** Shared by two entity types: frozen, as a cache or loader might hand it out. */
const SHARED = Object.freeze({ id: 'shared', sku: 'SKU-S', weight: 1, price: 5, internalMargin: 1, label: 'both' });

function subgraph(maxRepresentations = 3) {
  const catalog: ProductRecord[] = [
    { id: 'prod_1', sku: 'SKU-1', weight: 2, price: 29.99, internalMargin: 6.2 },
    { id: 'prod_2', sku: 'SKU-2', weight: 4, price: 9.5, internalMargin: 1.1 },
    { id: 'prod_3', sku: 'SKU-3', weight: 1, price: 3, internalMargin: 0.5 },
  ];
  const frozen = catalog.map((record) => Object.freeze({ ...record }));
  const batches: string[][] = [];
  const resolveReferenceCalls: string[] = [];

  const loaders = defineLoaders({
    productById: async (ids: readonly string[]) => {
      batches.push([...ids]);
      return ids.map((id) => (id === SHARED.id ? SHARED : (frozen.find((item) => item.id === id) ?? null)));
    },
  });
  type Ctx = DefaultGraphQLSchemaContext<Loaders<typeof loaders.defs>>;

  const ProductSchema = z
    .object({
      id: gqlId(z.string()),
      sku: z.string(),
      weight: z.number(),
      price: z.number().describe('Price in USD'),
      internalMargin: z.number(),
    })
    .describe('A catalog product');

  const Product = object<typeof ProductSchema, Ctx>({
    name: 'Product',
    schema: ProductSchema,
    keys: ['id', { fields: 'sku', resolvable: false }],
    shareable: true,
    tags: ['catalog'],
    externalFields: ['weight'],
    fields: {
      price: { shareable: true, override: { from: 'legacy-pricing', label: 'percent(50)' } },
      internalMargin: { inaccessible: true, tags: ['internal'] },
      shippingEstimate: {
        requires: 'weight',
        description: 'Shipping cost estimate',
        deprecation: 'Use shippingQuote',
        directives: [{ name: 'audit', args: { level: 'high' } }],
        schema: {
          input: z.object({ zone: z.string().describe('Delivery zone').default('domestic') }),
          output: z.number(),
        },
        handler: ({ parent, args }) => parent.weight * (args.zone === 'domestic' ? 1.5 : 3),
      },
    },
    resolveReference: ({ ref, ctx }) => {
      resolveReferenceCalls.push(`Product:${String(ref.id)}`);
      return ctx.loaders.productById.load(String(ref.id));
    },
  });

  /** A second entity type whose `resolveReference` can hand back the same frozen object as Product. */
  const Offer = object<undefined, Ctx>({
    name: 'Offer',
    keys: 'id',
    fieldTypes: { id: 'ID' },
    externalFields: ['id'],
    fields: {
      label: {
        override: 'offers-legacy',
        directives: [{ name: 'audit' }],
        schema: { output: z.string() },
        deprecation: true,
        handler: ({ parent }) => String((parent as { label?: string }).label),
      },
    },
    resolveReference: ({ ref }) => {
      resolveReferenceCalls.push(`Offer:${String(ref.id)}`);
      return ref.id === SHARED.id ? SHARED : null;
    },
  });

  /** An entity whose `resolveReference` fails in every way it can. */
  const Flaky = object<undefined, Ctx>({
    name: 'Flaky',
    keys: 'id',
    externalFields: ['id'],
    fieldTypes: { id: 'ID' },
    resolveReference: ({ ref }) => {
      resolveReferenceCalls.push(`Flaky:${String(ref.id)}`);
      if (ref.id === 'throws') throw new Error('resolveReference exploded');
      if (ref.id === 'rejects') return Promise.reject(new Error('resolveReference rejected'));
      // oxlint-disable-next-line no-throw-literal -- a resolveReference that throws a non-Error value
      if (ref.id === 'throws-value') throw 'not an Error';
      return null;
    },
  });

  /** An entity owned by another subgraph: no resolveReference, resolved to its representation. */
  const UserStub = object<undefined, Ctx>({
    name: 'User',
    external: true,
    keys: 'id',
    externalFields: ['id', 'tier'],
    fieldTypes: { id: 'ID', tier: 'String' },
    fields: {
      recommendedProducts: { provides: 'sku', schema: { output: listOf(Product) }, handler: () => catalog.slice(0, 1) },
    },
  });

  /**
   * A stub with no schema: its key fields become fields of their own (`id` an ID, the rest String
   * unless `fieldTypes` says otherwise), resolved from the representation.
   */
  const Account = object<undefined, Ctx>({
    name: 'Account',
    external: true,
    inaccessible: true,
    keys: ['id', 'region number'],
    externalFields: ['since'],
    fieldTypes: { number: 'Int', since: 'DateTime' },
  });

  /** Keys that are all `resolvable: false`: not in the `_Entity` union. */
  const WarehouseSchema = z.object({ code: z.string(), region: z.enum(['EU', 'US']).meta({ title: 'Region' }) });
  const Warehouse = object({ name: 'Warehouse', schema: WarehouseSchema, keys: { fields: 'code', resolvable: false } });

  const DateTime = new GraphQLScalarType({
    name: 'DateTime',
    description: 'An ISO-8601 date-time',
    specifiedByURL: 'https://scalars.graphql.org/andimarek/date-time',
  });

  const schema = createSchema<Loaders<typeof loaders.defs>, Ctx>({
    federation: { version: '2.7', maxRepresentations },
    loaders,
    directives: [
      {
        name: 'audit',
        description: 'Audit trail level',
        locations: ['FIELD_DEFINITION'],
        args: { level: { type: GraphQLString, description: 'How much to record' } },
        isRepeatable: true,
      },
    ],
    schemaDirectives: [{ name: 'composeDirective', args: { name: '@audit' } }],
    scalars: [DateTime],
    objects: [Product, Offer, Flaky, UserStub, Account, Warehouse],
    resolveType: { CatalogItem: (value) => ('code' in (value as object) ? 'Warehouse' : 'Product') },
    query: {
      topProducts: query({ output: listOf(Product), handler: () => catalog }),
      productsIn: query({
        schema: {
          input: z.object({
            filter: z
              .object({ minPrice: z.number().describe('Lowest price in USD'), skus: z.array(z.string()).optional() })
              .meta({ title: 'ProductFilter', description: 'Which products to list' }),
          }),
          output: listOf(Product),
        },
        handler: ({ args }) =>
          catalog.filter(
            (item) => item.price >= args.filter.minPrice && (args.filter.skus?.includes(item.sku) ?? true)
          ),
      }),
      catalogItems: query({
        output: z.array(z.union([ProductSchema, WarehouseSchema]).meta({ title: 'CatalogItem' })),
        handler: () => [...catalog.slice(2, 3), { code: 'W1', region: 'US' as const }],
      }),
      warehouse: query({
        schema: { input: z.object({ code: z.string() }), output: Warehouse },
        handler: ({ args }) => ({ code: args.code, region: 'EU' as const }),
      }),
    },
  });
  return { schema, batches, resolveReferenceCalls, frozen };
}

async function postTo(
  app: { fetch(path: string, init?: RequestInit): Promise<Response> },
  source: string,
  variables?: unknown
) {
  const res = await app.fetch('/graphql', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ query: source, variables }),
  });
  return (await res.json()) as GraphQLBody;
}

const ENTITIES = `query ($representations: [_Any!]!) {
  _entities(representations: $representations) {
    __typename
    ... on Product { id sku price shippingEstimate }
    ... on Offer { id label }
    ... on User { id tier recommendedProducts { sku } }
    ... on Account { id region number since }
    ... on Flaky { id }
  }
}`;

describe('Federation _service { sdl }', () => {
  // @behaviour GQL-FED-012
  test('returns the directive-preserving subgraph SDL while introspection is off', async () => {
    await using app = await startApp({ routes: [graphql({ schema: subgraph().schema })] });
    const introspection = await postTo(app, '{ __schema { queryType { name } } }');
    expect(introspection.data).toBeUndefined();

    const body = await postTo(app, '{ _service { sdl } }');
    expect(body.errors).toBeUndefined();
    const sdl = String((body.data?._service as { sdl?: string } | undefined)?.sdl);
    for (const line of [
      'extend schema @link(url: "https://specs.apollo.dev/federation/v2.7", import: ["@key", "@external", "@requires", "@provides", "@shareable", "@override", "@inaccessible", "@tag", "@composeDirective"]) @composeDirective(name: "@audit")',
      'directive @audit(',
      ') repeatable on FIELD_DEFINITION',
      '"""A catalog product"""',
      'type Product @key(fields: "id") @key(fields: "sku", resolvable: false) @shareable @tag(name: "catalog") {',
      '  weight: Float! @external',
      '  price: Float! @shareable @override(from: "legacy-pricing", label: "percent(50)")',
      '  internalMargin: Float! @inaccessible @tag(name: "internal")',
      '    zone: String = "domestic"',
      '  ): Float! @audit(level: "high") @requires(fields: "weight") @deprecated(reason: "Use shippingQuote")',
      'type User @key(fields: "id") {',
      '  recommendedProducts: [Product!]! @provides(fields: "sku")',
      '  tier: String! @external',
      'type Warehouse @key(fields: "code", resolvable: false) {',
      'enum Region {',
      'type Account @key(fields: "id") @key(fields: "region number") @inaccessible {',
      '  since: DateTime! @external',
      '  id: ID!',
      '  region: String!',
      '  number: Int!',
      '  label: String! @audit @override(from: "offers-legacy") @deprecated',
      'union CatalogItem = Product | Warehouse',
      '"""An ISO-8601 date-time"""',
      'scalar DateTime @specifiedBy(url: "https://scalars.graphql.org/andimarek/date-time")',
      '"""Which products to list"""',
      'input ProductFilter {',
      '  """Lowest price in USD"""',
      '  minPrice: Float!',
      '  skus: [String!]',
      '    filter: ProductFilter!',
    ]) {
      expect(sdl.split('\n')).toContain(line);
    }
    // The subgraph SDL leaves out what the router adds: _service, _entities and the Federation types.
    expect(sdl).not.toContain('_entities');
    expect(sdl).not.toContain('_Service');
    expect(sdl).not.toContain('scalar _Any');
  });
});

describe('Federation subgraph queries', () => {
  test.each(ENGINES)('$engine: the subgraph serves its own union, input object and entity fields', async ({
    compiledExecution,
  }) => {
    await using app = await startApp({ routes: [graphql({ schema: subgraph().schema, compiledExecution })] });
    const body = await postTo(
      app,
      `query ($filter: ProductFilter!) {
        productsIn(filter: $filter) { id price }
        catalogItems { __typename ... on Product { sku } ... on Warehouse { code region } }
        warehouse(code: "W9") { code region }
      }`,
      { filter: { minPrice: 5, skus: ['SKU-1', 'SKU-2', 'SKU-3'] } }
    );
    expect(body).toEqual({
      data: {
        productsIn: [
          { id: 'prod_1', price: 29.99 },
          { id: 'prod_2', price: 9.5 },
        ],
        catalogItems: [
          { __typename: 'Product', sku: 'SKU-3' },
          { __typename: 'Warehouse', code: 'W1', region: 'US' },
        ],
        warehouse: { code: 'W9', region: 'EU' },
      },
    });
  });

  // docs/graphql.md:510: `federation: true` defaults to `{ version: '2.7', maxRepresentations: 100 }`.
  // @behaviour GQL-FED-008 GQL-FED-012
  test('a subgraph that only contributes entities: no Query type in its SDL, and 100 representations at most', async () => {
    const Review = object({
      name: 'Review',
      schema: z.object({ id: gqlId(z.string()), stars: z.number().int().min(1).max(5) }),
      keys: 'id',
      resolveReference: ({ ref }) => ({ id: String(ref.id), stars: 4 }),
    });
    await using app = await startApp({
      routes: [graphql({ schema: createSchema({ federation: true, objects: [Review] }) })],
    });

    const service = await postTo(app, '{ _service { sdl } }');
    const sdl = String((service.data?._service as { sdl?: string } | undefined)?.sdl);
    expect(sdl).toContain('extend schema @link(url: "https://specs.apollo.dev/federation/v2.7"');
    expect(sdl).toContain('type Review @key(fields: "id") {');
    expect(sdl).not.toContain('type Query');

    const entities = 'query ($r: [_Any!]!) { _entities(representations: $r) { ... on Review { id stars } } }';
    const reps = (count: number) => Array.from({ length: count }, (_, i) => ({ __typename: 'Review', id: `r${i}` }));
    const atLimit = await postTo(app, entities, { r: reps(100) });
    expect(atLimit.errors).toBeUndefined();
    expect((atLimit.data?._entities as unknown[] | undefined)?.[99]).toEqual({ id: 'r99', stars: 4 });

    const over = await postTo(app, entities, { r: reps(101) });
    expect(over.data).toBeNull();
    expect(over.errors?.map((error) => [error.message, error.extensions?.code])).toEqual([
      ['Too many entity representations: received 101, maximum allowed is 100.', 'BAD_USER_INPUT'],
    ]);
  });
});

describe('Federation _entities', () => {
  // @behaviour GQL-FED-009
  test.each(
    ENGINES
  )('$engine: every resolveReference of one request runs in one tick, so the loader batches them', async ({
    compiledExecution,
  }) => {
    const graph = subgraph();
    await using app = await startApp({ routes: [graphql({ schema: graph.schema, compiledExecution })] });
    const body = await postTo(app, ENTITIES, {
      representations: [
        { __typename: 'Product', id: 'prod_2' },
        { __typename: 'Product', id: 'prod_1' },
        { __typename: 'Product', id: 'prod_2' },
      ],
    });
    expect(body).toEqual({
      data: {
        _entities: [
          { __typename: 'Product', id: 'prod_2', sku: 'SKU-2', price: 9.5, shippingEstimate: 6 },
          { __typename: 'Product', id: 'prod_1', sku: 'SKU-1', price: 29.99, shippingEstimate: 3 },
          { __typename: 'Product', id: 'prod_2', sku: 'SKU-2', price: 9.5, shippingEstimate: 6 },
        ],
      },
    });
    expect(graph.batches).toEqual([['prod_2', 'prod_1']]);
  });

  // @behaviour GQL-FED-008
  test.each(
    ENGINES
  )('$engine: more representations than maxRepresentations fail with BAD_USER_INPUT before any resolveReference', async ({
    compiledExecution,
  }) => {
    const graph = subgraph(3);
    await using app = await startApp({ routes: [graphql({ schema: graph.schema, compiledExecution })] });
    const representations = ['prod_1', 'prod_2', 'prod_3', 'prod_1'].map((id) => ({ __typename: 'Product', id }));
    const body = await postTo(app, ENTITIES, { representations });
    expect(body.data).toBeNull();
    expect(body.errors?.map((error) => [error.message, error.extensions?.code, error.path])).toEqual([
      ['Too many entity representations: received 4, maximum allowed is 3.', 'BAD_USER_INPUT', ['_entities']],
    ]);
    expect(graph.resolveReferenceCalls).toEqual([]);
    expect(graph.batches).toEqual([]);

    // At the limit, they are resolved.
    const atLimit = await postTo(app, ENTITIES, { representations: representations.slice(0, 3) });
    expect((atLimit.data?._entities as unknown[] | undefined)?.length).toBe(3);
  });

  // docs/graphql.md:515: `_entities` validates all representations upfront.
  // @behaviour GQL-FED-008
  test('an invalid representation anywhere in the list fails the request before any resolveReference', async () => {
    const graph = subgraph();
    await using app = await startApp({ routes: [graphql({ schema: graph.schema })] });
    const valid = { __typename: 'Product', id: 'prod_1' };
    const cases: [unknown, string][] = [
      ['not an object', 'Invalid entity representation at index 1: expected a non-null object.'],
      [{ id: 'prod_2' }, 'Invalid entity representation at index 1: missing string "__typename".'],
      [{ __typename: '', id: 'x' }, 'Invalid entity representation at index 1: missing string "__typename".'],
      [
        { __typename: 'Warehouse', code: 'W1' },
        'Unknown or non-resolvable entity type "Warehouse" in _entities representation at index 1.',
      ],
      [{ __typename: 'Nope' }, 'Unknown or non-resolvable entity type "Nope" in _entities representation at index 1.'],
    ];
    for (const [invalid, message] of cases) {
      const body = await postTo(app, ENTITIES, { representations: [valid, invalid] });
      expect(body.data).toBeNull();
      expect(body.errors?.map((error) => [error.message, error.extensions?.code])).toEqual([
        [message, 'BAD_USER_INPUT'],
      ]);
    }
    expect(graph.resolveReferenceCalls).toEqual([]);
  });

  // @behaviour GQL-FED-010
  test.each(
    ENGINES
  )('$engine: frozen objects from resolveReference are served and never mutated, even when shared by two types', async ({
    compiledExecution,
  }) => {
    const graph = subgraph();
    const before = graph.frozen.map((record) => JSON.stringify(record));
    await using app = await startApp({ routes: [graphql({ schema: graph.schema, compiledExecution })] });
    const body = await postTo(app, ENTITIES, {
      representations: [
        { __typename: 'Product', id: 'prod_1' },
        { __typename: 'Product', id: 'shared' },
        { __typename: 'Offer', id: 'shared' },
      ],
    });
    expect(body).toEqual({
      data: {
        _entities: [
          { __typename: 'Product', id: 'prod_1', sku: 'SKU-1', price: 29.99, shippingEstimate: 3 },
          { __typename: 'Product', id: 'shared', sku: 'SKU-S', price: 5, shippingEstimate: 1.5 },
          { __typename: 'Offer', id: 'shared', label: 'both' },
        ],
      },
    });
    expect(graph.frozen.map((record) => JSON.stringify(record))).toEqual(before);
    expect(graph.frozen.every((record) => Object.isFrozen(record))).toBe(true);
    expect(Object.keys(SHARED)).toEqual(['id', 'sku', 'weight', 'price', 'internalMargin', 'label']);
  });

  // docs/graphql.md:513: an `external: true` stub needs no resolveReference.
  test.each(
    ENGINES
  )('$engine: an external stub resolves to its representation; a failing resolveReference nulls only its entity', async ({
    compiledExecution,
  }) => {
    const graph = subgraph(10);
    await using app = await startApp({ routes: [graphql({ schema: graph.schema, compiledExecution })] });
    const body = await postTo(app, ENTITIES, {
      representations: [
        { __typename: 'User', id: 'u1', tier: 'gold' },
        { __typename: 'Account', id: 'a1', region: 'eu', number: 7, since: '2026-01-02T03:04:05Z' },
        { __typename: 'Flaky', id: 'throws' },
        { __typename: 'Flaky', id: 'rejects' },
        { __typename: 'Flaky', id: 'throws-value' },
        { __typename: 'Flaky', id: 'missing' },
        { __typename: 'Offer', id: 'unknown-offer' },
      ],
    });
    expect(body.data).toEqual({
      _entities: [
        { __typename: 'User', id: 'u1', tier: 'gold', recommendedProducts: [{ sku: 'SKU-1' }] },
        { __typename: 'Account', id: 'a1', region: 'eu', number: 7, since: '2026-01-02T03:04:05Z' },
        null,
        null,
        null,
        null,
        null,
      ],
    });
    // Errors of async entries are listed as they settle, so compare them by path.
    const byPath = Object.fromEntries(
      (body.errors ?? []).map((error) => [error.path?.join('.'), [error.message, error.extensions?.code]])
    );
    expect(byPath).toEqual({
      '_entities.2': ['Unexpected error.', 'INTERNAL_SERVER_ERROR'],
      '_entities.3': ['Unexpected error.', 'INTERNAL_SERVER_ERROR'],
      '_entities.4': ['Unexpected error.', 'INTERNAL_SERVER_ERROR'],
    });
    expect(JSON.stringify(body)).not.toContain('exploded');
  });
});
