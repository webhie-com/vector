// Unit tests for federation edge cases: `_entities` representations written as literals, entity
// resolvers that throw or return something that is not an object, external stubs whose fields come
// only from a compound key, subgraphs with no federation directives or no own Query fields, and
// printSchemaWithDirectives on plain graphql-js schemas with custom root types, schema directives,
// extensions, argument-less directives and programmatic `@oneOf` inputs.
import { afterAll, beforeAll, describe, expect, spyOn, test } from 'bun:test';
import {
  buildSchema,
  extendSchema,
  GraphQLInputObjectType,
  GraphQLInt,
  GraphQLObjectType,
  GraphQLSchema,
  GraphQLString,
  parse,
} from 'graphql';
import { z } from 'zod';
import { createGraphQLHandler, createSchema, gqlId, object, printSchemaWithDirectives } from '../../../src/graphql';

async function post(schema: GraphQLSchema, query: string, variables?: Record<string, unknown>) {
  const handler = createGraphQLHandler({ schema, maskErrors: false });
  const response = await handler({
    request: new Request('http://localhost/graphql', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ query, variables }),
    }),
  });
  return (await response.json()) as { data?: Record<string, any>; errors?: { message: string; path?: unknown[] }[] };
}

let quiet: ReturnType<typeof spyOn>;
beforeAll(() => {
  quiet = spyOn(console, 'error').mockImplementation(() => {});
});
afterAll(() => quiet.mockRestore());

describe('_entities', () => {
  const Product = object({
    name: 'Product',
    keys: 'id',
    schema: z.object({ id: gqlId(z.string()), name: z.string() }),
    resolveReference: ({ ref }) => {
      const id = String(ref.id);
      if (id === 'error') throw new Error('lookup failed');
      // oxlint-disable-next-line no-throw-literal -- a resolver that throws something other than an Error
      if (id === 'string') throw 'lookup failed as a string';
      if (id === 'scalar') return 'not an object' as never;
      return { id, name: `product ${id}` };
    },
  });
  const schema = createSchema({ federation: true, objects: [Product] });

  // Not in the spec: representations written inline are ordinary GraphQL input, so `_Any` must parse a
  // literal (variables inside included) as well as a variable value.
  test('representations may be written as literals, with variables inside', async () => {
    const result = await post(
      schema,
      'query ($id: ID) { _entities(representations: [{ __typename: "Product", id: "1" }, { __typename: "Product", id: $id }]) { ... on Product { id name } } }',
      { id: '2' }
    );
    expect(result).toEqual({
      data: {
        _entities: [
          { id: '1', name: 'product 1' },
          { id: '2', name: 'product 2' },
        ],
      },
    });
  });

  // Not in the spec: a failing resolveReference must null only its own entity, not its siblings.
  test('a resolver that throws, or resolves to a non-object, fails only its own entity', async () => {
    const result = await post(
      schema,
      'query ($reps: [_Any!]!) { _entities(representations: $reps) { ... on Product { id } } }',
      {
        reps: ['ok', 'error', 'string', 'scalar'].map((id) => ({ __typename: 'Product', id })),
      }
    );
    expect(result.data).toEqual({ _entities: [{ id: 'ok' }, null, null, null] });
    expect(result.errors?.map((e) => [e.path, e.message]).sort()).toEqual([
      [['_entities', 1], 'lookup failed'],
      [['_entities', 2], 'lookup failed as a string'],
      [['_entities', 3], expect.stringContaining('Abstract type "_Entity" must resolve to an Object type at runtime')],
    ]);
  });
});

describe('subgraph SDL', () => {
  // @behaviour GQL-FED-005
  test('an external stub without a schema gets its key fields from a compound key, typed ID or String', () => {
    const Account = object({ name: 'Account', keys: 'id region', external: true });
    const Order = object({
      name: 'Order',
      keys: 'id',
      schema: z.object({ id: gqlId(z.string()) }),
      fields: { account: { output: () => Account, handler: () => ({ id: 'a', region: 'eu' }) } },
      resolveReference: ({ ref }) => ({ id: String(ref.id) }),
    });
    const sdl = printSchemaWithDirectives(createSchema({ federation: true, objects: [Order, Account] }));
    expect(sdl).toContain('type Account @key(fields: "id region") {\n  id: ID!\n  region: String!\n}');
  });

  // @behaviour GQL-FED-011
  test('a subgraph without federation directives links Federation without imports and leaves out a Query with no own fields', async () => {
    const Note = object({ name: 'Note', schema: z.object({ text: z.string() }) });
    const result = await post(createSchema({ federation: true, objects: [Note] }), '{ _service { sdl } }');
    const sdl = result.data?._service.sdl as string;
    expect(sdl).toBe(
      'extend schema @link(url: "https://specs.apollo.dev/federation/v2.7")\n\ntype Note {\n  text: String!\n}'
    );
  });
});

describe('printSchemaWithDirectives on graphql-js schemas', () => {
  // @behaviour GQL-FED-011
  test('custom root types, schema and extension directives, argument-less directives and @oneOf inputs print as valid SDL', () => {
    const base = buildSchema(`
      directive @audit on SCHEMA | OBJECT | FIELD_DEFINITION
      directive @tag(name: String) repeatable on OBJECT | FIELD_DEFINITION
      schema @audit { query: Q mutation: M subscription: S }
      type Q { a: Int @audit }
      type M { b: Int }
      type S { c: Int }
    `);
    const extended = extendSchema(base, parse('extend type Q @tag(name: "ext") { d: String }'));
    const sdl = printSchemaWithDirectives(extended);
    expect(sdl).toContain('schema @audit {\n  query: Q\n  mutation: M\n  subscription: S\n}');
    expect(sdl).toContain('a: Int @audit');
    expect(sdl).toContain('type Q @tag(name: "ext") {');
    expect(() => buildSchema(sdl)).not.toThrow();

    const Choice = new GraphQLInputObjectType({
      name: 'Choice',
      isOneOf: true,
      fields: { n: { type: GraphQLInt }, s: { type: GraphQLString } },
    });
    const programmatic = new GraphQLSchema({
      query: new GraphQLObjectType({
        name: 'Query',
        fields: { pick: { type: GraphQLString, args: { choice: { type: Choice } } } },
      }),
    });
    const printed = printSchemaWithDirectives(programmatic);
    expect(printed).toContain('input Choice @oneOf {\n  n: Int\n  s: String\n}');
    expect(buildSchema(printed).getType('Choice')).toMatchObject({ isOneOf: true });
  });
});
