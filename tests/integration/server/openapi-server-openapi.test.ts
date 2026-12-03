import { describe, expect, it } from 'bun:test';
import { AuthManager } from '../../../src/auth/protected';
import { CacheManager } from '../../../src/cache/manager';
import { VectorRouter } from '../../../src/core/router';
import { VectorServer } from '../../../src/core/server';
import { MiddlewareManager } from '../../../src/middleware/manager';
import { AuthKind, OpenApiSecuritySchemeType } from '../../../src/types';

interface SpecResponse {
  content: Record<string, { schema: { properties: Record<string, { description?: string }> } }>;
}
interface SpecOperation {
  security?: Array<Record<string, unknown>>;
  responses: Record<string, SpecResponse>;
}
interface SpecDocument {
  openapi: string;
  info?: { title?: string; version?: string };
  paths: Record<string, Partial<Record<string, SpecOperation>>>;
  components: { securitySchemes: Record<string, unknown> };
}

function makeRouter() {
  const middleware = new MiddlewareManager();
  const auth = new AuthManager();
  const cache = new CacheManager();
  return new VectorRouter(middleware, auth, cache);
}

describe('OpenAPI server endpoints', () => {
  it('serves /openapi.json in development by default and keeps /docs disabled', async () => {
    const router = makeRouter();
    router.route({ method: 'GET', path: '/health', expose: true }, async () => ({ ok: true }));

    const server = new VectorServer(router, {
      development: true,
    });

    const openapiResponse = (server as any).tryHandleOpenAPIRequest(
      new Request('http://localhost/openapi.json')
    ) as Response;

    expect(openapiResponse).toBeInstanceOf(Response);
    expect(openapiResponse.status).toBe(200);

    const spec = (await openapiResponse.json()) as SpecDocument;
    expect(spec.paths['/health']).toBeDefined();

    const docsResponse = (server as any).tryHandleOpenAPIRequest(new Request('http://localhost/docs'));
    expect(docsResponse).toBeNull();
  });

  it('publishes security metadata in /openapi.json for auth-enabled routes', async () => {
    const router = makeRouter();
    router.setRouteBooleanDefaults({ auth: AuthKind.ApiKey });
    router.route({ method: 'GET', path: '/secure', expose: true, auth: AuthKind.HttpBearer }, async () => ({
      ok: true,
    }));
    router.route({ method: 'GET', path: '/secure-true', expose: true, auth: true }, async () => ({ ok: true }));
    router.route({ method: 'GET', path: '/secure-default', expose: true }, async () => ({ ok: true }));

    const server = new VectorServer(router, {
      development: true,
      openapi: {
        enabled: true,
        path: '/openapi.json',
        auth: {
          securitySchemeNames: {
            [AuthKind.HttpBearer]: 'jwtAuth',
          },
          securitySchemes: {
            [AuthKind.HttpBearer]: {
              type: OpenApiSecuritySchemeType.Http,
              scheme: 'bearer',
              bearerFormat: 'AccessToken',
            },
          },
        },
      },
    });

    const openapiResponse = (server as any).tryHandleOpenAPIRequest(
      new Request('http://localhost/openapi.json')
    ) as Response;
    expect(openapiResponse.status).toBe(200);

    const spec = (await openapiResponse.json()) as SpecDocument;
    expect(spec.paths['/secure']).toBeDefined();
    expect(spec.paths['/secure-true']).toBeDefined();
    expect(spec.paths['/secure-default']).toBeDefined();
    expect(spec.paths['/secure']!.get!.security).toEqual([{ jwtAuth: [] }]);
    expect(spec.paths['/secure-true']!.get!.security).toEqual([{ apiKeyAuth: [] }]);
    expect(spec.paths['/secure-default']!.get!.security).toEqual([{ apiKeyAuth: [] }]);
    expect(spec.components.securitySchemes.jwtAuth).toEqual(
      expect.objectContaining({
        type: OpenApiSecuritySchemeType.Http,
        scheme: 'bearer',
        bearerFormat: 'AccessToken',
      })
    );
  });

  it('suppresses openapi conversion warnings when not in debug logging mode', async () => {
    const previousNodeEnv = process.env.NODE_ENV;
    const previousLogLevel = process.env.LOG_LEVEL;
    process.env.NODE_ENV = 'development';
    delete process.env.LOG_LEVEL;

    const originalWarn = console.warn;
    const warnCalls: string[] = [];
    console.warn = (...args: any[]) => {
      warnCalls.push(args.map((arg) => String(arg)).join(' '));
    };

    try {
      const router = makeRouter();
      const throwingOutputSchema = {
        '~standard': {
          version: 1 as const,
          vendor: 'test',
          validate: async (value: unknown) => ({ value }),
          jsonSchema: {
            input: () => ({ type: 'object' }),
            output: () => {
              throw new Error('not supported');
            },
          },
        },
      };

      router.route(
        {
          method: 'GET',
          path: '/warn',
          expose: true,
          schema: {
            output: {
              200: throwingOutputSchema as any,
            },
          },
        },
        async () => ({ ok: true })
      );

      const server = new VectorServer(router, {
        development: true,
        openapi: {
          enabled: true,
          path: '/openapi.json',
        },
      });

      const response = (server as any).tryHandleOpenAPIRequest(new Request('http://localhost/openapi.json'));
      expect(response).toBeInstanceOf(Response);
      expect(warnCalls.length).toBe(0);
    } finally {
      console.warn = originalWarn;
      if (previousNodeEnv === undefined) {
        delete process.env.NODE_ENV;
      } else {
        process.env.NODE_ENV = previousNodeEnv;
      }
      if (previousLogLevel === undefined) {
        delete process.env.LOG_LEVEL;
      } else {
        process.env.LOG_LEVEL = previousLogLevel;
      }
    }
  });

  it('logs openapi conversion warnings in development when LOG_LEVEL=DEBUG', async () => {
    const previousNodeEnv = process.env.NODE_ENV;
    const previousLogLevel = process.env.LOG_LEVEL;
    const previousVectorLogLevel = process.env.VECTOR_LOG_LEVEL;
    process.env.NODE_ENV = 'development';
    process.env.LOG_LEVEL = 'DEBUG';
    process.env.VECTOR_LOG_LEVEL = 'debug';

    const originalWarn = console.warn;
    const warnCalls: string[] = [];
    console.warn = (...args: any[]) => {
      warnCalls.push(args.map((arg) => String(arg)).join(' '));
    };

    try {
      const router = makeRouter();
      const throwingOutputSchema = {
        '~standard': {
          version: 1 as const,
          vendor: 'test',
          validate: async (value: unknown) => ({ value }),
          jsonSchema: {
            input: () => ({ type: 'object' }),
            output: () => {
              throw new Error('not supported');
            },
          },
        },
      };

      router.route(
        {
          method: 'GET',
          path: '/warn-debug',
          expose: true,
          schema: {
            output: {
              200: throwingOutputSchema as any,
            },
          },
        },
        async () => ({ ok: true })
      );

      const server = new VectorServer(router, {
        development: true,
        openapi: {
          enabled: true,
          path: '/openapi.json',
        },
      });

      const response = (server as any).tryHandleOpenAPIRequest(new Request('http://localhost/openapi.json'));
      expect(response).toBeInstanceOf(Response);
      expect(warnCalls.some((msg) => msg.includes('Failed output schema conversion for /warn-debug (200)'))).toBe(true);
    } finally {
      console.warn = originalWarn;
      if (previousNodeEnv === undefined) {
        delete process.env.NODE_ENV;
      } else {
        process.env.NODE_ENV = previousNodeEnv;
      }
      if (previousLogLevel === undefined) {
        delete process.env.LOG_LEVEL;
      } else {
        process.env.LOG_LEVEL = previousLogLevel;
      }
      if (previousVectorLogLevel === undefined) {
        delete process.env.VECTOR_LOG_LEVEL;
      } else {
        process.env.VECTOR_LOG_LEVEL = previousVectorLogLevel;
      }
    }
  });

  it('is disabled by default when development is undefined and NODE_ENV unset', () => {
    const previousNodeEnv = process.env.NODE_ENV;
    delete process.env.NODE_ENV;

    try {
      const router = makeRouter();
      router.route({ method: 'GET', path: '/health', expose: true }, async () => ({ ok: true }));

      const server = new VectorServer(router, {});

      expect((server as any).openapiConfig.enabled).toBe(false);
      expect((server as any).tryHandleOpenAPIRequest(new Request('http://localhost/openapi.json'))).toBeNull();
    } finally {
      if (previousNodeEnv === undefined) {
        delete process.env.NODE_ENV;
      } else {
        process.env.NODE_ENV = previousNodeEnv;
      }
    }
  });

  it('returns 404 for GET /openapi.json over HTTP when unconfigured and NODE_ENV is unset', async () => {
    const previousNodeEnv = process.env.NODE_ENV;
    delete process.env.NODE_ENV;

    const router = makeRouter();
    router.route({ method: 'GET', path: '/health', expose: true }, async () => ({ ok: true }));
    const server = new VectorServer(router, { port: 0, hostname: '127.0.0.1' });

    let bunServer: Awaited<ReturnType<VectorServer['start']>> | undefined;
    try {
      bunServer = await server.start();
      const openapiRes = await fetch(`http://127.0.0.1:${bunServer.port}/openapi.json`);
      expect(openapiRes.status).toBe(404);
      expect((await fetch(`http://127.0.0.1:${bunServer.port}/health`)).status).toBe(200);
    } finally {
      bunServer?.stop();
      if (previousNodeEnv === undefined) {
        delete process.env.NODE_ENV;
      } else {
        process.env.NODE_ENV = previousNodeEnv;
      }
    }
  });

  it('warns when enabled outside development and stays silent with development: true', () => {
    const router = makeRouter();
    router.route({ method: 'GET', path: '/health', expose: true }, async () => ({ ok: true }));

    const previousVectorLogLevel = process.env.VECTOR_LOG_LEVEL;
    process.env.VECTOR_LOG_LEVEL = 'warn';
    const originalWarn = console.warn;
    const warnCalls: string[] = [];
    console.warn = (...args: any[]) => {
      warnCalls.push(args.map((arg) => String(arg)).join(' '));
    };

    try {
      const forced = new VectorServer(router, { openapi: true });
      expect((forced as any).openapiConfig.enabled).toBe(true);
      expect(warnCalls).toEqual(['[vector] OpenAPI is enabled outside development; /openapi.json is public']);

      new VectorServer(router, { openapi: { enabled: true } });
      expect(warnCalls.length).toBe(2);

      new VectorServer(router, { development: true, openapi: { enabled: true } });
      new VectorServer(router, { development: true });
      expect(warnCalls.length).toBe(2);
    } finally {
      console.warn = originalWarn;
      if (previousVectorLogLevel === undefined) {
        delete process.env.VECTOR_LOG_LEVEL;
      } else {
        process.env.VECTOR_LOG_LEVEL = previousVectorLogLevel;
      }
    }
  });

  it('invalidates cached spec and docs HTML when routes are added after start', async () => {
    const router = makeRouter();
    router.route({ method: 'GET', path: '/health', expose: true }, async () => ({ ok: true }));

    const server = new VectorServer(router, {
      port: 0,
      hostname: '127.0.0.1',
      development: true,
      openapi: {
        enabled: true,
        path: '/openapi.json',
        docs: { enabled: true, path: '/docs' },
      },
    });

    let bunServer: Awaited<ReturnType<VectorServer['start']>> | undefined;
    try {
      bunServer = await server.start();
      const base = `http://127.0.0.1:${bunServer.port}`;

      const firstSpec = (await (await fetch(`${base}/openapi.json`)).json()) as SpecDocument;
      expect(firstSpec.paths['/late-route']).toBeUndefined();
      const firstDocs = (await (await fetch(`${base}/docs/openapi.json`)).json()) as SpecDocument;
      expect(firstDocs.paths['/late-route']).toBeUndefined();

      router.route({ method: 'GET', path: '/late-route', expose: true }, async () => ({ late: true }));

      const secondSpec = (await (await fetch(`${base}/openapi.json`)).json()) as SpecDocument;
      expect(secondSpec.paths['/late-route']).toBeDefined();
      const secondDocs = (await (await fetch(`${base}/docs/openapi.json`)).json()) as SpecDocument;
      expect(secondDocs.paths['/late-route']).toBeDefined();
    } finally {
      bunServer?.stop();
    }
  });

  it('serves /openapi.json with an etag and answers 304 on If-None-Match', async () => {
    const router = makeRouter();
    router.route({ method: 'GET', path: '/health', expose: true }, async () => ({ ok: true }));

    const server = new VectorServer(router, {
      port: 0,
      hostname: '127.0.0.1',
      development: true,
      openapi: {
        enabled: true,
        path: '/openapi.json',
      },
    });

    let bunServer: Awaited<ReturnType<VectorServer['start']>> | undefined;
    try {
      bunServer = await server.start();
      const base = `http://127.0.0.1:${bunServer.port}`;

      const firstRes = await fetch(`${base}/openapi.json`);
      const etag = firstRes.headers.get('etag');
      expect(etag).toBeTruthy();
      expect(firstRes.headers.get('content-type')).toBe('application/json; charset=utf-8');
      expect(firstRes.headers.get('cache-control')).toBe('public, max-age=0, must-revalidate');

      const secondRes = await fetch(`${base}/openapi.json`, { headers: { 'if-none-match': etag! } });
      expect(secondRes.status).toBe(304);
      expect(secondRes.headers.get('etag')).toBe(etag);
      expect(await secondRes.text()).toBe('');
    } finally {
      bunServer?.stop();
    }
  });

  it('answers HEAD for /openapi.json and /docs with GET headers and empty body', async () => {
    const router = makeRouter();
    router.route({ method: 'GET', path: '/health', expose: true }, async () => ({ ok: true }));

    const server = new VectorServer(router, {
      port: 0,
      hostname: '127.0.0.1',
      development: true,
      openapi: {
        enabled: true,
        path: '/openapi.json',
        docs: { enabled: true, path: '/docs' },
      },
    });

    let bunServer: Awaited<ReturnType<VectorServer['start']>> | undefined;
    try {
      bunServer = await server.start();
      const base = `http://127.0.0.1:${bunServer.port}`;

      const getSpec = await fetch(`${base}/openapi.json`);
      const headSpec = await fetch(`${base}/openapi.json`, { method: 'HEAD' });
      expect(headSpec.status).toBe(200);
      expect(headSpec.headers.get('content-type')).toBe(getSpec.headers.get('content-type'));
      expect(headSpec.headers.get('etag')).toBe(getSpec.headers.get('etag'));
      expect(await headSpec.text()).toBe('');

      const getDocs = await fetch(`${base}/docs`);
      const headDocs = await fetch(`${base}/docs`, { method: 'HEAD' });
      expect(headDocs.status).toBe(200);
      expect(headDocs.headers.get('content-type')).toBe(getDocs.headers.get('content-type'));
      expect(headDocs.headers.get('etag')).toBe(getDocs.headers.get('etag'));
      expect(await headDocs.text()).toBe('');
    } finally {
      bunServer?.stop();
    }
  });

  it('logs reserved path conflicts for routes added after start while built-ins keep answering', async () => {
    const router = makeRouter();
    router.route({ method: 'GET', path: '/health', expose: true }, async () => ({ ok: true }));

    const server = new VectorServer(router, {
      port: 0,
      hostname: '127.0.0.1',
      development: true,
      openapi: {
        enabled: true,
        path: '/openapi.json',
        docs: { enabled: true, path: '/docs' },
      },
    });

    const originalError = console.error;
    const previousVectorLogLevel = process.env.VECTOR_LOG_LEVEL;
    // Explicit level mirrors tests/logger.test.ts: an unset VECTOR_LOG_LEVEL combined with
    // bun test's console interception swallows the sink call.
    process.env.VECTOR_LOG_LEVEL = 'error';
    const errorCalls: string[] = [];
    console.error = (...args: any[]) => {
      errorCalls.push(args.map((arg) => String(arg)).join(' '));
    };

    let bunServer: Awaited<ReturnType<VectorServer['start']>> | undefined;
    try {
      bunServer = await server.start();
      const base = `http://127.0.0.1:${bunServer.port}`;

      router.route({ method: 'GET', path: '/openapi.json', expose: true }, async () => ({ hijacked: true }));

      expect(errorCalls.some((message) => /reserved path conflict/i.test(message))).toBe(true);

      const specRes = await fetch(`${base}/openapi.json`);
      expect(specRes.status).toBe(200);
      const spec = (await specRes.json()) as SpecDocument;
      expect(spec.openapi).toBeDefined();
      expect(spec.paths['/openapi.json']).toBeUndefined();
    } finally {
      console.error = originalError;
      if (previousVectorLogLevel === undefined) {
        delete process.env.VECTOR_LOG_LEVEL;
      } else {
        process.env.VECTOR_LOG_LEVEL = previousVectorLogLevel;
      }
      bunServer?.stop();
    }
  });
});
