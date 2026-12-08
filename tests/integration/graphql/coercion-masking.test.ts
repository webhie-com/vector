// Regression tests for VEC-99 (audit GQLX-2), driven through a real server started by Vector.
// Before the fix, graphql-js coercion errors bypassed error masking in production:
// - a resolver value that a built-in scalar or enum could not serialize, that an `isTypeOf` rejected,
//   or that a `resolveType` returned no type name for was echoed in the error
//   (`String cannot represent value: { passwordHash: "..." }`);
// - the text of a non-GraphQLError thrown by a custom scalar's parseValue/parseLiteral was embedded
//   in variable and argument errors (`...; ECONNREFUSED 10.0.0.5:5432`).
// Documented contract (docs/graphql.md, `maskErrors` and "Error Mapping"): with masking on, such an
// output error becomes `Internal server error` (`INTERNAL_SERVER_ERROR`, `path` kept), and a variable
// or argument rejected by a non-GraphQLError throw reads `Variable "$name" got invalid value.` or
// `Argument "name" has invalid value.` without the throw's text or `extensions`. Both originals are
// logged. GraphQLErrors thrown on purpose keep their message, and development keeps the detailed
// messages. The CI graphql@16 job runs this file too.
import { describe, expect, test } from 'bun:test';
import * as fc from 'fast-check';
import {
  GraphQLBoolean,
  GraphQLEnumType,
  GraphQLError,
  GraphQLFloat,
  GraphQLID,
  GraphQLInputObjectType,
  GraphQLInt,
  GraphQLList,
  GraphQLNonNull,
  GraphQLObjectType,
  GraphQLScalarType,
  GraphQLSchema,
  GraphQLString,
  GraphQLUnionType,
  Kind,
} from 'graphql';
import { graphql } from '../../../src/graphql/index';
import { APIError } from '../../../src/index';
import { startApp } from '../../harness';

// Default ~100 runs in PR CI; nightly sets FC_NUM_RUNS (e.g. 2000).
const numRuns = Number(process.env.FC_NUM_RUNS ?? 100);

/** An internal value a resolver should never leak, and foreign error text from a dependency. */
const SECRET = 'scrypt$hidden-7f3a91';
const FOREIGN = 'ECONNREFUSED 10.0.0.5:5432';
const MASKED_OUTPUT = 'Internal server error';

interface GraphQLErrorBody {
  message: string;
  locations?: { line: number; column: number }[];
  path?: (string | number)[];
  extensions?: Record<string, unknown>;
}

interface GraphQLBody {
  data?: Record<string, unknown> | null;
  errors?: GraphQLErrorBody[];
}

/** What the `Date` scalar throws for an input starting with `refused` (set per property run). */
let foreignThrow: () => unknown = () => new Error(FOREIGN);

/** `Date` input coercion: `refused*` throws foreign text, `bad*` throws a deliberate GraphQLError. */
function parseDate(value: unknown): unknown {
  if (typeof value === 'string' && value.startsWith('refused')) {
    throw foreignThrow();
  }
  if (typeof value === 'string' && value.startsWith('bad')) {
    throw new GraphQLError('bad date');
  }
  return value;
}

const DateScalar = new GraphQLScalarType({
  name: 'Date',
  serialize: (value) => value,
  parseValue: parseDate,
  parseLiteral: (ast) => (ast.kind === Kind.STRING ? parseDate(ast.value) : undefined),
});

/** An enum whose internal values must not leak through output or input coercion errors. */
const Color = new GraphQLEnumType({
  name: 'Color',
  values: { RED: { value: 'internal-red-7f3a' }, GREEN: { value: 'internal-green-7f3a' } },
});

const EchoInput = new GraphQLInputObjectType({
  name: 'EchoInput',
  fields: { when: { type: DateScalar }, more: { type: new GraphQLList(new GraphQLNonNull(DateScalar)) } },
});

/** What `Query.anything` returns for the next request (set by the output property). */
let anything: unknown;

