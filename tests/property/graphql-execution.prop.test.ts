// Property test: the compiled executor and graphql-js `execute()` give the same HTTP response.
// Random operations (queries and serial mutations) over a schema that has every shape the compiled
// executor special-cases: scalar fast paths and their failures (out-of-range Int, numeric ID),
// enums, sync and async resolvers, method fields on the source, primitive sources, resolver throws
// and rejections, NonNull bubbling through objects, lists, sync and generator iterables and arrays
// of promises, interfaces resolved by (async) `isTypeOf`, unions resolved by (async)
// `resolveType`, aliases, inline fragments, named fragments spread more than once, and
// `@skip`/`@include` directives that send the compiled path back to graphql-js. Abstract types also
// meet their failure cases: an implementation whose async `isTypeOf` is always false (listed before
// the one that matches), a `resolveType` that returns a type whose async `isTypeOf` then rejects the
// value, a type that is not a possible type, a name the schema lacks, a non-object type, and sources
// whose `__typename` disagrees with `resolveType` or with `isTypeOf`. Each operation goes
// through two handlers built from fresh copies of the schema, one with `compiledExecution: false`;
// status, content type, data and errors must be the same.
import { afterAll, beforeAll, describe, expect, spyOn, test } from 'bun:test';
import * as fc from 'fast-check';
import type { GraphQLObjectType as ObjectType } from 'graphql';
import { createGraphQLHandler, requireGraphqlPeer } from '../../src/graphql';

const numRuns = Number(process.env.FC_NUM_RUNS ?? 100);
const gql = requireGraphqlPeer();
// One abort reason, referenced for the whole file. Bun 1.4 can drop a Request signal's `reason`
// once nothing else references it (then `reason` reads `undefined`), and the handler tells a client
// disconnect from a timeout by that reason, so an inline `new Error()` makes these tests flaky.
const CLIENT_WENT_AWAY = new Error('client went away');
const {
  GraphQLBoolean,
  GraphQLEnumType,
  GraphQLFloat,
  GraphQLID,
  GraphQLInt,
  GraphQLInterfaceType,
  GraphQLList,
  GraphQLNonNull,
  GraphQLObjectType,
  GraphQLSchema,
  GraphQLString,
  GraphQLUnionType,
} = gql;
// The compiled executor reports errors as graphql-js 17 does. graphql-js 16 differs twice:
// - When a synchronous non-null failure nulls an object, 16 still reports the errors of that
//   object's async siblings that were already running; 17 and compiled execution drop them. Data
//   is the same, so under 16 every compiled error must be one graphql-js reports, and both must
//   null the same response positions (see `comparable` and docs/graphql.md).
// - When a later item of a non-null list fails synchronously while an earlier item is pending,
//   graphql-js 16 abandons the earlier item and leaks its rejection as an unhandled rejection (a
//   graphql-js 16 bug, raised from its own execute.js). Under 16 those lists put their null item
//   first, so no earlier item is pending when it fails.
const graphql16 = gql.versionInfo.major < 17;

interface ItemSource {
  kind: 'item';
  id: string;
  depth: number;
  // Read by the default resolver, so they take the compiled scalar fast paths. Depth 1 holds a
  // value each scalar must coerce or reject.
  count: unknown;
  ratio: unknown;
  flag: unknown;
  title: unknown;
  tone: unknown;
  code: unknown;
  method: () => string;
  methodFail: () => string;
}
interface OtherSource {
  kind: 'other';
  id: number;
  label: string;
}

function item(id: string, depth: number): ItemSource {
  const odd = depth === 1;
  return {
    kind: 'item',
    id,
    depth,
    count: depth === 2 ? 2 ** 40 : odd ? '12' : depth,
    ratio: odd ? Number.NaN : depth / 4,
    flag: odd ? 'yes' : depth === 0,
    title: odd ? 5 : `title ${id}`,
    tone: odd ? 7 : depth % 2,
    code: depth === 0 ? 10 : odd ? 1.5 : `code-${id}`,
    method(this: ItemSource) {
      return `method:${this.id}`;
    },
    methodFail() {
      throw new Error('method failed');
    },
  };
}
const other = (n: number): OtherSource => ({ kind: 'other', id: n, label: `other ${n}` });

/**
 * A fresh schema per handler, so mutation state is not shared between the two executions.
 * `step` runs at each resolver, `isTypeOf` and `resolveType` call (the abort test uses it).
 */
