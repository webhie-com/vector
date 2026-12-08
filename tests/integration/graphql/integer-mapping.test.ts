// Regression tests for VEC-97 (audit GQLS-2), driven through a real server started by Vector.
//
// Before the fix `createSchema()` compiled every JSON Schema `integer` (and every integer `const`) to
// GraphQL `Int`, which is 32-bit. Zod's `z.number().int()` allows +-2^53, so a resolver returning
// `Date.now()` failed serialization, an argument above 2^31-1 was rejected before validation ran, and
// `z.literal(3000000000)` failed on every request.
//
// Documented contract (docs/graphql.md, "Custom Scalars ..."): an integer maps to `Int` only when its
// declared bounds or `const` lie within -2^31..2^31-1; any other integer maps to `Float`.
import { describe, expect, test } from 'bun:test';
import { type } from 'arktype';
import * as v from 'valibot';
import { z } from 'zod';
import { createSchema, graphql, query } from '../../../src/graphql/index';
import type { StandardJSONSchemaV1, StandardSchemaV1 } from '../../../src/index';
import { startApp, type TestApp } from '../../harness';

type Json = Record<string, unknown>;
type Schema = StandardSchemaV1 & StandardJSONSchemaV1;

const INT_MIN = -(2 ** 31);
const INT_MAX = 2 ** 31 - 1;

/** Integers inside, on and just past both 32-bit bounds, up to the +-2^53 that `z.number().int()` allows. */
const WIDE_INTEGERS = [
  0,
  1,
  -1,
  INT_MAX,
  INT_MAX + 1,
  INT_MIN,
  INT_MIN - 1,
  3_000_000_000,
  1_733_650_000_000, // a `Date.now()` value
  Number.MAX_SAFE_INTEGER,
  Number.MIN_SAFE_INTEGER,
];

function withJsonSchema(props: StandardSchemaV1.Props, json: Json): Schema {
  const convert = () => structuredClone(json);
  return { '~standard': { ...props, jsonSchema: { input: convert, output: convert } } } as Schema;
}

/** A hand-written schema: JSON Schema `json`, validated by the `accepts` predicate. */
function rawJsonSchema(json: Json, accepts: (value: unknown) => boolean): Schema {
  return withJsonSchema(
    {
      version: 1,
      vendor: 'raw-json-schema',
      validate: (value) => (accepts(value) ? { value } : { issues: [{ message: 'rejected' }] }),
    },
    json
  );
}

/**
 * A Valibot schema paired with the JSON Schema `toStandardJsonSchema()` from `@valibot/to-json-schema`
 * emits for it (`v.integer()` -> `type: 'integer'`, `v.minValue`/`v.maxValue` -> `minimum`/`maximum`).
 * That converter is not a dependency of this repo, so the pairing is spelled out here; validation is
 * Valibot's own.
 */
function valibotSchema(schema: v.GenericSchema, json: Json): Schema {
  return withJsonSchema(schema['~standard'] as StandardSchemaV1.Props, json);
}

interface Source {
  readonly label: string;
  /** The integer schema itself, used as the output of both fields. */
  readonly scalar: StandardSchemaV1;
  /** `{ n: <scalar> }` built with the same library, used as the input of `echo`. */
  readonly args: StandardSchemaV1;
}

function valibotSource(label: string, schema: v.GenericSchema, json: Json): Source {
  return {
    label,
    scalar: valibotSchema(schema, json),
    args: valibotSchema(v.object({ n: schema }), { type: 'object', properties: { n: json }, required: ['n'] }),
  };
}

function rawSource(label: string, json: Json, accepts: (value: number) => boolean): Source {
  const acceptsNumber = (value: unknown) => typeof value === 'number' && accepts(value);
  return {
    label,
    scalar: rawJsonSchema(json, acceptsNumber),
    args: rawJsonSchema({ type: 'object', properties: { n: json }, required: ['n'] }, (value) =>
      acceptsNumber((value as { n?: unknown } | null)?.n)
    ),
  };
}