/** Rejects every value whose `kind` is not `strict`. */
const Strict = new GraphQLObjectType({
  name: 'Strict',
  isTypeOf: (value) => typeof value === 'object' && value !== null && 'kind' in value && value.kind === 'strict',
  fields: { name: { type: GraphQLString } },
});

const Circle = new GraphQLObjectType({ name: 'Circle', fields: { radius: { type: GraphQLFloat } } });
const Square = new GraphQLObjectType({ name: 'Square', fields: { side: { type: GraphQLFloat } } });

/** Its `resolveType` returns the value's numeric `code`, which is no type name. */
const Shape = new GraphQLUnionType({
  name: 'Shape',
  types: [Circle, Square],
  resolveType: (value: { code: unknown }) => value.code as string,
});

/** Its `resolveType` returns the value's `kind`, a data field that names no type in the schema. */
const Named = new GraphQLUnionType({
  name: 'Named',
  types: [Circle, Square],
  resolveType: (value: { kind: string }) => value.kind,
});

/**
 * A record its field's type rejects. `toString` makes the compiled executor, which prints values with
 * `String()`, show the secret in development too; graphql-js shows `passwordHash`.
 */
const rejected = (fields: Record<string, unknown>) => ({ ...fields, passwordHash: SECRET, toString: () => SECRET });

const Item = new GraphQLObjectType({
  name: 'Item',
  fields: {
    label: { type: GraphQLString },
    stamp: { type: GraphQLString, args: { when: { type: DateScalar } }, resolve: (_item, args) => String(args.when) },
  },
});

const schema = new GraphQLSchema({
  query: new GraphQLObjectType({
    name: 'Query',
    fields: {
      // Output coercion: each resolver returns a value its declared type cannot represent.
      str: { type: GraphQLString, resolve: () => ({ passwordHash: 'x' }) },
      int: { type: GraphQLInt, resolve: () => SECRET },
      bigInt: { type: GraphQLInt, resolve: () => 2 ** 40 + 7 },
      float: { type: GraphQLFloat, resolve: () => ({ passwordHash: SECRET }) },
      bool: { type: GraphQLBoolean, resolve: () => SECRET },
      id: { type: GraphQLID, resolve: () => ({ passwordHash: SECRET }) },
      color: { type: Color, resolve: () => SECRET },
      strs: { type: new GraphQLList(GraphQLString), resolve: () => ['ok', { passwordHash: SECRET }] },
      item: { type: Item, resolve: () => ({ label: { passwordHash: SECRET } }) },
      anything: { type: GraphQLString, resolve: () => anything },
      // Result-type checks that embed the value.
      strict: { type: Strict, resolve: () => rejected({ kind: 'Z' }) },
      strictString: { type: Strict, resolve: () => SECRET },
      shape: { type: Shape, resolve: () => rejected({ code: 7 }) },
      named: { type: Named, resolve: () => ({ kind: SECRET }) },
      // A custom scalar's own serialize: deliberate GraphQLError vs foreign throw.
      dateGraphQLError: {
        type: new GraphQLScalarType({
          name: 'StrictDate',
          serialize: () => {
            throw new GraphQLError('bad date');
          },
        }),
        resolve: () => SECRET,
      },
      dateForeign: {
        type: new GraphQLScalarType({
          name: 'FragileDate',
          serialize: () => {
            throw new Error(FOREIGN);
          },
        }),
        resolve: () => SECRET,
      },
      // Input coercion.
      echo: { type: GraphQLString, args: { when: { type: DateScalar } }, resolve: (_root, args) => String(args.when) },
      echoList: {
        type: GraphQLString,
        args: { whens: { type: new GraphQLList(new GraphQLNonNull(DateScalar)) } },
        resolve: (_root, args) => String(args.whens),
      },
      echoInput: { type: GraphQLString, args: { input: { type: EchoInput } }, resolve: () => 'ok' },
      echoColor: {
        type: GraphQLString,
        args: { color: { type: Color } },
        resolve: (_root, args) => String(args.color),
      },
      echoInt: { type: GraphQLInt, args: { n: { type: GraphQLInt } }, resolve: (_root, args) => args.n },
      many: { type: GraphQLString, args: { a: { type: DateScalar }, b: { type: DateScalar } }, resolve: () => 'ok' },
    },
  }),
});

