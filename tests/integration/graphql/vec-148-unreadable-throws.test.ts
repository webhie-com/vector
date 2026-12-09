// Regression tests for VEC-148, driven through a real server started by Vector. A resolver that threw a
// value that throws when read (a revoked Proxy, a Proxy whose traps throw, an Error whose `name` or
// `message` getter throws, an Error whose `message` is not a string) failed more than its field:
// - the compiled plan answered the whole request `500 {"errors":[{"message":"Internal server error"}]}`;
// - graphql-js `execute()` (`compiledExecution: false`, or a document the compiled plan does not run)
//   answered `data: null` with one error and no `path`, or the same `500`.
// Documented contract (docs/graphql.md, "Error Mapping"): such a throw maps like any other unexpected
// one, `INTERNAL_SERVER_ERROR` and `"Unexpected error."` outside development with the original logged,
// and only its field fails. In development the message is the one an HTTP route gets for the same
// value (VEC-122). Both engines answer the same ("identical protocol, error-masking, and validation
// behavior"). The CI graphql@16 job runs this file too.
import { describe, expect, test } from 'bun:test';
import { GraphQLList, GraphQLObjectType, GraphQLScalarType, GraphQLSchema, GraphQLString } from 'graphql';
import { ServerError, ValidationError } from '../../../src/errors/index';
import { graphql } from '../../../src/graphql/index';
import { APIError, route } from '../../../src/index';
import { startApp, type TestApp } from '../../harness';
import { UNPRINTABLE } from '../../helpers/unprintable';

interface GraphQLBody {
  data?: unknown;
  errors?: { message: string; path?: (string | number)[]; extensions?: Record<string, unknown> }[];
}

/** Makes what every throwing resolver throws in the next request. */
const probe = { make: (): unknown => undefined };
const raise = (): never => {
  throw probe.make();
};

/** `prop` has no resolver: the default one reads the source's getter, which throws. */
const Item = new GraphQLObjectType({
  name: 'Item',
  fields: {
    ok: { type: GraphQLString, resolve: () => 'fine' },
    bad: { type: GraphQLString, resolve: raise },
    prop: { type: GraphQLString },
  },
});
const item = () => ({
  get prop(): string {
    return raise();
  },
});

/** Rejects every input with what the resolvers throw. */
const Strict = new GraphQLScalarType({ name: 'Strict', serialize: (value) => value, parseValue: raise });

const schema = new GraphQLSchema({
  query: new GraphQLObjectType({
    name: 'Query',
    fields: {
      ok: { type: GraphQLString, resolve: () => 'fine' },
      sync: { type: GraphQLString, resolve: raise },
      async: { type: GraphQLString, resolve: () => Promise.resolve().then(raise) },
      nested: { type: Item, resolve: item },
      items: { type: new GraphQLList(Item), resolve: () => [item(), item()] },
      echo: { type: GraphQLString, args: { value: { type: Strict } }, resolve: () => 'echoed' },
    },
  }),
});

/** Every field but the throwing ones resolves. */
const DATA = {
  ok: 'fine',
  sync: null,
  async: null,
  nested: { ok: 'fine', bad: null, prop: null },
  items: [
    { ok: 'fine', bad: null },
    { ok: 'fine', bad: null },
  ],
};
/** The throwing fields, in the order `sortedPaths()` gives. */
const ERROR_PATHS = [
  ['async'],
  ['items', 0, 'bad'],
  ['items', 1, 'bad'],
  ['nested', 'bad'],
  ['nested', 'prop'],
  ['sync'],
];

// The compiled plan does not run a document with a directive: graphql-js `execute()` does.
const ENGINES = [
  {
    engine: 'compiled plan',
    compiledExecution: true,
    query: '{ ok sync async nested { ok bad prop } items { ok bad } }',
  },
  {
    engine: 'compiled plan, execute() fallback',
    compiledExecution: true,
    query: '{ ok sync async nested { ok bad prop } items @include(if: true) { ok bad } }',
  },
  {
    engine: 'graphql-js execute()',
    compiledExecution: false,
    query: '{ ok sync async nested { ok bad prop } items { ok bad } }',
  },
] as const;
const MODES = [
  { mode: 'development', development: true },
  { mode: 'production', development: false },
] as const;

/** A GraphQL endpoint, and an HTTP route that throws what the resolvers throw. */
async function throwingApp(compiledExecution: boolean, development: boolean, throwFromContext = false) {
  return startApp({
    routes: [
      graphql({ schema, explorer: false, compiledExecution, ...(throwFromContext ? { context: raise } : {}) }),
      route({ method: 'GET', path: '/http', expose: true }, raise),
    ],
    config: { development },
  });
}

async function send(app: TestApp, query: string, variables?: Record<string, unknown>) {
  const res = await app.fetch('/graphql', {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'application/graphql-response+json' },
    body: JSON.stringify({ query, variables }),
  });
  return { status: res.status, body: (await res.json()) as GraphQLBody };
}

/** The message of the standard HTTP error body for the thrown value. */
async function httpMessage(app: TestApp): Promise<string> {
  const body = (await (await app.fetch('/http')).json()) as { message: string };
  return body.message;
}

