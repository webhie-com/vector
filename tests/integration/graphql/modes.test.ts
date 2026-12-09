// GraphQL in production vs development, through a real server started by Vector (docs/graphql.md:
// Options Reference, Error Mapping and Production Security Checklist; docs/configuration.md
// `development`). `introspection`, `maskErrors` and `explorer` default to `'development'`: on in
// development, off outside it. Development is the app's `development` option, else
// `NODE_ENV === 'development'` (unset is production). Error mapping runs on both engines.
// The CI graphql@16 job runs this file too.
import { describe, expect, test } from 'bun:test';
import {
  type ASTVisitor,
  GraphQLEnumType,
  GraphQLError,
  GraphQLNonNull,
  GraphQLObjectType,
  GraphQLScalarType,
  GraphQLSchema,
  GraphQLString,
  Kind,
  type ValidationContext,
} from 'graphql';
import {
  AuthenticationError,
  ConfigurationError,
  RouteNotFoundError,
  ServerError,
  ValidationError,
  VectorError,
} from '../../../src/errors/index';
import { graphql } from '../../../src/graphql/index';
import { APIError } from '../../../src/index';
import { startApp, type TestApp } from '../../harness';

const GQL = 'application/graphql-response+json';
const MASKED = 'Unexpected error.';

const ENGINES = [
  { engine: 'compiled plan', compiledExecution: true },
  { engine: 'graphql-js execute()', compiledExecution: false },
] as const;

const MODES = [
  { mode: 'development', development: true },
  { mode: 'production', development: false },
] as const;

interface GraphQLErrorBody {
  message: string;
  path?: (string | number)[];
  extensions?: Record<string, unknown>;
}

interface GraphQLBody {
  data?: Record<string, unknown> | null;
  errors?: GraphQLErrorBody[];
}

/** Run `fn` with `NODE_ENV` set to `value` (deleted for `undefined`), restoring it afterwards. */
async function withNodeEnv(value: string | undefined, fn: () => Promise<void>): Promise<void> {
  const previous = process.env.NODE_ENV;
  if (value === undefined) delete process.env.NODE_ENV;
  else process.env.NODE_ENV = value;
  try {
    await fn();
  } finally {
    if (previous === undefined) delete process.env.NODE_ENV;
    else process.env.NODE_ENV = previous;
  }
}

/** What `fail(kind:)` throws, by kind (set per test). */
let thrown: Record<string, () => unknown> = {};

const Color = new GraphQLEnumType({ name: 'Color', values: { RED: {}, GREEN: {} } });
const schema = new GraphQLSchema({
  query: new GraphQLObjectType({
    name: 'Query',
    fields: {
      hello: { type: GraphQLString, resolve: () => 'world' },
      fail: {
        type: GraphQLString,
        args: { kind: { type: new GraphQLNonNull(GraphQLString) } },
        resolve: (_root, args: { kind: string }) => {
          const make = thrown[args.kind];
          if (!make) throw new Error(`no thrower for ${args.kind}`);
          throw make();
        },
      },
      paint: {
        type: GraphQLString,
        args: { color: { type: new GraphQLNonNull(Color) } },
        resolve: (_root, args: { color: string }) => args.color,
      },
    },
  }),
});

function post(app: TestApp, body: unknown, headers: Record<string, string> = {}) {
  return app.fetch('/graphql', {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...headers },
    body: JSON.stringify(body),
  });
}

async function send(app: TestApp, query: string, variables?: Record<string, unknown>): Promise<GraphQLBody> {
  return (await (await post(app, { query, variables })).json()) as GraphQLBody;
}

/** The single error of `fail(kind: $kind)`, which also answers `data: { fail: null }`. */
async function failWith(app: TestApp, kind: string): Promise<GraphQLErrorBody> {
  const body = await send(app, 'query($kind: String!) { fail(kind: $kind) }', { kind });
  expect(body.data).toEqual({ fail: null });
  expect(body.errors).toHaveLength(1);
  const [error] = body.errors ?? [];
  expect(error?.path).toEqual(['fail']);
  return error as GraphQLErrorBody;
}

const INTROSPECTION = '{ __schema { queryType { name } } __type(name: "Query") { name } }';

