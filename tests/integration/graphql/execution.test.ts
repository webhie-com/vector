// GraphQL execution over a real server, on both engines: Vector's precompiled plan executor
// (`compiledExecution: true`, the default) and graphql-js `execute()` (`compiledExecution: false`).
// docs/graphql.md ("AOT-Safe Precompiled Execution Plan vs graphql-js execute()"): the compiled plan
// has "identical protocol, error-masking, and validation behavior", and a document it cannot plan
// (executable directives, introspection) runs on `execute()` instead. So every request here goes to
// one app per engine and both answers must be the same, and equal to what the GraphQL spec gives.
//
// The schema is a raw graphql-js `GraphQLSchema` (docs/graphql.md, "Raw GraphQLSchema Escape Hatch").
// Apps run outside development, so unexpected errors are masked; the masked messages are what both
// engines must agree on. The CI graphql@16 job runs this file too. Under graphql@16 two cases differ
// between the engines: errors of async siblings of a non-null error (docs/graphql.md:849; no test here
// counts those errors), and list fields resolved to an async iterable, which graphql 16's `execute()`
// does not complete (see expectAsyncIterableList).
import { describe, expect, test } from 'bun:test';
import {
  GraphQLBoolean,
  GraphQLEnumType,
  GraphQLError,
  GraphQLFloat,
  GraphQLID,
  GraphQLInputObjectType,
  GraphQLInt,
  GraphQLInterfaceType,
  GraphQLList,
  GraphQLNonNull,
  GraphQLObjectType,
  GraphQLScalarType,
  GraphQLSchema,
  GraphQLString,
  GraphQLUnionType,
  version as graphqlVersion,
} from 'graphql';
import { graphql, withArgs } from '../../../src/graphql/index';
import type { StandardSchemaV1 } from '../../../src/types/index';
import { startApp, type TestApp } from '../../harness';

const ENGINES = [
  { engine: 'compiled plan', compiledExecution: true },
  { engine: 'graphql-js execute()', compiledExecution: false },
] as const;

interface GraphQLBody {
  data?: unknown;
  errors?: { message: string; path?: (string | number)[]; extensions?: Record<string, unknown> }[];
}

const tick = () => new Promise<void>((resolve) => queueMicrotask(resolve));
const later = <T>(value: T): Promise<T> => tick().then(() => value);
const laterThrow = (message: string): Promise<never> =>
  tick().then(() => {
    throw new Error(message);
  });

/** Every call to a mutation field, in the order the resolvers ran. */
function mutationSchema(calls: string[]): GraphQLObjectType {
  const step = (name: string, mode: 'sync' | 'async' | 'null') => ({
    type: mode === 'null' ? new GraphQLNonNull(GraphQLString) : GraphQLString,
    args: { label: { type: GraphQLString } },
    resolve: (_root: unknown, args: { label?: string | null }) => {
      calls.push(`${name}:${args.label ?? ''}`);
      if (mode === 'null') return null;
      return mode === 'async' ? later(`${name} done`) : `${name} done`;
    },
  });
  return new GraphQLObjectType({
    name: 'Mutation',
    fields: {
      syncStep: step('sync', 'sync'),
      asyncStep: step('async', 'async'),
      failingStep: step('failing', 'null'),
    },
  });
}

const Color = new GraphQLEnumType({
  name: 'Color',
  values: { RED: { value: 1 }, GREEN: { value: 2 } },
});

const Shout = new GraphQLScalarType({
  name: 'Shout',
  serialize: (value) => (typeof value === 'string' ? value.toUpperCase() : null),
});

const Node = new GraphQLInterfaceType({
  name: 'Node',
  fields: { id: { type: new GraphQLNonNull(GraphQLID) } },
  resolveType: (value: { kind?: unknown }) => value.kind as string,
});

const PromisedNode = new GraphQLInterfaceType({
  name: 'PromisedNode',
  fields: { id: { type: new GraphQLNonNull(GraphQLID) } },
  resolveType: (value: { kind?: unknown }) => later(value.kind as string),
});

const Article = new GraphQLObjectType({
  name: 'Article',
  interfaces: () => [Node, PromisedNode],
  fields: { id: { type: new GraphQLNonNull(GraphQLID) }, title: { type: GraphQLString } },
});

const Video = new GraphQLObjectType({
  name: 'Video',
  interfaces: () => [Node, PromisedNode],
  fields: { id: { type: new GraphQLNonNull(GraphQLID) }, seconds: { type: GraphQLInt } },
});

/** An object type that implements neither interface, so resolving to it is an error. */
const Stranger = new GraphQLObjectType({ name: 'Stranger', fields: { id: { type: GraphQLID } } });

/** Members tell themselves apart with `isTypeOf`; the union has no `resolveType`. */
const Cat = new GraphQLObjectType({
  name: 'Cat',
  isTypeOf: (value: { lives?: unknown }) => typeof value.lives === 'number',
  fields: { lives: { type: GraphQLInt } },
});
const Dog = new GraphQLObjectType({
  name: 'Dog',
  isTypeOf: (value: { barks?: unknown }) => typeof value.barks === 'boolean',
  fields: { barks: { type: GraphQLBoolean } },
});
const Pet = new GraphQLUnionType({ name: 'Pet', types: [Cat, Dog] });

