import { describe, expect, it, spyOn } from 'bun:test';
import {
  AuthenticationError,
  ConfigurationError,
  mapErrorToResponse,
  RouteNotFoundError,
  ServerError,
  ValidationError,
  VectorError,
} from '../../../src/errors';
import {
  createGraphQLHandler,
  requireGraphqlPeer,
  resolveDevFlag,
  resolveMaskErrors,
  stripStackFromExtensions,
  toGraphQLError,
  VECTOR_DEVELOPMENT_SYMBOL,
} from '../../../src/graphql';
import { APIError } from '../../../src/http';
import { makeRouter } from '../../helpers/router';
import { UNPRINTABLE } from '../../helpers/unprintable';

const gql = requireGraphqlPeer();
const {
  GraphQLEnumType,
  GraphQLError,
  GraphQLInputObjectType,
  GraphQLInt,
  GraphQLNonNull,
  GraphQLObjectType,
  GraphQLScalarType,
  GraphQLSchema,
  GraphQLString,
  parse,
  validate,
} = gql;

const VECTOR_ERROR_SYMBOL = Symbol.for('vector-framework.error');

function throwValue(value: unknown): never {
  throw value;
}

function withNodeEnv(value: string | undefined, fn: () => void | Promise<void>): void | Promise<void> {
  const prev = process.env.NODE_ENV;
  if (value === undefined) {
    delete process.env.NODE_ENV;
  } else {
    process.env.NODE_ENV = value;
  }
  const restore = () => {
    if (prev === undefined) {
      delete process.env.NODE_ENV;
    } else {
      process.env.NODE_ENV = prev;
    }
  };
  try {
    const out = fn();
    if (out && typeof (out as Promise<void>).then === 'function') {
      return (out as Promise<void>).finally(restore);
    }
    restore();
    return out;
  } catch (err) {
    restore();
    throw err;
  }
}

describe('resolveDevFlag and resolveMaskErrors', () => {
  // @behaviour GQL-SEC-006
  it('honors explicit booleans, context VECTOR_DEVELOPMENT_SYMBOL, and fail-safe NODE_ENV fallback', () => {
    withNodeEnv(undefined, () => {
      expect(resolveDevFlag(true)).toBe(true);
      expect(resolveDevFlag(false)).toBe(false);
      expect(resolveDevFlag('development')).toBe(false);
      expect(resolveDevFlag(undefined)).toBe(false);
      expect(resolveDevFlag('development', { [VECTOR_DEVELOPMENT_SYMBOL]: true })).toBe(true);
      expect(resolveDevFlag(undefined, { [VECTOR_DEVELOPMENT_SYMBOL]: true })).toBe(true);
      expect(resolveDevFlag('development', { [VECTOR_DEVELOPMENT_SYMBOL]: 'yes' })).toBe(false);
      expect(resolveDevFlag('development', null)).toBe(false);

      expect(resolveMaskErrors(true)).toBe(true);
      expect(resolveMaskErrors(false)).toBe(false);
      expect(resolveMaskErrors('development')).toBe(true);
      expect(resolveMaskErrors(undefined)).toBe(true);
      expect(resolveMaskErrors('development', { [VECTOR_DEVELOPMENT_SYMBOL]: true })).toBe(false);
    });

    withNodeEnv('development', () => {
      expect(resolveDevFlag(false)).toBe(false);
      expect(resolveDevFlag('development')).toBe(true);
      expect(resolveDevFlag(undefined)).toBe(true);
      expect(resolveDevFlag('development', { [VECTOR_DEVELOPMENT_SYMBOL]: false })).toBe(false);

      expect(resolveMaskErrors(true)).toBe(true);
      expect(resolveMaskErrors(false)).toBe(false);
      expect(resolveMaskErrors('development')).toBe(false);
      expect(resolveMaskErrors(undefined)).toBe(false);
      expect(resolveMaskErrors('development', { [VECTOR_DEVELOPMENT_SYMBOL]: false })).toBe(true);
    });

    withNodeEnv('production', () => {
      expect(resolveDevFlag('development')).toBe(false);
      expect(resolveMaskErrors('development')).toBe(true);
      expect(resolveMaskErrors('development', { [VECTOR_DEVELOPMENT_SYMBOL]: true })).toBe(false);
    });
  });

  it('propagates VectorRouter.setDevelopmentMode() across bundle boundaries via VECTOR_DEVELOPMENT_SYMBOL', async () => {
    const errorSpy = spyOn(console, 'error').mockImplementation(() => {});
    try {
      await withNodeEnv('production', async () => {
        const schema = new GraphQLSchema({
          query: new GraphQLObjectType({
            name: 'Query',
            fields: {
              boom: {
                type: GraphQLString,
                resolve: () => {
                  throw new Error('secret internal detail');
                },
              },
            },
          }),
        });

        const { router } = makeRouter();
        router.route(
          { method: 'POST', path: '/graphql', expose: true, rawRequest: true },
          createGraphQLHandler({ schema })
        );

        router.setDevelopmentMode(false);
        const prodRes = await router.handle(
          new Request('http://localhost/graphql', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ query: '{ boom }' }),
          })
        );
        expect(prodRes.status).toBe(200);
        expect(await prodRes.json()).toMatchObject({
          data: { boom: null },
          errors: [{ message: 'Unexpected error.', extensions: { code: 'INTERNAL_SERVER_ERROR' } }],
        });

        router.setDevelopmentMode(true);
        const devRes = await router.handle(
          new Request('http://localhost/graphql', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ query: '{ boom }' }),
          })
        );
        expect(devRes.status).toBe(200);
        expect(await devRes.json()).toMatchObject({
          data: { boom: null },
          errors: [{ message: 'secret internal detail', extensions: { code: 'INTERNAL_SERVER_ERROR' } }],
        });
      });
    } finally {
      errorSpy.mockRestore();
    }
  });
});

describe('stripStackFromExtensions', () => {
  // @behaviour GQL-ERR-008
  it('removes stack and exception.stacktrace without mutating input objects', () => {
    const originalException = { stacktrace: ['at resolver.ts:1:1'], detail: 'keep-me' };
    const original = {
      code: 'CUSTOM',
      stack: 'Error: secret\n    at foo.ts:1:1',
      exception: originalException,
    };

    const stripped = stripStackFromExtensions(original);
    expect(stripped).toEqual({ code: 'CUSTOM', exception: { detail: 'keep-me' } });
    expect('stack' in stripped).toBe(false);
    expect('stacktrace' in (stripped.exception as Record<string, unknown>)).toBe(false);
    expect(original.stack).toContain('Error: secret');
    expect(originalException.stacktrace).toEqual(['at resolver.ts:1:1']);

    // Drops `exception` altogether when `stacktrace` was its only key.
    const stackOnlyException = { code: 'ONLY_STACK', exception: { stacktrace: ['at a.ts:1'] } };
    expect(stripStackFromExtensions(stackOnlyException)).toEqual({ code: 'ONLY_STACK' });
    expect(stripStackFromExtensions(undefined)).toEqual({});

    // Safely tolerates Proxies and throwing getters in extensions and nested exception objects.
    const revocable = Proxy.revocable<Record<string, unknown>>({}, {});
    revocable.revoke();
    expect(stripStackFromExtensions(revocable.proxy)).toEqual({});
    expect(
      stripStackFromExtensions(
        new Proxy(
          {},
          {
            ownKeys() {
              throw new Error('ownKeys failed');
            },
          }
        )
      )
    ).toEqual({});

    const throwingExt = {
      code: 'SAFE',
      get broken() {
        throw new Error('broken getter');
      },
      exception: {
        stacktrace: ['at secret.ts:1'],
        keep: 'yes',
        get badExcProp() {
          throw new Error('exc getter');
        },
      },
    };
    expect(stripStackFromExtensions(throwingExt)).toEqual({ code: 'SAFE', exception: { keep: 'yes' } });

    const throwingHasExc = {
      code: 'SAFE_HAS',
      exception: new Proxy(
        { stacktrace: ['at secret.ts:1'] },
        {
          has() {
            throw new Error('has failed');
          },
        }
      ),
    };
    expect(stripStackFromExtensions(throwingHasExc)).toEqual({ code: 'SAFE_HAS' });

    // Drops JSON-unserializable extension values (revoked Proxy, throwing toJSON, throwing getter without stacktrace, cycles)
    const circular: Record<string, unknown> = {};
    circular.self = circular;
    const throwingToJson = {
      toJSON() {
        throw new Error('toJSON failed');
      },
    };
    const throwingExcNoStack = Object.defineProperty({ a: 1 }, 'bar', {
      enumerable: true,
      get() {
        throw new Error('bar failed');
      },
    });
    expect(
      stripStackFromExtensions({
        code: 'KEEP',
        big: 7n,
        revoked: revocable.proxy,
        badJson: throwingToJson,
        cycle: circular,
        exception: throwingExcNoStack,
      })
    ).toEqual({ code: 'KEEP', big: 7n });

    expect(
      stripStackFromExtensions({
        code: 'KEEP_EXC',
        exception: {
          stacktrace: ['at secret.ts:1'],
          ok: 'yes',
          bad: revocable.proxy,
        },
      })
    ).toEqual({ code: 'KEEP_EXC', exception: { ok: 'yes' } });
  });
});

