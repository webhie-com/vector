import { afterAll, beforeEach, describe, expect, it } from 'bun:test';
import { rmdirSync, rmSync } from 'node:fs';
import { getVectorInstance, type Vector } from '../../../src/core/vector';
import type {
  AfterMiddlewareHandler,
  BeforeMiddlewareHandler,
  DefaultVectorTypes,
  VectorConfig,
} from '../../../src/types';
import { useVectorApp } from '../../helpers/vector-app';

afterAll(() => {
  // The development-mode auto-discovery test writes ./.vector/routes.generated.ts
  // (RouteGenerator's fixed default path); undo that repo side effect. An rmdir
  // only succeeds when the directory is empty, so user data is never touched.
  rmSync('.vector/routes.generated.ts', { force: true });
  try {
    rmdirSync('.vector');
  } catch {
    // Not empty — not ours to remove.
  }
});

describe('Middleware Integration with Auto-Discovery', () => {
  useVectorApp();

  beforeEach(() => {
    // Auto-discovered fixtures include an `auth: true` route; startServer fails fast
    // without a protected handler, so configure one for every start in this suite.
    getVectorInstance().setProtectedHandler(async () => ({ id: 'fixture-user' }));
  });

  it('should execute before middleware for auto-discovered routes', async () => {
    expect.hasAssertions();
    let middlewareExecuted = false;

    const beforeMiddleware: BeforeMiddlewareHandler = async (context) => {
      middlewareExecuted = true;
      context.metadata.fromMiddleware = 'test-value';
    };

    const config: VectorConfig = {
      port: 0,
      hostname: 'localhost',
      routesDir: './tests/fixtures/routes',
      autoDiscover: true,
      before: [beforeMiddleware],
    };

    const vector = getVectorInstance();
    const server = await vector.startServer(config);
    const port = server.port;

    // Make a request to test the middleware
    const response = await fetch(`http://localhost:${port}/hello`);

    expect(middlewareExecuted).toBe(true);
    expect(response.status).toBe(200);

    server.stop();
  });

  it('should stop execution when before middleware returns Response', async () => {
    // Return early response
    const beforeMiddleware: BeforeMiddlewareHandler = async (_request) =>
      new Response('Blocked by middleware', { status: 403 });

    const config: VectorConfig = {
      port: 0,
      hostname: 'localhost',
      routesDir: './tests/fixtures/routes',
      autoDiscover: true,
      before: [beforeMiddleware],
    };

    const vector = getVectorInstance();
    const server = await vector.startServer(config);
    const port = server.port;

    // Make a request - should be blocked by middleware
    const response = await fetch(`http://localhost:${port}/hello`);
    const text = await response.text();

    expect(response.status).toBe(403);
    expect(text).toBe('Blocked by middleware');

    server.stop();
  });

  it('should execute after/finally middleware for auto-discovered routes', async () => {
    expect.hasAssertions();
    let finallyExecuted = false;
    const customHeader = 'X-Custom-Header';

    const afterMiddleware: AfterMiddlewareHandler = async (response, _request) => {
      finallyExecuted = true;
      const headers = new Headers(response.headers);
      headers.set(customHeader, 'middleware-added');
      return new Response(response.body, {
        status: response.status,
        headers,
      });
    };

    const config: VectorConfig = {
      port: 0,
      hostname: 'localhost',
      routesDir: './tests/fixtures/routes',
      autoDiscover: true,
      finally: [afterMiddleware],
    };

    const vector = getVectorInstance();
    const server = await vector.startServer(config);
    const port = server.port;

    // Make a request to test the after middleware
    const response = await fetch(`http://localhost:${port}/hello`);

    expect(finallyExecuted).toBe(true);
    expect(response.headers.get(customHeader)).toBe('middleware-added');

    server.stop();
  });

  it('should handle errors thrown in before middleware', async () => {
    expect.hasAssertions();
    const beforeMiddleware: BeforeMiddlewareHandler = async (_request) => {
      throw new Error('Middleware error');
    };

    const config: VectorConfig = {
      port: 0,
      hostname: 'localhost',
      routesDir: './tests/fixtures/routes',
      autoDiscover: true,
      development: true,
      before: [beforeMiddleware],
    };

    const vector = getVectorInstance();
    const server = await vector.startServer(config);
    const port = server.port;

    // Make a request - should get error response
    const response = await fetch(`http://localhost:${port}/hello`);
    const data = (await response.json()) as { error: boolean; message: string };

    expect(response.status).toBe(500);
    expect(data.error).toBe(true);
    expect(data.message).toContain('Middleware error');

    server.stop();
  });

  it('should execute multiple middleware in order', async () => {
    expect.hasAssertions();
    const executionOrder: string[] = [];

    const middleware1: BeforeMiddlewareHandler = async (context) => {
      executionOrder.push('first');
      context.metadata.first = true;
    };

    const middleware2: BeforeMiddlewareHandler = async (context) => {
      executionOrder.push('second');
      context.metadata.second = true;
    };

    const middleware3: BeforeMiddlewareHandler = async (context) => {
      executionOrder.push('third');
      context.metadata.third = true;
    };

    const config: VectorConfig = {
      port: 0,
      hostname: 'localhost',
      routesDir: './tests/fixtures/routes',
      autoDiscover: true,
      before: [middleware1, middleware2, middleware3],
    };

    const vector = getVectorInstance();
    const server = await vector.startServer(config);
    const port = server.port;

    // Make a request
    await fetch(`http://localhost:${port}/hello`);

    expect(executionOrder).toEqual(['first', 'second', 'third']);

    server.stop();
  });

  it('should load middleware from config file', async () => {
    expect.hasAssertions();
    // Create a test config with middleware
    const testMiddleware: BeforeMiddlewareHandler = async (context) => {
      context.metadata.testMiddleware = true;
    };

    const testAfterMiddleware: AfterMiddlewareHandler = async (response, _request) => {
      const headers = new Headers(response.headers);
      headers.set('X-Test-Middleware', 'true');
      return new Response(response.body, {
        status: response.status,
        headers,
      });
    };

    const config: VectorConfig = {
      port: 0,
      hostname: 'localhost',
      routesDir: './tests/fixtures/routes',
      autoDiscover: true,
      before: [testMiddleware],
      finally: [testAfterMiddleware],
    };

    const vector = getVectorInstance();
    const server = await vector.startServer(config);
    const port = server.port;

    const response = await fetch(`http://localhost:${port}/hello`);
    const data = (await response.json()) as { message?: string };

    expect(response.status).toBe(200);
    expect(response.headers.get('X-Test-Middleware')).toBe('true');
    expect((data as { message?: string }).message).toBeDefined();

    server.stop();
  });
});