type Mode = 'production' | 'development';
const MODES: readonly Mode[] = ['production', 'development'];
const ENGINES = [
  { engine: 'compiled executor', compiledExecution: true },
  { engine: 'graphql-js execute()', compiledExecution: false },
] as const;
const MATRIX = ENGINES.flatMap((engine) => MODES.map((mode) => ({ ...engine, mode })));

async function coercionApp(mode: Mode, options: { compiledExecution?: boolean; maskErrors?: boolean } = {}) {
  return startApp({
    routes: [graphql({ schema, explorer: false, ...options })],
    config: { development: mode === 'development' },
  });
}

async function send(
  app: { fetch(path: string, init?: RequestInit): Promise<Response> },
  query: string,
  variables?: Record<string, unknown>
): Promise<{ status: number; text: string; body: GraphQLBody }> {
  const res = await app.fetch('/graphql', {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'application/graphql-response+json' },
    body: JSON.stringify({ query, variables }),
  });
  const text = await res.text();
  return { status: res.status, text, body: JSON.parse(text) as GraphQLBody };
}

const messages = (body: GraphQLBody) => (body.errors ?? []).map((error) => error.message);

interface OutputCase {
  readonly label: string;
  readonly query: string;
  readonly path: (string | number)[];
  readonly data: Record<string, unknown>;
  /** Text from the internal value that the detailed (development) message shows. */
  readonly shown: string;
}

const OUTPUT_CASES: readonly OutputCase[] = [
  { label: 'String given an object', query: '{ str }', path: ['str'], data: { str: null }, shown: 'passwordHash' },
  { label: 'Int given a string', query: '{ int }', path: ['int'], data: { int: null }, shown: SECRET },
  {
    label: 'Int given a number outside 32 bits',
    query: '{ bigInt }',
    path: ['bigInt'],
    data: { bigInt: null },
    shown: String(2 ** 40 + 7),
  },
  { label: 'Float given an object', query: '{ float }', path: ['float'], data: { float: null }, shown: SECRET },
  { label: 'Boolean given a string', query: '{ bool }', path: ['bool'], data: { bool: null }, shown: SECRET },
  { label: 'ID given an object', query: '{ id }', path: ['id'], data: { id: null }, shown: SECRET },
  { label: 'enum given a non-member', query: '{ color }', path: ['color'], data: { color: null }, shown: SECRET },
  {
    label: 'list element',
    query: '{ strs }',
    path: ['strs', 1],
    data: { strs: ['ok', null] },
    shown: SECRET,
  },
  {
    label: 'nested object field',
    query: '{ item { label } }',
    path: ['item', 'label'],
    data: { item: { label: null } },
    shown: SECRET,
  },
  { label: 'aliased field', query: '{ renamed: int }', path: ['renamed'], data: { renamed: null }, shown: SECRET },
  {
    label: 'isTypeOf rejects an object',
    query: '{ strict { name } }',
    path: ['strict'],
    data: { strict: null },
    shown: SECRET,
  },
  {
    label: 'isTypeOf rejects a string',
    query: '{ strictString { name } }',
    path: ['strictString'],
    data: { strictString: null },
    shown: SECRET,
  },
  {
    label: 'resolveType returns no type name',
    query: '{ shape { ... on Circle { radius } } }',
    path: ['shape'],
    data: { shape: null },
    shown: SECRET,
  },
  {
    label: 'resolveType returns a type name the schema lacks',
    query: '{ named { ... on Circle { radius } } }',
    path: ['named'],
    data: { named: null },
    shown: SECRET,
  },
];

interface InputCase {
  readonly label: string;
  /** The operation for a given bad input; literal shapes inline it. */
  readonly query: (bad: string) => string;
  readonly variables?: (bad: string) => Record<string, unknown>;
  /** Production message when the cause is a foreign (non-GraphQLError) throw. */
  readonly generic: string;
}

