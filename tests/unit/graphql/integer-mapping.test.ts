// VEC-97 (audit GQLS-2): which GraphQL scalar `createSchema()` gives a JSON Schema `integer`, and the
// build warning it logs when an integer has to become `Float`.
//
// Documented contract (docs/graphql.md, "Custom Scalars ..."): an integer maps to `Int` only when its
// declared bounds or `const` lie within -2^31..2^31-1 (GraphQL `Int` is 32-bit); any other integer maps to
// `Float`, and in development `createSchema()` logs a warning naming the field. `gqlScalar()`, `fieldTypes` and `argTypes`
// still choose the type explicitly. The HTTP round trip is covered by
// tests/integration/graphql/integer-mapping.test.ts.
import { afterEach, beforeEach, describe, expect, type Mock, spyOn, test } from 'bun:test';
import * as fc from 'fast-check';
import {
  type GraphQLField,
  type GraphQLInputType,
  GraphQLInt,
  type GraphQLNamedType,
  type GraphQLOutputType,
  type GraphQLSchema,
  getNamedType,
} from 'graphql';
import { z } from 'zod';
import { createSchema, gqlScalar, listOf, object, query } from '../../../src/graphql';
import type { StandardJSONSchemaV1, StandardSchemaV1 } from '../../../src/types';

type Json = Record<string, unknown>;

const INT_MIN = -(2 ** 31);
const INT_MAX = 2 ** 31 - 1;

// Default ~100 runs in PR CI; nightly sets FC_NUM_RUNS (e.g. 2000).
const numRuns = Number(process.env.FC_NUM_RUNS ?? 100);

/** A schema that accepts any value and whose JSON Schema (input and output) is `json`. */
function rawJsonSchema(json: Json): StandardSchemaV1 & StandardJSONSchemaV1 {
  const convert = () => structuredClone(json);
  return {
    '~standard': {
      version: 1,
      vendor: 'raw-json-schema',
      validate: (value: unknown) => ({ value }),
      jsonSchema: { input: convert, output: convert },
    },
  };
}

/** `value: <integer>` as an output and `echo(n: <integer>)` as an argument, both from the JSON Schema `json`. */
function rawIntegerSchema(json: Json): GraphQLSchema {
  return createSchema({
    query: {
      value: query({ schema: { output: rawJsonSchema(json) }, handler: () => 0 }),
      echo: query({
        schema: {
          input: rawJsonSchema({ type: 'object', properties: { n: json }, required: ['n'] }),
          output: rawJsonSchema({ type: 'boolean' }),
        },
        handler: () => true,
      }),
    },
  });
}

function queryField(schema: GraphQLSchema, name: string): GraphQLField<unknown, unknown> {
  const field = schema.getQueryType()?.getFields()[name];
  if (!field) {
    throw new Error(`Query.${name} is missing`);
  }
  return field;
}

function argType(schema: GraphQLSchema, fieldName: string, argName: string): GraphQLInputType {
  const arg = queryField(schema, fieldName).args.find((entry) => entry.name === argName);
  if (!arg) {
    throw new Error(`Query.${fieldName}(${argName}) is missing`);
  }
  return arg.type;
}

/** The scalar each position of `rawIntegerSchema(json)` got: `'Int'` or `'Float'`. */
function mappedScalars(json: Json): { output: string; argument: string } {
  const schema = rawIntegerSchema(json);
  return {
    output: getNamedType(queryField(schema, 'value').type).name,
    argument: getNamedType(argType(schema, 'echo', 'n')).name,
  };
}

/** Field types of a named object or input type as SDL strings, e.g. `{ at: 'Float!' }`. */
function fieldTypes(
  type: GraphQLNamedType | GraphQLOutputType | GraphQLInputType | undefined | null
): Record<string, string> {
  const named = type ? getNamedType(type) : undefined;
  if (!named || !('getFields' in named)) {
    throw new Error(`expected an object or input type, got ${String(type)}`);
  }
  return Object.fromEntries(Object.values(named.getFields()).map((field) => [field.name, String(field.type)]));
}

/**
 * Each test runs in development (`NODE_ENV=development`) with Vector's logger printing warnings (the
 * `bun test` preload sets `VECTOR_LOG_LEVEL=silent`); `warnings()` returns what reached `console.warn`.
 */