// VEC-14: `finally` must run for every matched-route response (401/403/before short-circuit/
// 200/500) AND 404s, with CORS applied after `finally`. Preflight is the documented exception.
describe('finally middleware runs for all responses (VEC-14)', () => {
  useVectorApp();

  beforeEach(() => {
    getVectorInstance().setProtectedHandler(async () => ({ id: 'fixture-user' }));
  });

  interface FinallyCase {
    name: string;
    path: string;
    status: number;
    method?: string;
    before?: BeforeMiddlewareHandler[];
    afterStart?: (vector: Vector<DefaultVectorTypes>) => void;
  }

  const cases: FinallyCase[] = [
    { name: '200', path: '/hello', status: 200 },
    {
      name: '401',
      path: '/finally-auth',
      status: 401,
      afterStart: (vector) => {
        vector.setProtectedHandler(async () => {
          throw new Error('denied');
        });
        vector.addRoute({ method: 'GET', path: '/finally-auth', expose: true, auth: true }, async () => ({ ok: true }));
      },
    },
    {
      name: '403',
      path: '/finally-hidden',
      status: 403,
      afterStart: (vector) => {
        vector.addRoute({ method: 'GET', path: '/finally-hidden', expose: false }, async () => ({ ok: true }));
      },
    },
    {
      name: 'before-short-circuit',
      path: '/hello',
      status: 451,
      before: [async () => new Response('blocked', { status: 451 })],
    },
    {
      name: '500',
      path: '/finally-boom',
      status: 500,
      afterStart: (vector) => {
        vector.addRoute({ method: 'GET', path: '/finally-boom', expose: true }, async () => {
          throw new Error('boom');
        });
      },
    },
    { name: '404', path: '/finally-missing', status: 404 },
  ];

  const startAndFetch = async (testCase: FinallyCase, configOverrides: Partial<VectorConfig> = {}) => {
    let finallyCalls = 0;
    const finallyMiddleware: AfterMiddlewareHandler = async (response) => {
      finallyCalls += 1;
      const headers = new Headers(response.headers);
      headers.set('x-finally', 'yes');
      return new Response(response.body, { status: response.status, headers });
    };

    const vector = getVectorInstance();
    const config: VectorConfig = {
      port: 0,
      hostname: 'localhost',
      routesDir: './tests/fixtures/routes',
      autoDiscover: true,
      finally: [finallyMiddleware],
      ...(testCase.before ? { before: testCase.before } : {}),
      ...configOverrides,
    };

    const server = await vector.startServer(config);
    // Routes must be added after startServer: auto-discovery clears the table on start.
    testCase.afterStart?.(vector);

    let response: Response;
    try {
      response = await fetch(`http://localhost:${server.port}${testCase.path}`, {
        method: testCase.method ?? 'GET',
      });
    } finally {
      server.stop();
    }
    return { response, finallyCalls };
  };

  it.each(cases)('runs finally for $name responses', async ({ name, path, status, before, afterStart }) => {
    const { response, finallyCalls } = await startAndFetch({ name, path, status, before, afterStart });
    expect(response.status).toBe(status);
    expect(finallyCalls).toBe(1);
    expect(response.headers.get('x-finally')).toBe('yes');
  });

  it.each(cases)('applies CORS after finally for $name responses when CORS is enabled', async ({
    name,
    path,
    status,
    before,
    afterStart,
  }) => {
    const { response, finallyCalls } = await startAndFetch(
      { name, path, status, before, afterStart },
      {
        cors: { origin: 'https://app.example.com', credentials: true },
      }
    );
    expect(response.status).toBe(status);
    expect(finallyCalls).toBe(1);
    // finally ran (header present) AND CORS ran afterwards (origin header present).
    expect(response.headers.get('x-finally')).toBe('yes');
    expect(response.headers.get('access-control-allow-origin')).toBe('https://app.example.com');
  });

  it('does NOT run finally for CORS preflight (OPTIONS) requests', async () => {
    expect.hasAssertions();
    let finallyCalls = 0;
    const finallyMiddleware: AfterMiddlewareHandler = async (response) => {
      finallyCalls += 1;
      return response;
    };

    const vector = getVectorInstance();
    const server = await vector.startServer({
      port: 0,
      hostname: 'localhost',
      routesDir: './tests/fixtures/routes',
      autoDiscover: true,
      cors: { origin: 'https://app.example.com', credentials: true },
      finally: [finallyMiddleware],
    });

    let response: Response;
    try {
      // VEC-15: only OPTIONS with both Origin and Access-Control-Request-Method is a
      // preflight (bare OPTIONS goes to the router as 204 + Allow, which runs finally).
      response = await fetch(`http://localhost:${server.port}/hello`, {
        method: 'OPTIONS',
        headers: { origin: 'https://app.example.com', 'access-control-request-method': 'POST' },
      });
    } finally {
      server.stop();
    }

    expect(response.status).toBe(204);
    expect(finallyCalls).toBe(0);
    expect(response.headers.get('x-finally')).toBeNull();
    expect(response.headers.get('access-control-allow-origin')).toBe('https://app.example.com');
  });
});
