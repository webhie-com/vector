// Unit tests for the GraphQL query cost limit (VEC-98): `resolveGraphQLLimits`, the per-field
// override check at endpoint creation, the cost function behind `limits.maxCost`
// (`analyzeOperationCost`), and `createGraphQLHandler` rejecting a costly operation before any
// resolver runs. The HTTP contract is tested through a real server in
// tests/integration/graphql/cost-limit.test.ts.
import { describe, expect, spyOn, test } from 'bun:test';
import type { DocumentNode, OperationDefinitionNode } from 'graphql';
import { z } from 'zod';
import { ConfigurationError } from '../../../src/errors';
import {
  createGraphQLHandler,
  createSchema,
  type GraphQLLimits,
  graphql,
  object,
  query,
  requireGraphqlPeer,
  resolveGraphQLLimits,
} from '../../../src/graphql';
import { analyzeOperationCost } from '../../../src/graphql/rules';
import { INTROSPECTION_QUERY } from '../../../src/graphql/ui/lib';
import { expectElapsedBelow } from '../../helpers/timing';

const gql = requireGraphqlPeer();
const {
  GraphQLFloat,
  GraphQLID,
  GraphQLInt,
  GraphQLInterfaceType,
  GraphQLList,
  GraphQLNonNull,
  GraphQLObjectType,
  GraphQLSchema,
  GraphQLString,
  parse,
} = gql;

let resolverCalls = 0;
const items = () => {
  resolverCalls += 1;
  return [{ id: '1' }, { id: '2' }];
};

const Node: InstanceType<typeof GraphQLObjectType> = new GraphQLObjectType({
  name: 'Node',
  fields: () => ({
    id: { type: GraphQLID },
    children: { type: new GraphQLList(Node), resolve: items },
    page: { type: new GraphQLList(Node), args: { first: { type: GraphQLInt } }, resolve: items },
    child: { type: Node, resolve: () => ({ id: 'c' }) },
  }),
});

/** The overrides sit on the implementations' fields, not on the interface's. */
const Shape = new GraphQLInterfaceType({
  name: 'Shape',
  fields: () => ({ id: { type: GraphQLID }, heavy: { type: GraphQLString }, parts: { type: new GraphQLList(Node) } }),
});
const shapeType = (name: string, heavy: Record<string, unknown>, parts: Record<string, unknown>) =>
  new GraphQLObjectType({
    name,
    interfaces: [Shape],
    fields: () => ({
      id: { type: GraphQLID },
      heavy: { type: GraphQLString, extensions: heavy },
      parts: { type: new GraphQLList(Node), extensions: parts },
    }),
  });

const schema = new GraphQLSchema({
  types: [shapeType('Square', { cost: 500 }, { listSize: 49 }), shapeType('Circle', {}, { listSize: 9 })],
  query: new GraphQLObjectType({
    name: 'Query',
    fields: {
      label: { type: GraphQLString, resolve: () => 'label' },
      tags: { type: new GraphQLList(GraphQLString), args: { first: { type: GraphQLInt } } },
      matrix: { type: new GraphQLList(new GraphQLList(Node)), args: { first: { type: GraphQLInt } } },
      grid: {
        type: new GraphQLNonNull(new GraphQLList(new GraphQLNonNull(new GraphQLList(GraphQLString)))),
        args: { first: { type: GraphQLInt } },
        extensions: { listSize: 3 },
      },
      taken: { type: new GraphQLList(Node), args: { take: { type: GraphQLInt } } },
      empty: { type: new GraphQLList(Node), args: { first: { type: GraphQLInt } }, extensions: { listSize: 0 } },
      shape: { type: Shape },
      node: { type: Node, resolve: () => ({ id: 'n' }) },
      nodes: { type: new GraphQLList(Node), resolve: items },
      page: {
        type: new GraphQLList(Node),
        args: { first: { type: GraphQLInt }, last: { type: GraphQLInt }, limit: { type: GraphQLInt } },
        resolve: items,
      },
      strict: {
        type: new GraphQLList(Node),
        args: { first: { type: new GraphQLNonNull(GraphQLInt) } },
        resolve: items,
      },
      ratio: { type: new GraphQLList(Node), args: { first: { type: GraphQLFloat } }, resolve: items },
      filtered: {
        type: new GraphQLList(Node),
        args: { term: { type: GraphQLString }, first: { type: GraphQLInt } },
        resolve: items,
      },
    },
  }),
});

