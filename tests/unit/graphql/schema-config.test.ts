// Unit tests for createSchema's configuration contract: every malformed option, definition or JSON
// Schema shape fails fast with a ConfigurationError naming what is wrong, and the less common valid
// forms (GraphQLDirective instances, allOf object schemas, enum unions, literal consts, converters
// that only speak draft-07, schemas tagged through the scalar symbol, nullable wrappers carrying
// metadata, the built-in JSON scalar given variables) build the schema they describe.
import { describe, expect, test } from 'bun:test';
import {
  DirectiveLocation,
  GraphQLDirective,
  GraphQLObjectType,
  GraphQLScalarType,
  GraphQLString,
  Kind,
  printSchema,
} from 'graphql';
import { z } from 'zod';
import { ConfigurationError } from '../../../src/errors';
import {
  createGraphQLHandler,
  createSchema,
  GRAPHQL_SCALAR_SYMBOL,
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

type RawSchema = StandardSchemaV1 & StandardJSONSchemaV1;

/** A Standard Schema whose JSON Schema (input and output) is exactly `json`. */
function jsonSchema(json: unknown): RawSchema {
  return {
    '~standard': {
      version: 1,
      vendor: 'raw-json-schema',
      validate: (value: unknown) => ({ value }),
      jsonSchema: { input: () => structuredClone(json), output: () => structuredClone(json) },
    },
  } as RawSchema;
}

const obj = (properties: Record<string, unknown>, $defs?: Record<string, unknown>) => ({
  type: 'object',
  properties,
  required: Object.keys(properties),
  ...($defs ? { $defs } : {}),
});
const text = () => 'x';

async function run(schema: ReturnType<typeof createSchema>, source: string, variables?: Record<string, unknown>) {
  const handler = createGraphQLHandler({ schema, maskErrors: false });
  const response = await handler({
    request: new Request('http://localhost/graphql', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ query: source, variables }),
    }),
  });
  return response.json();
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

/** createSchema with a single `field` query whose schema parts are given. */
function withField(parts: Record<string, unknown>, extra: Record<string, unknown> = {}) {
  return () =>
    createSchema({
      ...extra,
      query: { field: query({ handler: text, ...parts } as never) },
    } as never);
}

const Thing = z.object({ id: z.string() });

