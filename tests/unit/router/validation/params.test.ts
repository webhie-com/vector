import { describe, expect, it } from 'bun:test';
import { AuthManager } from '../../../../src/auth/protected';
import { CacheManager } from '../../../../src/cache/manager';
import { VectorRouter } from '../../../../src/core/router';
import { MiddlewareManager } from '../../../../src/middleware/manager';
import { type StandardSchemaV1 } from '../../../../src/types';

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

describe('Router — schema validation', () => {
  it('does not fail when validated output targets readonly request fields', async () => {
    const { router } = makeRouter();
    let captured: any;

    const input = standardSchema(async () => ({
      value: {
        params: { id: '999' },
        query: { page: 2 },
        cookies: { session: 'upgraded' },
        body: { normalized: true },
      },
    }));

    router.route(
      {
        method: 'POST',
        path: '/readonly-validated/:id',
        expose: true,
        rawRequest: true,
        schema: { input },
      },
      async (req) => {
        captured = {
          params: (req as any).params,
          query: (req as any).query,
          cookies: (req as any).cookies,
          content: req.content,
          validatedInput: req.validatedInput,
        };
        return { ok: true };
      }
    );

    const request = new Request('http://localhost/readonly-validated/1?page=1', {
      method: 'POST',
      headers: {
        cookie: 'session=abc',
        'content-type': 'application/json',
      },
      body: JSON.stringify({ original: true }),
    });

    Object.defineProperty(request, 'params', { value: { id: '1' }, writable: false, configurable: true });
    Object.defineProperty(request, 'query', { value: { page: '1' }, writable: false, configurable: true });
    Object.defineProperty(request, 'cookies', { value: { session: 'abc' }, writable: false, configurable: true });
    Object.defineProperty(request, 'content', { value: 'locked', writable: false, configurable: true });

    const res = await router.handle(request);

    expect(res.status).toBe(200);
    expect(captured.params).toEqual({ id: '1' });
    expect(captured.query).toEqual({ page: '1' });
    expect(captured.cookies).toEqual({ session: 'abc' });
    expect(captured.content).toBeUndefined();
    expect(captured.validatedInput).toMatchObject({
      params: { id: '999' },
      query: { page: 2 },
      cookies: { session: 'upgraded' },
      body: { normalized: true },
    });
  });

  it('keeps existing request fields when validator returns non-object output', async () => {
    const { router } = makeRouter();
    let captured: any;

    const input = standardSchema(async () => ({ value: 'opaque-token' }));

    router.route(
      {
        method: 'POST',
        path: '/non-object/:id',
        expose: true,
        schema: { input },
      },
      async (req) => {
        captured = {
          validatedInput: req.validatedInput,
          params: (req as any).params,
          body: req.content,
        };
        return { ok: true };
      }
    );

    const res = await router.handle(jsonRequest('http://localhost/non-object/42', 'POST', { a: 1 }));
    expect(res.status).toBe(200);
    expect(captured.validatedInput).toBe('opaque-token');
    expect(captured.params).toEqual({ id: '42' });
    expect(captured.body).toEqual({ a: 1 });
  });
});