function buildSchema(step: () => void = () => {}) {
  let mutations = 0;
  const tick = <T>(value: T): Promise<T> => {
    step();
    return Promise.resolve().then(() => value);
  };
  const Color = new GraphQLEnumType({ name: 'Color', values: { RED: { value: 0 }, GREEN: { value: 1 } } });
  const Node: InstanceType<typeof GraphQLInterfaceType> = new GraphQLInterfaceType({
    name: 'Node',
    fields: () => ({ id: { type: new GraphQLNonNull(GraphQLID) } }),
  });
  const Wrapper = new GraphQLObjectType({
    name: 'Wrapper',
    fields: { length: { type: GraphQLInt }, id: { type: GraphQLID } },
  });
  const Other = new GraphQLObjectType({
    name: 'Other',
    interfaces: [Node],
    isTypeOf: (value) => tick((value as OtherSource).kind === 'other'),
    fields: { id: { type: new GraphQLNonNull(GraphQLID) }, label: { type: GraphQLString } },
  });
  // Implements Node, but its async `isTypeOf` accepts nothing.
  const Ghost = new GraphQLObjectType({
    name: 'Ghost',
    interfaces: [Node],
    isTypeOf: () => tick(false),
    fields: { id: { type: new GraphQLNonNull(GraphQLID) }, label: { type: GraphQLString } },
  });
  const Item: ObjectType<ItemSource> = new GraphQLObjectType<ItemSource>({
    name: 'Item',
    interfaces: [Node],
    isTypeOf: (value) => {
      step();
      return (value as ItemSource).kind === 'item';
    },
    fields: () => ({
      id: { type: new GraphQLNonNull(GraphQLID) },
      n: { type: GraphQLInt, resolve: (s: ItemSource) => s.depth * 7 },
      big: { type: GraphQLInt, resolve: () => 2 ** 40 },
      nn: { type: new GraphQLNonNull(GraphQLInt), resolve: (s: ItemSource) => (s.depth % 2 === 1 ? null : s.depth) },
      f: { type: GraphQLFloat, resolve: (s: ItemSource) => s.depth + 0.5 },
      s: { type: GraphQLString, resolve: (s: ItemSource) => `s:${s.id}` },
      asyncS: { type: GraphQLString, resolve: (s: ItemSource) => tick(`async:${s.id}`) },
      b: { type: GraphQLBoolean, resolve: (s: ItemSource) => s.depth % 2 === 0 },
      e: { type: Color, resolve: (s: ItemSource) => s.depth % 2 },
      count: { type: GraphQLInt },
      ratio: { type: GraphQLFloat },
      flag: { type: GraphQLBoolean },
      title: { type: GraphQLString },
      tone: { type: Color },
      code: { type: GraphQLID },
      countNN: { type: new GraphQLNonNull(GraphQLInt), resolve: (s: ItemSource) => (s.depth === 1 ? null : s.depth) },
      method: { type: GraphQLString },
      methodFail: { type: GraphQLString },
      fail: {
        type: GraphQLString,
        resolve: () => {
          throw new Error('field failed');
        },
      },
      failNN: {
        type: new GraphQLNonNull(GraphQLString),
        resolve: () => {
          throw new Error('non-null field failed');
        },
      },
      asyncFail: { type: GraphQLString, resolve: () => Promise.reject(new Error('async field failed')) },
      child: {
        type: Item,
        resolve: (s: ItemSource) => (s.depth >= 3 ? null : tick(item(`${s.id}.c`, s.depth + 1))),
      },
      children: {
        type: new GraphQLList(Item),
        resolve: (s: ItemSource) => [
          item(`${s.id}.0`, s.depth + 1),
          s.depth === 0 ? null : item(`${s.id}.1`, s.depth + 1),
        ],
      },
      strict: {
        type: new GraphQLNonNull(new GraphQLList(new GraphQLNonNull(Item))),
        resolve: (s: ItemSource) => {
          const items: (ItemSource | null)[] = [item(`${s.id}.s`, s.depth + 1)];
          if (s.depth === 1) items[graphql16 ? 'unshift' : 'push'](null);
          return items;
        },
      },
      gen: {
        type: new GraphQLList(new GraphQLNonNull(Item)),
        *resolve(s: ItemSource) {
          if (s.depth === 2 && graphql16) yield null;
          yield item(`${s.id}.g0`, s.depth + 1);
          if (s.depth === 2 && !graphql16) yield null;
          yield item(`${s.id}.g1`, s.depth + 1);
        },
      },
      asyncItems: {
        type: new GraphQLList(Item),
        resolve: (s: ItemSource) => [tick(item(`${s.id}.a0`, s.depth + 1)), tick(null)],
      },
      notIterable: { type: new GraphQLList(GraphQLInt), resolve: () => 42 },
      prim: { type: Wrapper, resolve: () => 'primitive' },
      self: { type: Node, resolve: (s: ItemSource) => (s.depth % 2 === 0 ? s : other(s.depth)) },
    }),
  });
  const Search = new GraphQLUnionType({
    name: 'Search',
    types: [Item, Other],
    resolveType: (value) => ((value as OtherSource).kind === 'other' ? tick('Other') : 'Item'),
  });
  // `resolveType` answers from the source: its `pick`, else its kind (never from `__typename`); a
  // source with `late: true` gets its answer asynchronously.
  const Mixed = new GraphQLUnionType({
    name: 'Mixed',
    types: [Item, Other, Ghost],
    resolveType: (value) => {
      const source = value as { kind?: string; pick?: string; late?: boolean };
      const name = source.pick ?? (source.kind === 'other' ? 'Other' : source.kind === 'ghost' ? 'Ghost' : 'Item');
      return source.late ? tick(name) : name;
    },
  });
  const mutationField = (fail: boolean, sync: boolean) => ({
    type: fail ? new GraphQLNonNull(Item) : Item,
    resolve: () => {
      mutations += 1;
      const result = () => {
        if (fail) throw new Error('mutation failed');
        return item(`m${mutations}`, mutations % 3);
      };
      return sync ? result() : tick(null).then(result);
    },
  });
  return new GraphQLSchema({
    query: new GraphQLObjectType({
      name: 'Query',
      fields: {
        item: {
          type: Item,
          args: { id: { type: GraphQLID } },
          resolve: (_, args) => item(String(args.id ?? 'root'), 0),
        },
        node: {
          type: Node,
          args: { id: { type: GraphQLID } },
          resolve: (_, args) => (args.id ? other(3) : item('n', 0)),
        },
        search: { type: new GraphQLList(Search), resolve: () => [item('r', 1), other(5), item('q', 2)] },
        mixed: {
          type: new GraphQLList(Mixed),
          resolve: (): unknown[] => [
            item('mx', 1),
            { ...other(9), late: true },
            // Resolved to Ghost, whose async isTypeOf then rejects it.
            { kind: 'ghost', id: 'g1' },
            { kind: 'ghost', id: 'g2', late: true },
            // Not a possible type of Mixed, a name the schema lacks, non-object types.
            { kind: 'mixed', id: 'w', pick: 'Wrapper' },
            { kind: 'mixed', id: 'm', pick: 'Missing', late: true },
            { kind: 'mixed', id: 'c', pick: 'Color' },
            { kind: 'mixed', id: 'n', pick: 'Node', late: true },
            // resolveType wins over a disagreeing __typename.
            { ...other(11), __typename: 'Item' },
            { ...item('t', 2), __typename: 'Other' },
          ],
        },
        nodes: {
          // Node has no resolveType: __typename first, then each implementation's isTypeOf in order
          // (Item sync, Ghost async and always false, Other async).
          type: new GraphQLList(Node),
          resolve: (): unknown[] => [
            item('nd', 0),
            other(4),
            { ...item('nt', 2), __typename: 'Other' },
            { ...other(6), __typename: 'Item' },
            { kind: 'ghost', id: 'g3' },
            { ...other(8), __typename: 'Missing' },
          ],
        },
        nums: { type: new GraphQLList(GraphQLInt), resolve: () => [1, null, 3] },
        numsNN: { type: new GraphQLList(new GraphQLNonNull(GraphQLInt)), resolve: () => [1, null] },
      },
    }),
    mutation: new GraphQLObjectType({
      name: 'Mutation',
      fields: {
        add: mutationField(false, false),
        addOrFail: mutationField(true, false),
        addSync: mutationField(false, true),
        addSyncOrFail: mutationField(true, true),
      },
    }),
    types: [Item, Ghost, Other],
  });
}

