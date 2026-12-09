import { describe, expect, it } from 'bun:test';
import * as fc from 'fast-check';
import {
  AuthenticationError,
  ConfigurationError,
  handleError,
  isVectorError,
  mapErrorToResponse,
  RouteNotFoundError,
  ServerError,
  ValidationError,
  VectorError,
} from '../../../src/errors';
import { APIError } from '../../../src/http';
import { UNPRINTABLE } from '../../helpers/unprintable';

// The `?copy` query loads a second module instance, so `instanceof VectorError` is false across
// copies; the Symbol.for brand must still identify the error.
async function loadErrorsCopy() {
  return import(`../../../src/errors/index.ts?copy=${Math.random()}`);
}

describe('VectorError brand', () => {
  // @behaviour ERRMOD-007
  it('identifies VectorError subclasses created by the same module', () => {
    expect(isVectorError(new AuthenticationError('nope'))).toBe(true);
    expect(isVectorError(new ValidationError('x'))).toBe(true);
    expect(isVectorError(new ConfigurationError('cfg'))).toBe(true);
    expect(isVectorError(new RouteNotFoundError('/x'))).toBe(true);
    expect(isVectorError(new ServerError())).toBe(true);
    expect(isVectorError(new VectorError('base', 'CODE'))).toBe(true);
    expect(isVectorError(new Error('plain'))).toBe(false);
    expect(isVectorError(null)).toBe(false);
    expect(isVectorError('nope')).toBe(false);
    expect(isVectorError(undefined)).toBe(false);
  });

  // @behaviour ERRMOD-007
  it('identifies VectorError instances built by a second module copy', async () => {
    const copy = await loadErrorsCopy();
    const foreign = new copy.AuthenticationError('foreign') as InstanceType<typeof AuthenticationError>;

    expect(foreign instanceof VectorError).toBe(false);
    expect(isVectorError(foreign)).toBe(true);
    expect(copy.isVectorError(new AuthenticationError('native'))).toBe(true);
  });
});

describe('status codes per class', () => {
  // @behaviour ERRMOD-002 ERRMOD-003 ERRMOD-004 ERRMOD-005 ERRMOD-006
  it('maps each VectorError class to its documented status code', () => {
    expect(new AuthenticationError('nope').statusCode).toBe(401);
    expect(new ValidationError('x').statusCode).toBe(400);
    expect(new RouteNotFoundError('/ghost').statusCode).toBe(404);
    expect(new ConfigurationError('cfg').statusCode).toBeUndefined();
    expect(new ServerError('boom').statusCode).toBe(500);
  });

  // @behaviour ERRMOD-002 ERRMOD-005
  it('keeps codes and defaults on each class', () => {
    expect(new AuthenticationError('nope').code).toBe('AUTH_ERROR');
    expect(new ValidationError('x', 'email').code).toBe('VALIDATION_ERROR');
    expect(new RouteNotFoundError('/ghost').code).toBe('ROUTE_NOT_FOUND');
    expect(new ConfigurationError('cfg').code).toBe('CONFIG_ERROR');
    expect(new ServerError().message).toBe('Internal server error');
    expect(new AuthenticationError('token expired').message).toBe('token expired');
    expect(new ServerError('db down').message).toBe('db down');
  });
});

