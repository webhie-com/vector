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
import {
  GraphQLError,
  GraphQLList,
  GraphQLNonNull,
  GraphQLObjectType,
  GraphQLScalarType,
  GraphQLSchema,
  GraphQLString,
  GraphQLUnionType,
  version as graphqlVersion,
} from 'graphql';
import { z } from 'zod';
import { ServerError, ValidationError } from '../../../src/errors/index';
import { createSchema, gqlId, graphql, object, query, withArgs } from '../../../src/graphql/index';
import { APIError, route } from '../../../src/index';
import { startApp, type TestApp } from '../../harness';
import { UNPRINTABLE } from '../../helpers/unprintable';

const GRAPHQL_MAJOR = Number(graphqlVersion.split('.')[0]);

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

describe('VEC-148: hostile VectorError, GraphQLError, Response, and custom inspect throws', () => {
  const fail = (what: string) => () => {
    throw new Error(`${what} failed`);
  };
  const revocable = Proxy.revocable({}, {});
  revocable.revoke();

  const HOSTILE_ERROR_CASES = [
    {
      label: 'VectorError with throwing statusCode getter',
      make: () =>
        Object.defineProperty(new ValidationError('secret', 'email'), 'statusCode', { get: fail('statusCode') }),
      expectedMessage: 'Unexpected error.',
      expectedCode: 'INTERNAL_SERVER_ERROR',
    },
    {
      label: 'VectorError with throwing code getter',
      make: () => Object.defineProperty(new ValidationError('secret', 'email'), 'code', { get: fail('code') }),
      expectedMessage: 'Unexpected error.',
      expectedCode: 'INTERNAL_SERVER_ERROR',
    },
    {
      label: 'VectorError with throwing message getter',
      make: () => Object.defineProperty(new ValidationError('secret', 'email'), 'message', { get: fail('message') }),
      expectedMessage: 'Unexpected error.',
      expectedCode: 'INTERNAL_SERVER_ERROR',
    },
    {
      label: 'VectorError with throwing field getter',
      make: () => Object.defineProperty(new ValidationError('secret', 'email'), 'field', { get: fail('field') }),
      expectedMessage: 'Unexpected error.',
      expectedCode: 'INTERNAL_SERVER_ERROR',
    },
    {
      label: 'Proxy(VectorError) with throwing get trap',
      make: () => new Proxy(new ValidationError('secret', 'email'), { get: fail('get') }),
      expectedMessage: 'Unexpected error.',
      expectedCode: 'INTERNAL_SERVER_ERROR',
    },
    {
      label: 'Object.create(Response.prototype)',
      make: () => Object.create(Response.prototype),
      expectedMessage: 'Unexpected error.',
      expectedCode: 'INTERNAL_SERVER_ERROR',
    },
    {
      label: 'Proxy(Response) with throwing get trap',
      make: () => new Proxy(new Response('secret', { status: 400 }), { get: fail('get') }),
      expectedMessage: 'Unexpected error.',
      expectedCode: 'INTERNAL_SERVER_ERROR',
    },
    {
      label: 'Response with throwing status getter',
      make: () => Object.defineProperty(new Response('secret', { status: 400 }), 'status', { get: fail('status') }),
      expectedMessage: 'Unexpected error.',
      expectedCode: 'INTERNAL_SERVER_ERROR',
    },
    {
      label: 'Response with throwing statusText getter',
      make: () =>
        Object.defineProperty(new Response('plain', { status: 400 }), 'statusText', { get: fail('statusText') }),
      expectedMessage: 'HTTP 400',
      expectedCode: 'BAD_REQUEST',
    },
    {
      label: 'Response with throwing bodyUsed getter',
      make: () =>
        Object.defineProperty(new Response('plain', { status: 403, statusText: 'Forbidden Text' }), 'bodyUsed', {
          get: fail('bodyUsed'),
        }),
      expectedMessage: 'Forbidden Text',
      expectedCode: 'FORBIDDEN',
    },
    {
      label: 'object with throwing nodejs.util.inspect.custom',
      make: () => ({
        [Symbol.for('nodejs.util.inspect.custom')]: fail('inspect'),
        toString: () => 'custom-inspect',
      }),
      expectedMessage: 'Unexpected error.',
      expectedCode: 'INTERNAL_SERVER_ERROR',
    },
  ] as const;

  // @behaviour GQL-ERR-012
  test.each(
    [ENGINES[0], ENGINES[2]].flatMap((engine) => HOSTILE_ERROR_CASES.map((entry) => ({ ...engine, ...entry })))
  )('$engine, production, $label: fails only the field', async ({
    compiledExecution,
    make,
    expectedMessage,
    expectedCode,
  }) => {
    await using app = await throwingApp(compiledExecution, false);
    probe.make = make;

    const { status, body } = await send(app, '{ ok sync }');

    expect(status).toBe(200);
    expect(body.data).toEqual({ ok: 'fine', sync: null });
    expect(body.errors).toHaveLength(1);
    expect(body.errors?.[0]).toMatchObject({
      message: expectedMessage,
      path: ['sync'],
      extensions: { code: expectedCode },
    });
  });

  // @behaviour GQL-ERR-011 GQL-ERR-012
  test.each([
    { label: 'Proxy(VectorError)', make: () => new Proxy(new ValidationError('secret', 'f'), { get: fail('get') }) },
    {
      label: 'VectorError with throwing statusCode',
      make: () => Object.defineProperty(new ValidationError('secret', 'f'), 'statusCode', { get: fail('statusCode') }),
    },
    { label: 'Object.create(Response.prototype)', make: () => Object.create(Response.prototype) },
    {
      label: 'Proxy(Response)',
      make: () => new Proxy(new Response('secret', { status: 401 }), { get: fail('get') }),
    },
  ])('context factory, production, $label: 500 with masked error', async ({ make }) => {
    await using app = await throwingApp(true, false, true);
    probe.make = make;

    const { status, body } = await send(app, '{ ok }');

    expect(status).toBe(500);
    expect(body).toEqual({ errors: [{ message: 'Unexpected error.', extensions: { code: 'INTERNAL_SERVER_ERROR' } }] });
  });

  // @behaviour GQL-ERR-005 GQL-ERR-012
  test.each([
    ENGINES[0],
    ENGINES[2],
  ])('$engine: GraphQLError (with and without path) with throwing getters or throwing extensions', async ({
    compiledExecution,
  }) => {
    await using app = await throwingApp(compiledExecution, false);

    const cases: Array<{
      label: string;
      make: () => GraphQLError;
      expectedMessage: string;
      expectedPath: string[] | undefined;
      expectedExt?: Record<string, unknown>;
    }> = [
      {
        label: 'with path + throwing originalError',
        make: () =>
          Object.defineProperty(new GraphQLError('domain', { path: ['sync'] }), 'originalError', {
            get: fail('originalError'),
          }),
        expectedMessage: 'Unexpected error.',
        expectedPath: ['sync'],
        expectedExt: { code: 'INTERNAL_SERVER_ERROR' },
      },
      {
        label: 'with path + throwing message',
        make: () =>
          Object.defineProperty(new GraphQLError('domain', { path: ['sync'] }), 'message', {
            get: fail('message'),
          }),
        expectedMessage: 'Unexpected error.',
        expectedPath: ['sync'],
        expectedExt: { code: 'INTERNAL_SERVER_ERROR' },
      },
      {
        label: 'with path + throwing extensions',
        make: () =>
          Object.defineProperty(new GraphQLError('domain', { path: ['sync'] }), 'extensions', {
            get: fail('extensions'),
          }),
        expectedMessage: 'domain',
        expectedPath: ['sync'],
      },
      {
        label: 'with path + throwing nodes',
        make: () =>
          Object.defineProperty(new GraphQLError('domain', { path: ['sync'] }), 'nodes', {
            get: fail('nodes'),
          }),
        expectedMessage: 'domain',
        expectedPath: ['sync'],
      },
      {
        label: 'with path + hostile Proxy node in nodes',
        make: () =>
          Object.defineProperty(new GraphQLError('domain', { path: ['sync'] }), 'nodes', {
            value: [new Proxy({}, { get: fail('node.loc') })],
          }),
        expectedMessage: 'domain',
        expectedPath: ['sync'],
      },
      {
        label: 'with path + ownKeys-throwing extensions Proxy',
        make: () =>
          Object.defineProperty(new GraphQLError('domain', { path: ['sync'] }), 'extensions', {
            value: new Proxy({}, { ownKeys: fail('ownKeys') }),
          }),
        expectedMessage: 'domain',
        expectedPath: ['sync'],
      },
      {
        label: 'with path + has-throwing exception Proxy in extensions',
        make: () =>
          new GraphQLError('domain', {
            path: ['sync'],
            extensions: {
              code: 'SAFE_CODE',
              exception: new Proxy({ stacktrace: ['at secret.ts:1'] }, { has: fail('has') }),
            },
          }),
        expectedMessage: 'domain',
        expectedPath: ['sync'],
        expectedExt: { code: 'SAFE_CODE' },
      },
      {
        label: 'with path + unserializable revoked Proxy extension value',
        make: () =>
          new GraphQLError('domain', {
            path: ['sync'],
            extensions: { code: 'SAFE_REV', bad: revocable.proxy },
          }),
        expectedMessage: 'domain',
        expectedPath: ['sync'],
        expectedExt: { code: 'SAFE_REV' },
      },
      {
        label: 'with path + throwing toJSON extension value',
        make: () =>
          new GraphQLError('domain', {
            path: ['sync'],
            extensions: {
              code: 'SAFE_JSON',
              bad: {
                toJSON() {
                  throw new Error('toJSON boom');
                },
              },
            },
          }),
        expectedMessage: 'domain',
        expectedPath: ['sync'],
        expectedExt: { code: 'SAFE_JSON' },
      },
      {
        label: 'with path + exception object without stacktrace that has throwing enumerable getter',
        make: () =>
          new GraphQLError('domain', {
            path: ['sync'],
            extensions: {
              code: 'SAFE_EXC_GETTER',
              exception: Object.defineProperty({ a: 1 }, 'bar', { enumerable: true, get: fail('bar') }),
            },
          }),
        expectedMessage: 'domain',
        expectedPath: ['sync'],
        expectedExt: { code: 'SAFE_EXC_GETTER' },
      },
      {
        label: 'with path containing a revoked Proxy segment',
        make: () =>
          new GraphQLError('domain', {
            path: ['sync', revocable.proxy as unknown as string],
            extensions: { code: 'SAFE_PATH' },
          }),
        expectedMessage: 'domain',
        expectedPath: ['sync'],
        expectedExt: { code: 'SAFE_PATH' },
      },
      {
        label: 'with path array element getter that throws',
        make: () => {
          const badPath = Object.defineProperty(['sync'], 0, {
            enumerable: true,
            get() {
              throw revocable.proxy;
            },
          });
          return new GraphQLError('domain', {
            path: badPath,
            extensions: { code: 'SAFE_THROWING_PATH' },
          });
        },
        expectedMessage: 'domain',
        expectedPath: undefined,
        expectedExt: { code: 'SAFE_THROWING_PATH' },
      },
      {
        label: 'without path + throwing extensions property and exception.stacktrace',
        make: () =>
          new GraphQLError('domain', {
            extensions: {
              code: 'CUSTOM_GQL',
              get boom() {
                throw new Error('ext prop boom');
              },
              exception: {
                stacktrace: ['at secret.ts:1'],
                hint: 'keep',
                get badExc() {
                  throw new Error('exc boom');
                },
              },
            },
          }),
        expectedMessage: 'domain',
        expectedPath: ['sync'],
        expectedExt: { code: 'CUSTOM_GQL', exception: { hint: 'keep' } },
      },
      {
        label: 'without path + throwing originalError',
        make: () => Object.defineProperty(new GraphQLError('domain'), 'originalError', { get: fail('orig') }),
        expectedMessage: 'Unexpected error.',
        expectedPath: ['sync'],
        expectedExt: { code: 'INTERNAL_SERVER_ERROR' },
      },
    ];

    for (const entry of cases) {
      probe.make = entry.make;
      const { status, body } = await send(app, '{ ok sync }');
      expect({ label: entry.label, status, data: body.data }).toEqual({
        label: entry.label,
        status: 200,
        data: { ok: 'fine', sync: null },
      });
      expect({
        label: entry.label,
        message: body.errors?.[0]?.message,
        path: body.errors?.[0]?.path,
        ...(entry.expectedExt ? { extensions: body.errors?.[0]?.extensions } : {}),
      }).toEqual({
        label: entry.label,
        message: entry.expectedMessage,
        path: entry.expectedPath,
        ...(entry.expectedExt ? { extensions: entry.expectedExt } : {}),
      });
    }
  });

  // @behaviour GQL-ERR-012
  test.each([
    ENGINES[0],
    ENGINES[2],
  ])('$engine: resolveType, isTypeOf, custom scalar serialize, list rejections, sync/async generators, and withArgs throwing a revoked Proxy', async ({
    compiledExecution,
  }) => {
    const BadScalar = new GraphQLScalarType({
      name: 'BadScalar',
      serialize: () => {
        throw revocable.proxy;
      },
    });
    const CheckedObj = new GraphQLObjectType({
      name: 'CheckedObj',
      isTypeOf: () => {
        throw revocable.proxy;
      },
      fields: { name: { type: GraphQLString } },
    });
    const GoodObj = new GraphQLObjectType({
      name: 'GoodObj',
      fields: { name: { type: GraphQLString } },
    });
    const BadUnion = new GraphQLUnionType({
      name: 'BadUnion',
      types: [GoodObj],
      resolveType: () => {
        throw revocable.proxy;
      },
    });
    const throwingSchema = {
      '~standard': {
        version: 1 as const,
        vendor: 'test',
        validate: () => {
          throw revocable.proxy;
        },
      },
    };
    const asyncThrowingSchema = {
      '~standard': {
        version: 1 as const,
        vendor: 'test',
        validate: async () => {
          throw revocable.proxy;
        },
      },
    };
    const execSchema = new GraphQLSchema({
      query: new GraphQLObjectType({
        name: 'Query',
        fields: {
          ok: { type: GraphQLString, resolve: () => 'fine' },
          unionField: { type: BadUnion, resolve: () => ({ name: 'x' }) },
          isTypeOfField: { type: CheckedObj, resolve: () => ({ name: 'x' }) },
          scalarField: { type: BadScalar, resolve: () => 'raw' },
          listRejected: {
            type: new GraphQLList(GraphQLString),
            resolve: () => ['ok', Promise.reject(revocable.proxy), 'still-ok'],
          },
          syncGen: {
            type: new GraphQLList(GraphQLString),
            resolve: () =>
              (function* () {
                yield 'first';
                throw revocable.proxy;
              })(),
          },
          badSyncIter: {
            type: new GraphQLList(GraphQLString),
            resolve: () => ({
              [Symbol.iterator]() {
                throw revocable.proxy;
              },
            }),
          },
          syncDoneThrows: {
            type: new GraphQLList(GraphQLString),
            resolve: () => ({
              [Symbol.iterator]: () => ({
                next: () => ({
                  get done(): boolean {
                    throw revocable.proxy;
                  },
                  value: undefined,
                }),
              }),
            }),
          },
          syncValueThrows: {
            type: new GraphQLList(GraphQLString),
            resolve: () => ({
              [Symbol.iterator]: () => ({
                next: () => ({
                  done: false,
                  get value(): unknown {
                    throw revocable.proxy;
                  },
                }),
              }),
            }),
          },
          asyncGen: {
            type: new GraphQLList(GraphQLString),
            resolve: () =>
              (async function* () {
                yield 'first';
                throw revocable.proxy;
              })(),
          },
          badAsyncIter: {
            type: new GraphQLList(GraphQLString),
            resolve: () => ({
              [Symbol.asyncIterator]() {
                throw revocable.proxy;
              },
            }),
          },
          asyncDoneThrows: {
            type: new GraphQLList(GraphQLString),
            resolve: () => ({
              [Symbol.asyncIterator]: () => ({
                next: async () => ({
                  get done(): boolean {
                    throw revocable.proxy;
                  },
                  value: undefined,
                }),
              }),
            }),
          },
          asyncValueThrows: {
            type: new GraphQLList(GraphQLString),
            resolve: () => ({
              [Symbol.asyncIterator]: () => ({
                next: async () => ({
                  done: false,
                  get value(): unknown {
                    throw revocable.proxy;
                  },
                }),
              }),
            }),
          },
          asyncReturnThrows: {
            type: new GraphQLList(new GraphQLNonNull(GraphQLString)),
            resolve: () => ({
              [Symbol.asyncIterator]: () => {
                let yielded = false;
                return {
                  next: async () => {
                    if (yielded) {
                      return { done: true as const, value: undefined };
                    }
                    yielded = true;
                    return { done: false as const, value: null };
                  },
                  return: () => {
                    throw revocable.proxy;
                  },
                };
              },
            }),
          },
          asyncProxyIter: {
            type: new GraphQLList(GraphQLString),
            resolve: async () =>
              new Proxy(
                {},
                {
                  get() {
                    throw revocable.proxy;
                  },
                }
              ),
          },
          listBadItem: {
            type: new GraphQLList(new GraphQLList(GraphQLString)),
            resolve: () => [['ok'], revocable.proxy],
          },
          withArgsSync: {
            type: GraphQLString,
            args: { x: { type: GraphQLString } },
            resolve: withArgs(throwingSchema, () => 'never'),
          },
          withArgsAsync: {
            type: GraphQLString,
            args: { x: { type: GraphQLString } },
            resolve: withArgs(asyncThrowingSchema, () => 'never'),
          },
        },
      }),
    });

    await using app = await startApp({
      routes: [graphql({ schema: execSchema, explorer: false, compiledExecution })],
      config: { development: false },
    });

    const { status, body } = await send(
      app,
      '{ ok unionField { ... on GoodObj { name } } isTypeOfField { name } scalarField listRejected syncGen badSyncIter syncDoneThrows syncValueThrows asyncGen badAsyncIter asyncDoneThrows asyncValueThrows asyncReturnThrows asyncProxyIter listBadItem withArgsSync(x: "a") withArgsAsync(x: "a") }'
    );

    expect(status).toBe(200);
    expect(body.data).toEqual({
      ok: 'fine',
      unionField: null,
      isTypeOfField: null,
      scalarField: null,
      listRejected: ['ok', null, 'still-ok'],
      syncGen: null,
      badSyncIter: null,
      syncDoneThrows: null,
      syncValueThrows: null,
      asyncGen: null,
      badAsyncIter: null,
      asyncDoneThrows: null,
      asyncValueThrows: null,
      asyncReturnThrows: null,
      asyncProxyIter: null,
      listBadItem: [['ok'], null],
      withArgsSync: null,
      withArgsAsync: null,
    });
    // graphql@16's `execute()` does not complete async iterables on list fields (it fails the field
    // with "Expected Iterable" instead of iterating); the compiled plan and graphql@17+ iterate them.
    const executeRejectsAsyncIterables = !compiledExecution && GRAPHQL_MAJOR < 17;
    const asyncIterableFields = new Set([
      'asyncDoneThrows',
      'asyncGen',
      'asyncReturnThrows',
      'asyncValueThrows',
      'badAsyncIter',
    ]);
    const expectedPaths: (string | number)[][] = [
      ['asyncDoneThrows'],
      ['asyncGen'],
      ['asyncProxyIter'],
      executeRejectsAsyncIterables ? ['asyncReturnThrows'] : ['asyncReturnThrows', 0],
      ['asyncValueThrows'],
      ['badAsyncIter'],
      ['badSyncIter'],
      ['isTypeOfField'],
      ['listBadItem', 1],
      ['listRejected', 1],
      ['scalarField'],
      ['syncDoneThrows'],
      ['syncGen'],
      ['syncValueThrows'],
      ['unionField'],
      ['withArgsAsync'],
      ['withArgsSync'],
    ];
    expect(sortedPaths(body)).toEqual(expectedPaths);
    for (const err of body.errors ?? []) {
      const field = String(err.path?.[0] ?? '');
      if (executeRejectsAsyncIterables && asyncIterableFields.has(field)) {
        expect(err.message).toBe(`Expected Iterable, but did not find one for field "Query.${field}".`);
        expect(err.extensions).toBeUndefined();
      } else {
        expect({ message: err.message, extensions: err.extensions }).toEqual({
          message: 'Unexpected error.',
          extensions: { code: 'INTERNAL_SERVER_ERROR' },
        });
      }
    }
  });

  // @behaviour GQL-ERR-012
  test.each([
    ENGINES[0],
    ENGINES[2],
  ])('$engine: Federation _entities resolveReference throwing or rejecting with a revoked Proxy or throwing-getter Error', async ({
    compiledExecution,
  }) => {
    const throwingMessageErr = Object.defineProperty(new Error('secret entity'), 'message', {
      get: fail('entity message'),
    });
    const UserEntity = object({
      name: 'User',
      keys: 'id',
      schema: z.object({
        id: gqlId(z.string()),
        name: z.string(),
      }),
      resolveReference: ({ ref }) => {
        if (ref.id === 'sync-proxy') {
          throw revocable.proxy;
        }
        if (ref.id === 'async-proxy') {
          return Promise.reject(revocable.proxy);
        }
        if (ref.id === 'throwing-err') {
          throw throwingMessageErr;
        }
        if (ref.id === 'primitive') {
          return 'not-an-object' as unknown as { id: string; name: string };
        }
        return { id: String(ref.id), name: `User-${String(ref.id)}` };
      },
    });
    const fedSchema = createSchema({
      federation: true,
      objects: [UserEntity],
      query: {
        ping: query({ output: z.string(), handler: () => 'pong' }),
      },
    });

    await using app = await startApp({
      routes: [graphql({ schema: fedSchema, explorer: false, compiledExecution })],
      config: { development: false },
    });

    const { status, body } = await send(
      app,
      'query ($reps: [_Any!]!) { _entities(representations: $reps) { ... on User { id name } } }',
      {
        reps: [
          { __typename: 'User', id: 'good' },
          { __typename: 'User', id: 'sync-proxy' },
          { __typename: 'User', id: 'async-proxy' },
          { __typename: 'User', id: 'throwing-err' },
          { __typename: 'User', id: 'primitive' },
        ],
      }
    );

    expect(status).toBe(200);
    expect(body.data).toEqual({
      _entities: [{ id: 'good', name: 'User-good' }, null, null, null, null],
    });
    expect(sortedPaths(body)).toEqual([
      ['_entities', 1],
      ['_entities', 2],
      ['_entities', 3],
      ['_entities', 4],
    ]);
    const byIndex = new Map((body.errors ?? []).map((e) => [e.path?.[1], e]));
    for (const idx of [1, 2, 3]) {
      expect(byIndex.get(idx)).toMatchObject({
        message: 'Unexpected error.',
        path: ['_entities', idx],
        extensions: { code: 'INTERNAL_SERVER_ERROR' },
      });
    }
    expect(byIndex.get(4)?.message).toContain('Abstract type "_Entity"');
  });

  // @behaviour GQL-ERR-012
  test('GET request where formatError throws a revoked Proxy or throwing inspect returns clean 500 without uncaught rejection', async () => {
    const inspectBoom = {
      [Symbol.for('nodejs.util.inspect.custom')]: fail('inspect'),
    };
    const boomSchema = new GraphQLSchema({
      query: new GraphQLObjectType({
        name: 'Query',
        fields: {
          boom: {
            type: GraphQLString,
            resolve: () => {
              throw new Error('trigger formatError');
            },
          },
        },
      }),
    });

    for (const badFormatThrow of [revocable.proxy, inspectBoom] as unknown[]) {
      probe.make = () => badFormatThrow;
      await using app = await startApp({
        routes: [
          graphql({
            schema: boomSchema,
            explorer: false,
            formatError: raise,
          }),
        ],
        config: { development: false },
      });

      const res = await app.fetch('/graphql?query=%7Bboom%7D', {
        method: 'GET',
        headers: { accept: 'application/graphql-response+json' },
      });
      expect(res.status).toBe(500);
      expect(await res.json()).toEqual({ errors: [{ message: 'Internal server error' }] });
    }
  });

  // @behaviour GQL-ERR-010 GQL-ERR-012
  test.each([
    ENGINES[0],
    ENGINES[2],
  ])('$engine: custom scalar parseLiteral and parseValue throwing unreadable Proxies or throwing-getter Errors never return 500 or leak trap messages in production', async ({
    compiledExecution,
  }) => {
    let scalarThrow: unknown = revocable.proxy;
    const HostileScalar = new GraphQLScalarType({
      name: 'HostileScalar',
      serialize: (v) => v,
      parseValue: () => {
        throw scalarThrow;
      },
      parseLiteral: () => {
        throw scalarThrow;
      },
    });
    const scalarSchema = new GraphQLSchema({
      query: new GraphQLObjectType({
        name: 'Query',
        fields: {
          echo: {
            type: GraphQLString,
            args: { value: { type: HostileScalar } },
            resolve: () => 'echoed',
          },
        },
      }),
    });

    await using app = await startApp({
      routes: [graphql({ schema: scalarSchema, explorer: false, compiledExecution })],
      config: { development: false },
    });

    const SECRET_MARKER = 'INTERNAL_TRAP_SECRET_12345';
    const hostileThrows: Array<{ label: string; value: unknown }> = [
      { label: 'revoked Proxy', value: revocable.proxy },
      {
        label: 'Error with throwing message getter',
        value: Object.defineProperty(new Error('outer'), 'message', {
          get() {
            throw new Error(SECRET_MARKER);
          },
        }),
      },
      {
        label: 'Proxy with throwing get trap',
        value: new Proxy(
          {},
          {
            get() {
              throw new Error(SECRET_MARKER);
            },
          }
        ),
      },
      {
        label: 'Error whose message is a Symbol',
        value: Object.defineProperty(new Error('outer'), 'message', { value: Symbol(SECRET_MARKER) }),
      },
    ];

    for (const { label, value } of hostileThrows) {
      scalarThrow = value;

      // parseLiteral path (during validate())
      const lit = await send(app, '{ echo(value: "bad") }');
      expect({ label, kind: 'literal', status: lit.status, message: lit.body.errors?.[0]?.message }).toEqual({
        label,
        kind: 'literal',
        status: 400,
        message: 'Argument "value" has invalid value.',
      });
      expect(JSON.stringify(lit.body)).not.toContain(SECRET_MARKER);

      // parseValue path (during getVariableValues())
      const variable = await send(app, 'query ($value: HostileScalar) { echo(value: $value) }', { value: 'bad' });
      expect({ label, kind: 'variable', status: variable.status, message: variable.body.errors?.[0]?.message }).toEqual(
        {
          label,
          kind: 'variable',
          status: 400,
          message: 'Variable "$value" got invalid value.',
        }
      );
      expect(JSON.stringify(variable.body)).not.toContain(SECRET_MARKER);
    }

    // Custom scalar parseLiteral throwing a GraphQLError with unserializable extensions returns 400 (not 500)
    scalarThrow = new GraphQLError('custom scalar rejection', {
      extensions: { code: 'SCALAR_BAD', bad: revocable.proxy },
    });
    const badExtLit = await send(app, '{ echo(value: "bad-ext") }');
    expect({
      status: badExtLit.status,
      message: badExtLit.body.errors?.[0]?.message,
      extensions: badExtLit.body.errors?.[0]?.extensions,
    }).toEqual({
      status: 400,
      message: 'custom scalar rejection',
      extensions: { code: 'SCALAR_BAD' },
    });
  });
});