describe('introspection', () => {
  // @behaviour GQL-SEC-001
  test.each([
    { development: true, introspection: undefined, allowed: true },
    { development: false, introspection: undefined, allowed: false },
    { development: false, introspection: true, allowed: true },
    { development: true, introspection: false, allowed: false },
  ])('development: $development, introspection: $introspection -> allowed: $allowed', async ({
    development,
    introspection,
    allowed,
  }) => {
    await using app = await startApp({
      routes: [graphql({ schema, ...(introspection === undefined ? {} : { introspection }) })],
      config: { development },
    });

    const res = await post(app, { query: INTROSPECTION }, { accept: GQL });
    const body = (await res.json()) as GraphQLBody;
    if (allowed) {
      expect(res.status).toBe(200);
      expect(body).toEqual({ data: { __schema: { queryType: { name: 'Query' } }, __type: { name: 'Query' } } });
    } else {
      expect(res.status).toBe(400);
      expect(body.data).toBeUndefined();
      expect(body.errors?.map((error) => error.extensions?.code)).toEqual([
        'INTROSPECTION_DISABLED',
        'INTROSPECTION_DISABLED',
      ]);
    }
    // `__typename` is not introspection: it always works.
    expect(await send(app, '{ __typename }')).toEqual({ data: { __typename: 'Query' } });
  });

  // @behaviour GQL-SEC-001 GQL-SEC-002
  test.each(MODES)('"Did you mean" suggestions are only sent in $mode when introspection is on', async ({
    mode,
    development,
  }) => {
    await using app = await startApp({ routes: [graphql({ schema })], config: { development } });

    // Validation errors (unknown fields, one with no close match) and a variable coercion error
    // (unknown enum value).
    const validation = await send(app, '{ helo zzzzzzzz }');
    const coercion = await send(app, 'query($c: Color!) { paint(color: $c) }', { c: 'REDD' });

    const messages = [...(validation.errors ?? []), ...(coercion.errors ?? [])].map((error) => error.message);
    expect(messages).toHaveLength(3);
    expect(messages[0]).toContain('"helo"');
    expect(messages[1]).toContain('"zzzzzzzz"');
    expect(messages[2]).toContain('REDD');
    for (const message of [messages[0], messages[2]]) {
      if (mode === 'development') expect(message).toContain('Did you mean');
      else expect(message).not.toContain('Did you mean');
    }
    expect(messages[1]).not.toContain('Did you mean');

    // An enum literal with a close match next to an error with none.
    const literal = (await send(app, '{ paint(color: REDD) zzzzzzzz }')).errors?.map((error) => error.message) ?? [];
    expect(literal).toHaveLength(2);
    const enumMessage = literal.find((message) => message.includes('REDD')) ?? '';
    expect(enumMessage).not.toBe('');
    if (mode === 'development') expect(enumMessage).toContain('Did you mean');
    for (const message of mode === 'production' ? literal : []) expect(message).not.toContain('Did you mean');
  });

  // @behaviour GQL-SEC-002
  test.each(MODES)('suggestions in errors from custom validationRules are removed too ($mode)', async ({
    mode,
    development,
  }) => {
    const suggestingRule = (context: ValidationContext): ASTVisitor => ({
      Field(node) {
        if (node.name.value === 'hello') {
          context.reportError(new GraphQLError('Field "hello" is retired. Did you mean "greeting"?', { nodes: node }));
        }
      },
    });
    await using app = await startApp({
      routes: [graphql({ schema, validationRules: [suggestingRule] })],
      config: { development },
    });

    const messages = (await send(app, '{ hello zzzzzzzz }')).errors?.map((error) => error.message) ?? [];

    expect(messages).toHaveLength(2);
    expect(messages).toContain(
      mode === 'development' ? 'Field "hello" is retired. Did you mean "greeting"?' : 'Field "hello" is retired.'
    );
    expect(messages.find((message) => message.includes('"zzzzzzzz"'))).toBeDefined();
  });
});