const INPUT_CASES: readonly InputCase[] = [
  {
    label: 'variable',
    query: () => 'query ($v: Date) { echo(when: $v) }',
    variables: (bad) => ({ v: bad }),
    generic: 'Variable "$v" got invalid value.',
  },
  {
    label: 'variable list element',
    query: () => 'query ($v: [Date!]) { echoList(whens: $v) }',
    variables: (bad) => ({ v: ['2024-01-01', bad] }),
    generic: 'Variable "$v" got invalid value.',
  },
  {
    label: 'variable input object field',
    query: () => 'query ($input: EchoInput) { echoInput(input: $input) }',
    variables: (bad) => ({ input: { when: bad } }),
    generic: 'Variable "$input" got invalid value.',
  },
  {
    label: 'variable list inside an input object',
    query: () => 'query ($input: EchoInput) { echoInput(input: $input) }',
    variables: (bad) => ({ input: { when: '2024-01-01', more: [bad] } }),
    generic: 'Variable "$input" got invalid value.',
  },
  {
    label: 'variable default value',
    query: (bad) => `query ($v: Date = "${bad}") { echo(when: $v) }`,
    generic: 'Variable "$v" got invalid value.',
  },
  {
    label: 'argument literal',
    query: (bad) => `{ echo(when: "${bad}") }`,
    generic: 'Argument "when" has invalid value.',
  },
  {
    label: 'argument literal list element',
    query: (bad) => `{ echoList(whens: ["2024-01-01", "${bad}"]) }`,
    generic: 'Argument "whens" has invalid value.',
  },
  {
    label: 'argument literal input object field',
    query: (bad) => `{ echoInput(input: { when: "${bad}" }) }`,
    generic: 'Argument "input" has invalid value.',
  },
  {
    label: 'argument literal list inside an input object',
    query: (bad) => `{ echoInput(input: { when: "2024-01-01", more: ["${bad}"] }) }`,
    generic: 'Argument "input" has invalid value.',
  },
  {
    label: 'second of two variables',
    query: () => 'query ($a: Date, $b: Date) { many(a: $a, b: $b) }',
    variables: (bad) => ({ a: '2024-01-01', b: bad }),
    generic: 'Variable "$b" got invalid value.',
  },
  {
    label: 'second of two argument literals',
    query: (bad) => `{ many(a: "2024-01-01", b: "${bad}") }`,
    generic: 'Argument "b" has invalid value.',
  },
  {
    label: 'argument literal on a nested field',
    query: (bad) => `{ item { stamp(when: "${bad}") } }`,
    generic: 'Argument "when" has invalid value.',
  },
];

/** Sends `input` with `bad` in the position the case describes. */
const sendInput = (app: Parameters<typeof send>[0], input: InputCase, bad: string) =>
  send(app, input.query(bad), input.variables?.(bad));