const ENV_KEYS = ['NODE_ENV', 'VECTOR_LOG_LEVEL'] as const;
let envBefore: Record<string, string | undefined>;
let warn: Mock<typeof console.warn>;
const warnings = () => warn.mock.calls.map((args) => args.map(String).join(' '));

function setEnv(name: (typeof ENV_KEYS)[number], value: string | undefined): void {
  if (value === undefined) {
    delete process.env[name];
  } else {
    process.env[name] = value;
  }
}

beforeEach(() => {
  envBefore = Object.fromEntries(ENV_KEYS.map((name) => [name, process.env[name]]));
  setEnv('NODE_ENV', 'development');
  setEnv('VECTOR_LOG_LEVEL', 'warn');
  warn = spyOn(console, 'warn').mockImplementation(() => {});
});

afterEach(() => {
  warn.mockRestore();
  for (const name of ENV_KEYS) {
    setEnv(name, envBefore[name]);
  }
});

describe('VEC-97: integer -> Int only within the 32-bit range', () => {
  // @behaviour GQL-SCALAR-006
  test.each([
    { label: 'no bounds', json: { type: 'integer' }, expected: 'Float' },
    { label: 'minimum only', json: { type: 'integer', minimum: 0 }, expected: 'Float' },
    { label: 'maximum only', json: { type: 'integer', maximum: 0 }, expected: 'Float' },
    {
      label: 'minimum/maximum on both bounds',
      json: { type: 'integer', minimum: INT_MIN, maximum: INT_MAX },
      expected: 'Int',
    },
    {
      label: 'minimum one below',
      json: { type: 'integer', minimum: INT_MIN - 1, maximum: INT_MAX },
      expected: 'Float',
    },
    {
      label: 'maximum one above',
      json: { type: 'integer', minimum: INT_MIN, maximum: INT_MAX + 1 },
      expected: 'Float',
    },
    {
      label: 'exclusive bounds just outside both bounds',
      json: { type: 'integer', exclusiveMinimum: INT_MIN - 1, exclusiveMaximum: INT_MAX + 1 },
      expected: 'Int',
    },
    {
      label: 'exclusiveMinimum one further out',
      json: { type: 'integer', exclusiveMinimum: INT_MIN - 2, exclusiveMaximum: INT_MAX + 1 },
      expected: 'Float',
    },
    {
      label: 'exclusiveMaximum one further out',
      json: { type: 'integer', exclusiveMinimum: INT_MIN - 1, exclusiveMaximum: INT_MAX + 2 },
      expected: 'Float',
    },
    {
      label: 'the stricter of minimum and exclusiveMinimum wins',
      json: { type: 'integer', minimum: -(2 ** 53), exclusiveMinimum: -1, maximum: 10 },
      expected: 'Int',
    },
    {
      label: 'draft-04 boolean exclusiveMaximum next to an in-range maximum',
      json: { type: 'integer', minimum: 0, maximum: 10, exclusiveMaximum: true },
      expected: 'Int',
    },
    {
      label: 'draft-04 boolean exclusive flags alone',
      json: { type: 'integer', exclusiveMinimum: true },
      expected: 'Float',
    },
    { label: 'const on the upper bound', json: { const: INT_MAX }, expected: 'Int' },
    { label: 'const on the lower bound', json: { type: 'integer', const: INT_MIN }, expected: 'Int' },
    { label: 'const one above', json: { const: INT_MAX + 1 }, expected: 'Float' },
    { label: 'const one below', json: { type: 'number', const: INT_MIN - 1 }, expected: 'Float' },
    { label: 'const 3000000000', json: { type: 'number', const: 3_000_000_000 }, expected: 'Float' },
    { label: 'non-integer const', json: { const: 1.5 }, expected: 'Float' },
  ])('$label -> $expected', ({ json, expected }) => {
    expect(mappedScalars(json)).toEqual({ output: expected, argument: expected });
  });

  // @behaviour GQL-SCALAR-006
  test('property: Int exactly when graphql-js Int can serialize both extreme integers the schema allows', () => {
    // The schema is generated from its extreme allowed integers (`lowest` <= `highest`). Each side is absent
    // (unbounded) or spelled with the inclusive keyword (`minimum`/`maximum`), the exclusive one, or both
    // with one of them looser. The expected type comes from graphql-js's own `Int`, not from Vector's
    // bound arithmetic.
    const intCanSerialize = (value: number) => {
      try {
        GraphQLInt.serialize(value);
        return true;
      } catch {
        return false;
      }
    };
    const edges = [INT_MIN - 2, INT_MIN - 1, INT_MIN, INT_MIN + 1, INT_MAX - 1, INT_MAX, INT_MAX + 1, INT_MAX + 2];
    // Mostly the integers next to the 32-bit bounds, where an off-by-one would show.
    const extreme = fc.oneof(
      { arbitrary: fc.constantFrom(...edges), weight: 3 },
      { arbitrary: fc.integer(), weight: 1 },
      { arbitrary: fc.integer({ min: -(2 ** 50), max: 2 ** 50 }), weight: 1 }
    );
    // How a side is declared, and by how much the looser of two keywords overshoots the extreme.
    const spelling = fc.record({
      kind: fc.constantFrom(
        'absent',
        'inclusive',
        'exclusive',
        'inclusive+looser-exclusive',
        'exclusive+looser-inclusive'
      ),
      slack: fc.integer({ min: 0, max: 2 ** 33 }),
    });
    type Spelling = { kind: string; slack: number };
    /** Keywords whose tightest bound allows exactly `n` as the extreme; `toward` is -1 below, +1 above. */
    const side = (n: number, toward: -1 | 1, { kind, slack }: Spelling, [inclusive, exclusive]: [string, string]) => {
      const inc = { [inclusive]: n };
      const exc = { [exclusive]: n + toward };
      switch (kind) {
        case 'inclusive':
          return inc;
        case 'exclusive':
          return exc;
        case 'inclusive+looser-exclusive':
          return { ...inc, [exclusive]: n + toward * (1 + slack) };
        case 'exclusive+looser-inclusive':
          return { ...exc, [inclusive]: n + toward * slack };
        default:
          return {};
      }
    };

    fc.assert(
      fc.property(fc.tuple(extreme, extreme), spelling, spelling, ([a, b], lower, upper) => {
        const [lowest, highest] = a <= b ? [a, b] : [b, a];
        const json = {
          type: 'integer',
          ...side(lowest, -1, lower, ['minimum', 'exclusiveMinimum']),
          ...side(highest, 1, upper, ['maximum', 'exclusiveMaximum']),
        };
        const bounded = lower.kind !== 'absent' && upper.kind !== 'absent';
        const expected = bounded && intCanSerialize(lowest) && intCanSerialize(highest) ? 'Int' : 'Float';
        expect({ json, mapped: mappedScalars(json) }).toEqual({
          json,
          mapped: { output: expected, argument: expected },
        });
      }),
      { numRuns }
    );
  });

  // @behaviour GQL-SCALAR-006 GQL-SCALAR-007
  test('applies to object fields, nested objects, list items, nullable fields, arguments and input fields', () => {
    const Event = object({
      name: 'Event',
      schema: z.object({
        id: z.string(),
        at: z.number().int(),
        count: z.int32(),
        tags: z.array(z.number().int()),
        maybe: z.number().int().nullable(),
        meta: z.object({ size: z.number().int(), small: z.number().int().min(0).max(10) }).meta({ title: 'EventMeta' }),
      }),
    });
    const schema = createSchema({
      objects: [Event],
      query: {
        events: query({
          schema: {
            input: z.object({
              since: z.number().int().optional(),
              limit: z.number().int().default(25),
              page: z.int32().default(1),
              filter: z.object({ after: z.number().int(), first: z.number().int().min(1).max(100) }),
            }),
            output: listOf(Event),
          },
          handler: () => [],
        }),
      },
    });

    expect(fieldTypes(schema.getType('Event'))).toEqual({
      id: 'String!',
      at: 'Float!',
      count: 'Int!',
      tags: '[Float!]!',
      maybe: 'Float',
      meta: 'EventMeta!',
    });
    expect(fieldTypes(schema.getType('EventMeta'))).toEqual({ size: 'Float!', small: 'Int!' });
    const events = queryField(schema, 'events');
    expect(Object.fromEntries(events.args.map((arg) => [arg.name, String(arg.type)]))).toEqual({
      since: 'Float',
      limit: 'Float',
      page: 'Int',
      filter: expect.stringMatching(/!$/),
    });
    expect(events.args.find((arg) => arg.name === 'limit')?.defaultValue).toBe(25);
    const filterType = argType(schema, 'events', 'filter');
    expect(fieldTypes(filterType)).toEqual({ after: 'Float!', first: 'Int!' });

    // GQL-SCALAR-007: one warning per field mapped to Float, naming it; none for the Int fields.
    const filterName = getNamedType(filterType).name;
    const floatFields = [
      'Event.at',
      'Event.tags[]',
      'Event.maybe',
      'EventMeta.size',
      'Query.events(since)',
      'Query.events(limit)',
      `${filterName}.after`,
    ];
    const logged = warnings();
    expect(logged).toHaveLength(floatFields.length);
    for (const field of floatFields) {
      expect({ field, matches: logged.filter((line) => line.includes(`${field}:`)).length }).toEqual({
        field,
        matches: 1,
      });
    }
    for (const field of ['Event.count', 'EventMeta.small', 'Query.events(page)', `${filterName}.first`]) {
      expect(logged.some((line) => line.includes(field))).toBe(false);
    }
  });

  // @behaviour GQL-SCALAR-006 GQL-SCALAR-007
  test('gqlScalar(), fieldTypes and argTypes still choose the type, without a warning', () => {
    const Stats = object({
      name: 'Stats',
      schema: z.object({
        forcedInt: gqlScalar(z.number().int(), 'Int'),
        forcedFloat: gqlScalar(z.number().int(), 'Float'),
        viaFieldTypes: z.number().int(),
      }),
      fieldTypes: { viaFieldTypes: 'Int' },
    });
    const schema = createSchema({
      objects: [Stats],
      query: {
        stats: query({
          schema: {
            input: z.object({ viaArgTypes: z.number().int(), forced: gqlScalar(z.number().int(), 'Int') }),
            output: Stats,
          },
          argTypes: { viaArgTypes: 'Int' },
          handler: () => ({ forcedInt: 1, forcedFloat: 2, viaFieldTypes: 3 }),
        }),
      },
    });

    expect(fieldTypes(schema.getType('Stats'))).toEqual({
      forcedInt: 'Int!',
      forcedFloat: 'Float!',
      viaFieldTypes: 'Int!',
    });
    expect(String(argType(schema, 'stats', 'viaArgTypes'))).toBe('Int!');
    expect(String(argType(schema, 'stats', 'forced'))).toBe('Int!');
    expect(warnings()).toEqual([]);
  });
});

