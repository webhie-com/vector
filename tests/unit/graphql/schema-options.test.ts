// Unit tests for createSchema options and type mapping not covered elsewhere: descriptions,
// deprecations, directives, resolveType / isTypeOf, argTypes on mutations and object fields, and
// how argument (input-position) schemas map to GraphQL input types, from Zod and from raw JSON
// Schema forms that other converters emit (`type: [T, "null"]`, `nullable: true`, `$ref`/`$defs`).
import { describe, expect, test } from 'bun:test';
import { DirectiveLocation, GraphQLScalarType, GraphQLString, Kind, printSchema } from 'graphql';
import { z } from 'zod';
import { ConfigurationError } from '../../../src/errors';
import {
  createGraphQLHandler,
  createSchema,
  gqlId,
  mutation,
  object,
  printSchemaWithDirectives,
  query,
} from '../../../src/graphql';
import type { StandardJSONSchemaV1, StandardSchemaV1 } from '../../../src/types';

const DateTime = new GraphQLScalarType({
  name: 'DateTime',
  serialize: String,
  parseValue: String,
  parseLiteral: (ast) => (ast.kind === Kind.STRING ? ast.value : null),
});

/** A Standard Schema whose JSON Schema (input and output) is exactly `json`. */
function jsonSchema(json: Record<string, unknown>): StandardSchemaV1 & StandardJSONSchemaV1 {
  return {
    '~standard': {
      version: 1,
      vendor: 'raw-json-schema',
      validate: (value: unknown) => ({ value }),
      jsonSchema: { input: () => structuredClone(json), output: () => structuredClone(json) },
    },
  } as StandardSchemaV1 & StandardJSONSchemaV1;
}

async function run(schema: ReturnType<typeof createSchema>, source: string) {
  const handler = createGraphQLHandler({ schema, maskErrors: false });
  const response = await handler({
    request: new Request('http://localhost/graphql', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ query: source }),
    }),
  });
  return response.json();
}

/** The printed argument list of a root Query field, e.g. `(a: String!, b: [Int!])`. */
function argsOf(sdl: string, field: string): string {
  const match = new RegExp(`\\n  ${field}(\\([^)]*\\))?:`).exec(sdl);
  return match?.[1] ?? '';
}

function configError(build: () => unknown): string {
  try {
    build();
  } catch (error) {
    expect(error).toBeInstanceOf(ConfigurationError);
    return (error as Error).message;
  }
  throw new Error('expected createSchema to throw');
}