/** The same, with asynchronous `isTypeOf` checks. */
const SlowCat = new GraphQLObjectType({
  name: 'SlowCat',
  isTypeOf: (value: { lives?: unknown }) => later(typeof value.lives === 'number'),
  fields: { lives: { type: GraphQLInt } },
});
const SlowDog = new GraphQLObjectType({
  name: 'SlowDog',
  isTypeOf: (value: { barks?: unknown }) => later(typeof value.barks === 'boolean'),
  fields: { barks: { type: GraphQLBoolean } },
});
const SlowPet = new GraphQLUnionType({ name: 'SlowPet', types: [SlowCat, SlowDog] });

/** No `resolveType` and no `isTypeOf`: values name their type with `__typename`. */
const Fish = new GraphQLObjectType({ name: 'Fish', fields: { fins: { type: GraphQLInt } } });
const Bird = new GraphQLObjectType({ name: 'Bird', fields: { wings: { type: GraphQLInt } } });
const Animal = new GraphQLUnionType({ name: 'Animal', types: [Fish, Bird] });

/** An object type whose `isTypeOf` checks every value it completes. */
const Verified = new GraphQLObjectType({
  name: 'Verified',
  isTypeOf: (value: { verified?: unknown }) => value.verified === true,
  fields: { name: { type: GraphQLString } },
});
const SlowVerified = new GraphQLObjectType({
  name: 'SlowVerified',
  isTypeOf: (value: { verified?: unknown }) => later(value.verified === true),
  fields: { name: { type: GraphQLString } },
});

const Item = new GraphQLObjectType({
  name: 'Item',
  fields: {
    id: { type: new GraphQLNonNull(GraphQLID) },
    label: {
      type: new GraphQLNonNull(GraphQLString),
      resolve: (item: { id: string; label?: string; fail?: 'sync' | 'async' }) => {
        if (item.fail === 'sync') throw new Error(`label ${item.id} failed`);
        if (item.fail === 'async') return laterThrow(`label ${item.id} failed`);
        return item.label ?? `item ${item.id}`;
      },
    },
  },
});

const Parent = new GraphQLObjectType({
  name: 'Parent',
  fields: {
    name: { type: GraphQLString },
    required: { type: new GraphQLNonNull(GraphQLString) },
    requiredAsync: { type: new GraphQLNonNull(GraphQLString), resolve: () => later(null) },
  },
});

const EchoInput = new GraphQLInputObjectType({
  name: 'EchoInput',
  fields: {
    text: { type: new GraphQLNonNull(GraphQLString) },
    times: { type: GraphQLInt, defaultValue: 1 },
    tags: { type: new GraphQLList(new GraphQLNonNull(GraphQLString)) },
  },
});

/** A `Parent`-typed value whose `required` property is a getter that throws. */
const throwingGetter = {
  name: 'getter',
  get required(): string {
    throw new Error('getter exploded');
  },
};