// --- Random operations -------------------------------------------------------------------------

const LEAVES = [
  'id',
  'n',
  'big',
  'nn',
  'f',
  's',
  'asyncS',
  'b',
  'e',
  'count',
  'ratio',
  'flag',
  'title',
  'tone',
  'code',
  'countNN',
  'method',
  'methodFail',
  'fail',
  'failNN',
  'asyncFail',
  'notIterable',
  '__typename',
];
const ITEM_OBJECTS = ['child', 'children', 'strict', 'gen', 'asyncItems'];

let alias = 0;
const directive = fc.constantFrom('', '', '', ' @skip(if: $flag)', ' @include(if: $flag)', ' @include(if: true)');

const { itemSel } = fc.letrec<{ itemSel: string; itemField: string }>((tie) => ({
  itemSel: fc.array(tie('itemField'), { minLength: 1, maxLength: 4 }).map((fields) => fields.join(' ')),
  itemField: fc.oneof(
    { depthSize: 'small', withCrossShrink: true },
    fc.tuple(fc.constantFrom(...LEAVES), directive).map(([name, d]) => `k${(alias += 1)}: ${name}${d}`),
    fc.tuple(fc.constantFrom(...LEAVES), directive).map(([name, d]) => `k${(alias += 1)}: ${name}${d}`),
    fc
      .tuple(fc.constantFrom(...ITEM_OBJECTS), directive, tie('itemSel'))
      .map(([name, d, sel]) => `k${(alias += 1)}: ${name}${d} { ${sel} }`),
    tie('itemSel').map((sel) => `... on Item { ${sel} }`),
    fc.tuple(directive, tie('itemSel')).map(([d, sel]) => `...${d} { ${sel} }`),
    fc.constant('...Bits'),
    fc.constant('...Bits ...Bits'),
    fc.constant('prim { length id }'),
    tie('itemSel').map(
      (sel) => `k${(alias += 1)}: self { __typename ... on Item { ${sel} } ... on Other { id label } }`
    )
  ),
})) as { itemSel: fc.Arbitrary<string> };