/** Integer schemas with no bound or a bound on one side only: they allow values outside 32 bits. */
const UNBOUNDED: readonly Source[] = [
  { label: 'zod z.number().int()', scalar: z.number().int(), args: z.object({ n: z.number().int() }) },
  { label: 'zod z.int()', scalar: z.int(), args: z.object({ n: z.int() }) },
  { label: 'zod z.int().min(0)', scalar: z.int().min(0), args: z.object({ n: z.int().min(0) }) },
  { label: 'zod z.uint32()', scalar: z.uint32(), args: z.object({ n: z.uint32() }) },
  { label: 'arktype number.integer', scalar: type('number.integer'), args: type({ n: 'number.integer' }) },
  { label: 'arktype number.integer < 5', scalar: type('number.integer < 5'), args: type({ n: 'number.integer < 5' }) },
  valibotSource('valibot integer()', v.pipe(v.number(), v.integer()), { type: 'integer' }),
  rawSource('JSON Schema { type: integer }', { type: 'integer' }, Number.isInteger),
  rawSource(
    'JSON Schema { type: integer, maximum: 10 }',
    { type: 'integer', maximum: 10 },
    (n) => Number.isInteger(n) && n <= 10
  ),
];

/** Integer schemas whose declared bounds lie within the 32-bit range. */
const BOUNDED: readonly Source[] = [
  { label: 'zod z.int32()', scalar: z.int32(), args: z.object({ n: z.int32() }) },
  {
    label: 'zod z.number().int().min(0).max(1000)',
    scalar: z.number().int().min(0).max(1000),
    args: z.object({ n: z.number().int().min(0).max(1000) }),
  },
  { label: 'zod z.int().gt(-5).lt(5)', scalar: z.int().gt(-5).lt(5), args: z.object({ n: z.int().gt(-5).lt(5) }) },
  {
    label: 'arktype 0 <= number.integer <= 1000',
    scalar: type('0 <= number.integer <= 1000'),
    args: type({ n: '0 <= number.integer <= 1000' }),
  },
  valibotSource(
    'valibot integer() minValue(0) maxValue(1000)',
    v.pipe(v.number(), v.integer(), v.minValue(0), v.maxValue(1000)),
    { type: 'integer', minimum: 0, maximum: 1000 }
  ),
  rawSource(
    'JSON Schema minimum/maximum on the 32-bit bounds',
    { type: 'integer', minimum: INT_MIN, maximum: INT_MAX },
    (n) => Number.isInteger(n) && n >= INT_MIN && n <= INT_MAX
  ),
];

/** The values from `WIDE_INTEGERS` (plus `extra`) that the schema itself accepts. */
function acceptedBy(schema: StandardSchemaV1, extra: readonly number[] = []): number[] {
  return [...WIDE_INTEGERS, ...extra].filter((value) => {
    const result = schema['~standard'].validate(value);
    if (result instanceof Promise) {
      throw new Error('expected a synchronous validator');
    }
    return result.issues === undefined;
  });
}

/** Both executors: Vector's compiled plan (the default) and graphql-js `execute()`. */
const ENGINES = [
  { engine: 'compiled', compiledExecution: true },
  { engine: 'graphql-js execute()', compiledExecution: false },
] as const;
type Engine = (typeof ENGINES)[number];

/** Every case once per executor. */
const withEngines = <T extends object>(cases: readonly T[]) =>
  cases.flatMap((c) => ENGINES.map((engine) => ({ ...c, ...engine })));

/** Serve `schema` at `/graphql` with introspection on, using the given executor. */
function serve(schema: ReturnType<typeof createSchema>, { compiledExecution }: Engine): Promise<TestApp> {
  return startApp({ routes: [graphql({ schema, compiledExecution, explorer: false, introspection: true })] });
}

/** A GraphQL app with `value: <scalar>` (returns `app.state.next`) and `echo(n: <scalar>): <scalar>`. */
async function integerApp(source: Source & Engine): Promise<TestApp & { state: { next: number } }> {
  const state = { next: 0 };
  const schema = createSchema({
    query: {
      value: query({ schema: { output: source.scalar }, handler: () => state.next }),
      echo: query({
        schema: { input: source.args, output: source.scalar },
        handler: ({ args }) => (args as { n: number }).n,
      }),
    },
  });
  return Object.assign(await serve(schema, source), { state });
}