describe('VEC-99: output errors (a resolver value its field type rejects)', () => {
  // @behaviour GQL-ERR-009 GQL-SEC-003
  test.each(ENGINES)('$engine, production: the GQLX-2 repro leaks neither the key nor the value', async ({
    compiledExecution,
  }) => {
    await using app = await coercionApp('production', { compiledExecution });

    const { body } = await send(app, '{ str }');

    expect(body.data).toEqual({ str: null });
    expect(body.errors).toHaveLength(1);
    const [error] = body.errors ?? [];
    expect(error?.message).toBe(MASKED_OUTPUT);
    expect(error?.message).not.toContain('passwordHash');
    expect(error?.message).not.toContain('x');
    expect(error?.path).toEqual(['str']);
    expect(error?.extensions?.code).toBe('INTERNAL_SERVER_ERROR');
    // The detailed original is logged server-side.
    expect(app.logs.some(({ level, text }) => level === 'error' && text.includes('String cannot represent'))).toBe(
      true
    );
  });

  // @behaviour GQL-ERR-009 GQL-SEC-003
  test.each(
    MATRIX
  )('$engine, $mode: every built-in scalar and enum, isTypeOf and resolveType, in lists, nested and aliased', async ({
    compiledExecution,
    mode,
  }) => {
    await using app = await coercionApp(mode, { compiledExecution });

    for (const { label, query, path, data, shown } of OUTPUT_CASES) {
      const { text, body } = await send(app, query);
      expect({ label, data: body.data }).toEqual({ label, data });
      expect({ label, count: body.errors?.length }).toEqual({ label, count: 1 });
      const [error] = body.errors ?? [];
      expect({ label, path: error?.path }).toEqual({ label, path });
      if (mode === 'production') {
        expect({ label, message: error?.message, code: error?.extensions?.code }).toEqual({
          label,
          message: MASKED_OUTPUT,
          code: 'INTERNAL_SERVER_ERROR',
        });
        expect({ label, leaked: [shown, SECRET, 'passwordHash'].some((secret) => text.includes(secret)) }).toEqual({
          label,
          leaked: false,
        });
      } else {
        // Development keeps graphql-js's detailed message, value included.
        expect({ label, message: error?.message }).toEqual({ label, message: expect.stringContaining(shown) });
      }
    }
  });

  // @behaviour GQL-ERR-009 GQL-ERR-005 GQL-ERR-007
  test.each(
    ENGINES
  )('$engine, production: a custom scalar serialize keeps a deliberate GraphQLError and masks a foreign throw', async ({
    compiledExecution,
  }) => {
    await using app = await coercionApp('production', { compiledExecution });

    const deliberate = await send(app, '{ dateGraphQLError }');
    expect(deliberate.body.errors).toMatchObject([{ message: 'bad date', path: ['dateGraphQLError'] }]);

    const foreign = await send(app, '{ dateForeign }');
    expect(foreign.body.errors).toMatchObject([
      { message: 'Unexpected error.', path: ['dateForeign'], extensions: { code: 'INTERNAL_SERVER_ERROR' } },
    ]);
    expect(foreign.text).not.toContain('ECONNREFUSED');
    expect(foreign.text).not.toContain(SECRET);
    // The masked original is logged server-side.
    expect(app.logs.some(({ level, text }) => level === 'error' && text.includes(FOREIGN))).toBe(true);
  });

  // Any object or array returned for a String field: production shows only the generic error.
  const unserializable = fc.oneof(
    fc.dictionary(fc.string(), fc.jsonValue(), { maxKeys: 5 }),
    fc.array(fc.jsonValue(), { maxLength: 5 })
  );

  // @behaviour GQL-ERR-009
  test.each(ENGINES)('$engine: no object or array value appears in a production error (property)', async ({
    compiledExecution,
  }) => {
    await using production = await coercionApp('production', { compiledExecution });
    await using development = await coercionApp('development', { compiledExecution });

    await fc.assert(
      fc.asyncProperty(unserializable, async (value) => {
        anything = value;
        const masked = await send(production, '{ anything }');
        expect(masked.body).toEqual({
          data: { anything: null },
          errors: [
            {
              message: MASKED_OUTPUT,
              locations: [{ line: 1, column: 3 }],
              path: ['anything'],
              extensions: { code: 'INTERNAL_SERVER_ERROR' },
            },
          ],
        });

        const detailed = await send(development, '{ anything }');
        expect(messages(detailed.body)).toEqual([expect.stringContaining('String cannot represent')]);
      }),
      { numRuns }
    );
  });
});