describe('toGraphQLError', () => {
  // @behaviour GQL-ERR-001 GQL-ERR-002
  it('maps the full APIError status table, non-JSON bodies, and already-consumed responses safely', async () => {
    const errorSpy = spyOn(console, 'error').mockImplementation(() => {});
    try {
      const cases: Array<{
        response: Response;
        expectedCode: string;
        expectedStatus: number;
        expectedMessage: string;
      }> = [
        {
          response: APIError.badRequest('bad input'),
          expectedCode: 'BAD_REQUEST',
          expectedStatus: 400,
          expectedMessage: 'bad input',
        },
        {
          response: APIError.unauthorized('login required'),
          expectedCode: 'UNAUTHENTICATED',
          expectedStatus: 401,
          expectedMessage: 'login required',
        },
        {
          response: APIError.forbidden('access denied'),
          expectedCode: 'FORBIDDEN',
          expectedStatus: 403,
          expectedMessage: 'access denied',
        },
        {
          response: APIError.notFound('user missing'),
          expectedCode: 'NOT_FOUND',
          expectedStatus: 404,
          expectedMessage: 'user missing',
        },
        {
          response: APIError.conflict('already exists'),
          expectedCode: 'CONFLICT',
          expectedStatus: 409,
          expectedMessage: 'already exists',
        },
        {
          response: APIError.unprocessableEntity('invalid email'),
          expectedCode: 'BAD_USER_INPUT',
          expectedStatus: 422,
          expectedMessage: 'invalid email',
        },
        {
          response: APIError.tooManyRequests('slow down'),
          expectedCode: 'RATE_LIMITED',
          expectedStatus: 429,
          expectedMessage: 'slow down',
        },
        {
          response: APIError.imATeapot('short and stout'),
          expectedCode: 'BAD_REQUEST',
          expectedStatus: 418,
          expectedMessage: 'short and stout',
        },
      ];

      for (const { response, expectedCode, expectedStatus, expectedMessage } of cases) {
        const mapped = await toGraphQLError(response, { maskErrors: true });
        expect(mapped.message).toBe(expectedMessage);
        expect(mapped.extensions).toEqual({
          code: expectedCode,
          http: { status: expectedStatus },
        });
      }

      // 500 APIError: masked when maskErrors: true, unmasked when maskErrors: false
      const err500Masked = await toGraphQLError(APIError.internalServerError('pg connection pool exhausted'), {
        maskErrors: true,
      });
      expect(err500Masked.message).toBe('Unexpected error.');
      expect(err500Masked.extensions).toEqual({ code: 'INTERNAL_SERVER_ERROR', http: { status: 500 } });
      expect(errorSpy).toHaveBeenCalledTimes(1);

      const err500Unmasked = await toGraphQLError(APIError.internalServerError('pg connection pool exhausted'), {
        maskErrors: false,
      });
      expect(err500Unmasked.message).toBe('pg connection pool exhausted');
      expect(err500Unmasked.extensions).toEqual({ code: 'INTERNAL_SERVER_ERROR', http: { status: 500 } });

      // Non-4xx status (e.g. 302) maps to INTERNAL_SERVER_ERROR and masks in production
      const err302 = await toGraphQLError(new Response(JSON.stringify({ message: 'redirect' }), { status: 302 }), {
        maskErrors: true,
      });
      expect(err302.message).toBe('Unexpected error.');
      expect(err302.extensions).toEqual({ code: 'INTERNAL_SERVER_ERROR', http: { status: 302 } });

      // Already-consumed Response (bodyUsed === true) must NOT throw TypeError
      const consumed = APIError.notFound('already read');
      await consumed.text();
      expect(consumed.bodyUsed).toBe(true);
      const mappedConsumed = await toGraphQLError(consumed, { maskErrors: true });
      expect(mappedConsumed.message).toBe(consumed.statusText || 'HTTP 404');
      expect(mappedConsumed.extensions).toEqual({ code: 'NOT_FOUND', http: { status: 404 } });

      // Non-JSON Response falls back to statusText or `HTTP <status>`
      const nonJsonWithStatusText = new Response('<html>bad</html>', { status: 400, statusText: 'Bad Input' });
      const mappedNonJson1 = await toGraphQLError(nonJsonWithStatusText, { maskErrors: true });
      expect(mappedNonJson1.message).toBe('Bad Input');
      expect(mappedNonJson1.extensions).toEqual({ code: 'BAD_REQUEST', http: { status: 400 } });

      const nonJsonNoStatusText = new Response('plain error', { status: 403 });
      const mappedNonJson2 = await toGraphQLError(nonJsonNoStatusText, { maskErrors: true });
      expect(mappedNonJson2.message).toBe('HTTP 403');
      expect(mappedNonJson2.extensions).toEqual({ code: 'FORBIDDEN', http: { status: 403 } });

      // JSON `{ error: string }` fallback when `message` is absent
      const errorFieldResp = new Response(JSON.stringify({ error: 'Token expired' }), {
        status: 401,
        headers: { 'content-type': 'application/json' },
      });
      const mappedErrorField = await toGraphQLError(errorFieldResp, { maskErrors: true });
      expect(mappedErrorField.message).toBe('Token expired');
      expect(mappedErrorField.extensions).toEqual({ code: 'UNAUTHENTICATED', http: { status: 401 } });
    } finally {
      errorSpy.mockRestore();
    }
  });

  // @behaviour GQL-ERR-003 GQL-ERR-004
  it('maps VectorError subclasses and cross-bundle Symbol.for("vector-framework.error") objects', async () => {
    const errorSpy = spyOn(console, 'error').mockImplementation(() => {});
    try {
      const authErr = await toGraphQLError(new AuthenticationError('Invalid session'), { maskErrors: true });
      expect(authErr.message).toBe('Invalid session');
      expect(authErr.extensions).toEqual({ code: 'AUTH_ERROR' });

      const valErrWithField = await toGraphQLError(new ValidationError('Must be an email', 'email'), {
        maskErrors: true,
      });
      expect(valErrWithField.message).toBe('Must be an email');
      expect(valErrWithField.extensions).toEqual({ code: 'VALIDATION_ERROR', field: 'email' });

      const valErrNoField = await toGraphQLError(new ValidationError('Malformed payload'), { maskErrors: true });
      expect(valErrNoField.message).toBe('Malformed payload');
      expect(valErrNoField.extensions).toEqual({ code: 'VALIDATION_ERROR' });

      const notFoundErr = await toGraphQLError(new RouteNotFoundError('/items/1'), { maskErrors: true });
      expect(notFoundErr.message).toBe('Route not found: /items/1');
      expect(notFoundErr.extensions).toEqual({ code: 'ROUTE_NOT_FOUND' });

      // ConfigurationError has statusCode: undefined -> masked when maskErrors: true
      const cfgMasked = await toGraphQLError(new ConfigurationError('Missing JWT_SECRET env var'), {
        maskErrors: true,
      });
      expect(cfgMasked.message).toBe('Unexpected error.');
      expect(cfgMasked.extensions).toEqual({ code: 'CONFIG_ERROR' });

      const cfgUnmasked = await toGraphQLError(new ConfigurationError('Missing JWT_SECRET env var'), {
        maskErrors: false,
      });
      expect(cfgUnmasked.message).toBe('Missing JWT_SECRET env var');
      expect(cfgUnmasked.extensions).toEqual({ code: 'CONFIG_ERROR' });

      // ServerError (500) -> masked when maskErrors: true
      const srvMasked = await toGraphQLError(new ServerError('Disk full at /var/db'), { maskErrors: true });
      expect(srvMasked.message).toBe('Unexpected error.');
      expect(srvMasked.extensions).toEqual({ code: 'SERVER_ERROR' });

      // Custom VectorError with non-4xx / non-integer statusCodes (200, NaN, 404.5) -> masked!
      for (const badStatus of [200, Number.NaN, 404.5]) {
        const customErr = await toGraphQLError(new VectorError('internal leak', 'CUSTOM_CODE', badStatus), {
          maskErrors: true,
        });
        expect(customErr.message).toBe('Unexpected error.');
        expect(customErr.extensions).toEqual({ code: 'CUSTOM_CODE' });
      }

      // Cross-bundle branded object (`Symbol.for('vector-framework.error')`)
      const crossBundleClient = {
        [VECTOR_ERROR_SYMBOL]: true,
        name: 'VectorError',
        code: 'CROSS_BUNDLE_403',
        message: 'Cross-bundle forbidden',
        statusCode: 403,
        field: 'scope',
      };
      const mappedCrossClient = await toGraphQLError(crossBundleClient, { maskErrors: true });
      expect(mappedCrossClient.message).toBe('Cross-bundle forbidden');
      expect(mappedCrossClient.extensions).toEqual({ code: 'CROSS_BUNDLE_403', field: 'scope' });

      const crossBundleServer = {
        [VECTOR_ERROR_SYMBOL]: true,
        name: 'VectorError',
        code: 'CROSS_BUNDLE_500',
        message: 'Cross-bundle internal secret',
        statusCode: 500,
      };
      const mappedCrossServer = await toGraphQLError(crossBundleServer, { maskErrors: true });
      expect(mappedCrossServer.message).toBe('Unexpected error.');
      expect(mappedCrossServer.extensions).toEqual({ code: 'CROSS_BUNDLE_500' });

      // Without the brand, a Vector-like name, code and 4xx status are not trusted: masked as internal.
      for (const name of ['VectorError', 'ValidationError', 'AuthenticationError']) {
        const imitation = Object.assign(new Error('imitation secret'), { name, code: 'FAKE', statusCode: 400 });
        for (const thrown of [imitation, { name, code: 'FAKE', statusCode: 400, message: 'imitation secret' }]) {
          const mapped = await toGraphQLError(thrown, { maskErrors: true });
          expect({ name, message: mapped.message, extensions: mapped.extensions }).toEqual({
            name,
            message: 'Unexpected error.',
            extensions: { code: 'INTERNAL_SERVER_ERROR' },
          });
        }
      }

      expect(errorSpy).toHaveBeenCalled();
    } finally {
      errorSpy.mockRestore();
    }
  });

  // @behaviour GQL-ERR-007
  it('masks foreign errors with .code (ENOENT, PostgresError, RedisError, raw strings) under maskErrors: true', async () => {
    const errorSpy = spyOn(console, 'error').mockImplementation(() => {});
    try {
      const enoent = Object.assign(new Error('open /etc/secret'), { code: 'ENOENT' });
      const mappedEnoent = await toGraphQLError(enoent, { maskErrors: true });
      expect(mappedEnoent.message).toBe('Unexpected error.');
      expect(mappedEnoent.extensions).toEqual({ code: 'INTERNAL_SERVER_ERROR' });
      expect(errorSpy).toHaveBeenCalledWith('GraphQL resolver error:', enoent);

      const pgPlain = { name: 'PostgresError', code: '23505', message: 'duplicate key in secret_users' };
      const mappedPgPlain = await toGraphQLError(pgPlain, { maskErrors: true });
      expect(mappedPgPlain.message).toBe('Unexpected error.');
      expect(mappedPgPlain.extensions).toEqual({ code: 'INTERNAL_SERVER_ERROR' });

      const pgError = Object.assign(new Error('duplicate key in secret_users'), {
        name: 'PostgresError',
        code: '23505',
      });
      const mappedPgError = await toGraphQLError(pgError, { maskErrors: true });
      expect(mappedPgError.message).toBe('Unexpected error.');
      expect(mappedPgError.extensions).toEqual({ code: 'INTERNAL_SERVER_ERROR' });

      const redisError = Object.assign(new Error('NOAUTH redis://user:pass@host'), {
        name: 'ReplyError',
        code: 'NOAUTH',
      });
      const mappedRedis = await toGraphQLError(redisError, { maskErrors: true });
      expect(mappedRedis.message).toBe('Unexpected error.');
      expect(mappedRedis.extensions).toEqual({ code: 'INTERNAL_SERVER_ERROR' });

      const rawStringMasked = await toGraphQLError('raw secret string', { maskErrors: true });
      expect(rawStringMasked.message).toBe('Unexpected error.');
      expect(rawStringMasked.extensions).toEqual({ code: 'INTERNAL_SERVER_ERROR' });

      // When maskErrors: false, original messages come through with INTERNAL_SERVER_ERROR and zero stack
      const mappedEnoentDev = await toGraphQLError(enoent, { maskErrors: false });
      expect(mappedEnoentDev.message).toBe('open /etc/secret');
      expect(mappedEnoentDev.extensions).toEqual({ code: 'INTERNAL_SERVER_ERROR' });
      expect(JSON.stringify(mappedEnoentDev)).not.toContain('stack');

      const rawStringUnmasked = await toGraphQLError('raw secret string', { maskErrors: false });
      expect(rawStringUnmasked.message).toBe('raw secret string');
      expect(rawStringUnmasked.extensions).toEqual({ code: 'INTERNAL_SERVER_ERROR' });
    } finally {
      errorSpy.mockRestore();
    }
  });

  // @behaviour GQL-ERR-005 GQL-ERR-009
  it('masks a built-in scalar or enum serialization error on a field path when masking is on', async () => {
    const errorSpy = spyOn(console, 'error').mockImplementation(() => {});
    try {
      const Color = new GraphQLEnumType({ name: 'Color', values: { RED: { value: 'internal-red' } } });
      const serializers: Array<[string, () => unknown]> = [
        ['String', () => GraphQLString.serialize({ passwordHash: 'scrypt$secret' })],
        ['Int', () => GraphQLInt.serialize('scrypt$secret')],
        ['Int (32-bit)', () => GraphQLInt.serialize(2 ** 40)],
        ['Float', () => gql.GraphQLFloat.serialize({ passwordHash: 'scrypt$secret' })],
        ['Boolean', () => gql.GraphQLBoolean.serialize('scrypt$secret')],
        ['ID', () => gql.GraphQLID.serialize({ passwordHash: 'scrypt$secret' })],
        ['enum', () => Color.serialize('scrypt$secret')],
      ];
      for (const [label, serialize] of serializers) {
        let rejected: unknown;
        try {
          serialize();
        } catch (error) {
          rejected = error;
        }
        expect({ label, rejected }).toEqual({ label, rejected: expect.any(GraphQLError) });
        const located = gql.locatedError(rejected, [], ['viewer', 'field']);

        const masked = await toGraphQLError(located, { maskErrors: true });
        expect({ label, message: masked.message, path: masked.path, extensions: masked.extensions }).toEqual({
          label,
          message: 'Internal server error',
          path: ['viewer', 'field'],
          extensions: { code: 'INTERNAL_SERVER_ERROR' },
        });

        const unmasked = await toGraphQLError(located, { maskErrors: false });
        expect({ label, message: unmasked.message }).toEqual({ label, message: (rejected as Error).message });

        // Without a field path it is not an execution error (input coercion reuses these messages).
        const pathless = await toGraphQLError(rejected, { maskErrors: true });
        expect({ label, message: pathless.message }).toEqual({ label, message: (rejected as Error).message });
      }
      expect(errorSpy).toHaveBeenCalledTimes(serializers.length);

      // graphql-js result-type checks embed the value too: an `isTypeOf` that rejects it, and a
      // `resolveType` that returns no type name for it, or a name the schema lacks.
      const Strict = new GraphQLObjectType({
        name: 'Strict',
        isTypeOf: () => false,
        fields: { name: { type: GraphQLString } },
      });
      const Shape = new gql.GraphQLUnionType({
        name: 'Shape',
        types: [Strict],
        resolveType: () => 7 as unknown as string,
      });
      const Lost = new gql.GraphQLUnionType({
        name: 'Lost',
        types: [Strict],
        resolveType: () => 'Missing',
      });
      const resultSchema = new GraphQLSchema({
        query: new GraphQLObjectType({
          name: 'Query',
          fields: {
            strict: { type: Strict, resolve: () => ({ passwordHash: 'scrypt$secret' }) },
            shape: { type: Shape, resolve: () => ({ passwordHash: 'scrypt$secret' }) },
            lost: { type: Lost, resolve: () => ({ passwordHash: 'scrypt$secret' }) },
          },
        }),
      });
      const result = await gql.execute({
        schema: resultSchema,
        document: parse('{ strict { name } shape { ... on Strict { name } } lost { ... on Strict { name } } }'),
      });
      const resultErrors = 'errors' in result ? (result.errors ?? []) : [];
      expect(resultErrors.map((error) => error.message)).toEqual([
        expect.stringContaining('scrypt$secret'),
        expect.stringContaining('scrypt$secret'),
        expect.stringContaining('was resolved to a type "Missing"'),
      ]);
      for (const error of resultErrors) {
        const masked = await toGraphQLError(error, { maskErrors: true });
        expect({ message: masked.message, path: masked.path, extensions: masked.extensions }).toEqual({
          message: 'Internal server error',
          path: error.path,
          extensions: { code: 'INTERNAL_SERVER_ERROR' },
        });
      }

      // A GraphQLError thrown on purpose by a resolver keeps its message, also one that only contains a
      // value-rejection message without starting like one (GQL-ERR-005).
      for (const message of ['Not allowed', 'Note: String cannot represent value: x']) {
        const deliberate = gql.locatedError(new GraphQLError(message), [], ['field']);
        expect((await toGraphQLError(deliberate, { maskErrors: true })).message).toBe(message);
      }
    } finally {
      errorSpy.mockRestore();
    }
  });
});