function operationOf(document: DocumentNode): OperationDefinitionNode {
  const operation = document.definitions.find((definition) => definition.kind === 'OperationDefinition');
  if (operation?.kind !== 'OperationDefinition') {
    throw new Error('no operation');
  }
  return operation;
}

function costOf(text: string, variables?: Record<string, unknown>, options: { maxCost?: number } = {}) {
  const document = parse(text);
  return analyzeOperationCost(schema, document, operationOf(document), {
    maxCost: options.maxCost ?? 1_000_000_000,
    variables,
    graphql: gql,
  });
}

/** `{ node { ...F0 } }` where each of `levels` fragments selects the next one through `spread`. */
function diamond(levels: number, spread: (next: string) => string): string {
  const fragments: string[] = [];
  for (let i = 0; i < levels; i += 1) {
    fragments.push(`fragment F${i} on Node { ${spread(`F${i + 1}`)} }`);
  }
  fragments.push(`fragment F${levels} on Node { id }`);
  return `{ node { ...F0 } } ${fragments.join(' ')}`;
}

describe('resolveGraphQLLimits', () => {
  // @behaviour GQL-LIMIT-022
  test('defaults to maxCost 10000 and defaultListSize 10', () => {
    const resolved = resolveGraphQLLimits();
    expect(resolved.maxCost).toBe(10_000);
    expect(resolved.defaultListSize).toBe(10);
    expect(resolveGraphQLLimits({ maxCost: 5, defaultListSize: 2.5 })).toMatchObject({
      maxCost: 5,
      defaultListSize: 2.5,
    });
    expect(resolveGraphQLLimits({ defaultListSize: 1 }).defaultListSize).toBe(1);
  });

  // @behaviour GQL-LIMIT-022
  test('maxCost false or 0 turns the limit off', () => {
    expect(resolveGraphQLLimits({ maxCost: false }).maxCost).toBe(false);
    expect(resolveGraphQLLimits({ maxCost: 0 }).maxCost).toBe(false);
  });

  // @behaviour GQL-LIMIT-022
  test.each([-1, Number.NaN, Number.POSITIVE_INFINITY, '100', null, true])('rejects maxCost %p', (maxCost) => {
    expect(() => resolveGraphQLLimits({ maxCost } as unknown as GraphQLLimits)).toThrow(ConfigurationError);
  });

  // @behaviour GQL-LIMIT-022
  test.each([
    0,
    0.5,
    -1,
    Number.NaN,
    Number.POSITIVE_INFINITY,
    '10',
    null,
    false,
  ])('rejects defaultListSize %p', (size) => {
    expect(() => resolveGraphQLLimits({ defaultListSize: size } as unknown as GraphQLLimits)).toThrow(
      new ConfigurationError('GraphQL limits.defaultListSize must be a finite number of at least 1')
    );
  });
});

