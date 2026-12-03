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
  it('parses cookies without decoding and uses last value for duplicate names', async () => {
    const { router } = makeRouter();
    let payloadSeenByValidator: any;

    const input = standardSchema(async (value) => {
      payloadSeenByValidator = value;
      return { value };
    });

    router.route(
      {
        method: 'POST',
        path: '/validate-cookie-parser',
        expose: true,
        schema: { input },
      },
      async () => ({ ok: true })
    );

    const res = await router.handle(
      new Request('http://localhost/validate-cookie-parser', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          cookie: 'session=first; badpair; encoded=a%20b; session=second; quoted="x y"',
        },
        body: JSON.stringify({ ok: true }),
      })
    );

    expect(res.status).toBe(200);
    expect(payloadSeenByValidator.cookies.session).toBe('second');
    expect(payloadSeenByValidator.cookies.encoded).toBe('a%20b');
    expect(payloadSeenByValidator.cookies.quoted).toBe('"x y"');
    expect(payloadSeenByValidator.cookies.badpair).toBeUndefined();
  });

  it('applies transformed query/cookies and keeps parsed body when validated output omits body', async () => {
    const { router } = makeRouter();
    let seenQuery: any;
    let seenCookies: any;
    let seenBody: any;

    const input = standardSchema(async (value) => {
      const payload = value as any;
      return {
        value: {
          params: payload.params,
          query: { page: Number(payload.query.page) },
          cookies: { session: String(payload.cookies.session).toUpperCase() },
        },
      };
    });

    router.route(
      {
        method: 'POST',
        path: '/transform/:id',
        expose: true,
        schema: { input },
      },
      async (req) => {
        seenQuery = (req as any).query;
        seenCookies = (req as any).cookies;
        seenBody = req.content;
        return { id: (req.validatedInput as any)?.params?.id };
      }
    );

    const request = new Request('http://localhost/transform/abc?page=2', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        cookie: 'session=abc123',
      },
      body: JSON.stringify({ name: 'alice' }),
    });
    const res = await router.handle(request);

    expect(res.status).toBe(200);
    expect(seenQuery).toEqual({ page: '2' });
    expect(seenCookies).toEqual({ session: 'abc123' });
    expect(seenBody).toEqual({ name: 'alice' });
  });
});