describe('toGraphQLError: non-Error throws and foreign GraphQLErrors', () => {
  // @behaviour GQL-ERR-007
  it('maps every non-Error thrown value to INTERNAL_SERVER_ERROR, masked or readably formatted, and logs it', async () => {
    const errorSpy = spyOn(console, 'error').mockImplementation(() => {});
    try {
      const cases: Array<[label: string, value: unknown, unmasked: string]> = [
        ['null', null, 'null'],
        ['undefined', undefined, 'undefined'],
        ['number', 42, '42'],
        ['NaN', Number.NaN, 'NaN'],
        ['boolean', false, 'false'],
        ['bigint', 10n, '10'],
        ['symbol', Symbol('secret'), 'Symbol(secret)'],
        ['string', 'raw secret', 'raw secret'],
        ['plain object', { secret: true }, '[object Object]'],
        ['null-prototype object', Object.create(null), '[Object: null prototype]'],
        ['function', Object.assign(() => {}, { toString: () => 'fn text' }), 'fn text'],
        [
          'function whose toString throws',
          Object.assign(() => {}, {
            toString() {
              throw new Error('no string');
            },
          }),
          'function',
        ],
      ];
      for (const [label, value, unmasked] of cases) {
        errorSpy.mockClear();
        const masked = await toGraphQLError(value, { maskErrors: true });
        expect({ label, message: masked.message, extensions: masked.extensions }).toEqual({
          label,
          message: 'Unexpected error.',
          extensions: { code: 'INTERNAL_SERVER_ERROR' },
        });
        expect(errorSpy).toHaveBeenCalledWith('GraphQL resolver error:', value);

        const revealed = await toGraphQLError(value, { maskErrors: false });
        expect({ label, message: revealed.message, extensions: revealed.extensions }).toEqual({
          label,
          message: unmasked,
          extensions: { code: 'INTERNAL_SERVER_ERROR' },
        });
      }
    } finally {
      errorSpy.mockRestore();
    }
  });

  // @behaviour GQL-ERR-007 GQL-ERR-012
  it('maps a value that throws when read like any other unexpected throw, revealing the HTTP development message', async () => {
    const errorSpy = spyOn(console, 'error').mockImplementation(() => {});
    try {
      for (const { label, value } of UNPRINTABLE) {
        const http = (await mapErrorToResponse(value, { development: true }).json()) as { message: string };
        const masked = await toGraphQLError(value, { maskErrors: true });
        const revealed = await toGraphQLError(value, { maskErrors: false });
        expect({
          label,
          masked: [masked.message, masked.extensions],
          revealed: [revealed.message, revealed.extensions],
        }).toEqual({
          label,
          masked: ['Unexpected error.', { code: 'INTERNAL_SERVER_ERROR' }],
          revealed: [http.message, { code: 'INTERNAL_SERVER_ERROR' }],
        });
      }

      // graphql-js can locate an Error whose `name` getter throws: it arrives as a GraphQLError's
      // originalError, with the field's `path` from a resolver and without one from input coercion.
      const nameThrows = Object.defineProperty(new Error('hidden'), 'name', {
        get() {
          throw new Error('name failed');
        },
      });
      for (const path of [['field'], undefined]) {
        const mapped = await toGraphQLError(new GraphQLError('hidden', { originalError: nameThrows, path }), {
          maskErrors: false,
        });
        expect({ message: mapped.message, path: mapped.path, extensions: mapped.extensions }).toEqual({
          message: 'hidden',
          path,
          extensions: { code: 'INTERNAL_SERVER_ERROR' },
        });
      }
    } finally {
      errorSpy.mockRestore();
    }
  });

  // @behaviour GQL-ERR-005
  it('treats a GraphQLError from another graphql-js copy (same name and tag) as a GraphQLError', async () => {
    // A second graphql-js instance (e.g. a nested node_modules copy) has its own GraphQLError class,
    // so `instanceof` fails; its name and Symbol.toStringTag still identify it.
    class ForeignGraphQLError extends Error {
      override name = 'GraphQLError';
      readonly extensions = { code: 'FOREIGN_CODE', stack: 'at secret.ts:1' };
      readonly originalError = undefined;
      get [Symbol.toStringTag](): string {
        return 'GraphQLError';
      }
    }
    const errorSpy = spyOn(console, 'error').mockImplementation(() => {});
    try {
      const foreign = new ForeignGraphQLError('Deliberate rejection');
      expect(foreign instanceof GraphQLError).toBe(false);
      const mapped = await toGraphQLError(foreign, { maskErrors: true });
      expect(mapped.message).toBe('Deliberate rejection');
      expect(mapped.extensions).toEqual({ code: 'FOREIGN_CODE' });
      expect(errorSpy).not.toHaveBeenCalled();

      // A plain Error that only imitates the name (no tag) is an unexpected error.
      const imitation = Object.assign(new Error('imitation secret'), { name: 'GraphQLError' });
      expect((await toGraphQLError(imitation, { maskErrors: true })).message).toBe('Unexpected error.');
    } finally {
      errorSpy.mockRestore();
    }
  });

  // @behaviour GQL-ERR-012
  it('handles VectorError, GraphQLError, and Response instances with throwing getters or Proxy traps cleanly', async () => {
    const errorSpy = spyOn(console, 'error').mockImplementation(() => {});
    const fail = (what: string) => () => {
      throw new Error(`${what} failed`);
    };
    try {
      // 1. VectorError with throwing statusCode/code/message/field getters and Proxy(VectorError)
      for (const prop of ['statusCode', 'code', 'message', 'field'] as const) {
        const err = new ValidationError('secret detail', 'email');
        Object.defineProperty(err, prop, { get: fail(prop) });
        const masked = await toGraphQLError(err, { maskErrors: true });
        expect({ prop, message: masked.message, extensions: masked.extensions }).toEqual({
          prop,
          message: 'Unexpected error.',
          extensions: { code: 'INTERNAL_SERVER_ERROR' },
        });
        const revealed = await toGraphQLError(err, { maskErrors: false });
        expect(revealed.extensions).toEqual({ code: 'INTERNAL_SERVER_ERROR' });
        expect(revealed.message).toBe(prop === 'message' ? '[Object]' : 'secret detail');
      }
      const proxiedVector = new Proxy(new ValidationError('secret detail', 'email'), { get: fail('get') });
      expect((await toGraphQLError(proxiedVector, { maskErrors: true })).message).toBe('Unexpected error.');
      expect((await toGraphQLError(proxiedVector, { maskErrors: false })).message).toBe('[Object]');

      // VectorError with non-string, non-undefined message
      const symVector = new ValidationError('ok', 'f');
      Object.defineProperty(symVector, 'message', { value: Symbol('sym-msg') });
      expect((await toGraphQLError(symVector, { maskErrors: true })).message).toBe('Symbol(sym-msg)');

      // 2. GraphQLError (with and without path) with throwing getters and throwing extensions
      for (const path of [['field'], undefined] as const) {
        const throwingOrig = new GraphQLError('domain', { path });
        Object.defineProperty(throwingOrig, 'originalError', { get: fail('originalError') });
        const mappedOrig = await toGraphQLError(throwingOrig, { maskErrors: true });
        expect({ path, message: mappedOrig.message, mappedPath: mappedOrig.path, ext: mappedOrig.extensions }).toEqual({
          path,
          message: 'Unexpected error.',
          mappedPath: path,
          ext: { code: 'INTERNAL_SERVER_ERROR' },
        });

        const throwingMsg = new GraphQLError('domain', { path });
        Object.defineProperty(throwingMsg, 'message', { get: fail('message') });
        const mappedMsg = await toGraphQLError(throwingMsg, { maskErrors: true });
        expect({ path, message: mappedMsg.message, mappedPath: mappedMsg.path, ext: mappedMsg.extensions }).toEqual({
          path,
          message: 'Unexpected error.',
          mappedPath: path,
          ext: { code: 'INTERNAL_SERVER_ERROR' },
        });

        const throwingExt = new GraphQLError('domain', { path });
        Object.defineProperty(throwingExt, 'extensions', { get: fail('extensions') });
        const mappedExt = await toGraphQLError(throwingExt, { maskErrors: true });
        expect({ path, message: mappedExt.message, mappedPath: mappedExt.path, ext: mappedExt.extensions }).toEqual({
          path,
          message: 'domain',
          mappedPath: path,
          ext: {},
        });

        const throwingNodes = new GraphQLError('domain', { path });
        Object.defineProperty(throwingNodes, 'nodes', { get: fail('nodes') });
        Object.defineProperty(throwingNodes, 'source', { get: fail('source') });
        Object.defineProperty(throwingNodes, 'positions', { get: fail('positions') });
        const mappedNodes = await toGraphQLError(throwingNodes, { maskErrors: true });
        expect({ path, message: mappedNodes.message, mappedPath: mappedNodes.path }).toEqual({
          path,
          message: 'domain',
          mappedPath: path,
        });
      }

      // GraphQLError whose `path` getter throws (both pure with output-value msg and with NonErrorThrown(undefined))
      const throwingPathOutput = new GraphQLError('String cannot represent value: secret');
      Object.defineProperty(throwingPathOutput, 'path', { get: fail('path') });
      expect((await toGraphQLError(throwingPathOutput, { maskErrors: true })).message).toBe('Internal server error');

      const throwingPathUndef = new GraphQLError('wrap', {
        originalError: Object.assign(new Error('Unexpected error value: undefined'), {
          name: 'NonErrorThrown',
          thrownValue: undefined,
        }),
      });
      Object.defineProperty(throwingPathUndef, 'path', { get: fail('path') });
      expect((await toGraphQLError(throwingPathUndef, { maskErrors: true })).message).toBe('Unexpected error.');

      // GraphQLError whose `nodes` returns a hostile Proxy that throws inside `new GraphQLError()`
      const hostileNodes = new GraphQLError('domain', { path: ['field'] });
      Object.defineProperty(hostileNodes, 'nodes', {
        value: [new Proxy({}, { get: fail('node.loc') })],
      });
      const mappedHostileNodes = await toGraphQLError(hostileNodes, { maskErrors: true });
      expect(mappedHostileNodes.message).toBe('domain');
      expect(mappedHostileNodes.path).toEqual(['field']);

      // GraphQLError whose `path` contains a revoked Proxy or only invalid segments
      const revPath = Proxy.revocable({}, {});
      revPath.revoke();
      const mixedPath = new GraphQLError('domain', { path: ['field', revPath.proxy as unknown as string] });
      expect((await toGraphQLError(mixedPath, { maskErrors: true })).path).toEqual(['field']);
      const onlyBadPath = new GraphQLError('domain', { path: [revPath.proxy as unknown as string] });
      expect((await toGraphQLError(onlyBadPath, { maskErrors: true })).path).toBeUndefined();

      // 3. Response: Object.create(Response.prototype), Proxy(Response), and throwing status/statusText/bodyUsed
      const fakeResponse = Object.create(Response.prototype) as Response;
      const proxiedResponse = new Proxy(new Response('secret', { status: 400 }), { get: fail('get') });
      const throwingStatus = Object.defineProperty(new Response('secret', { status: 400 }), 'status', {
        get: fail('status'),
      });
      for (const badResponse of [fakeResponse, proxiedResponse, throwingStatus]) {
        const masked = await toGraphQLError(badResponse, { maskErrors: true });
        expect(masked.message).toBe('Unexpected error.');
        expect(masked.extensions).toEqual({ code: 'INTERNAL_SERVER_ERROR' });
      }

      const throwingStatusText = Object.defineProperty(new Response('plain', { status: 400 }), 'statusText', {
        get: fail('statusText'),
      });
      const mappedStatusText = await toGraphQLError(throwingStatusText, { maskErrors: true });
      expect(mappedStatusText.message).toBe('HTTP 400');
      expect(mappedStatusText.extensions).toEqual({ code: 'BAD_REQUEST', http: { status: 400 } });

      const throwingBodyUsed = Object.defineProperty(
        new Response('plain', { status: 403, statusText: 'No Access' }),
        'bodyUsed',
        { get: fail('bodyUsed') }
      );
      const mappedBodyUsed = await toGraphQLError(throwingBodyUsed, { maskErrors: true });
      expect(mappedBodyUsed.message).toBe('No Access');
      expect(mappedBodyUsed.extensions).toEqual({ code: 'FORBIDDEN', http: { status: 403 } });
    } finally {
      errorSpy.mockRestore();
    }
  });

  // @behaviour GQL-ERR-012
  it('survives a thrown value with a throwing nodejs.util.inspect.custom without mocking console.error', async () => {
    const inspectBoom = {
      [Symbol.for('nodejs.util.inspect.custom')]() {
        throw new Error('custom inspect exploded');
      },
      toString() {
        return 'custom-inspect-value';
      },
    };
    const masked = await toGraphQLError(inspectBoom, { maskErrors: true });
    expect(masked.message).toBe('Unexpected error.');
    expect(masked.extensions).toEqual({ code: 'INTERNAL_SERVER_ERROR' });

    const revealed = await toGraphQLError(inspectBoom, { maskErrors: false });
    expect(revealed.message).toBe('custom-inspect-value');
    expect(revealed.extensions).toEqual({ code: 'INTERNAL_SERVER_ERROR' });
  });
});