function buildSchema(calls: string[]): GraphQLSchema {
  return new GraphQLSchema({
    types: [Article, Video, Stranger],
    query: new GraphQLObjectType({
      name: 'Query',
      fields: {
        hello: { type: GraphQLString, resolve: () => 'world' },
        helloLater: { type: GraphQLString, resolve: () => later('world, later') },
        add: {
          type: GraphQLInt,
          args: { a: { type: new GraphQLNonNull(GraphQLInt) }, b: { type: GraphQLInt, defaultValue: 10 } },
          resolve: (_root, args: { a: number; b: number }) => args.a + args.b,
        },
        echo: {
          type: GraphQLString,
          args: { input: { type: new GraphQLNonNull(EchoInput) } },
          resolve: (_root, args: { input: { text: string; times: number; tags?: string[] | null } }) =>
            `${Array(args.input.times).fill(args.input.text).join(' ')}${args.input.tags ? ` #${args.input.tags.join(' #')}` : ''}`,
        },
        items: {
          type: new GraphQLNonNull(new GraphQLList(new GraphQLNonNull(Item))),
          resolve: () => [{ id: '1' }, later({ id: '2', label: 'second' }), { id: '3' }],
        },
        nullableItems: {
          type: new GraphQLList(Item),
          resolve: () => [{ id: '1' }, { id: '2', fail: 'sync' }, { id: '3', fail: 'async' }, null],
        },
        strictItems: {
          type: new GraphQLList(new GraphQLNonNull(Item)),
          resolve: () => [{ id: '1' }, { id: '2', fail: 'sync' }, later({ id: '3' })],
        },
        strictAsyncItems: {
          type: new GraphQLList(new GraphQLNonNull(Item)),
          resolve: () => [later({ id: '1' }), later({ id: '2', fail: 'async' }), later({ id: '3' })],
        },
        strictItemsWithNull: {
          type: new GraphQLList(new GraphQLNonNull(Item)),
          resolve: () => [{ id: '1' }, null, later({ id: '3' })],
        },
        matrix: {
          type: new GraphQLList(new GraphQLList(GraphQLInt)),
          resolve: () => [[1, 2], [], null, [3, later(4)]],
        },
        fromSet: { type: new GraphQLList(GraphQLInt), resolve: () => new Set([1, 2, 3]) },
        fromSetLater: { type: new GraphQLList(GraphQLString), resolve: () => new Set([later('a'), 'b']) },
        fromSetStrict: {
          type: new GraphQLList(new GraphQLNonNull(GraphQLString)),
          resolve: () => new Set(['a', null, 'c']),
        },
        fromGenerator: {
          type: new GraphQLList(GraphQLInt),
          resolve: async function* () {
            yield 1;
            yield later(2);
            yield 3;
          },
        },
        fromFailingGenerator: {
          type: new GraphQLList(GraphQLInt),
          resolve: async function* () {
            yield 1;
            throw new Error('generator failed');
          },
        },
        fromStrictGenerator: {
          type: new GraphQLList(new GraphQLNonNull(GraphQLInt)),
          resolve: async function* () {
            yield 1;
            yield null;
            yield 3;
          },
        },
        notAList: { type: new GraphQLList(GraphQLInt), resolve: () => 5 },
        stringNotAList: { type: new GraphQLList(GraphQLString), resolve: () => 'abc' },
        objectNotAList: { type: new GraphQLList(GraphQLString), resolve: () => ({ length: 1 }) },
        parent: { type: Parent, resolve: () => ({ name: 'p', required: null }) },
        parentAsync: { type: Parent, resolve: () => later({ name: 'p', required: 'present' }) },
        parentWithGetter: { type: Parent, resolve: () => throwingGetter },
        requiredRoot: { type: new GraphQLNonNull(GraphQLString), resolve: () => null },
        requiredRootLater: { type: new GraphQLNonNull(GraphQLString), resolve: () => later(null) },
        thrown: {
          type: GraphQLString,
          resolve: () => {
            throw new Error('database password is hunter2');
          },
        },
        thrownGraphQLError: {
          type: GraphQLString,
          resolve: () => {
            throw new GraphQLError('Visible to clients', { extensions: { code: 'CUSTOM_CODE' } });
          },
        },
        returnedError: { type: GraphQLString, resolve: () => new Error('returned, not thrown') },
        rejected: { type: GraphQLString, resolve: () => laterThrow('rejected later') },
        color: { type: Color, resolve: () => 2 },
        colors: { type: new GraphQLList(Color), resolve: () => [1, later(2)] },
        unknownColor: { type: Color, resolve: () => 3 },
        shout: { type: Shout, resolve: () => 'quiet' },
        shoutRejects: { type: Shout, resolve: () => 42 },
        idFromNumber: { type: GraphQLID, resolve: () => 42 },
        idFromFloat: { type: GraphQLID, resolve: () => 1.5 },
        intFromString: { type: GraphQLInt, resolve: () => 'not a number' },
        intTooLarge: { type: GraphQLInt, resolve: () => 2 ** 40 },
        floatFromInfinity: { type: GraphQLFloat, resolve: () => Number.POSITIVE_INFINITY },
        boolFromString: { type: GraphQLBoolean, resolve: () => 'yes' },
        stringFromNumber: { type: GraphQLString, resolve: () => 7 },
        node: {
          type: Node,
          args: { kind: { type: new GraphQLNonNull(GraphQLString) } },
          resolve: (_root, args: { kind: string }) => ({
            kind: args.kind,
            id: `${args.kind}-1`,
            title: 'T',
            seconds: 3,
          }),
        },
        nodes: {
          type: new GraphQLList(Node),
          resolve: () => [
            { kind: 'Article', id: 'a', title: 'First' },
            { kind: 'Video', id: 'v', seconds: 90 },
          ],
        },
        promisedNode: {
          type: PromisedNode,
          resolve: () => ({ kind: 'Video', id: 'pv', seconds: 5 }),
        },
        pets: {
          type: new GraphQLList(Pet),
          resolve: () => [{ lives: 9 }, { barks: true }],
        },
        unknownPet: { type: Pet, resolve: () => ({ meows: true }) },
        slowPets: {
          type: new GraphQLList(SlowPet),
          resolve: () => [{ lives: 7 }, { barks: false }],
        },
        unknownSlowPet: { type: SlowPet, resolve: () => ({ meows: true }) },
        animals: {
          type: new GraphQLList(Animal),
          resolve: () => [
            { __typename: 'Fish', fins: 4 },
            { __typename: 'Bird', wings: 2 },
          ],
        },
        verified: { type: Verified, resolve: () => ({ verified: true, name: 'ok' }) },
        unverified: { type: Verified, resolve: () => ({ verified: false, name: 'nope' }) },
        slowVerified: { type: SlowVerified, resolve: () => ({ verified: true, name: 'ok later' }) },
        slowUnverified: { type: SlowVerified, resolve: () => ({ verified: false, name: 'nope' }) },
        checked: {
          type: GraphQLString,
          args: { mode: { type: new GraphQLNonNull(GraphQLString) } },
          resolve: withArgs(modeSchema, (_parent, args) => args.mode),
        },
        greeter: {
          type: new GraphQLObjectType({
            name: 'Greeter',
            fields: {
              greet: { type: GraphQLString, args: { name: { type: GraphQLString } } },
              prefix: { type: GraphQLString },
            },
          }),
          // graphql-js's default resolver calls a property that is a function with (args, context, info).
          resolve: () => ({
            prefix: 'Hi',
            greet(this: { prefix: string }, args: { name?: string }) {
              return `${this.prefix}, ${args.name ?? 'stranger'}!`;
            },
          }),
        },
      },
    }),
    mutation: mutationSchema(calls),
  });
}

