// Valibot schemas in createSchema() (docs/graphql.md "Valibot note"). Valibot has no native
// `~standard.jsonSchema`, so apps wrap schemas with `toStandardJsonSchema()` from
// `@valibot/to-json-schema`. That converter is not a dependency of this repo, so `withJsonSchema()`
// pairs a Valibot schema with the JSON Schema the converter emits for it, as
// tests/integration/graphql/integer-mapping.test.ts does; validation stays Valibot's own.
import { describe, expect, test } from 'bun:test';
import { GraphQLID, GraphQLNonNull, type GraphQLObjectType, GraphQLString, getNamedType } from 'graphql';
import * as v from 'valibot';
import { createGraphQLHandler, createSchema, gqlId, object, query } from '../../../src/graphql';
import type { StandardJSONSchemaV1, StandardSchemaV1 } from '../../../src/types';

type Json = Record<string, unknown>;

function withJsonSchema(schema: v.GenericSchema, json: Json): StandardSchemaV1 & StandardJSONSchemaV1 {
  return {
    '~standard': {
      ...(schema['~standard'] as StandardSchemaV1.Props),
      jsonSchema: { input: () => structuredClone(json), output: () => structuredClone(json) },
    },
  } as StandardSchemaV1 & StandardJSONSchemaV1;
}

const userJson: Json = {
  type: 'object',
  properties: { id: { type: 'string' }, name: { type: 'string' } },
  required: ['id', 'name'],
};

function fieldType(schema: ReturnType<typeof createSchema>, field: string) {
  return schema.getQueryType()?.getFields()[field]?.type;
}

describe('Valibot schemas wrapped as Standard JSON Schema', () => {
  // @behaviour GQL-SCALAR-005
  test('work as outputs and arguments, validated by Valibot', async () => {
    const schema = createSchema({
      query: {
        greet: query({
          schema: {
            input: withJsonSchema(v.object({ name: v.pipe(v.string(), v.minLength(2)) }), {
              type: 'object',
              properties: { name: { type: 'string', minLength: 2 } },
              required: ['name'],
            }),
            output: withJsonSchema(v.string(), { type: 'string' }),
          },
          handler: ({ args }) => `hello ${(args as { name: string }).name}`,
        }),
      },
    });
    const handler = createGraphQLHandler({ schema, maskErrors: false });
    const ask = async (source: string) => {
      const request = new Request('http://localhost/graphql', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ query: source }),
      });
      return (await handler({ request })).json();
    };

    expect(await ask('{ greet(name: "ada") }')).toEqual({ data: { greet: 'hello ada' } });
    const rejected = (await ask('{ greet(name: "a") }')) as { errors?: unknown[] };
    expect(rejected.errors?.length).toBeGreaterThan(0);
  });

  // @behaviour GQL-SCALAR-005
  test('a top-level gqlId() applies directly; a nested property needs fieldTypes', () => {
    const PlainUser = object({
      name: 'PlainUser',
      // The converter's JSON Schema carries no Vector metadata for the nested `id`, so it stays a String.
      schema: withJsonSchema(v.object({ id: gqlId(v.string()), name: v.string() }), userJson),
    });
    const TypedUser = object({
      name: 'TypedUser',
      schema: withJsonSchema(v.object({ id: v.string(), name: v.string() }), userJson),
      fieldTypes: { id: 'ID' },
    });
    const schema = createSchema({
      objects: [PlainUser, TypedUser],
      query: {
        nodeId: query({ output: gqlId(withJsonSchema(v.string(), { type: 'string' })), handler: () => '1' }),
        plainUser: query({ output: PlainUser, handler: () => ({ id: '1', name: 'a' }) }),
        typedUser: query({ output: TypedUser, handler: () => ({ id: '1', name: 'a' }) }),
      },
    });

    expect(getNamedType(fieldType(schema, 'nodeId'))).toBe(GraphQLID);
    const idOf = (field: string) => {
      const type = getNamedType(fieldType(schema, field)) as GraphQLObjectType;
      const id = type.getFields().id?.type;
      expect(id).toBeInstanceOf(GraphQLNonNull);
      return (id as GraphQLNonNull<typeof GraphQLString>).ofType;
    };
    expect(idOf('plainUser')).toBe(GraphQLString);
    expect(idOf('typedUser')).toBe(GraphQLID);
  });
});