describe('NODE_ENV and the development option', () => {
  // @behaviour GQL-SEC-004
  test('with NODE_ENV unset and development unset, the endpoint behaves as production', async () => {
    thrown = { generic: () => new Error('db password is hunter2') };
    await withNodeEnv(undefined, async () => {
      await using app = await startApp({ routes: [graphql({ schema })] });

      // Introspection off.
      const introspection = await send(app, INTROSPECTION);
      expect(introspection.errors?.[0]?.extensions?.code).toBe('INTROSPECTION_DISABLED');
      // Explorer off: a browser navigation gets no HTML.
      const page = await app.fetch('/graphql', { headers: { accept: 'text/html' } });
      expect(page.headers.get('content-type') ?? '').not.toContain('text/html');
      await page.body?.cancel();
      // Errors masked.
      expect(await failWith(app, 'generic')).toMatchObject({
        message: MASKED,
        extensions: { code: 'INTERNAL_SERVER_ERROR' },
      });
    });
  });

  // @behaviour GQL-SEC-005
  test.each([
    'production',
    'test',
    undefined,
  ])('development: true turns the development options on with NODE_ENV=%p', async (nodeEnv) => {
    thrown = { generic: () => new Error('db password is hunter2') };
    await withNodeEnv(nodeEnv, async () => {
      await using app = await startApp({ routes: [graphql({ schema })], config: { development: true } });

      expect((await send(app, INTROSPECTION)).data).toEqual({
        __schema: { queryType: { name: 'Query' } },
        __type: { name: 'Query' },
      });
      const page = await app.fetch('/graphql', { headers: { accept: 'text/html' } });
      expect(page.status).toBe(200);
      expect(page.headers.get('content-type')).toContain('text/html');
      await page.body?.cancel();
      expect((await failWith(app, 'generic')).message).toBe('db password is hunter2');
    });
  });

  // @behaviour GQL-SEC-001
  test('with development unset, NODE_ENV=development turns introspection on and development: false off', async () => {
    await withNodeEnv('development', async () => {
      await using fromEnv = await startApp({ routes: [graphql({ schema })] });
      expect((await send(fromEnv, INTROSPECTION)).errors).toBeUndefined();

      await using explicit = await startApp({ routes: [graphql({ schema })], config: { development: false } });
      expect((await send(explicit, INTROSPECTION)).errors?.[0]?.extensions?.code).toBe('INTROSPECTION_DISABLED');
    });
  });
});

/** Every `APIError` helper, plus `custom()` at both ends of the error range. */
const API_ERRORS: readonly { label: string; make: () => Response }[] = [
  ...Object.entries(APIError)
    .filter(([name]) => name !== 'custom')
    .map(([name, make]) => ({ label: `APIError.${name}()`, make: make as () => Response })),
  { label: 'APIError.custom(499)', make: () => APIError.custom(499, 'custom 499') },
  { label: 'APIError.custom(599)', make: () => APIError.custom(599, 'custom 599') },
];

const CODE_BY_STATUS: Record<number, string> = {
  400: 'BAD_REQUEST',
  401: 'UNAUTHENTICATED',
  403: 'FORBIDDEN',
  404: 'NOT_FOUND',
  409: 'CONFLICT',
  422: 'BAD_USER_INPUT',
  429: 'RATE_LIMITED',
};
const codeFor = (status: number) => CODE_BY_STATUS[status] ?? (status < 500 ? 'BAD_REQUEST' : 'INTERNAL_SERVER_ERROR');