const sortedPaths = (body: GraphQLBody) => (body.errors ?? []).map((error) => error.path).sort();

describe('VEC-148: a resolver throwing a value that throws when read', () => {
  // @behaviour GQL-ERR-007 GQL-ERR-012
  test.each(
    ENGINES.flatMap((engine) =>
      MODES.flatMap((mode) => UNPRINTABLE.map((thrown) => ({ ...engine, ...mode, ...thrown })))
    )
  )('$engine, $mode, $label: its field fails and the others resolve', async ({
    compiledExecution,
    query,
    development,
    value,
  }) => {
    await using app = await throwingApp(compiledExecution, development);
    probe.make = () => value;

    const { status, body } = await send(app, query);

    expect(status).toBe(200);
    expect(body.data).toEqual(DATA);
    const errors = body.errors ?? [];
    expect(errors).toHaveLength(ERROR_PATHS.length);
    expect(sortedPaths(body)).toEqual(ERROR_PATHS);
    expect(errors.map((error) => error.extensions)).toEqual(ERROR_PATHS.map(() => ({ code: 'INTERNAL_SERVER_ERROR' })));
    expect(app.logs.filter(({ level }) => level === 'error').length).toBeGreaterThanOrEqual(ERROR_PATHS.length);
    const message = development ? await httpMessage(app) : 'Unexpected error.';
    expect(message).not.toBe('');
    expect(errors.map((error) => error.message)).toEqual(ERROR_PATHS.map(() => message));
  });

  // @behaviour GQL-ERR-011
  test.each(
    MODES.flatMap((mode) => UNPRINTABLE.map((thrown) => ({ ...mode, ...thrown })))
  )('context factory, $mode, $label: 500 with the mapped error', async ({ development, value }) => {
    await using app = await throwingApp(true, development, true);
    probe.make = () => value;

    const { status, body } = await send(app, '{ ok }');

    expect(status).toBe(500);
    const message = development ? await httpMessage(app) : 'Unexpected error.';
    expect(body).toEqual({ errors: [{ message, extensions: { code: 'INTERNAL_SERVER_ERROR' } }] });
  });
});

describe('VEC-148: errors mapped by kind keep their mapping', () => {
  const KINDS = [
    {
      label: 'APIError.forbidden()',
      make: () => APIError.forbidden('Not yours'),
      message: 'Not yours',
      extensions: { code: 'FORBIDDEN', http: { status: 403 } },
    },
    {
      label: 'APIError.internalServerError()',
      make: () => APIError.internalServerError('db down'),
      message: 'Unexpected error.',
      extensions: { code: 'INTERNAL_SERVER_ERROR', http: { status: 500 } },
    },
    {
      label: 'ValidationError',
      make: () => new ValidationError('Bad tenant', 'tenant'),
      message: 'Bad tenant',
      extensions: { code: 'VALIDATION_ERROR', field: 'tenant' },
    },
    {
      label: 'ServerError',
      make: () => new ServerError('db down'),
      message: 'Unexpected error.',
      extensions: { code: 'SERVER_ERROR' },
    },
  ];

  // @behaviour GQL-ERR-001 GQL-ERR-002 GQL-ERR-003
  test.each(
    ENGINES.flatMap((engine) => KINDS.map((kind) => ({ ...engine, ...kind })))
  )('$engine, production, $label', async ({ compiledExecution, query, make, message, extensions }) => {
    await using app = await throwingApp(compiledExecution, false);
    probe.make = make;

    const { status, body } = await send(app, query);

    expect(status).toBe(200);
    expect(body.data).toEqual(DATA);
    expect(body.errors).toHaveLength(ERROR_PATHS.length);
    expect(sortedPaths(body)).toEqual(ERROR_PATHS);
    expect((body.errors ?? []).map((error) => ({ message: error.message, extensions: error.extensions }))).toEqual(
      ERROR_PATHS.map(() => ({ message, extensions }))
    );
  });
});

describe('VEC-148: a custom scalar rejecting a variable with an Error whose name getter throws', () => {
  const nameThrows = () =>
    Object.defineProperty(new Error('hidden'), 'name', {
      get() {
        throw new Error('name failed');
      },
    });
  const QUERY = 'query ($value: Strict) { echo(value: $value) }';

  // graphql-js reads this Error; masking the variable error read its `name` and answered 500.
  // @behaviour GQL-ERR-010
  test.each(
    [ENGINES[0], ENGINES[2]].flatMap((engine) => MODES.map((mode) => ({ ...engine, ...mode })))
  )('$engine, $mode: answered as for the same Error without the getter', async ({ compiledExecution, development }) => {
    await using app = await throwingApp(compiledExecution, development);
    probe.make = () => new Error('hidden');
    const plain = await send(app, QUERY, { value: 'x' });
    probe.make = nameThrows;

    const withGetter = await send(app, QUERY, { value: 'x' });

    expect(withGetter).toEqual(plain);
    expect(plain.body.errors).toHaveLength(1);
    const message = plain.body.errors?.[0]?.message;
    if (development) {
      expect(message).toContain('hidden');
    } else {
      expect(message).toBe('Variable "$value" got invalid value.');
    }
  });
});
