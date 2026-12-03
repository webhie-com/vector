import { describe, expect, it } from 'bun:test';
import { AuthManager } from '../../../src/auth/protected';
import { CacheManager } from '../../../src/cache/manager';
import { VectorRouter } from '../../../src/core/router';
import {
  AuthenticationError,
  ConfigurationError,
  RouteNotFoundError,
  ServerError,
  ValidationError,
} from '../../../src/errors';
import { MiddlewareManager } from '../../../src/middleware/manager';
import { type StandardSchemaV1 } from '../../../src/types';

async function json<T>(res: Response): Promise<T> {
  return (await res.json()) as T;
}

function makeRouter() {
  const middleware = new MiddlewareManager();
  const auth = new AuthManager();
  const cache = new CacheManager();
  return {
    router: new VectorRouter(middleware, auth, cache),
    auth,
    cache,
    middleware,
  };
}

function jsonRequest(url: string, method = 'POST', body?: object) {
  return new Request(url, {
    method,
    headers: { 'content-type': 'application/json' },
    ...(method !== 'GET' && { body: body ? JSON.stringify(body) : undefined }),
  });
}

function standardSchema<TOutput = unknown>(
  validate: StandardSchemaV1<unknown, TOutput>['~standard']['validate']
): StandardSchemaV1<unknown, TOutput> {
  return {
    '~standard': {
      version: 1 as const,
      vendor: 'test',
      validate,
    },
  };
}