const rootQueryField = fc.oneof(
  itemSel.map((sel) => `k${(alias += 1)}: item(id: $id) { ${sel} }`),
  itemSel.map((sel) => `k${(alias += 1)}: item { ${sel} }`),
  fc.constant('node { id __typename ... on Other { label } }'),
  itemSel.map((sel) => `search { __typename ... on Item { ${sel} } ... on Other { id label } }`),
  fc.constant('mixed { __typename ... on Node { id } ... on Other { label } }'),
  itemSel.map((sel) => `mixed { __typename ... on Item { ${sel} } ... on Other { id label } ... on Ghost { id } }`),
  fc.constant('nodes { __typename id ... on Other { label } ... on Ghost { label } }'),
  fc.constant('nums'),
  fc.constant('numsNN')
);
const mutationField = fc
  .tuple(fc.constantFrom('add', 'addSync', 'add', 'addSync', 'addOrFail', 'addSyncOrFail'), itemSel)
  .map(([name, sel]) => `k${(alias += 1)}: ${name} { ${sel} }`);

const operation = fc
  .oneof(
    fc.array(rootQueryField, { minLength: 1, maxLength: 3 }).map((fields) => ({ kind: 'query', fields })),
    fc.array(mutationField, { minLength: 1, maxLength: 3 }).map((fields) => ({ kind: 'mutation', fields }))
  )
  .map(({ kind, fields }) => {
    const body = fields.join(' ');
    const fragment = 'fragment Bits on Item { id bitsN: n bitsS: asyncS }';
    const usesFragment = body.includes('...Bits');
    const variables = [body.includes('$flag') ? '$flag: Boolean!' : '', body.includes('$id') ? '$id: ID' : '']
      .filter(Boolean)
      .join(', ');
    return `${kind}${variables ? ` (${variables})` : ''} { ${body} }${usesFragment ? ` ${fragment}` : ''}`;
  });

async function run(
  compiledExecution: boolean,
  query: string,
  variables: Record<string, unknown>,
  abortAtStep?: number
) {
  const controller = new AbortController();
  let steps = 0;
  const step = () => {
    steps += 1;
    if (steps === abortAtStep) controller.abort(CLIENT_WENT_AWAY);
  };
  const handler = createGraphQLHandler({ schema: buildSchema(step), compiledExecution, maskErrors: false });
  const response = await handler({
    request: new Request('http://localhost/graphql', {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/graphql-response+json' },
      body: JSON.stringify({ query, variables }),
      signal: controller.signal,
    }),
  });
  return { status: response.status, type: response.headers.get('content-type'), body: await response.text() };
}

/** The part of an error's path that exists in the response data: where its null landed. */
function landing(data: unknown, path: readonly (string | number)[] = []): string {
  const found: (string | number)[] = [];
  let node = data;
  for (const key of path) {
    if (node === null || typeof node !== 'object' || !(key in node)) break;
    found.push(key);
    node = (node as Record<string | number, unknown>)[key];
  }
  return JSON.stringify(found);
}

// The spec leaves the order of the errors list open (graphql-js 16 and 17 order sibling errors
// differently), so errors compare as a sorted list, along with the set of response positions they
// null; everything else compares exactly, in order.
// Known bug (see the test.failing below): in "Expected value of type ... but got: <value>." the
// compiled executor prints an object as `[object Object]` where graphql-js prints its properties, so
// the main property compares that message without the value.
const REJECTED_VALUE = /^(Expected value of type "\w+" but got: ).*\.$/s;