/**
 * A hand-written Standard Schema for `withArgs()` whose answer depends on `mode`: valid, invalid,
 * thrown or rejected issues, an unexpected error, and results no validation library returns.
 */
const modeSchema: StandardSchemaV1<{ mode: string }, { mode: string }> = {
  '~standard': {
    version: 1,
    vendor: 'hand-written',
    validate(value) {
      const { mode } = value as { mode: string };
      const issue = (message: string) => ({ message, path: ['mode'] });
      switch (mode) {
        case 'ok':
          return { value: { mode: 'ok, validated' } };
        case 'later':
          return Promise.resolve({ value: { mode: 'later, validated' } });
        case 'issues':
          return { issues: [issue('mode is not allowed')] };
        case 'throws-issues':
          throw Object.assign(new Error('invalid'), { issues: [issue('thrown issue')] });
        case 'rejects-issues':
          return Promise.reject(Object.assign(new Error('invalid'), { cause: { issues: [issue('rejected issue')] } }));
        case 'null-result':
          return null as never;
        case 'array-result':
          return [] as never;
        case 'issues-not-a-list':
          return { issues: 'nope' } as never;
        case 'later-null-result':
          return Promise.resolve(null) as never;
        default:
          throw new Error('validator lost its database at 10.0.0.7');
      }
    },
  },
};

/** One app per engine, serving the same schema at `/graphql`. */
async function startEngines(calls: string[] = [], options: { introspection?: boolean } = {}) {
  const schema = buildSchema(calls);
  const apps: TestApp[] = [];
  try {
    for (const { compiledExecution } of ENGINES) {
      apps.push(await startApp({ routes: [graphql({ schema, compiledExecution, ...options })] }));
    }
  } catch (error) {
    await Promise.all(apps.map((app) => app.stop()));
    throw error;
  }
  const post = async (app: TestApp, query: string, variables?: Record<string, unknown>) => {
    const res = await app.fetch('/graphql', {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json' },
      body: JSON.stringify({ query, variables }),
    });
    return { status: res.status, body: (await res.json()) as GraphQLBody };
  };
  return {
    calls,
    /** The answer of each engine, in ENGINES order. */
    ask: (query: string, variables?: Record<string, unknown>) =>
      Promise.all(apps.map((app) => post(app, query, variables))),
    async [Symbol.asyncDispose]() {
      await Promise.all(apps.map((app) => app.stop()));
    },
  };
}

/** Both engines answered the same, and that answer is `expected`. */
async function expectBothEngines(
  engines: Awaited<ReturnType<typeof startEngines>>,
  query: string,
  expected: GraphQLBody,
  variables?: Record<string, unknown>
): Promise<void> {
  const [compiled, reference] = await engines.ask(query, variables);
  expect(compiled).toEqual(reference as typeof compiled);
  expect(compiled?.body).toEqual(expected);
}

const GRAPHQL_MAJOR = Number(graphqlVersion.split('.')[0]);

/** graphql-js's field error for a list field whose value is not iterable. */
const notIterable = (field: string) => ({
  message: `Expected Iterable, but did not find one for field "Query.${field}".`,
  locations: [{ line: 1, column: expect.any(Number) }],
  path: [field],
});

/**
 * `{ field }` for a list field resolved to an async generator. The compiled plan completes it as a
 * list whichever peer is installed, as graphql 17's `execute()` does; graphql 16's `execute()`
 * answers "Expected Iterable" instead, so under graphql 16 only the compiled answer is `expected`.
 */
async function expectAsyncIterableList(
  engines: Awaited<ReturnType<typeof startEngines>>,
  field: string,
  expected: GraphQLBody
): Promise<void> {
  const [compiled, reference] = await engines.ask(`{ ${field} }`);
  expect(compiled?.body).toEqual(expected);
  expect(reference?.body).toEqual(
    GRAPHQL_MAJOR >= 17 ? expected : { data: { [field]: null }, errors: [notIterable(field)] }
  );
}

/** Masked error for a non-GraphQL throw outside development (docs/graphql.md, Error Mapping). */
const masked = (path: (string | number)[]) => ({
  message: 'Unexpected error.',
  locations: [{ line: expect.any(Number), column: expect.any(Number) }],
  path,
  extensions: { code: 'INTERNAL_SERVER_ERROR' },
});

