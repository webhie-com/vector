// Property test: compiled execution matches graphql-js `execute()` on selections nested through
// interface and union fields (VEC-121). Compiled plans are shared by every path that reaches the
// same type and selection sets (docs/graphql.md, "AOT-Safe Precompiled Execution Plan"), so the
// same `kid` selection is reached from each implementation, at fields typed `K`, `K!`, `[K]`,
// `[K!]`, `[K]!` or `[K!]!` depending on the implementation, and the same `wrapper` selection (an
// object type) at `Wrapper` or `Wrapper!`. Random schemas vary the number of implementations,
// interface or union, list or not, each implementation's nullability, and how runtime types resolve
// (`__typename`, `resolveType`, `isTypeOf`); random data nulls fields and list items at random
// levels, so errors bubble to different places; random documents merge selections, use aliases and
// inline fragments on the interface and on implementations. Status, content type, data and errors
// must be the same. The CI graphql@16 job runs this file too.
import { afterAll, beforeAll, describe, expect, spyOn, test } from 'bun:test';
import * as fc from 'fast-check';
import {
  GraphQLInterfaceType,
  GraphQLList,
  GraphQLNonNull,
  GraphQLObjectType,
  type GraphQLOutputType,
  GraphQLSchema,
  GraphQLString,
  GraphQLUnionType,
} from 'graphql';
import { createGraphQLHandler } from '../../src/graphql';

const numRuns = Number(process.env.FC_NUM_RUNS ?? 100);
const LEVELS = 6;

interface World {
  readonly implementations: number;
  readonly abstract: 'interface' | 'union';
  readonly list: boolean;
  /** Per implementation: `kid` is non-null; for lists, whether its items are; `wrapper` is. */
  readonly kidNonNull: readonly boolean[];
  readonly itemsNonNull: readonly boolean[];
  readonly wrapperNonNull: readonly boolean[];
  readonly resolution: 'typename' | 'resolveType' | 'isTypeOf';
  /** Per level: the runtime type of the objects there, and which fields give null. */
  readonly types: readonly number[];
  readonly nullKid: readonly boolean[];
  readonly nullItem: readonly boolean[];
  readonly nullNn: readonly boolean[];
  readonly nullWrapper: readonly boolean[];
}

interface Source {
  readonly type: number;
  readonly level: number;
  readonly __typename?: string;
}

function buildSchema(world: World): GraphQLSchema {
  const at = (level: number, index: number): Source => {
    const type = ((world.types[level % LEVELS] ?? 0) + index) % world.implementations;
    return world.resolution === 'typename' ? { type, level, __typename: `Impl${type}` } : { type, level };
  };
  const kid = (source: Source) => {
    const level = source.level + 1;
    if (world.nullKid[source.level % LEVELS]) return null;
    if (!world.list) return at(level, 0);
    return [at(level, 0), world.nullItem[source.level % LEVELS] ? null : at(level, 1)];
  };
  const resolveType = world.resolution === 'resolveType' ? (s: unknown) => `Impl${(s as Source).type}` : undefined;
  let target: GraphQLInterfaceType | GraphQLUnionType;
  const wrap = (nonNull: boolean, itemsNonNull: boolean): GraphQLOutputType => {
    const inner = world.list ? new GraphQLList(itemsNonNull ? new GraphQLNonNull(target) : target) : target;
    return nonNull ? new GraphQLNonNull(inner) : inner;
  };
  const leaves = {
    f0: { type: GraphQLString, resolve: (s: Source) => `v${s.level}` },
    nn: {
      type: new GraphQLNonNull(GraphQLString),
      resolve: (s: Source) => (world.nullNn[s.level % LEVELS] ? null : `nn${s.level}`),
    },
    fail: {
      type: GraphQLString,
      resolve: (s: Source) => {
        throw new Error(`fail at ${s.level}`);
      },
    },
  };
  // An object type every implementation reaches, with the same leaves and a nullable `kid`.
  const Wrapper: GraphQLObjectType = new GraphQLObjectType<Source>({
    name: 'Wrapper',
    fields: () => ({ ...leaves, kid: { type: wrap(false, false), resolve: kid } }),
  });
  const fields = (i: number | null) => ({
    ...leaves,
    kid: { type: wrap(i !== null && !!world.kidNonNull[i], i !== null && !!world.itemsNonNull[i]), resolve: kid },
    wrapper: {
      type: i !== null && world.wrapperNonNull[i] ? new GraphQLNonNull(Wrapper) : Wrapper,
      resolve: (s: Source) => (world.nullWrapper[s.level % LEVELS] ? null : s),
    },
  });
  const Node: GraphQLInterfaceType = new GraphQLInterfaceType({
    name: 'Node',
    fields: () => fields(null),
    ...(world.abstract === 'interface' && resolveType ? { resolveType } : {}),
  });
  const implementations = Array.from(
    { length: world.implementations },
    (_, i) =>
      new GraphQLObjectType<Source>({
        name: `Impl${i}`,
        interfaces: [Node],
        fields: () => fields(i),
        ...(world.resolution === 'isTypeOf' ? { isTypeOf: (s: unknown) => (s as Source).type === i } : {}),
      })
  );
  target =
    world.abstract === 'interface'
      ? Node
      : new GraphQLUnionType({ name: 'Kid', types: implementations, ...(resolveType ? { resolveType } : {}) });
  return new GraphQLSchema({
    query: new GraphQLObjectType({
      name: 'Query',
      fields: {
        node: { type: wrap(false, false), resolve: () => (world.list ? [at(0, 0), at(0, 1)] : at(0, 0)) },
      },
    }),
    types: implementations,
  });
}