function comparable({ body, ...rest }: Awaited<ReturnType<typeof run>>, { exactValues = false } = {}) {
  const { errors, ...others } = JSON.parse(body) as {
    data?: unknown;
    errors?: { message: string; path?: (string | number)[] }[];
  };
  const shown = exactValues
    ? errors
    : errors?.map((e) => ({ ...e, message: e.message.replace(REJECTED_VALUE, '$1<value>.') }));
  return {
    ...rest,
    body: JSON.stringify(others),
    errors: shown?.map((e) => JSON.stringify(e)).sort(),
    nulled: errors && [...new Set(errors.map((e) => landing(others.data, e.path)))].sort(),
  };
}

describe('compiled execution matches graphql-js execute()', () => {
  // Resolver errors are logged by the handler; the responses are what is compared.
  let quiet: ReturnType<typeof spyOn>;
  beforeAll(() => {
    quiet = spyOn(console, 'error').mockImplementation(() => {});
  });
  afterAll(() => quiet.mockRestore());

  // @behaviour GQL-HANDLER-002
  test('random queries and mutations give the same status, content type, data and errors', async () => {
    await fc.assert(
      fc.asyncProperty(
        operation,
        fc.boolean(),
        fc.option(fc.constantFrom('a', '7'), { nil: undefined }),
        async (query, flag, id) => {
          const variables = { flag, ...(id === undefined ? {} : { id }) };
          const compiled = await run(true, query, variables);
          const reference = await run(false, query, variables);
          const { errors: compiledErrors, ...actual } = comparable(compiled);
          const { errors: referenceErrors, ...expected } = comparable(reference);
          expect({ query, ...actual }).toEqual({ query, ...expected });
          if (graphql16) {
            // graphql-js 16 may report more errors (see `graphql16`), never different ones.
            for (const error of compiledErrors ?? []) {
              expect({ query, error, reported: referenceErrors?.includes(error) }).toEqual({
                query,
                error,
                reported: true,
              });
            }
          } else {
            expect({ query, errors: compiledErrors }).toEqual({ query, errors: referenceErrors });
          }
        }
      ),
      {
        numRuns,
        // The abstract-type failure cases run on every seed, however few runs it is given (examples
        // count toward numRuns, so they are one query).
        examples: [
          [
            '{ mixed { __typename ... on Item { id } ... on Other { id label } ... on Ghost { id } } nodes { __typename id ... on Other { label } ... on Ghost { label } } }',
            false,
            undefined,
          ],
        ],
      }
    );
  });

  // New bug (found by this suite, to be ticketed): when an `isTypeOf` rejects an object, compiled
  // execution reports `Expected value of type "Item" but got: [object Object].` where graphql-js
  // `execute()` prints the object (`{ kind: "other", id: 6, ... }`). With error masking on, the default
  // outside development, both are masked to "Internal server error".
  // @behaviour GQL-HANDLER-002
  test.failing('an object that isTypeOf rejects is printed in the error message as graphql-js prints it', async () => {
    const query = '{ nodes { __typename id } }';
    const compiled = comparable(await run(true, query, {}), { exactValues: true });
    const reference = comparable(await run(false, query, {}), { exactValues: true });
    expect(compiled.errors?.some((error) => error.includes('but got: '))).toBe(true);
    expect(compiled).toEqual(reference);
  });

  // @behaviour GQL-LIMIT-024
  test('a client that disconnects at any resolver call gets CLIENT_CLOSED or the complete response, never a partial one', async () => {
    await fc.assert(
      fc.asyncProperty(
        operation,
        fc.boolean(),
        fc.integer({ min: 1, max: 40 }),
        fc.boolean(),
        async (query, flag, at, compiled) => {
          const complete = await run(compiled, query, { flag });
          const aborted = await run(compiled, query, { flag }, at);
          if (aborted.body === complete.body) {
            expect(aborted).toEqual(complete);
            return;
          }
          const body = JSON.parse(aborted.body) as { data?: unknown; errors?: { extensions?: { code?: string } }[] };
          expect({
            query,
            at,
            compiled,
            status: aborted.status,
            data: body.data,
            codes: body.errors?.map((e) => e.extensions?.code),
          }).toEqual({
            query,
            at,
            compiled,
            status: 499,
            data: undefined,
            codes: ['CLIENT_CLOSED'],
          });
        }
      ),
      { numRuns }
    );
  });
});