describe('schema options', () => {
  // @behaviour GQL-SCHEMA-012
  test('descriptions, deprecations, directives, schemaDirectives, resolveType and isTypeOf are in the built schema', async () => {
    const CatSchema = z.object({ kind: z.literal('cat'), lives: z.number().int().describe('Lives left') });
    const DogSchema = z.object({ kind: z.literal('dog'), good: z.boolean() });
    const Cat = object({
      name: 'Cat',
      description: 'A cat',
      schema: CatSchema,
      isTypeOf: (value) => (value as { kind?: string }).kind === 'cat',
      directives: [{ name: 'owner', args: { team: 'pets' } }],
      fields: {
        lives: { deprecation: 'Cats are immortal', directives: [{ name: 'tag', args: { name: 'feline' } }] },
      },
    });
    const Dog = object({
      name: 'Dog',
      schema: DogSchema,
      isTypeOf: (value) => (value as { kind?: string }).kind === 'dog',
    });
    const pets: (z.infer<typeof CatSchema> | z.infer<typeof DogSchema>)[] = [
      { kind: 'cat', lives: 9 },
      { kind: 'dog', good: true },
    ];
    let resolveTypeCalls = 0;
    const schema = createSchema({
      directives: [
        { name: 'owner', locations: [DirectiveLocation.OBJECT], args: { team: { type: GraphQLString } } },
        { name: 'tag', locations: [DirectiveLocation.FIELD_DEFINITION], args: { name: { type: GraphQLString } } },
        { name: 'contact', locations: [DirectiveLocation.SCHEMA], args: { email: { type: GraphQLString } } },
      ],
      schemaDirectives: [{ name: 'contact', args: { email: 'pets@example.com' } }],
      objects: [Cat, Dog],
      resolveType: {
        PetByResolveType: (value) => {
          resolveTypeCalls += 1;
          return (value as { kind: string }).kind === 'cat' ? 'Cat' : 'Dog';
        },
      },
      query: {
        // Resolved through the resolveType option.
        pets: query({
          schema: { output: z.array(z.union([CatSchema, DogSchema]).meta({ title: 'PetByResolveType' })) },
          handler: () => pets,
        }),
        // Resolved through each member's isTypeOf.
        animals: query({
          schema: { output: z.array(z.union([CatSchema, DogSchema]).meta({ title: 'Animal' })) },
          description: 'Every animal',
          handler: () => pets,
        }),
        oldPets: query({ output: z.string(), deprecation: true, handler: () => 'gone' }),
      },
    });

    const sdl = printSchemaWithDirectives(schema);
    expect(sdl).toContain('schema @contact(email: "pets@example.com")');
    expect(sdl).toContain('"""A cat"""\ntype Cat @owner(team: "pets")');
    expect(sdl).toContain(
      '"""Lives left"""\n  lives: Float! @tag(name: "feline") @deprecated(reason: "Cats are immortal")'
    );
    expect(sdl).toContain('"""Every animal"""\n  animals: [Animal!]!');
    expect(sdl).toContain('oldPets: String! @deprecated');
    expect(sdl).toContain('union PetByResolveType = Cat | Dog');
    expect(sdl).toContain('union Animal = Cat | Dog');

    const source = '{ pets { __typename } animals { ... on Cat { lives } ... on Dog { good } } }';
    expect(await run(schema, source)).toEqual({
      data: { pets: [{ __typename: 'Cat' }, { __typename: 'Dog' }], animals: [{ lives: 9 }, { good: true }] },
    });
    expect(resolveTypeCalls).toBe(2);
  });

  // @behaviour GQL-SCALAR-004
  test('argTypes bind mutation arguments and object field arguments to registered scalars', async () => {
    const Event = object({
      name: 'Event',
      schema: z.object({ id: gqlId(z.string()) }),
      fields: {
        occurrences: {
          schema: { input: z.object({ after: z.string() }), output: z.array(z.string()) },
          argTypes: { after: 'DateTime' },
          handler: ({ args }) => [`after ${args.after}`],
        },
      },
    });
    const schema = createSchema({
      scalars: [DateTime],
      objects: [Event],
      query: { event: query({ output: Event, handler: () => ({ id: 'e1' }) }) },
      mutation: {
        reschedule: mutation({
          schema: { input: z.object({ id: z.string(), at: z.string() }), output: z.string() },
          argTypes: { id: 'ID', at: 'DateTime' },
          handler: ({ args }) => `${args.id}@${args.at}`,
        }),
      },
    });
    const sdl = printSchema(schema);
    expect(sdl).toContain('reschedule(id: ID!, at: DateTime!): String!');
    expect(sdl).toContain('occurrences(after: DateTime!): [String!]!');
    expect(await run(schema, '{ event { occurrences(after: "2026-01-01") } }')).toEqual({
      data: { event: { occurrences: ['after 2026-01-01'] } },
    });
  });
});

