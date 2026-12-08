// Unit tests for gqlId()/gqlScalar() on Standard Schemas that are neither Zod nor ArkType
// (docs/graphql.md:375, "annotates any schema"; Valibot has its own file): createSchema() maps the
// tagged schema to `ID` or to the named scalar, whether the schema is a plain object or callable.
import { describe, expect, test } from 'bun:test';
import { GraphQLID, GraphQLScalarType, GraphQLString, getNamedType } from 'graphql';
import { createSchema, gqlId, gqlScalar, query } from '../../../src/graphql';
import type { StandardJSONSchemaV1, StandardSchemaV1 } from '../../../src/types';

type Schema = StandardSchemaV1 & StandardJSONSchemaV1;

function standard() {
  return {
    version: 1 as const,
    vendor: 'custom',
    validate: (value: unknown) => (typeof value === 'string' ? { value } : { issues: [{ message: 'not a string' }] }),
    jsonSchema: { input: () => ({ type: 'string' }), output: () => ({ type: 'string' }) },
  };
}

const kinds = [
  ['a plain object', () => ({ '~standard': standard() }) as Schema],
  ['a callable', () => Object.assign((value: unknown) => value, { '~standard': standard() }) as Schema],
] as const;

describe('gqlId() and gqlScalar() on other Standard Schema implementations', () => {
  for (const [kind, make] of kinds) {
    // @behaviour GQL-SCALAR-008
    test(`createSchema() maps ${kind} schema tagged with gqlId() or gqlScalar() to that scalar`, () => {
      const DateTime = new GraphQLScalarType({ name: 'DateTime' });
      const schema = createSchema({
        scalars: [DateTime],
        query: {
          id: query({ output: gqlId(make()), handler: () => '1' }),
          at: query({ output: gqlScalar(make(), 'DateTime'), handler: () => 'now' }),
          plain: query({ output: make(), handler: () => 'text' }),
        },
      });
      const typeOf = (field: string) => getNamedType(schema.getQueryType()?.getFields()[field]?.type);

      expect(typeOf('id')).toBe(GraphQLID);
      expect(typeOf('at')).toBe(DateTime);
      expect(typeOf('plain')).toBe(GraphQLString);
    });
  }
});