describe('createGraphQLHandler error mapping integration', () => {
  function buildErrorSchema() {
    return new GraphQLSchema({
      query: new GraphQLObjectType({
        name: 'Query',
        fields: {
          ok: {
            type: GraphQLString,
            resolve: () => 'still-works',
          },
          apiNotFound: {
            type: GraphQLString,
            resolve: () => {
              throw APIError.notFound('Item 42 missing');
            },
          },
          apiInternal: {
            type: GraphQLString,
            resolve: () => {
              throw APIError.internalServerError('upstream secret');
            },
          },
          vectorValidation: {
            type: GraphQLString,
            resolve: () => {
              throw new ValidationError('Invalid slug', 'slug');
            },
          },
          crossBundleVector: {
            type: GraphQLString,
            resolve: () =>
              throwValue({
                [VECTOR_ERROR_SYMBOL]: true,
                code: 'TENANT_BLOCKED',
                message: 'Tenant suspended',
                statusCode: 403,
              }),
          },
          enoent: {
            type: GraphQLString,
            resolve: () => {
              throw Object.assign(new Error('open /etc/secret'), { code: 'ENOENT' });
            },
          },
          pgPlain: {
            type: GraphQLString,
            resolve: () =>
              throwValue({
                name: 'PostgresError',
                code: '23505',
                message: 'duplicate key in secret_users',
              }),
          },
          userGraphQLError: {
            type: GraphQLString,
            resolve: () => {
              throw new GraphQLError('Domain rejection', {
                extensions: {
                  code: 'DOMAIN_REJECTED',
                  stack: 'Error: leaked stack\n  at secret.ts:10',
                  exception: {
                    stacktrace: ['Error: leaked stacktrace', 'at secret.ts:10'],
                    hint: 'keep-this',
                  },
                },
              });
            },
          },
        },
      }),
    });
  }

  // @behaviour GQL-ERR-005 GQL-ERR-006
  it('keeps HTTP 200 with sibling fields resolved, preserves path/locations, masks unexpected errors, and logs original', async () => {
    const schema = buildErrorSchema();
    const errorSpy = spyOn(console, 'error').mockImplementation(() => {});

    try {
      for (const compiledExecution of [true, false]) {
        errorSpy.mockClear();
        const handler = createGraphQLHandler({ schema, maskErrors: true, compiledExecution });

        const res = await handler({
          request: new Request('http://localhost/graphql', {
            method: 'POST',
            headers: { 'content-type': 'application/json', accept: 'application/graphql-response+json' },
            body: JSON.stringify({
              query:
                '{ ok apiNotFound apiInternal vectorValidation crossBundleVector enoent pgPlain userGraphQLError }',
            }),
          }),
        });

        // HTTP status MUST remain 200 whenever `data` is present (never promoted from extensions.http.status)
        expect(res.status).toBe(200);
        const body = (await res.json()) as {
          data: Record<string, unknown>;
          errors: Array<{
            message: string;
            path?: readonly (string | number)[];
            locations?: readonly { line: number; column: number }[];
            extensions?: Record<string, unknown>;
          }>;
        };

        expect(body.data).toEqual({
          ok: 'still-works',
          apiNotFound: null,
          apiInternal: null,
          vectorValidation: null,
          crossBundleVector: null,
          enoent: null,
          pgPlain: null,
          userGraphQLError: null,
        });

        const byField = new Map(body.errors.map((e) => [String(e.path?.[0]), e]));

        expect(byField.get('apiNotFound')).toMatchObject({
          message: 'Item 42 missing',
          path: ['apiNotFound'],
          extensions: { code: 'NOT_FOUND', http: { status: 404 } },
        });
        expect(byField.get('apiNotFound')?.locations?.length).toBeGreaterThan(0);

        expect(byField.get('apiInternal')).toMatchObject({
          message: 'Unexpected error.',
          path: ['apiInternal'],
          extensions: { code: 'INTERNAL_SERVER_ERROR', http: { status: 500 } },
        });

        expect(byField.get('vectorValidation')).toMatchObject({
          message: 'Invalid slug',
          path: ['vectorValidation'],
          extensions: { code: 'VALIDATION_ERROR', field: 'slug' },
        });

        expect(byField.get('crossBundleVector')).toMatchObject({
          message: 'Tenant suspended',
          path: ['crossBundleVector'],
          extensions: { code: 'TENANT_BLOCKED' },
        });

        expect(byField.get('enoent')).toMatchObject({
          message: 'Unexpected error.',
          path: ['enoent'],
          extensions: { code: 'INTERNAL_SERVER_ERROR' },
        });

        expect(byField.get('pgPlain')).toMatchObject({
          message: 'Unexpected error.',
          path: ['pgPlain'],
          extensions: { code: 'INTERNAL_SERVER_ERROR' },
        });

        // Pure user-thrown GraphQLError preserves message/code/hint while stripping stack & exception.stacktrace
        expect(byField.get('userGraphQLError')).toMatchObject({
          message: 'Domain rejection',
          path: ['userGraphQLError'],
          extensions: { code: 'DOMAIN_REJECTED', exception: { hint: 'keep-this' } },
        });
        expect(JSON.stringify(body)).not.toContain('leaked stack');
        expect(JSON.stringify(body)).not.toContain('open /etc/secret');
        expect(JSON.stringify(body)).not.toContain('secret_users');

        // console.error called for apiInternal, enoent, and pgPlain
        expect(errorSpy).toHaveBeenCalledTimes(3);
      }
    } finally {
      errorSpy.mockRestore();
    }
  });

  // @behaviour GQL-ERR-012
  it('fails only the field whose resolver throws or rejects with a value that throws when read, on both engines', async () => {
    let thrown: unknown;
    const schema = new GraphQLSchema({
      query: new GraphQLObjectType({
        name: 'Query',
        fields: {
          ok: { type: GraphQLString, resolve: () => 'still-works' },
          sync: { type: GraphQLString, resolve: () => throwValue(thrown) },
          async: { type: GraphQLString, resolve: async () => throwValue(thrown) },
          // No resolver: the default one reads the root value's getter.
          getter: { type: GraphQLString },
        },
      }),
    });
    const rootValue = {
      get getter(): string {
        return throwValue(thrown);
      },
    };
    const errorSpy = spyOn(console, 'error').mockImplementation(() => {});
    try {
      // Both handlers serve the same schema.
      for (const compiledExecution of [true, false]) {
        const handler = createGraphQLHandler({ schema, rootValue, maskErrors: true, compiledExecution });
        for (const { label, value } of UNPRINTABLE) {
          thrown = value;
          const res = await handler({
            request: new Request('http://localhost/graphql', {
              method: 'POST',
              headers: { 'content-type': 'application/json', accept: 'application/graphql-response+json' },
              body: JSON.stringify({ query: '{ ok sync async getter }' }),
            }),
          });
          const body = (await res.json()) as {
            data: unknown;
            errors?: { message: string; path?: string[]; extensions?: unknown }[];
          };
          const errors = (body.errors ?? []).map(({ message, path, extensions }) => ({ message, path, extensions }));
          errors.sort((a, b) => String(a.path).localeCompare(String(b.path)));
          expect({ label, compiledExecution, status: res.status, data: body.data, errors }).toEqual({
            label,
            compiledExecution,
            status: 200,
            data: { ok: 'still-works', sync: null, async: null, getter: null },
            errors: ['async', 'getter', 'sync'].map((field) => ({
              message: 'Unexpected error.',
              path: [field],
              extensions: { code: 'INTERNAL_SERVER_ERROR' },
            })),
          });
        }
      }
    } finally {
      errorSpy.mockRestore();
    }
  });

  // @behaviour GQL-ERR-006
  it('reveals original messages when maskErrors: false while still stripping stack & exception.stacktrace', async () => {
    const schema = buildErrorSchema();
    const errorSpy = spyOn(console, 'error').mockImplementation(() => {});

    try {
      const handler = createGraphQLHandler({ schema, maskErrors: false });
      const res = await handler({
        request: new Request('http://localhost/graphql', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ query: '{ ok enoent apiInternal userGraphQLError }' }),
        }),
      });

      expect(res.status).toBe(200);
      const body = (await res.json()) as {
        data: Record<string, unknown>;
        errors: Array<{ message: string; path?: readonly (string | number)[]; extensions?: Record<string, unknown> }>;
      };

      expect(body.data).toEqual({
        ok: 'still-works',
        enoent: null,
        apiInternal: null,
        userGraphQLError: null,
      });

      const byField = new Map(body.errors.map((e) => [String(e.path?.[0]), e]));
      expect(byField.get('enoent')).toMatchObject({
        message: 'open /etc/secret',
        extensions: { code: 'INTERNAL_SERVER_ERROR' },
      });
      expect(byField.get('apiInternal')).toMatchObject({
        message: 'upstream secret',
        extensions: { code: 'INTERNAL_SERVER_ERROR', http: { status: 500 } },
      });
      expect(byField.get('userGraphQLError')).toMatchObject({
        message: 'Domain rejection',
        extensions: { code: 'DOMAIN_REJECTED', exception: { hint: 'keep-this' } },
      });

      // Even with maskErrors: false, NO stack or stacktrace leaks in JSON output!
      expect(JSON.stringify(body)).not.toContain('leaked stack');
      expect(JSON.stringify(body)).not.toContain('stacktrace');
    } finally {
      errorSpy.mockRestore();
    }
  });

  it('runs formatError last with the mapped GraphQLError and VectorContext', async () => {
    const schema = buildErrorSchema();
    const errorSpy = spyOn(console, 'error').mockImplementation(() => {});
    const seen: Array<{ message: string; code: unknown; traceId: unknown; userId: unknown }> = [];

    try {
      const handler = createGraphQLHandler({
        schema,
        maskErrors: true,
        formatError: (err, ctx) => {
          seen.push({
            message: err.message,
            code: err.extensions?.code,
            traceId: ctx.state?.traceId,
            userId: ctx.authUser === true ? undefined : ctx.authUser?.id,
          });
          return {
            message: `[${String(ctx.state?.traceId ?? 'none')}] ${err.message}`,
            path: err.path,
            extensions: {
              ...err.extensions,
              formatted: true,
            },
          };
        },
      });

      const res = await handler({
        request: new Request('http://localhost/graphql', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ query: '{ ok apiNotFound enoent userGraphQLError }' }),
        }),
        authUser: { id: 'u-42' },
        metadata: {},
        state: { traceId: 'req-99' },
        params: {},
        query: {},
        cookies: {},
      });

      expect(res.status).toBe(200);
      const body = (await res.json()) as {
        data: Record<string, unknown>;
        errors: Array<{ message: string; path?: readonly (string | number)[]; extensions?: Record<string, unknown> }>;
      };

      expect(seen).toEqual([
        { message: 'Item 42 missing', code: 'NOT_FOUND', traceId: 'req-99', userId: 'u-42' },
        { message: 'Unexpected error.', code: 'INTERNAL_SERVER_ERROR', traceId: 'req-99', userId: 'u-42' },
        { message: 'Domain rejection', code: 'DOMAIN_REJECTED', traceId: 'req-99', userId: 'u-42' },
      ]);

      expect(body.errors[0]).toMatchObject({
        message: '[req-99] Item 42 missing',
        extensions: { code: 'NOT_FOUND', http: { status: 404 }, formatted: true },
      });
      expect(body.errors[1]).toMatchObject({
        message: '[req-99] Unexpected error.',
        extensions: { code: 'INTERNAL_SERVER_ERROR', formatted: true },
      });
      expect(body.errors[2]).toMatchObject({
        message: '[req-99] Domain rejection',
        extensions: { code: 'DOMAIN_REJECTED', exception: { hint: 'keep-this' }, formatted: true },
      });
      expect(JSON.stringify(body)).not.toContain('leaked stack');
    } finally {
      errorSpy.mockRestore();
    }
  });

  // @behaviour GQL-ERR-010
  it('preserves validation/variable errors and coercion prefixes, and masks custom scalar throws, under maskErrors: true', async () => {
    const UrlScalar = new GraphQLScalarType({
      name: 'Url',
      serialize: (v) => String(v),
      parseValue: (v) => {
        if (typeof v !== 'string') {
          return undefined;
        }
        return new URL(v).toString();
      },
      parseLiteral: (ast) => {
        if (ast.kind !== 'StringValue') {
          return undefined;
        }
        return new URL(ast.value).toString();
      },
    });

    const UndefScalar = new GraphQLScalarType({
      name: 'UndefScalar',
      serialize: (v) => String(v),
      parseValue: () => undefined,
      parseLiteral: () => undefined,
    });

    const ColorEnum = new GraphQLEnumType({
      name: 'Color',
      values: { RED: { value: 'RED' }, BLUE: { value: 'BLUE' } },
    });

    const FilterInput = new GraphQLInputObjectType({
      name: 'Filter',
      fields: {
        count: { type: new GraphQLNonNull(GraphQLInt) },
      },
    });

    const schema = new GraphQLSchema({
      query: new GraphQLObjectType({
        name: 'Query',
        fields: {
          url: { type: GraphQLString, args: { u: { type: UrlScalar } }, resolve: (_p, a) => String(a.u ?? '') },
          undef: { type: GraphQLString, args: { u: { type: UndefScalar } }, resolve: () => 'ok' },
          color: { type: GraphQLString, args: { c: { type: ColorEnum } }, resolve: (_p, a) => String(a.c ?? '') },
          filter: { type: GraphQLString, args: { f: { type: FilterInput } }, resolve: () => 'ok' },
          reqVar: {
            type: GraphQLString,
            args: { id: { type: new GraphQLNonNull(GraphQLString) } },
            resolve: (_p, a) => String(a.id),
          },
          nonNullBoom: {
            type: new GraphQLNonNull(GraphQLString),
            resolve: () => {
              throw new Error('non-null root secret');
            },
          },
        },
      }),
    });

    const errorSpy = spyOn(console, 'error').mockImplementation(() => {});
    try {
      for (const compiledExecution of [true, false]) {
        errorSpy.mockClear();
        const handler = createGraphQLHandler({ schema, maskErrors: true, compiledExecution });

        const postGql = (payload: Record<string, unknown>) =>
          handler({
            request: new Request('http://localhost/graphql', {
              method: 'POST',
              headers: { 'content-type': 'application/json', accept: 'application/graphql-response+json' },
              body: JSON.stringify(payload),
            }),
          });

        // 1. Custom scalar returning `undefined` on invalid literal (validate()) -> HTTP 400, unmasked validation msg
        const undefLitRes = await postGql({ query: '{ undef(u: "bad") }' });
        expect(undefLitRes.status).toBe(400);
        const undefLitBody = (await undefLitRes.json()) as { errors: Array<{ message: string; extensions?: unknown }> };
        expect(undefLitBody.errors[0]?.message).toContain('UndefScalar');
        expect(undefLitBody.errors[0]?.message).not.toBe('Unexpected error.');
        expect(undefLitBody.errors[0]?.extensions).toBeUndefined();

        // 2. Custom scalar returning `undefined` on invalid variable (getVariableValues()) -> HTTP 400, full Variable prefix
        const undefVarRes = await postGql({
          query: 'query ($u: UndefScalar) { undef(u: $u) }',
          variables: { u: 'bad' },
        });
        expect(undefVarRes.status).toBe(400);
        const undefVarBody = (await undefVarRes.json()) as { errors: Array<{ message: string; extensions?: unknown }> };
        expect(undefVarBody.errors[0]?.message).toContain('Variable "$u"');
        expect(undefVarBody.errors[0]?.message).toContain('UndefScalar');
        expect(undefVarBody.errors[0]?.message).not.toBe('Unexpected error.');
        expect(undefVarBody.errors[0]?.extensions).toBeUndefined();

        // 3. Custom scalar throwing TypeError in parseLiteral -> HTTP 400, generic argument msg without
        //    the TypeError text (VEC-99)
        const urlLitRes = await postGql({ query: '{ url(u: "not-a-url") }' });
        expect(urlLitRes.status).toBe(400);
        const urlLitBody = (await urlLitRes.json()) as { errors: Array<{ message: string; extensions?: unknown }> };
        expect(urlLitBody.errors[0]?.message).toBe('Argument "u" has invalid value.');
        expect(urlLitBody.errors[0]?.extensions).toBeUndefined();

        // 4. Custom scalar throwing TypeError in parseValue -> HTTP 400, generic variable msg without
        //    the TypeError text (VEC-99)
        const urlVarRes = await postGql({
          query: 'query ($u: Url) { url(u: $u) }',
          variables: { u: 'not-a-url' },
        });
        expect(urlVarRes.status).toBe(400);
        const urlVarBody = (await urlVarRes.json()) as { errors: Array<{ message: string; extensions?: unknown }> };
        expect(urlVarBody.errors[0]?.message).toBe('Variable "$u" got invalid value.');
        expect(urlVarBody.errors[0]?.extensions).toBeUndefined();

        // 5. Missing required variable -> HTTP 400 with full Variable "$id" prefix
        const missingVarRes = await postGql({
          query: 'query ($id: String!) { reqVar(id: $id) }',
          variables: {},
        });
        expect(missingVarRes.status).toBe(400);
        const missingVarBody = (await missingVarRes.json()) as { errors: Array<{ message: string }> };
        expect(missingVarBody.errors[0]?.message).toContain('Variable "$id"');

        // 6. Invalid nested input field -> HTTP 400 with full Variable "$f" ... .count prefix
        const nestedInputRes = await postGql({
          query: 'query ($f: Filter) { filter(f: $f) }',
          variables: { f: { count: 'not-an-int' } },
        });
        expect(nestedInputRes.status).toBe(400);
        const nestedInputBody = (await nestedInputRes.json()) as { errors: Array<{ message: string }> };
        expect(nestedInputBody.errors[0]?.message).toContain('Variable "$f"');
        expect(nestedInputBody.errors[0]?.message).toContain('.count');

        // 7. Invalid Enum variable -> HTTP 400 with full Variable "$c" prefix
        const enumVarRes = await postGql({
          query: 'query ($c: Color) { color(c: $c) }',
          variables: { c: 'GREEN' },
        });
        expect(enumVarRes.status).toBe(400);
        const enumVarBody = (await enumVarRes.json()) as { errors: Array<{ message: string }> };
        expect(enumVarBody.errors[0]?.message).toContain('Variable "$c"');
        expect(enumVarBody.errors[0]?.message).toContain('GREEN');

        // Of the pre-execution / validation protocol errors, only the two masked ones (3, 4) log their original
        expect(errorSpy.mock.calls.map(([label]) => label)).toEqual([
          'GraphQL input coercion error:',
          'GraphQL input coercion error:',
        ]);
        expect(String(errorSpy.mock.calls[0]?.[1])).toContain('Invalid URL');
        errorSpy.mockClear();

        // 8. NonNull root field throwing during execution produces `{ data: null, errors }` -> STILL masked (HTTP 200)
        const nonNullRes = await postGql({ query: '{ nonNullBoom }' });
        expect(nonNullRes.status).toBe(200);
        const nonNullBody = (await nonNullRes.json()) as {
          data: unknown;
          errors: Array<{ message: string; extensions?: Record<string, unknown> }>;
        };
        expect(nonNullBody.data).toBeNull();
        expect(nonNullBody.errors[0]).toMatchObject({
          message: 'Unexpected error.',
          extensions: { code: 'INTERNAL_SERVER_ERROR' },
        });
        expect(errorSpy).toHaveBeenCalledTimes(1);
      }

      // Direct toGraphQLError calls:
      // a) graphql@17 NonErrorThrown(undefined) inside a validate() GraphQLError (no path) must NOT mask
      errorSpy.mockClear();
      const valErrors = validate(schema, parse('{ undef(u: "bad") }'));
      expect(valErrors.length).toBe(1);
      const mappedDirectVal = await toGraphQLError(valErrors[0], { maskErrors: true });
      expect(mappedDirectVal.message).toContain('UndefScalar');
      expect(mappedDirectVal.message).not.toBe('Unexpected error.');
      expect(mappedDirectVal.extensions).toEqual({});
      expect(errorSpy).not.toHaveBeenCalled();

      // b) Nested outer GraphQLError (variable coercion shape) preserves FULL outer message
      const innerCoercion = new GraphQLError('Int cannot represent non-integer value: "x"');
      const outerCoercion = new GraphQLError(
        'Variable "$f" has invalid value at .count: Int cannot represent non-integer value: "x"',
        {
          originalError: innerCoercion,
        }
      );
      const mappedCoercion = await toGraphQLError(outerCoercion, { maskErrors: true });
      expect(mappedCoercion.message).toBe(
        'Variable "$f" has invalid value at .count: Int cannot represent non-integer value: "x"'
      );

      // c) A located resolver error (HAS path) wrapping NonErrorThrown(undefined) MUST still be masked!
      const locatedUndef = gql.locatedError(undefined, [], ['badField']);
      const mappedLocatedUndef = await toGraphQLError(locatedUndef, { maskErrors: true });
      expect(mappedLocatedUndef.message).toBe('Unexpected error.');
      expect(mappedLocatedUndef.extensions).toEqual({ code: 'INTERNAL_SERVER_ERROR' });
      expect(errorSpy).toHaveBeenCalledTimes(1);
    } finally {
      errorSpy.mockRestore();
    }
  });

  // @behaviour GQL-ERR-010 GQL-SEC-007
  it('decides input coercion masking per request, also for a cached validation error', async () => {
    const Refusing = new GraphQLScalarType({
      name: 'Refusing',
      serialize: (v) => v,
      parseValue: () => throwValue(new Error('ECONNREFUSED 10.0.0.5:5432')),
      parseLiteral: () => throwValue(new Error('ECONNREFUSED 10.0.0.5:5432')),
    });
    const schema = new GraphQLSchema({
      query: new GraphQLObjectType({
        name: 'Query',
        fields: { echo: { type: GraphQLString, args: { when: { type: Refusing } }, resolve: () => 'ok' } },
      }),
    });
    // `introspection: true` gives every request the same validation pipeline, and so the same error cache.
    const handler = createGraphQLHandler({ schema, introspection: true });
    const send = async (development: boolean) => {
      const request = new Request('http://localhost/graphql', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ query: '{ echo(when: "x") }' }),
      });
      const res = await handler({ request, [VECTOR_DEVELOPMENT_SYMBOL]: development } as never);
      return ((await res.json()) as { errors: Array<{ message: string }> }).errors.map((error) => error.message);
    };

    const errorSpy = spyOn(console, 'error').mockImplementation(() => {});
    try {
      // The first request fills the cache; whichever mode it ran in, later requests follow their own.
      expect(await send(true)).toEqual([expect.stringContaining('ECONNREFUSED')]);
      expect(await send(false)).toEqual(['Argument "when" has invalid value.']);
      expect(await send(true)).toEqual([expect.stringContaining('ECONNREFUSED')]);
      expect(await send(false)).toEqual(['Argument "when" has invalid value.']);
    } finally {
      errorSpy.mockRestore();
    }
  });

  it('safely formats null-prototype and throwing-toString thrown values when maskErrors: false without crashing to HTTP 500', async () => {
    const schema = new GraphQLSchema({
      query: new GraphQLObjectType({
        name: 'Query',
        fields: {
          ok: { type: GraphQLString, resolve: () => 'fine' },
          nullProto: {
            type: GraphQLString,
            resolve: () => throwValue(Object.create(null)),
          },
          badToString: {
            type: GraphQLString,
            resolve: () =>
              throwValue({
                toString() {
                  throw new Error('toString exploded');
                },
              }),
          },
        },
      }),
    });

    const errorSpy = spyOn(console, 'error').mockImplementation(() => {});
    try {
      for (const compiledExecution of [true, false]) {
        const handler = createGraphQLHandler({ schema, maskErrors: false, compiledExecution });
        const res = await handler({
          request: new Request('http://localhost/graphql', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ query: '{ ok nullProto badToString }' }),
          }),
        });

        expect(res.status).toBe(200);
        const body = (await res.json()) as {
          data: Record<string, unknown>;
          errors: Array<{ message: string; path?: readonly (string | number)[]; extensions?: Record<string, unknown> }>;
        };
        expect(body.data).toEqual({ ok: 'fine', nullProto: null, badToString: null });

        const byField = new Map(body.errors.map((e) => [String(e.path?.[0]), e]));
        expect(byField.get('nullProto')).toMatchObject({
          message: '[Object: null prototype]',
          extensions: { code: 'INTERNAL_SERVER_ERROR' },
        });
        expect(byField.get('badToString')).toMatchObject({
          message: '[Object]',
          extensions: { code: 'INTERNAL_SERVER_ERROR' },
        });
      }

      // Direct toGraphQLError with branded VectorError whose message is missing and toString throws
      const badBranded = {
        [VECTOR_ERROR_SYMBOL]: true,
        code: 'WEIRD_VEC',
        statusCode: 400,
        toString() {
          throw new Error('boom');
        },
      };
      const mappedBadBranded = await toGraphQLError(badBranded, { maskErrors: false });
      expect(mappedBadBranded.message).toBe('[Object]');
      expect(mappedBadBranded.extensions).toEqual({ code: 'WEIRD_VEC' });
    } finally {
      errorSpy.mockRestore();
    }
  });

  it('attaches thrownValue for graphql@16 locatedError compatibility so APIError maps cleanly in compiled executor', async () => {
    const schema = new GraphQLSchema({
      query: new GraphQLObjectType({
        name: 'Query',
        fields: {
          ok: { type: GraphQLString, resolve: () => 'v16-ok' },
          missing: {
            type: GraphQLString,
            resolve: () => {
              throw APIError.notFound('v16 missing resource');
            },
          },
        },
      }),
    });

    // Simulate graphql@16's locatedError, which wraps non-Error throws in a plain Error without `.thrownValue`
    const v16Peer = {
      ...gql,
      locatedError: (rawOriginalError: unknown, nodes: unknown, path: readonly (string | number)[]) => {
        const originalError =
          rawOriginalError instanceof Error
            ? rawOriginalError
            : new Error(`Unexpected error value: ${String(rawOriginalError)}`);
        return new GraphQLError(originalError.message, {
          nodes: nodes as any,
          path,
          originalError,
        });
      },
    } as typeof gql;

    const handler = createGraphQLHandler({
      schema,
      graphql: v16Peer,
      compiledExecution: true,
      maskErrors: true,
    });

    const res = await handler({
      request: new Request('http://localhost/graphql', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ query: '{ ok missing }' }),
      }),
    });

    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      data: Record<string, unknown>;
      errors: Array<{ message: string; path?: readonly (string | number)[]; extensions?: Record<string, unknown> }>;
    };
    expect(body.data).toEqual({ ok: 'v16-ok', missing: null });
    expect(body.errors).toHaveLength(1);
    expect(body.errors[0]).toMatchObject({
      message: 'v16 missing resource',
      path: ['missing'],
      extensions: { code: 'NOT_FOUND', http: { status: 404 } },
    });
  });

  // @behaviour GQL-ERR-012
  it('returns 500 from contextErrorStatus when Response or VectorError status getters throw', async () => {
    const schema = buildErrorSchema();
    const errorSpy = spyOn(console, 'error').mockImplementation(() => {});
    try {
      for (const hostile of [
        Object.create(Response.prototype),
        new Proxy(new ValidationError('secret', 'f'), {
          get() {
            throw new Error('get boom');
          },
        }),
      ]) {
        const handler = createGraphQLHandler({
          schema,
          maskErrors: true,
          context: () => throwValue(hostile),
        });
        const res = await handler({
          request: new Request('http://localhost/graphql', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ query: '{ ok }' }),
          }),
        });
        expect(res.status).toBe(500);
        expect(await res.json()).toEqual({
          errors: [{ message: 'Unexpected error.', extensions: { code: 'INTERNAL_SERVER_ERROR' } }],
        });
      }
    } finally {
      errorSpy.mockRestore();
    }
  });
});