describe('VEC-99: input coercion errors (variables and arguments)', () => {
  // @behaviour GQL-ERR-010 GQL-SEC-003
  test.each(MATRIX)('$engine, $mode: a foreign parseValue/parseLiteral throw in every input position', async ({
    compiledExecution,
    mode,
  }) => {
    foreignThrow = () => new Error(FOREIGN);
    await using app = await coercionApp(mode, { compiledExecution });

    for (const input of INPUT_CASES) {
      // The second identical request is answered from the cached validation result for a literal.
      for (const attempt of ['first', 'repeated']) {
        const label = `${input.label} (${attempt})`;
        const logged = app.logs.length;
        const { status, text, body } = await sendInput(app, input, 'refused');
        // A request error either way: no data, and the same status in both modes.
        expect({ label, status, data: body.data }).toEqual({ label, status: 400, data: undefined });
        if (mode === 'production') {
          expect({ label, messages: messages(body) }).toEqual({ label, messages: [input.generic] });
          expect({ label, leaked: text.includes('ECONNREFUSED') || text.includes('10.0.0.5') }).toEqual({
            label,
            leaked: false,
          });
          // The original stays visible to operators.
          const logs = app.logs.slice(logged);
          expect({
            label,
            logged: logs.some(({ level, text }) => level === 'error' && text.includes(FOREIGN)),
          }).toEqual({
            label,
            logged: true,
          });
        } else {
          expect({ label, messages: messages(body) }).toEqual({ label, messages: [expect.stringContaining(FOREIGN)] });
        }
      }
    }
  });

  // graphql-js copies a thrown error's `extensions` onto the coercion error.
  // @behaviour GQL-ERR-010
  test.each(ENGINES)('$engine, production: the extensions a foreign throw carries are not sent', async ({
    compiledExecution,
  }) => {
    const dsn = 'postgres://app:hunter2@10.0.0.5/main';
    const throws = {
      'an Error with extensions': () => Object.assign(new Error(FOREIGN), { extensions: { dsn } }),
      'an object with extensions': () => ({ message: FOREIGN, extensions: { dsn } }),
    };
    try {
      await using app = await coercionApp('production', { compiledExecution });

      for (const [kind, thrown] of Object.entries(throws)) {
        foreignThrow = thrown;
        for (const input of INPUT_CASES) {
          const label = `${input.label}, ${kind}`;
          const { text, body } = await sendInput(app, input, 'refused');
          expect({ label, errors: body.errors?.map(({ message, extensions }) => ({ message, extensions })) }).toEqual({
            label,
            errors: [{ message: input.generic, extensions: undefined }],
          });
          expect({ label, leaked: text.includes('postgres://') }).toEqual({ label, leaked: false });
        }
      }
    } finally {
      foreignThrow = () => new Error(FOREIGN);
    }
  });

  // @behaviour GQL-ERR-010 GQL-ERR-005
  test.each(
    MATRIX
  )('$engine, $mode: a GraphQLError thrown by the scalar keeps its message in every input position', async ({
    compiledExecution,
    mode,
  }) => {
    await using app = await coercionApp(mode, { compiledExecution });

    for (const input of INPUT_CASES) {
      const { body } = await sendInput(app, input, 'bad');
      expect({ label: input.label, messages: messages(body) }).toEqual({
        label: input.label,
        messages: [expect.stringContaining('bad date')],
      });
    }
  });

  // Production strips "Did you mean ...?" suggestions from messages (docs/graphql.md); foreign text that
  // happens to contain one must still be masked, not just shortened.
  // @behaviour GQL-ERR-010 GQL-SEC-002
  test.each(ENGINES)('$engine, production: foreign text shaped like a suggestion is masked too', async ({
    compiledExecution,
  }) => {
    foreignThrow = () => new Error(`${FOREIGN}. Did you mean replica-2.internal?`);
    try {
      await using app = await coercionApp('production', { compiledExecution });

      for (const input of INPUT_CASES) {
        const { text, body } = await sendInput(app, input, 'refused');
        expect({ label: input.label, messages: messages(body) }).toEqual({
          label: input.label,
          messages: [input.generic],
        });
        expect({ label: input.label, leaked: text.includes('ECONNREFUSED') || text.includes('replica-2') }).toEqual({
          label: input.label,
          leaked: false,
        });
      }
    } finally {
      foreignThrow = () => new Error(FOREIGN);
    }
  });

  // @behaviour GQL-ERR-010
  test.each(
    ENGINES
  )('$engine, production: graphql-js errors about the client input stay informative and show no enum internals', async ({
    compiledExecution,
  }) => {
    await using app = await coercionApp('production', { compiledExecution });

    const cases = [
      { label: 'enum variable', query: 'query ($c: Color) { echoColor(color: $c) }', variables: { c: 'PURPLE' } },
      { label: 'enum literal', query: '{ echoColor(color: PURPLE) }' },
      { label: 'Int variable', query: 'query ($n: Int) { echoInt(n: $n) }', variables: { n: 'PURPLE' } },
    ];
    for (const { label, query, variables } of cases) {
      const { text, body } = await send(app, query, variables);
      expect({ label, messages: messages(body) }).toEqual({ label, messages: [expect.stringContaining('PURPLE')] });
      expect({ label, leaked: text.includes('internal-') }).toEqual({ label, leaked: false });
    }
  });

  /** Every kind of value a scalar can throw, carrying arbitrary text. */
  const THROW_KINDS: Record<string, (text: string) => unknown> = {
    Error: (text) => new Error(text),
    TypeError: (text) => new TypeError(text),
    string: (text) => text,
    object: (text) => ({ message: text }),
    'Error with extensions': (text) => Object.assign(new Error(text), { extensions: { detail: text } }),
    'object with extensions': (text) => ({ message: text, extensions: { detail: text } }),
    'APIError response': (text) => APIError.badRequest(text),
  };
  const foreignThrows = fc.tuple(fc.constantFrom(...Object.keys(THROW_KINDS)), fc.string({ minLength: 1 }));
  const toThrown = ([kind, text]: [string, string]): unknown => THROW_KINDS[kind]?.(text);

  // @behaviour GQL-ERR-010
  test.each(ENGINES)('$engine: production replaces any foreign throw with the generic message (property)', async ({
    compiledExecution,
  }) => {
    await using app = await coercionApp('production', { compiledExecution });
    let run = 0;

    try {
      await fc.assert(
        fc.asyncProperty(fc.constantFrom(...INPUT_CASES), foreignThrows, async (input, thrown) => {
          foreignThrow = () => toThrown(thrown);
          run += 1;
          // A fresh literal per run, so the first request validates it; the second hits the error cache.
          for (let attempt = 0; attempt < 2; attempt += 1) {
            const { body } = await sendInput(app, input, `refused-${run}`);
            expect(body.errors?.map(({ message, path, extensions }) => ({ message, path, extensions }))).toEqual([
              { message: input.generic, path: undefined, extensions: undefined },
            ]);
          }
        }),
        { numRuns }
      );
    } finally {
      foreignThrow = () => new Error(FOREIGN);
    }
  });
});