describe.each(ENGINES)('resolver error mapping ($engine)', ({ compiledExecution }) => {
  const start = (development: boolean, options: { maskErrors?: boolean } = {}) =>
    startApp({ routes: [graphql({ schema, compiledExecution, ...options })], config: { development } });

  // @behaviour GQL-ERR-001 GQL-ERR-002 GQL-SEC-003
  test.each(MODES)('every thrown APIError maps to its code and http status ($mode)', async ({ mode, development }) => {
    thrown = Object.fromEntries(API_ERRORS.map(({ label, make }) => [label, make]));
    await using app = await start(development);

    for (const { label, make } of API_ERRORS) {
      const response = make();
      const status = response.status;
      const { message } = (await response.json()) as { message: string };
      const error = await failWith(app, label);

      expect(error.extensions, label).toEqual({ code: codeFor(status), http: { status } });
      const masked = status >= 500 && mode === 'production';
      expect(error.message, label).toBe(masked ? MASKED : message);
    }
  });

  // @behaviour GQL-ERR-003 GQL-SEC-003
  test.each(MODES)('a thrown VectorError keeps its code and field, and only 4xx messages are public ($mode)', async ({
    mode,
    development,
  }) => {
    thrown = {
      auth: () => new AuthenticationError('Session revoked'),
      validation: () => new ValidationError('Bad tenant', 'tenant'),
      notFound: () => new RouteNotFoundError('/missing'),
      server: () => new ServerError('db down'),
      config: () => new ConfigurationError('bad config'),
      noCode: () => new VectorError('no code here', '', 418),
    };
    await using app = await start(development);
    const masked = mode === 'production';

    expect(await failWith(app, 'auth')).toMatchObject({
      message: 'Session revoked',
      extensions: { code: 'AUTH_ERROR' },
    });
    expect(await failWith(app, 'validation')).toMatchObject({
      message: 'Bad tenant',
      extensions: { code: 'VALIDATION_ERROR', field: 'tenant' },
    });
    expect(await failWith(app, 'notFound')).toMatchObject({
      message: 'Route not found: /missing',
      extensions: { code: 'ROUTE_NOT_FOUND' },
    });
    expect(await failWith(app, 'server')).toMatchObject({
      message: masked ? MASKED : 'db down',
      extensions: { code: 'SERVER_ERROR' },
    });
    expect(await failWith(app, 'config')).toMatchObject({
      message: masked ? MASKED : 'bad config',
      extensions: { code: 'CONFIG_ERROR' },
    });
    expect(await failWith(app, 'noCode')).toMatchObject({
      message: 'no code here',
      extensions: { code: 'INTERNAL_SERVER_ERROR' },
    });
  });

  // @behaviour GQL-ERR-007 GQL-SEC-003
  test.each(MODES)('generic errors and non-Error throws are INTERNAL_SERVER_ERROR, masked and logged ($mode)', async ({
    mode,
    development,
  }) => {
    const enoent = Object.assign(new Error("ENOENT: no such file or directory, open '/etc/app/secret.pem'"), {
      code: 'ENOENT',
    });
    thrown = {
      generic: () => new Error('db password is hunter2'),
      enoent: () => enoent,
      string: () => 'plain string thrown',
      number: () => 42,
      nullValue: () => null,
      undefinedValue: () => undefined,
      nullPrototype: () => Object.create(null),
      unprintableFunction: () =>
        Object.assign(() => {}, {
          toString() {
            throw new Error('cannot print');
          },
        }),
      unprintable: () => ({
        toString() {
          throw new Error('cannot print');
        },
      }),
    };
    await using app = await start(development);

    for (const kind of Object.keys(thrown)) {
      const error = await failWith(app, kind);
      expect(error.extensions, kind).toEqual({ code: 'INTERNAL_SERVER_ERROR' });
      if (mode === 'production') {
        expect(error.message, kind).toBe(MASKED);
      } else {
        expect(typeof error.message, kind).toBe('string');
        expect(error.message, kind).not.toBe(MASKED);
      }
    }
    if (mode === 'development') {
      expect((await failWith(app, 'generic')).message).toBe('db password is hunter2');
      expect((await failWith(app, 'string')).message).toContain('plain string thrown');
    }
    const logged = app.logs.filter((entry) => entry.level === 'error').map((entry) => entry.text);
    expect(logged.some((text) => text.includes('hunter2'))).toBe(true);
    expect(logged.some((text) => text.includes('secret.pem'))).toBe(true);
  });

  // @behaviour GQL-SEC-003
  test('maskErrors: true masks in development, maskErrors: false unmasks in production', async () => {
    thrown = { generic: () => new Error('db password is hunter2'), server: () => APIError.internalServerError('boom') };

    await using maskedDev = await start(true, { maskErrors: true });
    expect((await failWith(maskedDev, 'generic')).message).toBe(MASKED);
    expect((await failWith(maskedDev, 'server')).message).toBe(MASKED);

    await using openProd = await start(false, { maskErrors: false });
    expect((await failWith(openProd, 'generic')).message).toBe('db password is hunter2');
    expect((await failWith(openProd, 'server')).message).toBe('boom');
  });

  // @behaviour GQL-ERR-006
  test.each(
    MODES
  )('extensions.stack and exception.stacktrace are stripped even with maskErrors: false ($mode)', async ({
    development,
  }) => {
    thrown = {
      both: () =>
        new GraphQLError('kept message', {
          extensions: {
            code: 'CUSTOM',
            stack: 'at secret.ts:1',
            exception: { stacktrace: ['at a.ts:2'], detail: 'kept' },
          },
        }),
      onlyTrace: () =>
        new GraphQLError('trace only', { extensions: { exception: { stacktrace: ['at b.ts:3'] }, retry: true } }),
      plainException: () => new GraphQLError('plain', { extensions: { exception: { detail: 'no trace' } } }),
    };
    await using app = await start(development, { maskErrors: false });

    expect(await failWith(app, 'both')).toMatchObject({
      message: 'kept message',
      extensions: { code: 'CUSTOM', exception: { detail: 'kept' } },
    });
    expect((await failWith(app, 'both')).extensions).toEqual({ code: 'CUSTOM', exception: { detail: 'kept' } });
    expect((await failWith(app, 'onlyTrace')).extensions).toEqual({ retry: true });
    expect((await failWith(app, 'plainException')).extensions).toEqual({ exception: { detail: 'no trace' } });
  });

  // The other side of GQL-ERR-010: a custom scalar that rejects a value by returning `undefined`
  // (no foreign throw) keeps graphql-js's own message, even with masking on.
  // @behaviour GQL-ERR-010
  test('a value a custom scalar rejects without throwing keeps its message in production', async () => {
    const Strict = new GraphQLScalarType({
      name: 'Strict',
      serialize: (value) => value,
      parseValue: (value) => (value === 'good' ? value : undefined),
      parseLiteral: (node) => (node.kind === Kind.STRING && node.value === 'good' ? node.value : undefined),
    });
    const strictSchema = new GraphQLSchema({
      query: new GraphQLObjectType({
        name: 'Query',
        fields: {
          check: { type: GraphQLString, args: { v: { type: Strict } }, resolve: (_root, args) => String(args.v) },
        },
      }),
    });
    await using app = await startApp({
      routes: [graphql({ schema: strictSchema, compiledExecution })],
      config: { development: false },
    });

    const literal = await send(app, '{ check(v: "bad") }');
    const variable = await send(app, 'query($v: Strict) { check(v: $v) }', { v: 'bad' });

    for (const body of [literal, variable]) {
      expect(body.data).toBeUndefined();
      expect(body.errors?.[0]?.message).toContain('"Strict"');
      expect(body.errors?.[0]?.message).not.toMatch(/has invalid value\.$|got invalid value\.$/);
    }
    expect(await send(app, '{ check(v: "good") }')).toEqual({ data: { check: 'good' } });
  });

  // A thrown Response other than an APIError: the message comes from its JSON body's `message`
  // or `error`, else its status text, else `HTTP <status>`. Untagged: an extension of GQL-ERR-002.
  test('a thrown Response takes its message from the body, the status text or the status', async () => {
    thrown = {
      errorField: () => Response.json({ error: 'quota exceeded' }, { status: 429 }),
      text: () => new Response('not json', { status: 418, statusText: 'Teapot' }),
      bare: () => new Response(null, { status: 409 }),
      consumed: () => {
        const response = new Response('{"message":"read already"}', { status: 404, statusText: 'Gone fishing' });
        void response.text();
        return response;
      },
    };
    await using app = await start(false);

    expect(await failWith(app, 'errorField')).toMatchObject({
      message: 'quota exceeded',
      extensions: { code: 'RATE_LIMITED' },
    });
    expect(await failWith(app, 'text')).toMatchObject({ message: 'Teapot', extensions: { http: { status: 418 } } });
    expect(await failWith(app, 'bare')).toMatchObject({ message: 'HTTP 409', extensions: { code: 'CONFLICT' } });
    expect(await failWith(app, 'consumed')).toMatchObject({
      message: 'Gone fishing',
      extensions: { code: 'NOT_FOUND' },
    });
  });
});