describe('per-field cost and listSize overrides', () => {
  const withField = (extensions: Record<string, unknown>) => {
    const Shape = new GraphQLInterfaceType({ name: 'Shape', fields: { area: { type: GraphQLFloat } } });
    return new GraphQLSchema({
      types: [Shape],
      query: new GraphQLObjectType({ name: 'Query', fields: { bad: { type: GraphQLString, extensions } } }),
    });
  };

  // @behaviour GQL-LIMIT-020
  test.each([
    { cost: -1 },
    { cost: Number.NaN },
    { cost: Number.POSITIVE_INFINITY },
    { cost: '5' },
    { cost: null },
    { listSize: -1 },
    { listSize: '10' },
    { listSize: Number.NaN },
  ])('rejects extensions %p when the endpoint is created', (extensions) => {
    const key = Object.keys(extensions)[0];
    expect(() => createGraphQLHandler({ schema: withField(extensions) })).toThrow(
      new ConfigurationError(`GraphQL field "Query.bad": ${key} must be a non-negative finite number`)
    );
    // Also when the limit is off, and through graphql().
    expect(() => createGraphQLHandler({ schema: withField(extensions), limits: { maxCost: false } })).toThrow(
      ConfigurationError
    );
    expect(() => graphql({ schema: withField(extensions) })).toThrow(ConfigurationError);
  });

  // @behaviour GQL-LIMIT-020
  test('checks interface fields too, and accepts non-negative finite numbers', () => {
    const Shape = new GraphQLInterfaceType({
      name: 'Shape',
      fields: { corners: { type: new GraphQLList(GraphQLInt), extensions: { listSize: -2 } } },
    });
    const Square = new GraphQLObjectType({
      name: 'Square',
      interfaces: [Shape],
      fields: { corners: { type: new GraphQLList(GraphQLInt) } },
    });
    const shapes = new GraphQLSchema({
      types: [Square],
      query: new GraphQLObjectType({ name: 'Query', fields: { shape: { type: Shape } } }),
    });
    expect(() => createGraphQLHandler({ schema: shapes })).toThrow(/"Shape\.corners": listSize/);
    expect(() => createGraphQLHandler({ schema: withField({ cost: 0, listSize: 2.5 }) })).not.toThrow();
    expect(() => createGraphQLHandler({ schema: withField({ unrelated: 'x' }) })).not.toThrow();
  });

  // @behaviour GQL-LIMIT-020
  test('createSchema() puts cost and listSize on the field, where graphql() checks them', () => {
    const Item = object({
      name: 'Item',
      schema: z.object({ id: z.string() }),
      fields: { related: { schema: { output: z.array(z.object({ id: z.string() })) }, listSize: 3, cost: 2 } },
    });
    const built = createSchema({
      objects: [Item],
      query: { item: query({ schema: { output: Item }, cost: 7, handler: () => ({ id: 'i' }) }) },
    });
    const queryType = built.getQueryType();
    expect(queryType?.getFields().item?.extensions).toMatchObject({ cost: 7 });
    const itemType = built.getType('Item') as InstanceType<typeof GraphQLObjectType>;
    expect(itemType.getFields().related?.extensions).toMatchObject({ cost: 2, listSize: 3 });
    expect(itemType.getFields().id?.extensions?.cost).toBeUndefined();

    const invalid = createSchema({
      query: { item: query({ schema: { output: z.string() }, cost: -1, handler: () => 'x' }) },
    });
    expect(() => graphql({ schema: invalid })).toThrow(/"Query\.item": cost must be a non-negative finite number/);
  });
});