describe('handleError', () => {
  it('returns the APIError body shape for VectorError instances', async () => {
    const res = handleError(new AuthenticationError('nope'));
    expect(res.status).toBe(401);
    expect(res.headers.get('content-type')).toBe('application/json');

    const body = await res.json();
    expect(body).toEqual({
      error: true,
      message: 'nope',
      statusCode: 401,
      timestamp: expect.any(String),
    });
  });

  it('redacts 5xx messages outside development and reveals them in development', async () => {
    const production = (await handleError(new ServerError('secret'), { development: false }).json()) as {
      message: string;
      statusCode: number;
    };
    expect(production.message).toBe('Internal Server Error');
    expect(production.statusCode).toBe(500);

    const development = (await handleError(new ServerError('secret'), { development: true }).json()) as {
      message: string;
    };
    expect(development.message).toBe('secret');

    const thrown = await handleError(new Error('db down'), { development: false }).json();
    expect(thrown).toEqual({
      error: true,
      message: 'Internal Server Error',
      statusCode: 500,
      timestamp: expect.any(String),
    });
  });

  it('produces the identical body shape as APIError helpers', async () => {
    const viaHandleError = (await handleError(new ValidationError('x')).json()) as {
      error: boolean;
      message: string;
      statusCode: number;
    };
    const viaAPIError = (await APIError.custom(400, 'x').json()) as {
      error: boolean;
      message: string;
      statusCode: number;
    };

    expect(Object.keys(viaHandleError).sort()).toEqual(Object.keys(viaAPIError).sort());
    expect(viaHandleError.error).toBe(viaAPIError.error);
    expect(viaHandleError.message).toBe(viaAPIError.message);
    expect(viaHandleError.statusCode).toBe(viaAPIError.statusCode);
  });
});

describe('mapErrorToResponse', () => {
  // @behaviour ERRMOD-006 ERRMOD-008 ERRMOD-010
  it('honors responseContentType and missing statusCode (ConfigurationError)', async () => {
    const plain = mapErrorToResponse(new ConfigurationError('missing DATABASE_URL'), {
      development: true,
      contentType: 'text/plain; charset=utf-8',
    });
    expect(plain.status).toBe(500);
    expect(plain.headers.get('content-type')).toBe('text/plain; charset=utf-8');

    const body = (await mapErrorToResponse(new ConfigurationError('missing DATABASE_URL'), {
      development: true,
    }).json()) as { message: string; statusCode: number };
    expect(body.message).toBe('missing DATABASE_URL');
    expect(body.statusCode).toBe(500);
  });

  it('resolves undefined development from NODE_ENV (fail-safe in tests)', async () => {
    const previous = process.env.NODE_ENV;
    process.env.NODE_ENV = 'production';
    try {
      const body = (await mapErrorToResponse(new ServerError('secret')).json()) as { message: string };
      expect(body.message).toBe('Internal Server Error');
    } finally {
      process.env.NODE_ENV = previous;
    }
  });

  it('stringifies non-Error throwables in development', async () => {
    const body = (await mapErrorToResponse('plain string', { development: true }).json()) as {
      message: string;
      statusCode: number;
    };
    expect(body.message).toBe('plain string');
    expect(body.statusCode).toBe(500);
  });

  it('clamps non-integer and out-of-range VectorError.statusCode values to 500', async () => {
    for (const invalidStatus of [0, 199, 600, 999, -5, 404.5, Number.NaN]) {
      const response = mapErrorToResponse(new VectorError('secret', 'BAD_STATUS', invalidStatus), {
        development: false,
      });
      expect(response.status).toBe(500);
      const body = (await response.json()) as { statusCode: number; message: string };
      expect(body.statusCode).toBe(500);
      expect(body.message).toBe('Internal Server Error');
    }
  });
});

