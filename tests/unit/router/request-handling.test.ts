import { beforeEach, describe, expect, it } from 'bun:test';
import { AuthManager } from '../../../src/auth/protected';
import { CacheManager } from '../../../src/cache/manager';
import { VectorRouter } from '../../../src/core/router';
import { MiddlewareManager } from '../../../src/middleware/manager';
import { AuthKind } from '../../../src/types';

let router: VectorRouter;
let middlewareManager: MiddlewareManager;
let authManager: AuthManager;
let cacheManager: CacheManager;

beforeEach(() => {
  middlewareManager = new MiddlewareManager();
  authManager = new AuthManager();
  cacheManager = new CacheManager();
  router = new VectorRouter(middlewareManager, authManager, cacheManager);
});
describe('Request Handling', () => {
  it('should match routes correctly', async () => {
    router.route({ method: 'GET', path: '/test', expose: true }, async () => ({
      result: 'test',
    }));
    const response = await router.handle(new Request('http://localhost/test'));
    expect(response).toBeInstanceOf(Response);
    expect(response.status).toBe(200);
  });

  it('should return 404 for unmatched routes with standard error body including ISO timestamp', async () => {
    const response = await router.handle(new Request('http://localhost/nonexistent'));
    expect(response).toBeInstanceOf(Response);
    expect(response.status).toBe(404);
    expect(response.headers.get('content-type')).toBe('application/json');
    const body = (await response.json()) as {
      error: boolean;
      message: string;
      statusCode: number;
      timestamp?: string;
    };
    expect(body).toMatchObject({ error: true, message: 'Not Found', statusCode: 404 });
    expect(typeof body.timestamp).toBe('string');
    expect(new Date(body.timestamp as string).toISOString()).toBe(body.timestamp as string);
  });

  it('should build a fresh 404 response per unmatched request and run finally middleware + CORS', async () => {
    let finallySeen = 0;
    middlewareManager.addFinally((res) => {
      finallySeen += 1;
      res.headers.set('x-finally', `hit-${finallySeen}`);
      return res;
    });
    router.setCorsHeaders([['access-control-allow-origin', '*']]);

    const first = await router.handle(new Request('http://localhost/missing-1'));
    const second = await router.handle(new Request('http://localhost/missing-2', { method: 'HEAD' }));

    expect(first.status).toBe(404);
    expect(first.headers.get('x-finally')).toBe('hit-1');
    expect(first.headers.get('access-control-allow-origin')).toBe('*');
    const firstBody = (await first.json()) as { timestamp: string };
    expect(new Date(firstBody.timestamp).toISOString()).toBe(firstBody.timestamp);

    expect(second.status).toBe(404);
    expect(second.headers.get('x-finally')).toBe('hit-2');
    expect(second.headers.get('access-control-allow-origin')).toBe('*');
    const secondBody = (await second.json()) as { timestamp: string };
    expect(new Date(secondBody.timestamp).toISOString()).toBe(secondBody.timestamp);
    expect(finallySeen).toBe(2);
  });

  it('should return 403 for non-exposed routes and omit them from OPTIONS and 405 Allow headers', async () => {
    router.route({ method: 'GET', path: '/internal', expose: false }, async () => ({
      internal: true,
    }));
    expect((await router.handle(new Request('http://localhost/internal', { method: 'GET' }))).status).toBe(403);
    expect((await router.handle(new Request('http://localhost/internal', { method: 'HEAD' }))).status).toBe(403);

    const optHiddenOnly = await router.handle(new Request('http://localhost/internal', { method: 'OPTIONS' }));
    expect(optHiddenOnly.status).toBe(404);
    expect(optHiddenOnly.headers.get('Allow')).toBeNull();

    const postHiddenOnly = await router.handle(new Request('http://localhost/internal', { method: 'POST' }));
    expect(postHiddenOnly.status).toBe(404);
    expect(postHiddenOnly.headers.get('Allow')).toBeNull();

    // Mixed exposed + unexposed methods on the same path: Allow lists only exposed methods.
    router.route({ method: 'GET', path: '/mixed', expose: true }, async () => ({ ok: true }));
    router.route({ method: 'DELETE', path: '/mixed', expose: false }, async () => ({ deleted: true }));

    expect((await router.handle(new Request('http://localhost/mixed', { method: 'DELETE' }))).status).toBe(403);
    const optMixed = await router.handle(new Request('http://localhost/mixed', { method: 'OPTIONS' }));
    expect(optMixed.status).toBe(204);
    expect(optMixed.headers.get('Allow')).toBe('GET, HEAD, OPTIONS');

    const postMixed = await router.handle(new Request('http://localhost/mixed', { method: 'POST' }));
    expect(postMixed.status).toBe(405);
    expect(postMixed.headers.get('Allow')).toBe('GET, HEAD, OPTIONS');
  });

  it('updates Allow visibility when setRouteBooleanDefaults changes expose on previously registered routes', async () => {
    router.route({ method: 'GET', path: '/late-hidden' }, async () => ({ ok: true }));
    expect((await router.handle(new Request('http://localhost/late-hidden', { method: 'OPTIONS' }))).status).toBe(204);

    router.setRouteBooleanDefaults({ expose: false });
    expect((await router.handle(new Request('http://localhost/late-hidden', { method: 'GET' }))).status).toBe(403);
    const optAfter = await router.handle(new Request('http://localhost/late-hidden', { method: 'OPTIONS' }));
    expect(optAfter.status).toBe(404);
    expect(optAfter.headers.get('Allow')).toBeNull();
  });

  it('should require auth by default when enabled globally', async () => {
    router.setRouteBooleanDefaults({ auth: true });
    router.route(
      {
        method: 'GET',
        path: '/default-protected',
        expose: true,
      },
      async () => ({ ok: true })
    );

    const request = new Request('http://localhost/default-protected', { method: 'GET' });
    const response = await router.handle(request);

    expect(response.status).toBe(401);
  });

  it('should require auth when default auth kind is configured globally', async () => {
    router.setRouteBooleanDefaults({ auth: AuthKind.HttpBasic });
    router.route(
      {
        method: 'GET',
        path: '/default-protected-kind',
        expose: true,
      },
      async () => ({ ok: true })
    );

    const request = new Request('http://localhost/default-protected-kind', { method: 'GET' });
    const response = await router.handle(request);

    expect(response.status).toBe(401);
  });

  it('should normalize auth:true to the default auth kind when configured', () => {
    router.setRouteBooleanDefaults({ auth: AuthKind.HttpDigest });
    router.route(
      {
        method: 'GET',
        path: '/default-kind-explicit-true',
        expose: true,
        auth: true,
      },
      async () => ({ ok: true })
    );

    const route = router.getRouteDefinitions().find((entry) => entry.path === '/default-kind-explicit-true');
    expect(route?.options.auth).toBe(AuthKind.HttpDigest);
  });

  it('should allow route-level auth override when global auth default is enabled', async () => {
    router.setRouteBooleanDefaults({ auth: true });
    router.route(
      {
        method: 'GET',
        path: '/public',
        expose: true,
        auth: false,
      },
      async () => ({ ok: true })
    );

    const request = new Request('http://localhost/public', { method: 'GET' });
    const response = await router.handle(request);

    expect(response.status).toBe(200);
  });

  it('should apply expose default and allow explicit override', async () => {
    router.setRouteBooleanDefaults({ expose: false });
    router.route(
      {
        method: 'GET',
        path: '/hidden-default',
      },
      async () => ({ ok: true })
    );
    router.route(
      {
        method: 'GET',
        path: '/visible-override',
        expose: true,
      },
      async () => ({ ok: true })
    );

    const hiddenResponse = await router.handle(new Request('http://localhost/hidden-default', { method: 'GET' }));
    const visibleResponse = await router.handle(new Request('http://localhost/visible-override', { method: 'GET' }));

    expect(hiddenResponse.status).toBe(403);
    expect(visibleResponse.status).toBe(200);
  });

  it('should apply rawRequest default and allow explicit override', async () => {
    expect.hasAssertions();
    router.setRouteBooleanDefaults({ rawRequest: true });
    let defaultCaptured: unknown = 'unset';
    let overrideCaptured: unknown = 'unset';

    router.route(
      {
        method: 'POST',
        path: '/raw-default',
        expose: true,
      },
      async (req) => {
        defaultCaptured = req.content;
        return { ok: true };
      }
    );
    router.route(
      {
        method: 'POST',
        path: '/raw-override',
        expose: true,
        rawRequest: false,
      },
      async (req) => {
        overrideCaptured = req.content;
        return { ok: true };
      }
    );

    await router.handle(
      new Request('http://localhost/raw-default', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ a: 1 }),
      })
    );
    await router.handle(
      new Request('http://localhost/raw-override', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ a: 1 }),
      })
    );

    expect(defaultCaptured).toBeUndefined();
    expect(overrideCaptured).toEqual({ a: 1 });
  });

  it('should apply rawResponse default and allow explicit override', async () => {
    router.setRouteBooleanDefaults({ rawResponse: true });

    router.route(
      {
        method: 'GET',
        path: '/raw-response-default',
        expose: true,
      },
      async () => 'plain-default'
    );
    router.route(
      {
        method: 'GET',
        path: '/raw-response-override',
        expose: true,
        rawResponse: false,
      },
      async () => 'json-override'
    );

    const defaultResponse = await router.handle(new Request('http://localhost/raw-response-default'));
    const overrideResponse = await router.handle(new Request('http://localhost/raw-response-override'));

    expect(defaultResponse.status).toBe(200);
    expect(await defaultResponse.text()).toBe('plain-default');

    expect(overrideResponse.status).toBe(200);
    expect(await overrideResponse.text()).toBe('"json-override"');
  });

  it('should apply validate default and allow explicit override', async () => {
    expect.hasAssertions();
    router.setRouteBooleanDefaults({ rawRequest: true, validate: false });
    let skippedCalled = false;
    let validatedCalled = false;

    const failingSchema = {
      '~standard': {
        version: 1 as const,
        vendor: 'test',
        validate: async () => ({
          issues: [{ message: 'must fail', path: ['body'] }],
        }),
      },
    };

    router.route(
      {
        method: 'POST',
        path: '/validate-raw-default-skip',
        expose: true,
        schema: { input: failingSchema },
      },
      async () => {
        skippedCalled = true;
        return { ok: true };
      }
    );
    router.route(
      {
        method: 'POST',
        path: '/validate-raw-default-override',
        expose: true,
        validate: true,
        schema: { input: failingSchema },
      },
      async () => {
        validatedCalled = true;
        return { ok: true };
      }
    );

    const skippedResponse = await router.handle(
      new Request('http://localhost/validate-raw-default-skip', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ a: 1 }),
      })
    );
    const validatedResponse = await router.handle(
      new Request('http://localhost/validate-raw-default-override', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ a: 1 }),
      })
    );

    expect(skippedResponse.status).toBe(200);
    expect(skippedCalled).toBe(true);
    expect(validatedResponse.status).toBe(422);
    expect(validatedCalled).toBe(false);
  });

  it('should match correct HTTP methods', async () => {
    router.route({ method: 'POST', path: '/data', expose: true }, async () => 'post');
    router.route({ method: 'GET', path: '/data', expose: true }, async () => 'get');
    const getResponse = await router.handle(new Request('http://localhost/data', { method: 'GET' }));
    const postResponse = await router.handle(new Request('http://localhost/data', { method: 'POST' }));
    expect(getResponse.status).toBe(200);
    expect(postResponse.status).toBe(200);
  });

  it('should not fall through OPTIONS to GET handlers', async () => {
    expect.hasAssertions();
    let getCalled = false;

    router.route({ method: 'GET', path: '/options-check', expose: true }, async () => {
      getCalled = true;
      return 'get';
    });

    const optionsResponse = await router.handle(new Request('http://localhost/options-check', { method: 'OPTIONS' }));

    expect(optionsResponse.status).toBe(204);
    expect(optionsResponse.headers.get('Allow')).toBe('GET, HEAD, OPTIONS');
    expect(getCalled).toBe(false);
  });

  it('returns 405 with Allow when the path matches but the method does not', async () => {
    expect.hasAssertions();
    let getCalled = false;
    router.route({ method: 'GET', path: '/h', expose: true }, async () => {
      getCalled = true;
      return 'get';
    });

    const response = await router.handle(new Request('http://localhost/h', { method: 'POST' }));

    expect(response.status).toBe(405);
    expect(response.headers.get('Allow')).toBe('GET, HEAD, OPTIONS');
    expect(getCalled).toBe(false);
    expect(await response.json()).toMatchObject({ error: true, statusCode: 405 });
  });

  it('returns 404 (not 405) for paths no route matches', async () => {
    router.route({ method: 'GET', path: '/known', expose: true }, async () => 'known');
    const response = await router.handle(new Request('http://localhost/unknown', { method: 'POST' }));
    expect(response.status).toBe(404);
  });

  it('lists every registered method plus HEAD/OPTIONS in Allow for param routes', async () => {
    router.route({ method: 'DELETE', path: '/users/:id', expose: true }, async () => 'deleted');
    router.route({ method: 'GET', path: '/users/:id', expose: true }, async () => 'user');

    const response = await router.handle(new Request('http://localhost/users/7', { method: 'POST' }));

    expect(response.status).toBe(405);
    expect(response.headers.get('Allow')).toBe('DELETE, GET, HEAD, OPTIONS');
  });

  it('does not report 405 for OPTIONS on an explicitly registered OPTIONS route', async () => {
    router.route(
      { method: 'OPTIONS', path: '/explicit', expose: true },
      async () => new Response('custom', { status: 200 })
    );
    const response = await router.handle(new Request('http://localhost/explicit', { method: 'OPTIONS' }));
    expect(response.status).toBe(200);
    expect(await response.text()).toBe('custom');
  });

  it('should allow HEAD to use GET handlers when HEAD is not defined', async () => {
    expect.hasAssertions();
    let getCalled = false;

    router.route({ method: 'GET', path: '/head-fallback', expose: true }, async () => {
      getCalled = true;
      return 'ok';
    });

    const headResponse = await router.handle(new Request('http://localhost/head-fallback', { method: 'HEAD' }));

    expect(headResponse.status).toBe(200);
    expect(getCalled).toBe(true);
  });

  it('does not mutate request with derived route params when native request does not provide params', async () => {
    expect.hasAssertions();
    let capturedParams: any;

    router.route({ method: 'GET', path: '/native/:id', expose: true }, async (ctx) => {
      capturedParams = (ctx.request as any).params;
      return { ok: true };
    });

    const routeTable = router.getRouteTable();
    const methodMap = routeTable['/native/:id'] as Record<string, (request: Request) => Promise<Response>>;
    expect(methodMap.GET).toBeDefined();
    const response = await methodMap.GET!(new Request('http://localhost/native/123'));

    expect(response.status).toBe(200);
    expect(capturedParams).toBeUndefined();
    expect(await response.json()).toEqual({ ok: true });
  });

  it('does not mutate request with multiple derived params when native request does not provide params', async () => {
    expect.hasAssertions();
    let capturedParams: any;

    router.route({ method: 'GET', path: '/orgs/:orgId/users/:userId', expose: true }, async (ctx) => {
      capturedParams = (ctx.request as any).params;
      return { ok: true };
    });

    const routeTable = router.getRouteTable();
    const methodMap = routeTable['/orgs/:orgId/users/:userId'] as Record<
      string,
      (request: Request) => Promise<Response>
    >;
    expect(methodMap.GET).toBeDefined();
    const response = await methodMap.GET!(new Request('http://localhost/orgs/acme/users/42'));

    expect(response.status).toBe(200);
    expect(capturedParams).toBeUndefined();
    expect(await response.json()).toEqual({ ok: true });
  });
});