describe('analyzeOperationCost', () => {
  // @behaviour GQL-LIMIT-016
  test('each field costs 1 times the list sizes of the list fields it is nested in', () => {
    expect(costOf('{ label }').cost).toBe(1);
    expect(costOf('{ nodes { id } }').cost).toBe(1 + 10);
    expect(costOf('{ nodes { id children { id } } }').cost).toBe(1 + 10 * (1 + 1 + 10));
    expect(costOf('{ node { child { id } } }').cost).toBe(3);
    expect(costOf('{ a: label b: label }').cost).toBe(2);
    expect(costOf('mutation { label }').cost).toBe(0); // no mutation type: nothing to count
  });

  // @behaviour GQL-LIMIT-016 GQL-LIMIT-019
  test('each item of a list counts at least 1', () => {
    expect(costOf('{ nodes { __typename } }').cost).toBe(1 + 10);
    expect(costOf('{ tags }').cost).toBe(1 + 10);
    expect(costOf('{ tags(first: 5) }').cost).toBe(1 + 5);
    expect(costOf('{ page(first: 0) { __typename } }').cost).toBe(1);
    for (const text of [
      '{ page(first: 1000000000) { __typename } }',
      // 1 + 99 + 9900 = 10000 when an item that selects only `__typename` counted 0.
      '{ page(first: 99) { page(first: 100) { page(first: 1000000000) { __typename } } } }',
      '{ tags(first: 1000000000) }',
    ]) {
      expect(costOf(text, {}, { maxCost: 10_000 }).cost).toBe(10_001);
    }
  });

  // @behaviour GQL-LIMIT-016
  test("each inner list of a list of lists multiplies by the field's listSize, else defaultListSize", () => {
    expect(costOf('{ matrix(first: 3) { id } }').cost).toBe(1 + 3 * 10);
    expect(costOf('{ matrix { id } }').cost).toBe(1 + 10 * 10);
    // `[[String]!]!` with `listSize: 3`.
    expect(costOf('{ grid(first: 2) }').cost).toBe(1 + 2 * 3);
    expect(costOf('{ grid }').cost).toBe(1 + 3 * 3);
  });

  // @behaviour GQL-LIMIT-020
  test("a field selected on an interface uses the largest override among its implementations' fields", () => {
    expect(costOf('{ shape { heavy } }').cost).toBe(1 + 500);
    expect(costOf('{ shape { parts { id } } }').cost).toBe(1 + 1 + 49);
    expect(costOf('{ shape { id } }').cost).toBe(2);
    // On an implementation, its own field's overrides apply.
    expect(costOf('{ shape { ... on Circle { heavy parts { id } } } }').cost).toBe(1 + 1 + 1 + 9);
  });

  // @behaviour GQL-LIMIT-020
  test('the implementations of an interface are scanned once per schema and field, not on every request', () => {
    const Item = new GraphQLInterfaceType({
      name: 'Item',
      fields: { id: { type: GraphQLID }, weight: { type: GraphQLInt } },
    });
    const implementations = Array.from(
      { length: 50 },
      (_, i) =>
        new GraphQLObjectType({
          name: `Item${i}`,
          interfaces: [Item],
          fields: { id: { type: GraphQLID }, weight: { type: GraphQLInt, extensions: { cost: i } } },
        })
    );
    const items = new GraphQLSchema({
      types: implementations,
      query: new GraphQLObjectType({ name: 'Query', fields: { item: { type: Item } } }),
    });
    const scans = spyOn(items, 'getPossibleTypes');
    const document = parse('{ item { id weight } other: item { weight } }');
    for (let request = 0; request < 3; request += 1) {
      const result = analyzeOperationCost(items, document, operationOf(document), { maxCost: 10_000, graphql: gql });
      expect(result.cost).toBe(1 + 1 + 49 + (1 + 49));
    }
    // One scan for `id` and one for `weight`, in the first request only.
    expect(scans).toHaveBeenCalledTimes(2);
  });

  // @behaviour GQL-LIMIT-020
  test("a field's listSize of 0 makes that list and everything under it free, unless the request sizes it", () => {
    expect(costOf('{ empty { id children { id children { id } } } }').cost).toBe(1);
    expect(costOf('{ empty(first: 2) { id } }').cost).toBe(1 + 2);
  });

  // @behaviour GQL-LIMIT-016
  test('saturates at maxCost + 1', () => {
    expect(costOf('{ page(first: 2147483647) { page(first: 2147483647) { id } } }', {}, { maxCost: 100 })).toEqual({
      cost: 101,
      cacheable: true,
    });
    expect(costOf('{ page(first: 0) { page(first: 2147483647) { id } } }', {}, { maxCost: 100 }).cost).toBe(1);
  });

  // @behaviour GQL-LIMIT-017
  test('list sizes come from first, last or limit, literal or variable, else defaultListSize', () => {
    expect(costOf('{ page(first: 3, last: 7, limit: 5) { id } }')).toEqual({ cost: 8, cacheable: true });
    expect(costOf('query ($n: Int) { page(first: $n) { id } }', { n: 4 })).toEqual({ cost: 5, cacheable: false });
    expect(costOf('query ($n: Int = 6) { page(first: $n) { id } }').cost).toBe(7);
    expect(costOf('query ($n: Int) { page(first: $n) { id } }', { n: null }).cost).toBe(11);
    expect(costOf('{ page(first: -3) { id } }').cost).toBe(11);
    expect(costOf('{ ratio(first: 2.5) { id } }').cost).toBe(4); // rounded up
    expect(costOf('{ taken(take: 1000) { id } }').cost).toBe(11); // only first, last and limit size a list
    // A variable used only by another argument does not make the cost depend on the request.
    expect(costOf('query ($t: String) { filtered(term: $t, first: 5) { id } }', { t: 'x' })).toEqual({
      cost: 6,
      cacheable: true,
    });
  });

  // @behaviour GQL-LIMIT-017
  test('invalid variables count as missing arguments, and the cost is not reused', () => {
    // `Int!` given a string: execution rejects the variables before any resolver runs.
    expect(costOf('query ($n: Int!) { strict(first: $n) { id } }', { n: 'x' })).toEqual({ cost: 11, cacheable: false });
    expect(costOf('query ($n: Int) { page(first: 5) { id } }', { n: 'x' })).toEqual({ cost: 6, cacheable: false });
  });

  // @behaviour GQL-LIMIT-018
  test('fragments count where they are spread', () => {
    expect(costOf('{ nodes { ...F } } fragment F on Node { id }').cost).toBe(11);
    expect(costOf('{ nodes { ...F ...F } } fragment F on Node { id }').cost).toBe(21);
    expect(costOf('{ node { ... { id } ... on Node { id } } }').cost).toBe(3);
    expect(costOf(diamond(3, (next) => `a: children { ...${next} } b: children { ...${next} }`)).cost).toBe(
      1 + 2 * (1 + 10 * 2 * (1 + 10 * 2 * (1 + 10)))
    );
  });

  // @behaviour GQL-LIMIT-018
  test('a deep diamond of fragments is costed in linear time', () => {
    for (const spread of [
      (next: string) => `a: children { ...${next} } b: children { ...${next} }`,
      (next: string) => `...${next} ...${next}`,
    ]) {
      // 2^22 paths: without the per-fragment memo the walk visits each of them, which takes seconds
      // (over the bound, so the test fails rather than hangs); with it, 22 fragments are costed once.
      const document = parse(diamond(22, spread));
      const operation = operationOf(document);
      const started = performance.now();
      const result = analyzeOperationCost(schema, document, operation, { maxCost: 10_000, graphql: gql });
      expectElapsedBelow(performance.now() - started, 50);
      expect(result.cost).toBe(10_001);
    }
  });

  // @behaviour GQL-LIMIT-018
  test('documents that fail validation do not hang or throw', () => {
    // A fragment cycle (rejected by validation before the cost is computed) adds nothing.
    const cyclic = costOf(
      '{ nodes { ...A } } fragment A on Node { children { ...B } } fragment B on Node { children { ...A } }'
    );
    expect(Number.isFinite(cyclic.cost)).toBe(true);
    expect(costOf('{ nope ...Missing ... on Missing { id } }').cost).toBe(0);
    expect(costOf('{ node { ...F } } fragment F on Node { id } fragment F on Node { a: id b: id }').cost).toBe(2);
  });

  // @behaviour GQL-LIMIT-019
  test('non-cyclic introspection is free while cyclic introspection is costed', () => {
    expect(
      costOf('{ __typename __schema { types { fields { args { name } } } } __type(name: "Node") { name } }').cost
    ).toBe(0);
    expect(costOf(gql.getIntrospectionQuery()).cost).toBe(0);
    expect(costOf(INTROSPECTION_QUERY).cost).toBe(0);
    expect(costOf('{ nodes { __typename id } }').cost).toBe(11);
    expect(costOf('{ __schema __unknownMeta }').cost).toBe(0);

    // Cyclic introspection (2+ nested fields/inputFields/interfaces/possibleTypes) carries list cost.
    // types(10) * fields(10) * (1 + fields(10) * 1) = 1100
    expect(costOf('{ __schema { types { fields { type { fields { name } } } } } }').cost).toBe(1100);
    // Multiple leaf fields inside cyclic introspection multiply by list size: 10 * 10 * (1 + 10 * 2) = 2100.
    expect(costOf('{ __schema { types { fields { type { fields { name description } } } } } }').cost).toBe(2100);
    // Cyclic introspection under __type is also costed: fields(10) * (1 + fields(10) * 1) = 110.
    expect(costOf('{ __type(name: "Node") { fields { type { fields { name } } } } }').cost).toBe(110);
    // ofType wrappers cannot hide a cyclic introspection transition and remain free even at cycle depth 2.
    expect(costOf('{ __schema { types { fields { type { ofType { ofType { fields { name } } } } } } } }').cost).toBe(
      1100
    );
    expect(
      costOf('{ __schema { types { fields { type { fields { type { ofType { ofType { name } } } } } } } } }').cost
    ).toBe(2100);
    expect(costOf('{ __schema { types { fields { type { ofType } } } } }').cost).toBe(0);
    // Cyclic introspection spread via named fragments is also costed.
    expect(
      costOf(
        '{ __schema { types { ...T1 } } } fragment T1 on __Type { fields { type { ...T2 } } } fragment T2 on __Type { fields { name } }'
      ).cost
    ).toBe(1100);
    // Aliased cyclic introspection exceeds DEFAULT_MAX_COST (10000).
    const aliasedCyclic = `{ ${Array.from(
      { length: 10 },
      (_, i) => `a${i}: __schema { types { fields { type { fields { name } } } } }`
    ).join(' ')} }`;
    expect(costOf(aliasedCyclic, undefined, { maxCost: 10_000 }).cost).toBe(10_001);
  });

  test('sizes Federation _entities by representations length (literal and variable) and clamps to listSize', () => {
    const EntitySchema = z.object({ id: z.string() });
    const Item = object({
      name: 'Item',
      schema: EntitySchema,
      keys: 'id',
      resolveReference: ({ ref }) => ({ id: String(ref.id) }),
      fields: {
        heavy: { schema: { output: z.string() }, cost: 9, handler: () => 'v' },
      },
    });
    const fedSchema = createSchema({
      federation: { maxRepresentations: 100 },
      objects: [Item],
    });
    const fedCost = (queryText: string, variables?: Record<string, unknown>, maxCost = 500) => {
      const document = parse(queryText);
      const operation = operationOf(document);
      return analyzeOperationCost(fedSchema, document, operation, { maxCost, variables, graphql: gql });
    };

    const makeReps = (n: number) => Array.from({ length: n }, (_, i) => ({ __typename: 'Item', id: String(i) }));
    const literalReps = (n: number) =>
      `[${Array.from({ length: n }, (_, i) => `{ __typename: "Item", id: "${i}" }`).join(', ')}]`;

    // Literal 5 representations * (id:1 + heavy:9 = 10) + 1 = 51, cacheable.
    expect(fedCost(`{ _entities(representations: ${literalReps(5)}) { ... on Item { id heavy } } }`)).toEqual({
      cost: 51,
      cacheable: true,
    });
    // Literal 100 representations * 10 + 1 = 1001 > 500 -> saturated at 501.
    expect(fedCost(`{ _entities(representations: ${literalReps(100)}) { ... on Item { id heavy } } }`)).toEqual({
      cost: 501,
      cacheable: true,
    });
    // Single-object literal coerces to 1 representation (cost 1 + 10 = 11).
    expect(
      fedCost('{ _entities(representations: { __typename: "Item", id: "1" }) { ... on Item { id heavy } } }')
    ).toEqual({
      cost: 11,
      cacheable: true,
    });
    // Variable-driven representations: not cacheable, uses actual array length clamped to maxRepresentations.
    const varQuery = 'query ($r: [_Any!]!) { _entities(representations: $r) { ... on Item { id heavy } } }';
    expect(fedCost(varQuery, { r: makeReps(5) })).toEqual({ cost: 51, cacheable: false });
    expect(fedCost(varQuery, { r: makeReps(100) })).toEqual({ cost: 501, cacheable: false });
    // Over maxRepresentations clamps to extensions.listSize (100) rather than overflowing.
    expect(fedCost(varQuery, { r: makeReps(150) }, 5000)).toEqual({ cost: 1001, cacheable: false });
    // Invalid/missing variable falls back to extensions.listSize (maxRepresentations = 100) and stays uncacheable.
    expect(fedCost(varQuery, { r: null }, 5000)).toEqual({ cost: 1001, cacheable: false });

    // Custom _entities without extensions.listSize uses representations length (and ignores non-representations args),
    // while non-_entities list fields with a `representations` argument keep defaultListSize.
    const customFedSchema = new GraphQLSchema({
      query: new GraphQLObjectType({
        name: 'Query',
        fields: {
          _entities: {
            type: new GraphQLList(Node),
            args: {
              other: { type: new GraphQLList(GraphQLString) },
              representations: { type: new GraphQLList(GraphQLString) },
            },
          },
          otherList: {
            type: new GraphQLList(Node),
            args: { representations: { type: new GraphQLList(GraphQLString) } },
          },
        },
      }),
    });
    const customDoc = parse('query ($r: [String]) { _entities(other: ["x"], representations: $r) { id } }');
    expect(
      analyzeOperationCost(customFedSchema, customDoc, operationOf(customDoc), {
        maxCost: 500,
        variables: { r: Array.from({ length: 25 }, () => 'a') },
        graphql: gql,
      })
    ).toEqual({ cost: 26, cacheable: false });

    const nonEntitiesDoc = parse('query ($r: [String]) { otherList(representations: $r) { id } }');
    expect(
      analyzeOperationCost(customFedSchema, nonEntitiesDoc, operationOf(nonEntitiesDoc), {
        maxCost: 500,
        variables: { r: Array.from({ length: 25 }, () => 'a') },
        graphql: gql,
      })
    ).toEqual({ cost: 11, cacheable: true });
  });
});

