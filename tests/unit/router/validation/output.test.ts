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
  it('applies validated input output to handler context', async () => {
    const { router } = makeRouter();
    let validatedInput: any;

    const input = standardSchema(async (value) => {
      const payload = value as any;
      return {
        value: {
          ...payload,
          body: {
            name: String(payload.body?.name || '')
              .trim()
              .toUpperCase(),
          },
        },
      };
    });

    router.route(
      {
        method: 'POST',
        path: '/validate-pass',
        expose: true,
        schema: { input },
      },
      async (ctx) => {
        validatedInput = ctx.validatedInput;
        return { normalized: (ctx.validatedInput as any).body?.name, original: ctx.content.name };
      }
    );

    const res = await router.handle(
      jsonRequest('http://localhost/validate-pass', 'POST', {
        name: '  alice  ',
      })
    );

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ normalized: 'ALICE', original: '  alice  ' });
    expect(validatedInput.body.name).toBe('ALICE');
  });

  it('does not mutate req.headers when validated output includes headers', async () => {
    const { router } = makeRouter();
    let seenHeaderFromReq: string | null = null;
    let seenValidatedHeaders: any;

    const input = standardSchema(async (value) => {
      const payload = value as any;
      return {
        value: {
          ...payload,
          headers: {
            authorization: 'Bearer rewritten',
          },
        },
      };
    });

    router.route(
      {
        method: 'POST',
        path: '/validate-header-no-mutate',
        expose: true,
        schema: { input },
      },
      async (req) => {
        seenHeaderFromReq = req.request.headers.get('authorization');
        seenValidatedHeaders = (req.validatedInput as any)?.headers;
        return { ok: true };
      }
    );

    const res = await router.handle(
      new Request('http://localhost/validate-header-no-mutate', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: 'Bearer original',
        },
        body: JSON.stringify({ ok: true }),
      })
    );

    expect(res.status).toBe(200);
    expect(seenHeaderFromReq as unknown as string).toBe('Bearer original');
    expect(seenValidatedHeaders).toEqual({ authorization: 'Bearer rewritten' });
  });

  it('applies validator-provided body on GET requests', async () => {
    const { router } = makeRouter();
    let seenBody: any;
    let seenValidated: any;

    const input = standardSchema(async (value) => {
      const payload = value as any;
      return {
        value: {
          ...payload,
          body: { injected: true, source: 'validator' },
        },
      };
    });

    router.route(
      {
        method: 'GET',
        path: '/schema-get-injected-body',
        expose: true,
        schema: { input },
      },
      async (req) => {
        seenBody = req.content;
        seenValidated = req.validatedInput;
        return { ok: true };
      }
    );

    const res = await router.handle(new Request('http://localhost/schema-get-injected-body?page=1'));
    expect(res.status).toBe(200);
    expect(seenBody).toBeUndefined();
    expect(seenValidated.body).toEqual({ injected: true, source: 'validator' });
  });
});