describe('argument (input-position) type mapping', () => {
  // @behaviour GQL-SCHEMA-008 GQL-SCALAR-006 GQL-SCHEMA-011
  test('Zod argument schemas map to GraphQL input types', async () => {
    const Address = z.object({ city: z.string(), zip: z.string().optional() }).meta({ title: 'Address' });
    const schema = createSchema({
      jsonScalar: true,
      query: {
        search: query({
          schema: {
            input: z.object({
              tags: z.array(z.string()),
              ids: z.array(z.number().int()).optional(),
              page: z.number().int().min(1).max(100),
              maybe: z.string().nullable(),
              status: z.union([z.literal('OPEN'), z.literal('CLOSED')]).meta({ title: 'Status' }),
              where: Address,
              places: z.array(Address).optional(),
              both: z.intersection(z.object({ a: z.string() }), z.object({ b: z.boolean() })).meta({ title: 'Both' }),
              extra: z.unknown(),
              limit: z.number().int().default(5),
            }),
            output: z.string(),
          },
          handler: ({ args }) => JSON.stringify(args),
        }),
      },
    });
    const sdl = printSchema(schema);
    expect(argsOf(sdl, 'search')).toBe(
      // Unbounded integers are Float (VEC-97); an input type keeps its title when no output uses it.
      '(tags: [String!]!, ids: [Float!], page: Int!, maybe: String, status: Status!, where: Address!, places: [Address!], both: Both!, extra: JSON!, limit: Float = 5)'
    );
    expect(sdl).toContain('input Address {\n  city: String!\n  zip: String\n}');
    expect(sdl).toContain('input Both {\n  a: String!\n  b: Boolean!\n}');
    expect(sdl).toContain('enum Status {\n  OPEN\n  CLOSED\n}');

    const result = await run(
      schema,
      '{ search(tags: ["x"], page: 2, maybe: null, status: OPEN, where: { city: "Oslo" }, both: { a: "a", b: true }, extra: { any: [1] }) }'
    );
    expect(JSON.parse((result as { data: { search: string } }).data.search)).toEqual({
      tags: ['x'],
      page: 2,
      maybe: null,
      status: 'OPEN',
      where: { city: 'Oslo' },
      both: { a: 'a', b: true },
      extra: { any: [1] },
      limit: 5,
    });
  });

  // @behaviour GQL-SCHEMA-008
  test('raw JSON Schema nullability forms and $defs references map to the same input types', () => {
    const schema = createSchema({
      query: {
        raw: query({
          schema: {
            input: jsonSchema({
              type: 'object',
              properties: {
                a: { type: ['string', 'null'] },
                b: { type: 'integer', nullable: true },
                c: { anyOf: [{ type: 'boolean' }, { type: 'null' }] },
                d: { type: 'array', items: { type: ['number', 'null'] } },
                e: { $ref: '#/$defs/Point' },
                f: { oneOf: [{ $ref: '#/$defs/Point' }, { type: 'null' }], description: 'Optional point' },
              },
              required: ['a', 'b', 'c', 'd', 'e', 'f'],
              $defs: { Point: { type: 'object', properties: { x: { type: 'number' } }, required: ['x'] } },
            }),
            output: jsonSchema({ type: ['string', 'null'] }),
          },
          handler: () => null,
        }),
      },
    });
    const sdl = printSchema(schema);
    expect(sdl).toContain(
      [
        '  raw(',
        '    a: String',
        '    b: Float',
        '    c: Boolean',
        '    d: [Float]!',
        '    e: PointInput!',
        '',
        '    """Optional point"""',
        '    f: PointInput',
        '  ): String',
      ].join('\n')
    );
    expect(sdl).toContain('input PointInput {\n  x: Float!\n}');
  });

  // @behaviour GQL-SCHEMA-011
  test.each([
    [
      'a tuple',
      { input: z.object({ pair: z.tuple([z.string(), z.number()]) }) },
      'tuple schemas (z.tuple) cannot be represented in GraphQL input',
    ],
    [
      'a union of objects',
      { input: z.object({ pet: z.union([z.object({ a: z.string() }), z.object({ b: z.string() })]) }) },
      'union types are not supported in GraphQL input position',
    ],
    [
      'an unconstrained value without jsonScalar',
      { input: z.object({ anything: z.any() }) },
      'unconstrained schema (z.unknown()/z.any()) cannot be represented in GraphQL input',
    ],
    [
      'a primitive type union',
      { input: jsonSchema({ type: 'object', properties: { v: { type: ['string', 'number'] } } }) },
      'primitive type union (string | number) is not supported in GraphQL',
    ],
    [
      'a pure null type',
      { input: jsonSchema({ type: 'object', properties: { v: { type: ['null'] } } }) },
      'pure "null" type cannot be represented in GraphQL',
    ],
    [
      'an unresolved $ref',
      { input: jsonSchema({ type: 'object', properties: { v: { $ref: '#/$defs/Missing' } } }) },
      'unresolved JSON Schema $ref "#/$defs/Missing"',
    ],
  ])('rejects %s as an argument with a ConfigurationError', (_label, schemaParts, message) => {
    const text = configError(() =>
      createSchema({
        query: {
          field: query({ schema: { ...schemaParts, output: z.string() } as never, handler: () => 'x' }),
        },
      })
    );
    expect(text).toContain(message);
  });
});