describe('GraphQL execution: the compiled plan and graphql-js execute() give the same answers', () => {
  // @behaviour GQL-SCHEMA-013 GQL-HTTP-001
  test('a raw GraphQLSchema is served: sync and async resolvers, aliases and __typename', async () => {
    await using engines = await startEngines();
    await expectBothEngines(engines, '{ hello helloLater greeting: hello __typename again: __typename }', {
      data: { hello: 'world', helloLater: 'world, later', greeting: 'world', __typename: 'Query', again: 'Query' },
    });
  });

  // @behaviour GQL-SCHEMA-013
  test('arguments: literals, variables, defaults and input objects with nested defaults', async () => {
    await using engines = await startEngines();
    await expectBothEngines(engines, '{ add(a: 1, b: 2) defaulted: add(a: 5) }', {
      data: { add: 3, defaulted: 15 },
    });
    await expectBothEngines(
      engines,
      'query ($a: Int!, $b: Int = 20) { add(a: $a, b: $b) twice: add(a: $a) }',
      { data: { add: 22, twice: 12 } },
      { a: 2 }
    );
    await expectBothEngines(
      engines,
      '{ echo(input: { text: "hey", times: 2, tags: ["x", "y"] }) once: echo(input: { text: "solo" }) }',
      {
        data: { echo: 'hey hey #x #y', once: 'solo' },
      }
    );
    await expectBothEngines(
      engines,
      'query ($input: EchoInput!) { echo(input: $input) }',
      { data: { echo: 'v v v' } },
      { input: { text: 'v', times: 3 } }
    );
  });

  // @behaviour GQL-SCHEMA-013 GQL-HTTP-001
  test('a variable of the wrong type is rejected before execution with no data', async () => {
    await using engines = await startEngines();
    const [compiled, reference] = await engines.ask('query ($a: Int!) { add(a: $a) }', { a: 'two' });
    expect(compiled).toEqual(reference as typeof compiled);
    expect(compiled?.body.data).toBeUndefined();
    expect(compiled?.body.errors).toHaveLength(1);
  });

  // @behaviour GQL-SCHEMA-013
  test('lists: sync and async items, nested lists with nulls, Sets and async generators', async () => {
    await using engines = await startEngines();
    await expectBothEngines(engines, '{ items { id label } matrix fromSet fromSetLater }', {
      data: {
        items: [
          { id: '1', label: 'item 1' },
          { id: '2', label: 'second' },
          { id: '3', label: 'item 3' },
        ],
        matrix: [[1, 2], [], null, [3, 4]],
        fromSet: [1, 2, 3],
        fromSetLater: ['a', 'b'],
      },
    });
    await expectAsyncIterableList(engines, 'fromGenerator', { data: { fromGenerator: [1, 2, 3] } });
  });

  // @behaviour GQL-SCHEMA-013 GQL-ERR-007
  test('an error in a nullable list item nulls that item only; in a non-null item it nulls the list', async () => {
    await using engines = await startEngines();
    await expectBothEngines(engines, '{ nullableItems { id label } }', {
      data: { nullableItems: [{ id: '1', label: 'item 1' }, null, null, null] },
      errors: [masked(['nullableItems', 1, 'label']), masked(['nullableItems', 2, 'label'])],
    });
    await expectBothEngines(engines, '{ strictItems { id label } }', {
      data: { strictItems: null },
      errors: [masked(['strictItems', 1, 'label'])],
    });
    await expectBothEngines(engines, '{ strictItemsWithNull { id } }', {
      data: { strictItemsWithNull: null },
      errors: [masked(['strictItemsWithNull', 1])],
    });
    await expectBothEngines(engines, '{ fromSetStrict }', {
      data: { fromSetStrict: null },
      errors: [masked(['fromSetStrict', 1])],
    });
    await expectAsyncIterableList(engines, 'fromStrictGenerator', {
      data: { fromStrictGenerator: null },
      errors: [masked(['fromStrictGenerator', 1])],
    });
  });

  // @behaviour GQL-SCHEMA-013
  test('an async error in a non-null list item nulls the list (data only: graphql@16 may list more errors)', async () => {
    await using engines = await startEngines();
    const [compiled, reference] = await engines.ask('{ strictAsyncItems { id label } hello }');
    expect(compiled?.body.data).toEqual({ strictAsyncItems: null, hello: 'world' });
    expect(reference?.body.data).toEqual(compiled?.body.data);
    expect(compiled?.body.errors?.[0]).toEqual(masked(['strictAsyncItems', 1, 'label']));
  });

  // @behaviour GQL-SCHEMA-013
  test('a resolver value that is not a list, or a generator that throws, is a field error', async () => {
    await using engines = await startEngines();
    await expectBothEngines(engines, '{ notAList stringNotAList objectNotAList hello }', {
      data: { notAList: null, stringNotAList: null, objectNotAList: null, hello: 'world' },
      errors: [notIterable('notAList'), notIterable('stringNotAList'), notIterable('objectNotAList')],
    });
    await expectAsyncIterableList(engines, 'fromFailingGenerator', {
      data: { fromFailingGenerator: null },
      errors: [masked(['fromFailingGenerator'])],
    });
  });

  // @behaviour GQL-SCHEMA-013 GQL-ERR-007
  test('null in a non-null field propagates to the nearest nullable parent, or to data: null at the root', async () => {
    await using engines = await startEngines();
    await expectBothEngines(engines, '{ parent { name required } hello }', {
      data: { parent: null, hello: 'world' },
      errors: [masked(['parent', 'required'])],
    });
    await expectBothEngines(engines, '{ parentAsync { name required } }', {
      data: { parentAsync: { name: 'p', required: 'present' } },
    });
    await expectBothEngines(engines, '{ parentAsync { name requiredAsync } }', {
      data: { parentAsync: null },
      errors: [masked(['parentAsync', 'requiredAsync'])],
    });
    await expectBothEngines(engines, '{ parentWithGetter { name required } }', {
      data: { parentWithGetter: null },
      errors: [masked(['parentWithGetter', 'required'])],
    });
    await expectBothEngines(engines, '{ requiredRoot hello }', {
      data: null,
      errors: [masked(['requiredRoot'])],
    });
    await expectBothEngines(engines, '{ requiredRootLater }', {
      data: null,
      errors: [masked(['requiredRootLater'])],
    });
  });

  // @behaviour GQL-SCHEMA-013 GQL-ERR-005 GQL-ERR-007
  test('thrown, returned and rejected errors: foreign errors are masked, a GraphQLError keeps its message and code', async () => {
    await using engines = await startEngines();
    await expectBothEngines(engines, '{ thrown thrownGraphQLError returnedError rejected hello }', {
      data: { thrown: null, thrownGraphQLError: null, returnedError: null, rejected: null, hello: 'world' },
      errors: [
        masked(['thrown']),
        {
          message: 'Visible to clients',
          locations: [{ line: 1, column: 10 }],
          path: ['thrownGraphQLError'],
          extensions: { code: 'CUSTOM_CODE' },
        },
        masked(['returnedError']),
        masked(['rejected']),
      ],
    });
  });

  // @behaviour GQL-SCHEMA-013
  test('leaf values: enums by internal value, custom scalars and built-in scalar coercion', async () => {
    await using engines = await startEngines();
    await expectBothEngines(engines, '{ color colors shout idFromNumber stringFromNumber }', {
      data: { color: 'GREEN', colors: ['RED', 'GREEN'], shout: 'QUIET', idFromNumber: '42', stringFromNumber: '7' },
    });
  });

  // @behaviour GQL-SCHEMA-013 GQL-ERR-009
  test('a leaf value its type cannot serialize is a masked error with the path kept', async () => {
    await using engines = await startEngines();
    const fields = [
      'unknownColor',
      'shoutRejects',
      'idFromFloat',
      'intFromString',
      'intTooLarge',
      'floatFromInfinity',
      'boolFromString',
    ];
    const [compiled, reference] = await engines.ask(`{ ${fields.join(' ')} }`);
    expect(compiled).toEqual(reference as typeof compiled);
    expect(compiled?.body.data).toEqual(Object.fromEntries(fields.map((field) => [field, null])));
    expect(compiled?.body.errors?.map((error) => error.path)).toEqual(fields.map((field) => [field]));
    for (const error of compiled?.body.errors ?? []) {
      expect(error.extensions?.code).toBe('INTERNAL_SERVER_ERROR');
    }
  });

  // @behaviour GQL-SCHEMA-013
  test('interfaces and unions: resolveType (sync and async), isTypeOf (sync and async), __typename on values', async () => {
    await using engines = await startEngines();
    await expectBothEngines(
      engines,
      `{
        nodes { __typename id ... on Article { title } ... on Video { seconds } }
        promisedNode { __typename id ... on Video { seconds } }
        pets { __typename ... on Cat { lives } ... on Dog { barks } }
        slowPets { __typename ... on SlowCat { lives } ... on SlowDog { barks } }
        animals { ... on Fish { fins } ... on Bird { wings } ...AnimalName }
      }
      fragment AnimalName on Animal { __typename }`,
      {
        data: {
          nodes: [
            { __typename: 'Article', id: 'a', title: 'First' },
            { __typename: 'Video', id: 'v', seconds: 90 },
          ],
          promisedNode: { __typename: 'Video', id: 'pv', seconds: 5 },
          pets: [
            { __typename: 'Cat', lives: 9 },
            { __typename: 'Dog', barks: true },
          ],
          slowPets: [
            { __typename: 'SlowCat', lives: 7 },
            { __typename: 'SlowDog', barks: false },
          ],
          animals: [
            { fins: 4, __typename: 'Fish' },
            { wings: 2, __typename: 'Bird' },
          ],
        },
      }
    );
  });

  // A value its type rejects (an `isTypeOf` that says no, a `resolveType` naming a type the schema
  // lacks) is masked to "Internal server error" (docs/graphql.md, Error Mapping); the type errors
  // that name no value keep graphql-js's message.
  // @behaviour GQL-SCHEMA-013 GQL-ERR-009
  test('a value no possible type claims, or a type name that is not a possible type, is a field error', async () => {
    await using engines = await startEngines();
    const query = `{
      missing: node(kind: "Missing") { id }
      scalar: node(kind: "String") { id }
      stranger: node(kind: "Stranger") { id }
      unknownPet { __typename }
      unknownSlowPet { __typename }
      unverified { name }
      slowUnverified { name }
      hello
    }`;
    const [compiled, reference] = await engines.ask(query);
    expect(compiled).toEqual(reference as typeof compiled);
    expect(compiled?.body.data).toEqual({
      missing: null,
      scalar: null,
      stranger: null,
      unknownPet: null,
      unknownSlowPet: null,
      unverified: null,
      slowUnverified: null,
      hello: 'world',
    });
    const noType = (union: string, field: string) =>
      `Abstract type "${union}" must resolve to an Object type at runtime for field "Query.${field}". Either the "${union}" type should provide a "resolveType" function or each possible type should provide an "isTypeOf" function.`;
    const internal = { message: 'Internal server error', extensions: { code: 'INTERNAL_SERVER_ERROR' } };
    // Errors of async fields are listed as they settle, so compare them by path.
    const byPath = Object.fromEntries(
      (compiled?.body.errors ?? []).map(({ path, message, extensions }) => [path?.join('.'), { message, extensions }])
    );
    expect(byPath).toEqual({
      missing: internal,
      scalar: { message: 'Abstract type "Node" was resolved to a non-object type "String".' },
      stranger: { message: 'Runtime Object type "Stranger" is not a possible type for "Node".' },
      unknownPet: { message: noType('Pet', 'unknownPet') },
      unknownSlowPet: { message: noType('SlowPet', 'unknownSlowPet') },
      unverified: internal,
      slowUnverified: internal,
    });
  });

  // @behaviour GQL-SCHEMA-013
  test('isTypeOf on a concrete object type accepts matching values, sync and async', async () => {
    await using engines = await startEngines();
    await expectBothEngines(engines, '{ verified { name } slowVerified { name } }', {
      data: { verified: { name: 'ok' }, slowVerified: { name: 'ok later' } },
    });
  });

  // @behaviour GQL-SCHEMA-013
  test('unmasked isTypeOf rejections format rejected values like graphql-js inspect() (VEC-136)', async () => {
    class TagBox {
      tag = 'box';
    }
    const circular: Record<string, unknown> = { k: 1 };
    circular.self = circular;
    const Strict = new GraphQLObjectType({
      name: 'Strict',
      isTypeOf: () => false,
      fields: { id: { type: GraphQLString } },
    });
    const RejectUnion = new GraphQLUnionType({
      name: 'RejectUnion',
      types: [Strict],
      resolveType: () => ({ wrong: 1 }) as unknown as string,
    });
    const inspectSchema = new GraphQLSchema({
      query: new GraphQLObjectType({
        name: 'Query',
        fields: {
          plain: { type: Strict, resolve: () => ({ kind: 'other', id: 6, nil: null }) },
          emptyObj: { type: Strict, resolve: () => ({}) },
          nested: { type: Strict, resolve: () => ({ a: { b: new TagBox() } }) },
          nestedPlain: { type: Strict, resolve: () => ({ a: { b: Object.assign(Object.create(null), { c: 1 }) } }) },
          emptyArr: { type: Strict, resolve: () => [] },
          arr11: { type: Strict, resolve: () => [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11] },
          arr12: { type: Strict, resolve: () => [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12] },
          deepArr: { type: Strict, resolve: () => [[[1]]] },
          circ: { type: Strict, resolve: () => circular },
          dated: { type: Strict, resolve: () => new Date('2025-01-01T00:00:00.000Z') },
          toJsonObj: { type: Strict, resolve: () => ({ toJSON: () => ({ ok: true }) }) },
          fn: { type: Strict, resolve: () => function sample() {} },
          anonFn: { type: Strict, resolve: () => (() => () => {})() },
          badUnion: { type: RejectUnion, resolve: () => ({ x: 1 }) },
        },
      }),
    });

    await using compiled = await startApp({
      routes: [graphql({ schema: inspectSchema, compiledExecution: true, maskErrors: false })],
    });
    await using reference = await startApp({
      routes: [graphql({ schema: inspectSchema, compiledExecution: false, maskErrors: false })],
    });
    const query =
      '{ plain { id } emptyObj { id } nested { id } nestedPlain { id } emptyArr { id } arr11 { id } arr12 { id } deepArr { id } circ { id } dated { id } toJsonObj { id } fn { id } anonFn { id } badUnion { ... on Strict { id } } }';
    const [compiledBody, referenceBody] = await Promise.all(
      [compiled, reference].map(async (app) => {
        const res = await app.fetch('/graphql', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ query }),
        });
        return (await res.json()) as GraphQLBody;
      })
    );
    expect(compiledBody).toEqual(referenceBody);
    expect(compiledBody?.errors?.some((e) => e.message.includes('{ kind: "other", id: 6, nil: null }'))).toBe(true);
  });

  // @behaviour GQL-SCHEMA-013
  test('a function-valued property is called with the field arguments, as graphql-js does', async () => {
    await using engines = await startEngines();
    await expectBothEngines(engines, '{ greeter { prefix greet(name: "Ada") anonymous: greet } }', {
      data: { greeter: { prefix: 'Hi', greet: 'Hi, Ada!', anonymous: 'Hi, stranger!' } },
    });
  });

  // @behaviour GQL-SCHEMA-013
  test('fragments: named, inline, without a type condition, repeated, and on a type that does not match', async () => {
    await using engines = await startEngines();
    await expectBothEngines(
      engines,
      `{
        ...Hello
        ...Hello
        ... { helloLater }
        ... on Query { add(a: 1) }
        nodes { ...ArticleTitle ... on Video { id } }
      }
      fragment Hello on Query { hello }
      fragment ArticleTitle on Article { title }`,
      {
        data: {
          hello: 'world',
          helloLater: 'world, later',
          add: 11,
          nodes: [{ title: 'First' }, { id: 'v' }],
        },
      }
    );
  });

  // @behaviour GQL-SCHEMA-013
  test('@skip and @include are honoured (the compiled plan hands such documents to execute())', async () => {
    await using engines = await startEngines();
    await expectBothEngines(
      engines,
      `query ($on: Boolean!) {
        hello @include(if: $on)
        helloLater @skip(if: $on)
        ... @include(if: false) { add(a: 1) }
        ...Gated
      }
      fragment Gated on Query { greeter @skip(if: false) { prefix } }`,
      { data: { hello: 'world', greeter: { prefix: 'Hi' } } },
      { on: true }
    );
  });

  // docs/graphql.md:642: `withArgs(inputSchema, resolver)` in raw GraphQLSchema resolvers.
  // @behaviour GQL-SCHEMA-013 GQL-ERR-007
  test('withArgs() in a raw schema: validated values, BAD_USER_INPUT for issues and malformed results, masked throws', async () => {
    await using engines = await startEngines();
    const invalid = (message: string, path: string[] = []) => ({
      message: 'Invalid arguments',
      extensions: { code: 'BAD_USER_INPUT', issues: [expect.objectContaining({ message, path })] },
    });
    const modes: [string, unknown][] = [
      ['ok', 'ok, validated'],
      ['later', 'later, validated'],
      ['issues', invalid('mode is not allowed', ['mode'])],
      ['throws-issues', invalid('thrown issue', ['mode'])],
      ['rejects-issues', invalid('rejected issue', ['mode'])],
      ['null-result', invalid('Invalid validation result')],
      ['array-result', invalid('Invalid validation result')],
      ['issues-not-a-list', invalid('Invalid validation result')],
      ['later-null-result', invalid('Invalid validation result')],
      ['explodes', { message: 'Unexpected error.', extensions: { code: 'INTERNAL_SERVER_ERROR' } }],
    ];
    const query = `{ ${modes.map(([mode], i) => `m${i}: checked(mode: "${mode}")`).join(' ')} }`;
    const [compiled, reference] = await engines.ask(query);
    const summary = (body: GraphQLBody | undefined) =>
      modes.map(([mode], i) => {
        const value = (body?.data as Record<string, unknown> | null)?.[`m${i}`];
        const error = body?.errors?.find((candidate) => candidate.path?.[0] === `m${i}`);
        return [mode, error ? { message: error.message, extensions: error.extensions } : value];
      });
    expect(summary(compiled?.body)).toEqual(modes);
    expect(summary(reference?.body)).toEqual(summary(compiled?.body));
    expect(JSON.stringify(compiled?.body)).not.toContain('10.0.0.7');
  });

  // @behaviour GQL-SCHEMA-013
  test('introspection runs on execute() under both settings', async () => {
    await using engines = await startEngines([], { introspection: true });
    await expectBothEngines(engines, '{ __type(name: "Color") { kind enumValues { name } } hello }', {
      data: { __type: { kind: 'ENUM', enumValues: [{ name: 'RED' }, { name: 'GREEN' }] }, hello: 'world' },
    });
  });
});