describe('createSchema rejects malformed configuration', () => {
  test.each<[string, () => unknown, string]>([
    ['options that are not an object', () => createSchema(null as never), 'options must be a plain object'],
    [
      'a scalars array entry that is not a scalar',
      withField({ output: z.string() }, { scalars: ['Email'] }),
      'scalars array must contain GraphQLScalarType instances',
    ],
    [
      'a scalars record value that is not a scalar',
      withField({ output: z.string() }, { scalars: { Email: 'Email' } }),
      'scalars.Email: expected a GraphQLScalarType instance',
    ],
    [
      'a scalars record key that differs from the scalar name',
      withField({ output: z.string() }, { scalars: { Instant: DateTime } }),
      'record key "Instant" must match GraphQLScalarType name "DateTime"',
    ],
    [
      'scalars that are neither an array nor a record',
      withField({ output: z.string() }, { scalars: 5 }),
      'scalars must be an array of GraphQLScalarType or a record',
    ],
    [
      'a scalar named like a built-in scalar',
      withField({ output: z.string() }, { scalars: [new GraphQLScalarType({ name: 'String' })] }),
      'scalar "String" conflicts with a built-in GraphQL scalar',
    ],
    [
      'the same GraphQLDirective twice',
      (() => {
        const audit = new GraphQLDirective({ name: 'audit', locations: [DirectiveLocation.FIELD_DEFINITION] });
        return withField({ output: z.string() }, { directives: [audit, audit] });
      })(),
      'duplicate directive name "@audit"',
    ],
    [
      'a GraphQLDirective named like a built-in directive',
      withField(
        { output: z.string() },
        { directives: [new GraphQLDirective({ name: 'deprecated', locations: [DirectiveLocation.ENUM_VALUE] })] }
      ),
      'directive "@deprecated" conflicts with a built-in or Federation directive',
    ],
    [
      'a directives entry that is neither a definition nor a GraphQLDirective',
      withField({ output: z.string() }, { directives: [5] }),
      'directives entries must be DirectiveDef or GraphQLDirective',
    ],
    [
      'a directive definition without locations',
      withField({ output: z.string() }, { directives: [{ name: 'audit', locations: [] }] }),
      'directive "@audit" must specify at least one DirectiveLocation',
    ],
    [
      'a directive argument whose type is an output type',
      withField(
        { output: z.string() },
        {
          directives: [
            new GraphQLDirective({
              name: 'audit',
              locations: [DirectiveLocation.FIELD_DEFINITION],
              args: {
                // An output type where an input type belongs, which only schema validation catches.
                by: {
                  type: new GraphQLObjectType({ name: 'Auditor', fields: { id: { type: GraphQLString } } }) as never,
                },
              },
            }),
          ],
        }
      ),
      'Invalid GraphQL schema:\n  - The type of @audit(by:) must be Input Type',
    ],
    [
      'an objects entry not made by object()',
      withField({ output: z.string() }, { objects: [{ name: 'Thing' }] }),
      'objects must contain definitions created via object()',
    ],
    [
      'an object named like a root operation type',
      withField({ output: z.string() }, { objects: [object({ name: 'Mutation', schema: Thing })] }),
      'object "Mutation": root operation type names cannot be registered in objects',
    ],
    [
      'an object named like a registered scalar',
      withField(
        { output: z.string() },
        { scalars: [DateTime], objects: [object({ name: 'DateTime', schema: Thing })] }
      ),
      'duplicate type name "DateTime"',
    ],
    [
      'two objects built from the same schema, when a field returns that schema',
      withField(
        { output: Thing },
        { objects: [object({ name: 'First', schema: Thing }), object({ name: 'Second', schema: Thing })] }
      ),
      'ambiguous schema reference matches multiple registered objects (First, Second)',
    ],
    [
      'a directive application without a name',
      withField({ output: z.string(), directives: [{}] }),
      'directive application must have a string "name"',
    ],
    [
      'directive application args that are not an object',
      withField(
        { output: z.string(), directives: [{ name: 'audit', args: 5 }] },
        { directives: [{ name: 'audit', locations: [DirectiveLocation.FIELD_DEFINITION] }] }
      ),
      'directive "@audit" args must be a plain object',
    ],
    [
      'a field without a handler',
      () => createSchema({ query: { field: query({ output: z.string() } as never) } }),
      'missing required "handler" function',
    ],
    ['a field without an output', withField({}), 'missing required output type'],
    ['an output that is not a type reference', withField({ output: 42 }), 'unsupported output type reference'],
    [
      'an argument whose property schema is not an object',
      withField({ schema: { input: jsonSchema({ type: 'object', properties: { a: 5 } }), output: z.string() } }),
      'invalid JSON Schema for argument',
    ],
    [
      'an object property schema that is not an object',
      withField({ output: jsonSchema({ type: 'object', title: 'Bad', properties: { a: 5 } }) }),
      'invalid property schema',
    ],
    [
      'an input property schema that is not an object',
      withField({
        schema: {
          input: jsonSchema(obj({ where: { type: 'object', title: 'Where', properties: { a: 5 } } })),
          output: z.string(),
        },
      }),
      'invalid input property schema',
    ],
    [
      'an object() schema that is an open record',
      withField(
        { output: z.string() },
        { objects: [object({ name: 'Bag', schema: z.record(z.string(), z.string()) })] }
      ),
      'object() requires a fixed-property object schema, not an open record',
    ],
    [
      'an object() schema that is not an object schema',
      withField({ output: z.string() }, { objects: [object({ name: 'Word', schema: z.string() })] }),
      'object() schema must be an object schema, received "string"',
    ],
    [
      'an object() schema whose root $ref is unresolved',
      withField(
        { output: z.string() },
        { objects: [object({ name: 'Ghost', schema: jsonSchema({ $ref: '#/$defs/Nope' }) })] }
      ),
      'unresolved root JSON Schema $ref "#/$defs/Nope"',
    ],
    [
      'an object() schema whose root $ref is cyclic',
      withField(
        { output: z.string() },
        {
          objects: [
            object({ name: 'Loop', schema: jsonSchema({ $ref: '#/$defs/A', $defs: { A: { $ref: '#/$defs/A' } } }) }),
          ],
        }
      ),
      'cyclic root JSON Schema $ref "#/$defs/A"',
    ],
    [
      'an allOf branch that is not a schema',
      withField({ output: z.string() }, { objects: [object({ name: 'Mixed', schema: jsonSchema({ allOf: [5] }) })] }),
      'allOf intersection branch must be a schema object',
    ],
    [
      'an allOf branch whose $ref is unresolved',
      withField(
        { output: z.string() },
        { objects: [object({ name: 'Mixed', schema: jsonSchema({ allOf: [{ $ref: '#/$defs/Nope' }] }) })] }
      ),
      'unresolved $ref "#/$defs/Nope"',
    ],
    [
      'an allOf branch that is not an object schema',
      withField(
        { output: z.string() },
        { objects: [object({ name: 'Mixed', schema: jsonSchema({ allOf: [{ type: 'string' }] }) })] }
      ),
      'allOf intersections are only supported for object schemas',
    ],
    [
      'an enum without values',
      withField({ output: jsonSchema({ title: 'Empty', anyOf: [{ enum: [] }] }) }),
      'GraphQL enum must define at least one value',
    ],
    [
      'two enums with the same name and different values',
      withField({
        output: jsonSchema(obj({ a: { title: 'Mood', enum: ['UP'] }, b: { title: 'Mood', enum: ['DOWN'] } })),
      }),
      'duplicate type name "Mood" with incompatible definition',
    ],
    [
      'a literal const that GraphQL cannot represent',
      withField({ output: jsonSchema({ const: { a: 1 } }) }),
      'literal const value ({"a":1}) cannot be represented in GraphQL',
    ],
    [
      'an output $ref that is unresolved',
      withField({ output: jsonSchema(obj({ a: { $ref: '#/$defs/Nope' } })) }),
      'unresolved JSON Schema $ref "#/$defs/Nope"',
    ],
    [
      'an output array without items',
      withField({ output: jsonSchema({ type: 'array' }) }),
      'array schema must define an object "items" schema',
    ],
    [
      'an input array without items',
      withField({ schema: { input: jsonSchema(obj({ ids: { type: 'array' } })), output: z.string() } }),
      'array input schema must define an object "items" schema',
    ],
    [
      'an output node of no known kind',
      withField({ output: jsonSchema({ type: 'file' }) }),
      'unsupported JSON Schema node in output position',
    ],
    [
      'an input node of no known kind',
      withField({
        schema: { input: jsonSchema(obj({ a: { type: 'file' } })), output: z.string() },
      }),
      'unsupported JSON Schema node in input position',
    ],
    [
      'an output union member that is not a schema',
      withField({ output: jsonSchema({ title: 'Either', anyOf: [obj({ a: { type: 'string' } }), 5] }) }),
      'union member at index 1 must be an object schema',
    ],
    [
      'two unions with the same name and different members',
      withField(
        {
          output: jsonSchema(
            obj({
              a: {
                title: 'Either',
                anyOf: [
                  { title: 'L', ...obj({ l: { type: 'string' } }) },
                  { title: 'R', ...obj({ r: { type: 'string' } }) },
                ],
              },
              b: {
                title: 'Either',
                anyOf: [
                  { title: 'L', ...obj({ l: { type: 'string' } }) },
                  { title: 'S', ...obj({ s: { type: 'string' } }) },
                ],
              },
            })
          ),
        },
        { resolveType: { Either: () => 'L' } }
      ),
      'duplicate type name "Either" with incompatible union definition',
    ],
    [
      'an open record argument without jsonScalar',
      withField({
        schema: { input: z.object({ tags: z.record(z.string(), z.string()) }), output: z.string() },
      }),
      'open record/map schema (e.g. z.record(...)) is not supported by default in GraphQL input',
    ],
    [
      'two different argument objects with the same name',
      withField({
        schema: {
          input: jsonSchema(
            obj({
              a: { title: 'Range', ...obj({ from: { type: 'string' } }) },
              b: { title: 'Range', ...obj({ to: { type: 'string' } }) },
            })
          ),
          output: z.string(),
        },
      }),
      'distinct input schemas collide on GraphQL input type name "Range"',
    ],
    [
      'a Query field named like a Federation field when federation is on',
      () => createSchema({ federation: true, query: { _service: query({ output: z.string(), handler: text }) } }),
      'Query._service is reserved when Apollo Federation is enabled',
    ],
    [
      'a federation option that is neither a boolean nor an object',
      withField({ output: z.string() }, { federation: 'yes' }),
      'federation option must be a boolean or FederationOptions object',
    ],
    [
      'a federation key object with blank fields',
      withField(
        { output: z.string() },
        {
          federation: true,
          objects: [object({ name: 'Item', keys: [{ fields: '  ' }], schema: Thing, external: true })],
        }
      ),
      'object "Item": Federation key fields must be non-empty',
    ],
    [
      'a federation key that is neither a string nor { fields }',
      withField(
        { output: z.string() },
        { federation: true, objects: [object({ name: 'Item', keys: [42 as never], schema: Thing, external: true })] }
      ),
      'object "Item": invalid Federation key definition',
    ],
    [
      'loaders not made by defineLoaders()',
      withField({ output: z.string() }, { loaders: {} }),
      'loaders must be a LoaderDefinitionSet created by defineLoaders()',
    ],
    [
      'a schema without the Standard Schema JSON converter output',
      withField({
        output: {
          '~standard': {
            version: 1,
            vendor: 'x',
            validate: (value: unknown) => ({ value }),
            jsonSchema: { output: () => true },
          },
        },
      }),
      '"~standard.jsonSchema.output()" must return a JSON Schema object',
    ],
    [
      'a schema whose converter fails for both draft-2020-12 and draft-07',
      withField({
        output: {
          '~standard': {
            version: 1,
            vendor: 'x',
            validate: (value: unknown) => ({ value }),
            jsonSchema: {
              output: ({ target }: { target: string }) => {
                throw new Error(`Unsupported target: ${target}`);
              },
            },
          },
        },
      }),
      'failed to convert output schema to JSON Schema: Unsupported target: draft-07',
    ],
  ])('%s', (_label, build, message) => {
    expect(configError(build)).toContain(message);
  });
});