describe('VEC-99: masking follows maskErrors, not only the environment', () => {
  // @behaviour GQL-ERR-009 GQL-ERR-010 GQL-SEC-003
  test('production with maskErrors: false keeps the detailed messages', async () => {
    foreignThrow = () => new Error(FOREIGN);
    await using app = await coercionApp('production', { maskErrors: false });

    expect(messages((await send(app, '{ int }')).body)).toEqual([expect.stringContaining(SECRET)]);
    expect(messages((await send(app, '{ echo(when: "refused") }')).body)).toEqual([expect.stringContaining(FOREIGN)]);
  });

  // @behaviour GQL-ERR-009 GQL-ERR-010
  test('development with maskErrors: true uses the generic messages', async () => {
    foreignThrow = () => new Error(FOREIGN);
    await using app = await coercionApp('development', { maskErrors: true });

    expect(messages((await send(app, '{ int }')).body)).toEqual([MASKED_OUTPUT]);
    expect(messages((await send(app, '{ echo(when: "refused") }')).body)).toEqual([
      'Argument "when" has invalid value.',
    ]);
    expect(messages((await send(app, 'query ($v: Date) { echo(when: $v) }', { v: 'refused' })).body)).toEqual([
      'Variable "$v" got invalid value.',
    ]);
  });
});