interface GraphQLResult {
  data?: Record<string, unknown> | null;
  errors?: { message: string; extensions?: Record<string, unknown> }[];
}

async function post(app: TestApp, document: string, variables?: Record<string, unknown>): Promise<GraphQLResult> {
  const res = await app.fetch('/graphql', {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'application/json' },
    body: JSON.stringify({ query: document, variables }),
  });
  return (await res.json()) as GraphQLResult;
}

interface IntrospectedType {
  kind: string;
  name: string | null;
  ofType: IntrospectedType | null;
}

interface IntrospectedField {
  name: string;
  type: IntrospectedType;
  args: { name: string; type: IntrospectedType }[];
}

function printType(t: IntrospectedType): string {
  if (t.kind === 'NON_NULL' && t.ofType) {
    return `${printType(t.ofType)}!`;
  }
  if (t.kind === 'LIST' && t.ofType) {
    return `[${printType(t.ofType)}]`;
  }
  return t.name ?? '?';
}

const TYPE_REF = 'kind name ofType { kind name ofType { kind name ofType { kind name } } }';

/** The `Query` fields and arguments as `{ value: 'Float!', 'echo(n)': 'Float!', ... }`, read through introspection. */
async function queryFieldTypes(app: TestApp): Promise<Record<string, string>> {
  const result = await post(
    app,
    `{ __type(name: "Query") { fields { name type { ${TYPE_REF} } args { name type { ${TYPE_REF} } } } } }`
  );
  expect(result.errors).toBeUndefined();
  const { fields } = (result.data ?? {}).__type as { fields: IntrospectedField[] };
  const types: Record<string, string> = {};
  for (const field of fields) {
    types[field.name] = printType(field.type);
    for (const arg of field.args) {
      types[`${field.name}(${arg.name})`] = printType(arg.type);
    }
  }
  return types;
}