describe('Router — error handling', () => {
  it('returns 500 when handler throws an Error', async () => {
    const { router } = makeRouter();
    router.setDevelopmentMode(true);

    router.route({ method: 'GET', path: '/boom', expose: true }, async () => {
      throw new Error('something broke');
    });

    const res = await router.handle(new Request('http://localhost/boom'));
    expect(res.status).toBe(500);

    const body = await json<{ message: string }>(res);
    expect(body.message).toContain('something broke');
  });

  it('redacts 500 handler messages outside development and logs the original error', async () => {
    const { router } = makeRouter();
    router.setDevelopmentMode(false);

    const originalError = new Error('connect ECONNREFUSED postgres://admin:hunter2@db:5432');
    router.route({ method: 'GET', path: '/boom-prod', expose: true }, async () => {
      throw originalError;
    });

    const originalConsoleError = console.error;
    const previousLogLevel = process.env.VECTOR_LOG_LEVEL;
    process.env.VECTOR_LOG_LEVEL = 'error';
    const errorCalls: unknown[][] = [];
    console.error = (...args: unknown[]) => {
      errorCalls.push(args);
    };

    try {
      const res = await router.handle(new Request('http://localhost/boom-prod'));
      expect(res.status).toBe(500);

      const body = await json<{ error: boolean; message: string; statusCode: number; timestamp: string }>(res);
      expect(body.error).toBe(true);
      expect(body.message).toBe('Internal Server Error');
      expect(body.statusCode).toBe(500);
      expect(typeof body.timestamp).toBe('string');
    } finally {
      console.error = originalConsoleError;
      if (previousLogLevel === undefined) {
        delete process.env.VECTOR_LOG_LEVEL;
      } else {
        process.env.VECTOR_LOG_LEVEL = previousLogLevel;
      }
    }

    expect(errorCalls.length).toBeGreaterThan(0);
    expect(errorCalls[0]).toContain('Route handler error:');
    expect(errorCalls[0]).toContain(originalError);
  });

  it('redacts 401 auth messages outside development and keeps them in development', async () => {
    const { router, auth } = makeRouter();
    auth.setProtectedHandler(async () => {
      throw new Error('bad sig');
    });

    router.route({ method: 'GET', path: '/protected-prod', expose: true, auth: true }, async () => ({ ok: true }));

    router.setDevelopmentMode(false);
    const productionRes = await router.handle(new Request('http://localhost/protected-prod'));
    expect(productionRes.status).toBe(401);
    expect((await json<{ message: string }>(productionRes)).message).toBe('Unauthorized');

    router.setDevelopmentMode(true);
    const developmentRes = await router.handle(new Request('http://localhost/protected-prod'));
    expect(developmentRes.status).toBe(401);
    expect((await json<{ message: string }>(developmentRes)).message).toContain('bad sig');
  });

  it('omits raw validation issues outside development and includes them in development', async () => {
    const { router } = makeRouter();

    const input = standardSchema(async () => ({
      issues: [{ message: 'Email is required', path: ['body', 'email'], code: 'required' }],
    }));

    router.route({ method: 'POST', path: '/validate-raw', expose: true, schema: { input } }, async () => ({
      ok: true,
    }));

    router.setDevelopmentMode(false);
    const productionBody = await json<{ status?: unknown; issues: Array<{ raw?: unknown }> }>(
      await router.handle(jsonRequest('http://localhost/validate-raw', 'POST', { email: '' }))
    );
    expect(productionBody.status).toBeUndefined();
    expect(productionBody.issues[0]).toBeDefined();
    expect(productionBody.issues[0]!.raw).toBeUndefined();

    router.setDevelopmentMode(true);
    const developmentBody = await json<{ issues: Array<{ raw?: unknown }> }>(
      await router.handle(jsonRequest('http://localhost/validate-raw', 'POST', { email: '' }))
    );
    expect(developmentBody.issues[0]).toBeDefined();
    expect(developmentBody.issues[0]!.raw).toEqual({
      message: 'Email is required',
      path: ['body', 'email'],
      code: 'required',
    });
  });

  it('maps public VectorError classes to their status codes and messages', async () => {
    const { router } = makeRouter();
    router.setDevelopmentMode(false);

    const cases: Array<{ error: Error; status: number; message: string }> = [
      { error: new AuthenticationError('nope'), status: 401, message: 'nope' },
      { error: new ValidationError('x'), status: 400, message: 'x' },
      { error: new RouteNotFoundError('/ghost'), status: 404, message: 'Route not found: /ghost' },
    ];

    for (const [index, { error, status, message }] of cases.entries()) {
      router.route({ method: 'GET', path: `/vector-error-${index}`, expose: true }, async () => {
        // oxlint-disable-next-line no-throw-literal -- re-throws a typed VectorError instance
        throw error;
      });

      const res = await router.handle(new Request(`http://localhost/vector-error-${index}`));
      expect(res.status).toBe(status);

      const body = await json<{ error: boolean; message: string; statusCode: number }>(res);
      expect(body.error).toBe(true);
      expect(body.message).toBe(message);
      expect(body.statusCode).toBe(status);
    }
  });

  it('redacts 5xx VectorError messages outside development and keeps them in development', async () => {
    const { router } = makeRouter();

    router.route({ method: 'GET', path: '/server-error', expose: true }, async () => {
      throw new ServerError('secret internals');
    });
    router.route({ method: 'GET', path: '/config-error', expose: true }, async () => {
      throw new ConfigurationError('missing DATABASE_URL');
    });

    router.setDevelopmentMode(false);
    const serverRes = await router.handle(new Request('http://localhost/server-error'));
    expect(serverRes.status).toBe(500);
    expect((await json<{ message: string }>(serverRes)).message).toBe('Internal Server Error');

    const configRes = await router.handle(new Request('http://localhost/config-error'));
    expect(configRes.status).toBe(500);
    expect((await json<{ message: string }>(configRes)).message).toBe('Internal Server Error');

    router.setDevelopmentMode(true);
    const devServerRes = await router.handle(new Request('http://localhost/server-error'));
    expect(devServerRes.status).toBe(500);
    expect((await json<{ message: string }>(devServerRes)).message).toBe('secret internals');

    const devConfigRes = await router.handle(new Request('http://localhost/config-error'));
    expect(devConfigRes.status).toBe(500);
    expect((await json<{ message: string }>(devConfigRes)).message).toBe('missing DATABASE_URL');
  });

  it('applies finally middleware and CORS when handler throws an Error', async () => {
    const { router, middleware } = makeRouter();

    middleware.addFinally((response) => {
      response.headers.set('x-after-ran', '1');
      return response;
    });
    router.setCorsHeaders([['access-control-allow-origin', '*']]);

    router.route({ method: 'GET', path: '/boom-with-finally', expose: true }, async () => {
      throw new Error('something broke');
    });

    const res = await router.handle(new Request('http://localhost/boom-with-finally'));
    expect(res.status).toBe(500);
    expect(res.headers.get('x-after-ran')).toBe('1');
    expect(res.headers.get('access-control-allow-origin')).toBe('*');
  });

  it('returns the thrown Response directly', async () => {
    const { router } = makeRouter();

    router.route({ method: 'GET', path: '/early', expose: true }, async () => {
      throw new Response('early exit', { status: 418 });
    });

    const res = await router.handle(new Request('http://localhost/early'));
    expect(res.status).toBe(418);
  });

  it('applies finally middleware and CORS when handler throws a Response', async () => {
    const { router, middleware } = makeRouter();

    middleware.addFinally((response) => {
      response.headers.set('x-after-ran', '1');
      return response;
    });
    router.setCorsHeaders([['access-control-allow-origin', '*']]);

    router.route({ method: 'GET', path: '/early-with-finally', expose: true }, async () => {
      throw new Response('early exit', { status: 418 });
    });

    const res = await router.handle(new Request('http://localhost/early-with-finally'));
    expect(res.status).toBe(418);
    expect(res.headers.get('x-after-ran')).toBe('1');
    expect(res.headers.get('access-control-allow-origin')).toBe('*');
  });

  it('applies finally middleware and CORS when checkpoint gateway throws', async () => {
    const { router, middleware } = makeRouter();

    middleware.addFinally((response) => {
      response.headers.set('x-after-ran', '1');
      return response;
    });
    router.setCorsHeaders([['access-control-allow-origin', '*']]);

    router.route({ method: 'GET', path: '/checkpoint-throw', expose: true }, async () => ({ source: 'live' }));
    router.setCheckpointGateway({
      handle: async () => {
        throw new Error('checkpoint failure');
      },
    } as any);

    const res = await router.handle(
      new Request('http://localhost/checkpoint-throw', {
        headers: { 'x-vector-checkpoint-version': '9.9.9' },
      })
    );
    expect(res.status).toBe(500);
    expect(res.headers.get('x-after-ran')).toBe('1');
    expect(res.headers.get('access-control-allow-origin')).toBe('*');
  });

  it('returns rawResponse when option is set', async () => {
    const { router } = makeRouter();

    router.route(
      { method: 'GET', path: '/raw-response', expose: true, rawResponse: true },
      async () => new Response('custom', { status: 202 })
    );

    const res = await router.handle(new Request('http://localhost/raw-response'));
    expect(res.status).toBe(202);
    expect(await res.text()).toBe('custom');
  });
});