// VEC-41: subclass identity details (name, instanceof, extra fields) that VEC-11's
// tests/errors.test.ts (brand, handleError shape, status per class) does not cover.
describe('VectorError subclass identity', () => {
  it('sets the documented `name` on every subclass and the base', () => {
    expect(new VectorError('base', 'CUSTOM_CODE').name).toBe('VectorError');
    expect(new AuthenticationError().name).toBe('AuthenticationError');
    expect(new ValidationError('x').name).toBe('ValidationError');
    expect(new RouteNotFoundError('/missing').name).toBe('RouteNotFoundError');
    expect(new ConfigurationError('cfg').name).toBe('ConfigurationError');
    expect(new ServerError().name).toBe('ServerError');
  });

  // @behaviour ERRMOD-001 ERRMOD-002 ERRMOD-003 ERRMOD-004 ERRMOD-005 ERRMOD-006
  it('every subclass is an `instanceof` its class, VectorError and Error', () => {
    const errors = [
      new VectorError('base', 'CODE'),
      new AuthenticationError(),
      new ValidationError('x'),
      new RouteNotFoundError('/missing'),
      new ConfigurationError('cfg'),
      new ServerError(),
    ];

    for (const error of errors) {
      expect(error instanceof Error).toBe(true);
      expect(error instanceof VectorError).toBe(true);
    }

    expect(new AuthenticationError() instanceof ValidationError).toBe(false);
    expect(new ValidationError('x') instanceof ServerError).toBe(false);
  });

  // @behaviour ERRMOD-001 ERRMOD-003 ERRMOD-004
  it('carries constructor fields: base code/statusCode, ValidationError.field, RouteNotFoundError path', () => {
    const base = new VectorError('manual message', 'MANUAL_CODE', 418);
    expect(base.message).toBe('manual message');
    expect(base.code).toBe('MANUAL_CODE');
    expect(base.statusCode).toBe(418);
    expect(new VectorError('no status', 'NO_STATUS').statusCode).toBeUndefined();

    expect(new ValidationError('invalid email', 'email').field).toBe('email');
    expect(new ValidationError('invalid email').field).toBeUndefined();

    expect(new RouteNotFoundError('/ghost/town').message).toBe('Route not found: /ghost/town');
    expect(new AuthenticationError().message).toBe('Authentication failed');
    expect(new ServerError('custom').message).toBe('custom');
  });

  // @behaviour ERRMOD-007
  it('isVectorError rejects prototype-polluted lookalikes without the brand symbol', () => {
    expect(isVectorError({ name: 'VectorError', code: 'FAKE', statusCode: 400 })).toBe(false);
    for (const name of ['VectorError', 'AuthenticationError', 'ValidationError', 'ServerError']) {
      const imitation = Object.assign(new Error('imitation'), { name, code: 'FAKE', statusCode: 401 });
      expect(isVectorError(imitation)).toBe(false);
    }
    expect(isVectorError(0)).toBe(false);
    expect(isVectorError({})).toBe(false);
  });

  // VEC-122: a Proxy that throws on `instanceof` or on property reads used to make isVectorError throw.
  // @behaviour ERRMOD-007
  it('isVectorError is false, without throwing, for thrown values String() cannot convert', () => {
    for (const { label, value } of UNPRINTABLE) {
      expect({ label, isVectorError: isVectorError(value) }).toEqual({ label, isVectorError: false });
    }
  });
});