const world: fc.Arbitrary<World> = fc.record({
  implementations: fc.integer({ min: 1, max: 5 }),
  abstract: fc.constantFrom('interface', 'union'),
  list: fc.boolean(),
  kidNonNull: fc.array(fc.boolean(), { minLength: 5, maxLength: 5 }),
  itemsNonNull: fc.array(fc.boolean(), { minLength: 5, maxLength: 5 }),
  wrapperNonNull: fc.array(fc.boolean(), { minLength: 5, maxLength: 5 }),
  resolution: fc.constantFrom('typename', 'resolveType', 'isTypeOf'),
  types: fc.array(fc.nat(4), { minLength: LEVELS, maxLength: LEVELS }),
  nullKid: fc.array(fc.constantFrom(false, false, false, true), { minLength: LEVELS, maxLength: LEVELS }),
  nullItem: fc.array(fc.boolean(), { minLength: LEVELS, maxLength: LEVELS }),
  nullNn: fc.array(fc.constantFrom(false, false, true), { minLength: LEVELS, maxLength: LEVELS }),
  nullWrapper: fc.array(fc.constantFrom(false, false, false, true), { minLength: LEVELS, maxLength: LEVELS }),
});

// --- Random documents --------------------------------------------------------------------------

let alias = 0;
const aliased = (field: string) => fc.boolean().map((rename) => (rename ? `k${(alias += 1)}: ${field}` : field));
const leaf = fc.constantFrom('f0', 'nn', 'fail', '__typename').chain(aliased);
const join = (items: string[]) => items.join(' ');

/** `{ node { ... } }` with `kid` selections up to `depth` levels deep, for the world's schema. */
function document({ implementations, abstract }: World, depth: number): fc.Arbitrary<string> {
  // Implementations select leaves only: their `kid` and `wrapper` fields differ in nullability, and
  // graphql-js rejects a document that merges two of them.
  const onImplementation = fc
    .tuple(fc.nat(implementations - 1), fc.array(leaf, { minLength: 1, maxLength: 2 }))
    .map(([i, leaves]) => `... on Impl${i} { ${join(leaves)} }`);

  /** A selection on `Wrapper`, `level` levels of `kid` deep at most. */
  const onWrapper = (level: number): fc.Arbitrary<string> => {
    const field =
      level === 0
        ? leaf
        : fc.oneof(
            leaf,
            onKid(level - 1).map((inner) => `kid { ${inner} }`)
          );
    return fc.array(field, { minLength: 1, maxLength: 3 }).map(join);
  };

  /** A selection on `Node`, `level` levels of `kid` deep at most. */
  const onNode = (level: number): fc.Arbitrary<string> => {
    const field: fc.Arbitrary<string> =
      level === 0
        ? leaf
        : fc.oneof(
            leaf,
            onKid(level - 1).chain((inner) => aliased(`kid { ${inner} }`)),
            onKid(level - 1).map((inner) => `kid { ${inner} }`),
            onWrapper(level - 1).map((inner) => `wrapper { ${inner} }`)
          );
    const item = fc.oneof(
      field,
      field,
      onImplementation,
      fc.array(field, { minLength: 1, maxLength: 2 }).map((fields) => `... on Node { ${join(fields)} }`)
    );
    return fc.array(item, { minLength: 1, maxLength: 3 }).map(join);
  };

  /** A selection on what `kid` returns: `Node` itself, or the union, which has no fields to select. */
  const onKid = (level: number): fc.Arbitrary<string> => {
    if (abstract === 'interface') {
      return onNode(level);
    }
    const item = fc.oneof(
      onNode(level).map((inner) => `... on Node { ${inner} }`),
      onImplementation,
      fc.constant('__typename')
    );
    return fc.array(item, { minLength: 1, maxLength: 3 }).map(join);
  };

  return onKid(depth).map((selection) => `{ node { ${selection} } }`);
}

const scenario = world.chain((w) => document(w, 4).map((query) => ({ world: w, query })));

async function run(schema: GraphQLSchema, compiledExecution: boolean, query: string) {
  const handler = createGraphQLHandler({
    schema,
    compiledExecution,
    maskErrors: false,
    limits: { maxCost: false, aliases: false },
  });
  const response = await handler({
    request: new Request('http://localhost/graphql', {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/graphql-response+json' },
      body: JSON.stringify({ query }),
    }),
  });
  const { errors, ...rest } = (await response.json()) as { errors?: unknown[] };
  return {
    status: response.status,
    type: response.headers.get('content-type'),
    ...rest,
    // The spec leaves the order of the errors list open.
    errors: errors?.map((error) => JSON.stringify(error)).sort(),
  };
}

describe('compiled execution matches graphql-js execute() through shared sub-plans', () => {
  // Resolver errors are logged by the handler; the responses are what is compared.
  let quiet: ReturnType<typeof spyOn>;
  beforeAll(() => {
    quiet = spyOn(console, 'error').mockImplementation(() => {});
  });
  afterAll(() => quiet.mockRestore());

  // @behaviour GQL-HANDLER-002 GQL-HANDLER-003
  test('random recursive interface and union selections give the same status, data and errors', async () => {
    await fc.assert(
      fc.asyncProperty(scenario, async ({ world: w, query }) => {
        const schema = buildSchema(w);
        const compiled = await run(schema, true, query);
        const reference = await run(schema, false, query);
        expect({ query, ...compiled }).toEqual({ query, ...reference });
      }),
      { numRuns }
    );
  });
});
