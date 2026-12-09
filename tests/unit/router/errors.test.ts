import { describe, expect, it } from 'bun:test';
import {
  AuthenticationError,
  ConfigurationError,
  RouteNotFoundError,
  ServerError,
  ValidationError,
  VectorError,
} from '../../../src/errors';
import { json } from '../../helpers/http';
import { jsonRequest, makeRouter } from '../../helpers/router';
import { standardSchema } from '../../helpers/schema';

describe('Router — error handling', () => {
  it('returns 500 when handler throws an Error', async () => {
    expect.hasAssertions();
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
    expect.hasAssertions();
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
    expect.hasAssertions();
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
    expect.hasAssertions();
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
    expect.hasAssertions();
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
    expect.hasAssertions();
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
    expect.hasAssertions();
    const { router } = makeRouter();
    router.route({ method: 'GET', path: '/early', expose: true }, async () => {
      throw new Response('early exit', { status: 418 });
    });
    const res = await router.handle(new Request('http://localhost/early'));
    expect(res.status).toBe(418);
  });
  it('applies finally middleware and CORS when handler throws a Response', async () => {
    expect.hasAssertions();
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
    expect.hasAssertions();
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

  it('falls back to 500 and still runs finally/CORS when a VectorError has an invalid statusCode', async () => {
    expect.hasAssertions();
    const { router, middleware } = makeRouter();
    router.setDevelopmentMode(false);
    middleware.addFinally((response) => {
      response.headers.set('x-finally-ran', '1');
      return response;
    });
    router.setCorsHeaders([['access-control-allow-origin', '*']]);
    router.route({ method: 'GET', path: '/bad-status-code', expose: true }, async () => {
      throw new VectorError('invalid code', 'BAD', 999);
    });

    const res = await router.handle(new Request('http://localhost/bad-status-code'));
    expect(res.status).toBe(500);
    expect(res.headers.get('x-finally-ran')).toBe('1');
    expect(res.headers.get('access-control-allow-origin')).toBe('*');
  });

  it('turns an already-used Response into a 500 with per-request CORS, both before and after finally middleware', async () => {
    expect.hasAssertions();
    const { router, middleware } = makeRouter();
    router.setDevelopmentMode(true);
    router.setCorsHandler((response, request) => {
      const origin = request.headers.get('origin');
      if (origin === 'https://app.example') {
        response.headers.set('access-control-allow-origin', origin);
      }
      return response;
    });

    router.route({ method: 'GET', path: '/consumed', expose: true }, async () => {
      const res = new Response('used');
      await res.text();
      return res;
    });
    const fastRes = await router.handle(
      new Request('http://localhost/consumed', { headers: { origin: 'https://app.example' } })
    );
    expect(fastRes.status).toBe(500);
    expect(fastRes.headers.get('access-control-allow-origin')).toBe('https://app.example');
    expect((await json<{ message: string }>(fastRes)).message).toContain('Response body already used');

    middleware.addFinally(async (response, ctx) => {
      if (ctx.request.headers.has('x-consume-in-after')) {
        await response.text();
        return response;
      }
      response.headers.set('x-after-status', String(response.status));
      return response;
    });
    router.route({ method: 'GET', path: '/ok', expose: true }, () => ({ ok: true }));

    // Consumed before finally: finally sees 500
    const beforeFinallyRes = await router.handle(
      new Request('http://localhost/consumed', { headers: { origin: 'https://app.example' } })
    );
    expect(beforeFinallyRes.status).toBe(500);
    expect(beforeFinallyRes.headers.get('x-after-status')).toBe('500');
    expect(beforeFinallyRes.headers.get('access-control-allow-origin')).toBe('https://app.example');

    // Consumed inside finally on a matched route
    const afterMatchedRes = await router.handle(
      new Request('http://localhost/ok', {
        headers: { origin: 'https://app.example', 'x-consume-in-after': '1' },
      })
    );
    expect(afterMatchedRes.status).toBe(500);
    expect(afterMatchedRes.headers.get('access-control-allow-origin')).toBe('https://app.example');

    // Consumed inside finally on an unmatched 404 route
    const afterUnmatchedRes = await router.handle(
      new Request('http://localhost/missing', {
        headers: { origin: 'https://app.example', 'x-consume-in-after': '1' },
      })
    );
    expect(afterUnmatchedRes.status).toBe(500);
    expect(afterUnmatchedRes.headers.get('access-control-allow-origin')).toBe('https://app.example');
  });

  it('turns fake-prototype and throwing-bodyUsed Proxy Responses into JSON 500 with per-request CORS', async () => {
    expect.hasAssertions();
    const { router, middleware } = makeRouter();
    router.setDevelopmentMode(false);
    router.setCorsHandler((response, request) => {
      const origin = request.headers.get('origin');
      if (origin === 'https://app.example') {
        response.headers.set('access-control-allow-origin', origin);
      }
      return response;
    });

    const INSPECT_CUSTOM = Symbol.for('nodejs.util.inspect.custom');
    const makeThrowingInspectError = (): Error => {
      const err = new Error('uninspectable failure');
      Object.defineProperty(err, INSPECT_CUSTOM, {
        value: () => {
          throw new Error('custom inspect exploded');
        },
      });
      return err;
    };
    const makeSelfThrowingProxy = (): Response => {
      const proxy: Response = new Proxy(new Response('x'), {
        get(target, prop, receiver) {
          if (prop === 'bodyUsed') {
            // oxlint-disable-next-line no-throw-literal -- testing self-throwing Proxy(Response)
            throw proxy;
          }
          return Reflect.get(target, prop, receiver);
        },
      });
      return proxy;
    };
    const makeInspectThrowingProxy = (): Response =>
      new Proxy(new Response('x'), {
        get(target, prop, receiver) {
          if (prop === 'bodyUsed') {
            throw makeThrowingInspectError();
          }
          return Reflect.get(target, prop, receiver);
        },
      });

    router.route({ method: 'GET', path: '/fake', expose: true }, () => {
      throw Object.create(Response.prototype);
    });
    router.route({ method: 'GET', path: '/self-proxy', expose: true }, () => {
      throw makeSelfThrowingProxy();
    });
    router.route({ method: 'GET', path: '/inspect-err', expose: true }, () => {
      throw makeThrowingInspectError();
    });
    router.route({ method: 'GET', path: '/inspect-proxy', expose: true }, () => makeInspectThrowingProxy());
    router.route({ method: 'GET', path: '/ok', expose: true }, () => ({ ok: true }));

    let afterRuns = 0;
    middleware.addFinally((response, ctx) => {
      const mode = ctx.request.headers.get('x-after-hostile');
      if (mode === 'fake') {
        afterRuns += 1;
        return Object.create(Response.prototype) as Response;
      }
      if (mode === 'self-proxy') {
        afterRuns += 1;
        return makeSelfThrowingProxy();
      }
      if (mode === 'inspect-proxy') {
        afterRuns += 1;
        return makeInspectThrowingProxy();
      }
      return response;
    });

    const previousLogLevel = process.env.VECTOR_LOG_LEVEL;
    process.env.VECTOR_LOG_LEVEL = 'error';
    try {
      for (const [url, headers] of [
        ['http://localhost/fake', {}],
        ['http://localhost/self-proxy', {}],
        ['http://localhost/inspect-err', {}],
        ['http://localhost/inspect-proxy', {}],
        ['http://localhost/ok', { 'x-after-hostile': 'fake' }],
        ['http://localhost/ok', { 'x-after-hostile': 'self-proxy' }],
        ['http://localhost/ok', { 'x-after-hostile': 'inspect-proxy' }],
        ['http://localhost/missing', { 'x-after-hostile': 'fake' }],
        ['http://localhost/missing', { 'x-after-hostile': 'self-proxy' }],
        ['http://localhost/missing', { 'x-after-hostile': 'inspect-proxy' }],
      ] as const) {
        afterRuns = 0;
        const res = await router.handle(new Request(url, { headers: { origin: 'https://app.example', ...headers } }));
        expect(res.status).toBe(500);
        expect(res.headers.get('access-control-allow-origin')).toBe('https://app.example');
        expect(await json<{ error: boolean; statusCode: number; message: string }>(res)).toMatchObject({
          error: true,
          statusCode: 500,
          message: 'Internal Server Error',
        });
        if ('x-after-hostile' in headers) {
          expect(afterRuns).toBe(1);
        }
      }
    } finally {
      if (previousLogLevel === undefined) {
        delete process.env.VECTOR_LOG_LEVEL;
      } else {
        process.env.VECTOR_LOG_LEVEL = previousLogLevel;
      }
    }
  });
});