describe('createGraphQLHandler', () => {
  const post = async (
    handler: ReturnType<typeof createGraphQLHandler>,
    text: string,
    variables?: Record<string, unknown>,
    accept = 'application/graphql-response+json'
  ) => {
    const res = await handler({
      request: new Request('http://localhost/graphql', {
        method: 'POST',
        headers: { 'content-type': 'application/json', accept },
        body: JSON.stringify({ query: text, variables }),
      }),
    });
    return {
      status: res.status,
      body: (await res.json()) as {
        data?: unknown;
        errors?: { message: string; locations?: unknown; extensions?: unknown }[];
      },
    };
  };

  // @behaviour GQL-LIMIT-015
  test('rejects an operation over maxCost with COST_LIMIT_EXCEEDED before any resolver runs', async () => {
    const handler = createGraphQLHandler({ schema });
    const repro =
      '{ nodes { children { children { children { children { children { children { children { id } } } } } } } } }';
    const before = resolverCalls;
    for (const accept of [
      'application/graphql-response+json',
      'application/graphql-response+json',
      'application/json',
    ]) {
      const { status, body } = await post(handler, repro, undefined, accept);
      expect(status).toBe(accept === 'application/json' ? 200 : 400);
      expect(body).toEqual({
        errors: [
          {
            message: 'Query exceeds maximum allowed cost of 10000.',
            locations: [{ line: 1, column: 1 }],
            extensions: { code: 'COST_LIMIT_EXCEEDED' },
          },
        ],
      });
    }
    expect(resolverCalls).toBe(before);
    expect((await post(handler, '{ nodes { children { id } } }')).body.data).toBeDefined();
  });

  // @behaviour GQL-LIMIT-023
  test('costs a cached document again when a list size comes from a variable', async () => {
    const handler = createGraphQLHandler({ schema, limits: { maxCost: 50 } });
    const text = 'query ($n: Int) { page(first: $n) { id } }';
    expect((await post(handler, text, { n: 49 })).status).toBe(200);
    expect((await post(handler, text, { n: 50 })).body.errors?.[0]?.extensions).toEqual({
      code: 'COST_LIMIT_EXCEEDED',
    });
    expect((await post(handler, text, { n: 1 })).status).toBe(200);
  });

  // @behaviour GQL-LIMIT-021
  test('maxCost false runs the operation', async () => {
    const handler = createGraphQLHandler({ schema, limits: { maxCost: false } });
    const { status, body } = await post(
      handler,
      '{ nodes { children { children { children { children { id } } } } } }'
    );
    expect(status).toBe(200);
    expect(body.errors).toBeUndefined();
  });
});