describe('VEC-97: GraphQL integer mapping over HTTP', () => {
  // @behaviour GQL-SCALAR-006 GQL-ROUTE-016
  test.each(
    withEngines(UNBOUNDED)
  )('$label, $engine: maps to Float and round-trips integers beyond 32 bits', async (source) => {
    await using app = await integerApp(source);

    expect(await queryFieldTypes(app)).toEqual({ value: 'Float!', echo: 'Float!', 'echo(n)': 'Float!' });

    const values = acceptedBy(source.scalar);
    // Every source accepts at least one integer outside the 32-bit range, which `Int` would reject.
    expect(values.some((value) => value > INT_MAX || value < INT_MIN)).toBe(true);
    for (const value of values) {
      app.state.next = value;
      // Output: the resolver's value is serialized unchanged.
      expect({ value, result: await post(app, '{ value }') }).toEqual({ value, result: { data: { value } } });
      // Input: as a variable and as an inline literal, then validated by the source's own schema.
      expect({ value, result: await post(app, 'query ($n: Float!) { echo(n: $n) }', { n: value }) }).toEqual({
        value,
        result: { data: { echo: value } },
      });
      expect({ value, result: await post(app, `{ echo(n: ${value}) }`) }).toEqual({
        value,
        result: { data: { echo: value } },
      });
    }
  });

  // @behaviour GQL-SCALAR-006 GQL-ROUTE-016
  test.each(
    withEngines(UNBOUNDED)
  )('$label, $engine: a non-integer argument still fails validation with BAD_USER_INPUT', async (source) => {
    await using app = await integerApp(source);
    // `Float` coercion accepts 1.5, so the source's own validation is what rejects it.
    const rejected = { data: null, errors: [{ extensions: { code: 'BAD_USER_INPUT' } }] };

    expect(await post(app, '{ echo(n: 1.5) }')).toMatchObject(rejected);
    expect(await post(app, 'query ($n: Float!) { echo(n: $n) }', { n: 1.5 })).toMatchObject(rejected);
  });

  // @behaviour GQL-SCALAR-006 GQL-ROUTE-016
  test.each(withEngines(BOUNDED))('$label, $engine: still maps to Int and accepts its bounds', async (source) => {
    await using app = await integerApp(source);

    expect(await queryFieldTypes(app)).toEqual({ value: 'Int!', echo: 'Int!', 'echo(n)': 'Int!' });

    const values = acceptedBy(source.scalar, [-4, 4, 1000]);
    expect(values.length).toBeGreaterThan(2);
    for (const value of values) {
      app.state.next = value;
      expect({ value, result: await post(app, '{ value }') }).toEqual({ value, result: { data: { value } } });
      // An `Int!` variable is only allowed in an `Int` position, so this also checks the argument type.
      expect({ value, result: await post(app, 'query ($n: Int!) { echo(n: $n) }', { n: value }) }).toEqual({
        value,
        result: { data: { echo: value } },
      });
    }
  });

  // @behaviour GQL-SCALAR-006 GQL-ROUTE-016
  test.each(
    ENGINES
  )('original repro, $engine: a z.number().int() field returning Date.now() serializes', async (engine) => {
    const schema = createSchema({
      query: { now: query({ schema: { output: z.number().int() }, handler: () => Date.now() }) },
    });
    await using app = await serve(schema, engine);

    const before = Date.now();
    const result = await post(app, '{ now }');

    expect(result.errors).toBeUndefined();
    expect(result.data?.now).toBeGreaterThanOrEqual(before);
  });

  // @behaviour GQL-SCALAR-006 GQL-ROUTE-016
  test.each(
    withEngines([
      {
        label: 'zod z.literal(3000000000)',
        value: 3_000_000_000,
        literal: z.literal(3_000_000_000),
        args: z.object({ n: z.literal(3_000_000_000) }),
      },
      {
        label: "arktype type('3000000000')",
        value: 3_000_000_000,
        literal: type('3000000000'),
        args: type({ n: '3000000000' }),
      },
      {
        label: 'JSON Schema { const: -2147483649 }',
        value: INT_MIN - 1,
        literal: rawJsonSchema({ const: INT_MIN - 1 }, (value) => value === INT_MIN - 1),
        args: rawJsonSchema(
          { type: 'object', properties: { n: { const: INT_MIN - 1 } }, required: ['n'] },
          (value) => (value as { n?: unknown } | null)?.n === INT_MIN - 1
        ),
      },
    ] as const)
  )('$label, $engine: an integer literal outside 32 bits maps to Float and works on every request', async ({
    value,
    literal,
    args,
    ...engine
  }) => {
    const schema = createSchema({
      query: {
        value: query({ schema: { output: literal as StandardSchemaV1 }, handler: () => value }),
        echo: query({
          schema: { input: args as StandardSchemaV1, output: literal as StandardSchemaV1 },
          handler: ({ args: received }) => (received as { n: number }).n,
        }),
      },
    });
    await using app = await serve(schema, engine);

    expect(await queryFieldTypes(app)).toEqual({ value: 'Float!', echo: 'Float!', 'echo(n)': 'Float!' });
    for (let request = 0; request < 2; request += 1) {
      expect(await post(app, '{ value }')).toEqual({ data: { value } });
      expect(await post(app, `{ echo(n: ${value}) }`)).toEqual({ data: { echo: value } });
      expect(await post(app, 'query ($n: Float!) { echo(n: $n) }', { n: value })).toEqual({ data: { echo: value } });
    }
  });

  // @behaviour GQL-SCALAR-006 GQL-ROUTE-016
  test.each(ENGINES)('$engine: an integer literal inside 32 bits still maps to Int', async (engine) => {
    const schema = createSchema({
      query: { value: query({ schema: { output: z.literal(INT_MAX) }, handler: () => INT_MAX }) },
    });
    await using app = await serve(schema, engine);

    expect(await queryFieldTypes(app)).toEqual({ value: 'Int!' });
    expect(await post(app, '{ value }')).toEqual({ data: { value: INT_MAX } });
  });
});