describe('VEC-97: build warning for integers mapped to Float', () => {
  // @behaviour GQL-SCALAR-007
  test('names the field and suggests bounds or gqlScalar()', () => {
    createSchema({
      query: {
        now: query({ schema: { output: z.number().int() }, handler: () => Date.now() }),
        big: query({ schema: { output: z.literal(3_000_000_000) }, handler: () => 3_000_000_000 as const }),
        small: query({ schema: { output: z.literal(7) }, handler: () => 7 as const }),
      },
    });

    const logged = warnings();
    expect(logged).toHaveLength(2);
    const [now, big] = ['Query.now:', 'Query.big:'].map((field) => logged.find((line) => line.includes(field)));
    for (const line of [now, big]) {
      expect(line).toContain('Float');
      expect(line).toContain('-2147483648..2147483647');
      expect(line).toContain('gqlScalar(');
    }
  });

  // @behaviour GQL-SCALAR-007
  test.each([
    { label: 'NODE_ENV unset', nodeEnv: undefined },
    { label: 'NODE_ENV=production', nodeEnv: 'production' },
    { label: 'NODE_ENV=test', nodeEnv: 'test' },
  ])('logs nothing outside development ($label)', ({ nodeEnv }) => {
    setEnv('NODE_ENV', nodeEnv);

    const schema = createSchema({
      query: { now: query({ schema: { output: z.number().int() }, handler: () => Date.now() }) },
    });

    expect(getNamedType(queryField(schema, 'now').type).name).toBe('Float');
    expect(warnings()).toEqual([]);
  });

  // @behaviour GQL-SCALAR-007
  test('goes through Vector logger: VECTOR_LOG_LEVEL=error hides it', () => {
    process.env.VECTOR_LOG_LEVEL = 'error';

    const schema = createSchema({
      query: { now: query({ schema: { output: z.number().int() }, handler: () => Date.now() }) },
    });

    expect(getNamedType(queryField(schema, 'now').type).name).toBe('Float');
    expect(warnings()).toEqual([]);
  });
});
