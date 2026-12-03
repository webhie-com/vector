import { describe, expect, it } from 'bun:test';
import { AuthManager } from '../../../../src/auth/protected';
import { CacheManager } from '../../../../src/cache/manager';
import { VectorRouter } from '../../../../src/core/router';
import { MiddlewareManager } from '../../../../src/middleware/manager';
import { type StandardSchemaV1 } from '../../../../src/types';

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
  it('passes headers and cookies into schema input payload', async () => {
    const { router } = makeRouter();
    let payloadSeenByValidator: any;

    const input = standardSchema(async (value) => {
      payloadSeenByValidator = value;
      return { value };
    });

    router.route(
      {
        method: 'POST',
        path: '/validate-headers-cookies',
        expose: true,
        schema: { input },
      },
      async () => ({ ok: true })
    );

    const res = await router.handle(
      new Request('http://localhost/validate-headers-cookies?page=2', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: 'Bearer abc',
          cookie: 'session=s1; theme=dark',
        },
        body: JSON.stringify({ name: 'alice' }),
      })
    );

    expect(res.status).toBe(200);
    expect(payloadSeenByValidator.query).toEqual({ page: '2' });
    expect(payloadSeenByValidator.cookies).toEqual({ session: 's1', theme: 'dark' });
    expect(payloadSeenByValidator.headers.authorization).toBe('Bearer abc');
    expect(payloadSeenByValidator.headers['content-type']).toBe('application/json');
  });

  it('returns 422 when header/cookie validation fails', async () => {
    const { router } = makeRouter();

    const input = standardSchema(async (value) => {
      const payload = value as any;
      const issues: Array<{ message: string; path: string[]; code: string }> = [];

      if (!payload.headers.authorization) {
        issues.push({
          message: 'Authorization header is required',
          path: ['headers', 'authorization'],
          code: 'required',
        });
      }

      if (!payload.cookies.session) {
        issues.push({
          message: 'Session cookie is required',
          path: ['cookies', 'session'],
          code: 'required',
        });
      }

      return issues.length ? { issues } : { value: payload };
    });

    router.route(
      {
        method: 'POST',
        path: '/validate-header-cookie-required',
        expose: true,
        schema: { input },
      },
      async () => ({ ok: true })
    );

    const res = await router.handle(
      new Request('http://localhost/validate-header-cookie-required', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({}),
      })
    );
    const body = await json<{ issues: Array<{ path: string[]; code: string }> }>(res);

    expect(res.status).toBe(422);
    expect(body.issues).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ path: ['headers', 'authorization'], code: 'required' }),
        expect.objectContaining({ path: ['cookies', 'session'], code: 'required' }),
      ])
    );
  });

  it('normalizes header keys to lowercase in schema payload', async () => {
    const { router } = makeRouter();
    let payloadSeenByValidator: any;

    const input = standardSchema(async (value) => {
      payloadSeenByValidator = value;
      return { value };
    });

    router.route(
      {
        method: 'POST',
        path: '/validate-header-normalization',
        expose: true,
        schema: { input },
      },
      async () => ({ ok: true })
    );

    const res = await router.handle(
      new Request('http://localhost/validate-header-normalization', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          Authorization: 'Bearer MixedCase',
          'X-Request-ID': 'req-1',
        },
        body: JSON.stringify({ ok: true }),
      })
    );

    expect(res.status).toBe(200);
    expect(payloadSeenByValidator.headers.authorization).toBe('Bearer MixedCase');
    expect(payloadSeenByValidator.headers['x-request-id']).toBe('req-1');
    expect(payloadSeenByValidator.headers.Authorization).toBeUndefined();
  });

  it('preserves duplicate header values as comma-joined strings in schema payload', async () => {
    const { router } = makeRouter();
    let payloadSeenByValidator: any;

    const input = standardSchema(async (value) => {
      payloadSeenByValidator = value;
      return { value };
    });

    router.route(
      {
        method: 'POST',
        path: '/validate-duplicate-headers',
        expose: true,
        schema: { input },
      },
      async () => ({ ok: true })
    );

    const headers = new Headers({ 'content-type': 'application/json' });
    headers.append('x-tag', 'a');
    headers.append('x-tag', 'b');

    const res = await router.handle(
      new Request('http://localhost/validate-duplicate-headers', {
        method: 'POST',
        headers,
        body: JSON.stringify({ ok: true }),
      })
    );

    expect(res.status).toBe(200);
    expect(payloadSeenByValidator.headers['x-tag']).toContain('a');
    expect(payloadSeenByValidator.headers['x-tag']).toContain('b');
  });
});