describe('createSchema builds the less common valid forms', () => {
  test('a GraphQLDirective instance is registered as given and can be applied to fields', () => {
    const audit = new GraphQLDirective({
      name: 'audit',
      description: 'Audited field',
      locations: [DirectiveLocation.FIELD_DEFINITION],
      args: { level: { type: GraphQLString } },
    });
    const schema = createSchema({
      directives: [audit],
      query: {
        field: query({ output: z.string(), handler: text, directives: [{ name: 'audit', args: { level: 'high' } }] }),
      },
    });
    expect(schema.getDirective('audit')).toBe(audit);
    const sdl = printSchemaWithDirectives(schema);
    expect(sdl).toContain('"""Audited field"""\ndirective @audit(level: String) on FIELD_DEFINITION');
    expect(sdl).toContain('field: String! @audit(level: "high")');
  });

  test('an object() schema written as allOf, with $ref and nested allOf branches, merges into one object type', async () => {
    const Profile = object({
      name: 'Profile',
      schema: jsonSchema({
        allOf: [
          obj({ id: { type: 'string' } }),
          { $ref: '#/$defs/Named' },
          { allOf: [{ type: 'object', properties: { age: { type: 'integer', minimum: 0, maximum: 200 } } }] },
        ],
        $defs: { Named: obj({ name: { type: 'string' } }) },
      }),
    });
    const schema = createSchema({
      objects: [Profile],
      query: { me: query({ output: Profile, handler: () => ({ id: '1', name: 'Ada', age: 36 }) }) },
    });
    expect(printSchema(schema)).toContain('type Profile {\n  id: String!\n  name: String!\n  age: Int\n}');
    expect(await run(schema, '{ me { id name age } }')).toEqual({ data: { me: { id: '1', name: 'Ada', age: 36 } } });
  });

  test('a union of string enums becomes one enum, and repeating an enum reuses its type', async () => {
    const Level = { title: 'Level', anyOf: [{ enum: ['LOW', 'MID'] }, { const: 'HIGH' }] };
    const schema = createSchema({
      query: {
        levels: query({
          output: jsonSchema(obj({ now: Level, next: { ...Level, description: 'Next level' } })),
          handler: () => ({ now: 'LOW', next: 'HIGH' }),
        }),
      },
    });
    const sdl = printSchema(schema);
    expect(sdl).toContain('enum Level {\n  LOW\n  MID\n  HIGH\n}');
    expect(sdl.match(/enum Level/g)).toHaveLength(1);
    expect(await run(schema, '{ levels { now next } }')).toEqual({ data: { levels: { now: 'LOW', next: 'HIGH' } } });
  });

  test('a repeated union reuses its type, and literal consts map to their scalar types', () => {
    const Either = {
      title: 'Either',
      anyOf: [
        { title: 'L', ...obj({ l: { type: 'string' } }) },
        { title: 'R', ...obj({ r: { type: 'string' } }) },
      ],
    };
    const schema = createSchema({
      resolveType: { Either: () => 'L' },
      query: {
        field: query({
          output: jsonSchema(
            obj({ a: Either, b: Either, yes: { const: true }, word: { const: 'w' }, half: { const: 0.5 } })
          ),
          handler: text,
        }),
      },
    });
    const sdl = printSchema(schema);
    expect(sdl.match(/union Either = L \| R/g)).toHaveLength(1);
    expect(sdl).toMatch(/a: Either!\n {2}b: Either!\n {2}yes: Boolean!\n {2}word: String!\n {2}half: Float!/);
  });

  test('a nullable wrapper keeps the description and default of its inner branch', () => {
    const schema = createSchema({
      query: {
        field: query({
          schema: {
            input: jsonSchema(
              obj(
                {
                  size: {
                    anyOf: [
                      { type: 'integer', minimum: 1, maximum: 9, description: 'Shirt size', default: 3 },
                      { type: 'null' },
                    ],
                  },
                  where: { oneOf: [{ $ref: '#/$defs/Place' }, { type: 'null' }] },
                },
                { Place: obj({ city: { type: 'string' } }) }
              )
            ),
            output: jsonSchema({ anyOf: [{ type: 'string', description: 'Greeting' }, { type: 'null' }] }),
          },
          handler: text,
        }),
      },
    });
    const sdl = printSchema(schema);
    expect(sdl).toContain(
      [
        'type Query {',
        '  field(',
        '    """Shirt size"""',
        '    size: Int = 3',
        '    where: PlaceInput',
        '  ): String',
        '}',
      ].join('\n')
    );
  });

  test('a converter that only supports draft-07 is asked for draft-07', () => {
    const targets: string[] = [];
    const legacy = {
      '~standard': {
        version: 1,
        vendor: 'legacy',
        validate: (value: unknown) => ({ value }),
        jsonSchema: {
          output: ({ target }: { target: string }) => {
            targets.push(target);
            if (target !== 'draft-07') throw new Error(`Unsupported target: ${target}`);
            return { type: 'object', properties: { ok: { type: 'boolean' } }, required: ['ok'] };
          },
        },
      },
    };
    const schema = createSchema({
      query: { status: query({ output: legacy as never, handler: () => ({ ok: true }) as never }) },
    });
    expect(targets).toEqual(['draft-2020-12', 'draft-07']);
    expect(printSchema(schema)).toContain('ok: Boolean!');
  });

  test('a schema tagged through the scalar symbol maps to that scalar', () => {
    const tagged = Object.assign(jsonSchema({ type: 'string' }), { [GRAPHQL_SCALAR_SYMBOL]: 'DateTime' });
    const schema = createSchema({ scalars: [DateTime], query: { when: query({ output: tagged, handler: text }) } });
    expect(printSchema(schema)).toContain('when: DateTime!');
  });

  // @behaviour GQL-SCHEMA-011
  test('the built-in JSON scalar takes any JSON value as a variable or as a literal with variables inside', async () => {
    const schema = createSchema({
      jsonScalar: true,
      query: {
        echo: query({
          schema: { input: z.object({ value: z.unknown() }), output: z.unknown() },
          handler: ({ args }) => args.value,
        }),
      },
    });
    const value = { list: [1, 'two', null, { deep: true }], n: 1.5 };
    expect(await run(schema, 'query ($v: JSON!) { echo(value: $v) }', { v: value })).toEqual({ data: { echo: value } });
    expect(
      await run(schema, 'query ($n: JSON) { echo(value: { list: [1, "two", null, { deep: true }], n: $n }) }', { n: 7 })
    ).toEqual({ data: { echo: { list: [1, 'two', null, { deep: true }], n: 7 } } });
  });
});