describe('GraphQL mutations run their root fields one after another', () => {
  // @behaviour GQL-SCHEMA-013 GQL-HTTP-001
  test.each(ENGINES)('$engine: sync and async fields run in document order', async ({ compiledExecution }) => {
    const calls: string[] = [];
    await using app = await startApp({ routes: [graphql({ schema: buildSchema(calls), compiledExecution })] });
    const res = await app.fetch('/graphql', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        query:
          'mutation { a: asyncStep(label: "1") b: syncStep(label: "2") c: asyncStep(label: "3") d: syncStep(label: "4") }',
      }),
    });
    expect(await res.json()).toEqual({ data: { a: 'async done', b: 'sync done', c: 'async done', d: 'sync done' } });
    expect(calls).toEqual(['async:1', 'sync:2', 'async:3', 'sync:4']);
  });

  // @behaviour GQL-SCHEMA-013 GQL-ERR-007
  test.each(ENGINES)('$engine: a non-null field that fails nulls data, and the fields after it never run', async ({
    compiledExecution,
  }) => {
    for (const first of ['syncStep', 'asyncStep']) {
      const calls: string[] = [];
      await using app = await startApp({ routes: [graphql({ schema: buildSchema(calls), compiledExecution })] });
      const res = await app.fetch('/graphql', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          query: `mutation { a: ${first}(label: "1") b: failingStep(label: "2") c: syncStep(label: "3") }`,
        }),
      });
      expect(await res.json()).toEqual({ data: null, errors: [masked(['b'])] });
      expect(calls).toEqual([`${first === 'syncStep' ? 'sync' : 'async'}:1`, 'failing:2']);
    }
  });
});