describe('mapErrorToResponse contract', () => {
  type Body = { error: boolean; message: string; statusCode: number; timestamp: string };
  const read = async (response: Response) => ({
    status: response.status,
    contentType: response.headers.get('content-type'),
    body: (await response.json()) as Body,
  });

  // @behaviour ERRMOD-008
  it('answers with the standard error body: a VectorError keeps its statusCode, anything else is a 500', async () => {
    const cases: [unknown, number][] = [
      [new VectorError('teapot', 'TEAPOT', 418), 418],
      [new AuthenticationError(), 401],
      [new RouteNotFoundError('/x'), 404],
      [new ConfigurationError('missing'), 500],
      [new Error('plain'), 500],
      ['a string', 500],
      [{ statusCode: 403, message: 'not branded' }, 500],
      [undefined, 500],
    ];
    for (const [error, status] of cases) {
      const { status: actual, body } = await read(mapErrorToResponse(error, { development: true }));
      expect(actual).toBe(status);
      expect(body).toEqual({
        error: true,
        message: expect.any(String),
        statusCode: status,
        timestamp: expect.any(String),
      });
      expect(Number.isNaN(Date.parse(body.timestamp))).toBe(false);
    }
  });

  // VEC-122: in development the 500 message used to be String(error), which throws for these values,
  // so mapErrorToResponse() itself threw instead of answering.
  // @behaviour ERRMOD-008
  it('answers 500 in and outside development for a thrown value String() cannot convert', async () => {
    const answers500 = async (error: unknown, development: boolean, label = 'generated') => {
      const { status, body } = await read(mapErrorToResponse(error, { development }));
      expect({ label, development, status, body }).toEqual({
        label,
        development,
        status: 500,
        body: { error: true, message: expect.any(String), statusCode: 500, timestamp: expect.any(String) },
      });
      expect(body.message.length).toBeGreaterThan(0);
    };
    // The fixtures stay out of fast-check, which reads properties of the values it generates.
    for (const { label, value } of UNPRINTABLE) {
      for (const development of [true, false]) {
        await answers500(value, development, label);
      }
    }
    const nullPrototype = fc
      .dictionary(fc.string(), fc.anything())
      .map((entries) => Object.assign(Object.create(null), entries));
    await fc.assert(
      fc.asyncProperty(nullPrototype, fc.boolean(), (error, development) => answers500(error, development)),
      {
        numRuns: Number(process.env.FC_NUM_RUNS ?? 100),
      }
    );
  });

  // VEC-122: the VectorError branch used `error.message` as it was, so a message that is not a string
  // reached the body as is (or was dropped, for a Symbol), and a throwing getter made it throw.
  // @behaviour ERRMOD-008 ERRMOD-009
  it('gives a VectorError whose message is not a string, or cannot be read, a string message', async () => {
    const revocable = Proxy.revocable({}, {});
    revocable.revoke();
    const messages: { label: string; descriptor: PropertyDescriptor }[] = [
      { label: 'Object.create(null)', descriptor: { value: Object.create(null) } },
      { label: 'a revoked Proxy', descriptor: { value: revocable.proxy } },
      { label: 'a Symbol', descriptor: { value: Symbol('message') } },
      {
        label: 'a throwing getter',
        descriptor: {
          get() {
            throw new Error('message getter failed');
          },
        },
      },
    ];
    for (const { label, descriptor } of messages) {
      for (const [error, status] of [
        [new ValidationError('x'), 400],
        [new ServerError('x'), 500],
      ] as const) {
        Object.defineProperty(error, 'message', descriptor);
        for (const development of [true, false]) {
          const { status: actual, body } = await read(mapErrorToResponse(error, { development }));
          const where = { label, status, development };
          expect({ ...where, actual, message: typeof body.message }).toEqual({
            ...where,
            actual: status,
            message: 'string',
          });
        }
      }
    }
    // A branded object from another bundle copy still keeps its string message.
    const branded = { [Symbol.for('vector-framework.error')]: true, message: 'from another copy', statusCode: 403 };
    expect((await read(mapErrorToResponse(branded))).body.message).toBe('from another copy');
  });

  // @behaviour ERRMOD-009
  it('keeps 4xx messages and replaces 5xx messages unless development is true', async () => {
    for (const development of [false, true]) {
      const clientError = await read(
        mapErrorToResponse(new ValidationError('email is invalid', 'email'), { development })
      );
      expect(clientError.body.message).toBe('email is invalid');

      for (const serverError of [
        new ServerError('db password wrong'),
        new VectorError('db password wrong', 'X', 503),
      ]) {
        const { body } = await read(mapErrorToResponse(serverError, { development }));
        expect(body.message).toBe(development ? 'db password wrong' : 'Internal Server Error');
      }
    }
  });

  // @behaviour ERRMOD-010
  it('sets the Content-Type given as contentType, and JSON otherwise', async () => {
    expect((await read(mapErrorToResponse(new AuthenticationError()))).contentType).toBe('application/json');
    const html = mapErrorToResponse(new AuthenticationError(), { contentType: 'text/html' });
    expect(html.headers.get('content-type')).toBe('text/html');
  });

  // @behaviour ERRMOD-011
  it('the deprecated handleError() answers exactly like mapErrorToResponse()', async () => {
    const inputs: unknown[] = [new ValidationError('bad'), new ServerError('secret'), new Error('x'), 'thrown string'];
    for (const error of inputs) {
      for (const options of [undefined, { development: true }, { development: false, contentType: 'text/plain' }]) {
        const viaHandle = await read(handleError(error, options));
        const viaMap = await read(mapErrorToResponse(error, options));
        expect({ ...viaHandle, body: { ...viaHandle.body, timestamp: '' } }).toEqual({
          ...viaMap,
          body: { ...viaMap.body, timestamp: '' },
        });
      }
    }
  });
});
