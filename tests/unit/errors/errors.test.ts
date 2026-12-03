import { describe, expect, it } from 'bun:test';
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

// The `?copy` query loads a second module instance, so `instanceof VectorError` is false across
// copies; the Symbol.for brand must still identify the error.
async function loadErrorsCopy() {
  return import(`../../../src/errors/index.ts?copy=${Math.random()}`);
}

describe('VectorError brand', () => {
  it('identifies VectorError subclasses created by the same module', () => {
    expect(isVectorError(new AuthenticationError('nope'))).toBe(true);
    expect(isVectorError(new ValidationError('x'))).toBe(true);
    expect(isVectorError(new ConfigurationError('cfg'))).toBe(true);
    expect(isVectorError(new Error('plain'))).toBe(false);
    expect(isVectorError(null)).toBe(false);
    expect(isVectorError('nope')).toBe(false);
    expect(isVectorError(undefined)).toBe(false);
  });

  it('identifies VectorError instances built by a second module copy', async () => {
    const copy = await loadErrorsCopy();
    const foreign = new copy.AuthenticationError('foreign') as InstanceType<typeof AuthenticationError>;

    expect(foreign instanceof VectorError).toBe(false);
    expect(isVectorError(foreign)).toBe(true);
    expect(copy.isVectorError(new AuthenticationError('native'))).toBe(true);
  });
});

describe('status codes per class', () => {
  it('maps each VectorError class to its documented status code', () => {
    expect(new AuthenticationError('nope').statusCode).toBe(401);
    expect(new ValidationError('x').statusCode).toBe(400);
    expect(new RouteNotFoundError('/ghost').statusCode).toBe(404);
    expect(new ConfigurationError('cfg').statusCode).toBeUndefined();
    expect(new ServerError('boom').statusCode).toBe(500);
  });

  it('keeps codes and defaults on each class', () => {
    expect(new AuthenticationError('nope').code).toBe('AUTH_ERROR');
    expect(new ValidationError('x', 'email').code).toBe('VALIDATION_ERROR');
    expect(new RouteNotFoundError('/ghost').code).toBe('ROUTE_NOT_FOUND');
    expect(new ConfigurationError('cfg').code).toBe('CONFIG_ERROR');
    expect(new ServerError().message).toBe('Internal server error');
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
});
