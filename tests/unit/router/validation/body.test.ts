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

function createChunkedTextBody(chunks: string[]): ReadableStream<Uint8Array> {
  const encoder = new TextEncoder();
  return new ReadableStream({
    start(controller) {
      for (const chunk of chunks) {
        controller.enqueue(encoder.encode(chunk));
      }
      controller.close();
    },
  });
}
describe('Router — schema validation', () => {
  it('returns 422 with normalized issues when input validation fails', async () => {
    const { router } = makeRouter();
    let called = false;

    const input = standardSchema(async () => ({
      issues: [
        {
          message: 'Email is required',
          path: ['body', 'email'],
          code: 'required',
        },
      ],
    }));

    router.route(
      {
        method: 'POST',
        path: '/validate',
        expose: true,
        schema: { input },
      },
      async () => {
        called = true;
        return { ok: true };
      }
    );

    const res = await router.handle(jsonRequest('http://localhost/validate', 'POST', { email: '' }));
    const body = await json<{ message: string; target: string; issues: Array<{ message: string; path: string[] }> }>(
      res
    );

    expect(res.status).toBe(422);
    expect(called).toBe(false);
    expect(body.message).toBe('Validation failed');
    expect(body.target).toBe('input');
    expect(body.issues[0]).toMatchObject({
      message: 'Email is required',
      path: ['body', 'email'],
      code: 'required',
    });
  });

  it('returns 500 when schema config is invalid', async () => {
    const { router } = makeRouter();

    router.route(
      {
        method: 'POST',
        path: '/invalid-schema',
        expose: true,
        schema: { input: {} as any },
      },
      async () => ({ ok: true })
    );

    const res = await router.handle(jsonRequest('http://localhost/invalid-schema', 'POST', {}));
    const body = await json<{ message: string }>(res);

    expect(res.status).toBe(500);
    expect(body.message).toBe('Invalid route schema configuration');
  });

  it('skips input validation when validate is explicitly false', async () => {
    const { router } = makeRouter();
    let rawValidateCalled = false;
    let parsedValidateCalled = false;

    const rawInput = standardSchema(async () => {
      rawValidateCalled = true;
      return { value: { body: { fromValidation: true } } };
    });

    const parsedInput = standardSchema(async () => {
      parsedValidateCalled = true;
      return { value: { body: { fromValidation: true } } };
    });

    router.route(
      {
        method: 'POST',
        path: '/raw-skip-validate',
        expose: true,
        rawRequest: true,
        validate: false,
        schema: { input: rawInput },
      },
      async () => ({ ok: true })
    );

    router.route(
      {
        method: 'POST',
        path: '/parsed-skip-validate',
        expose: true,
        validate: false,
        schema: { input: parsedInput },
      },
      async () => ({ ok: true })
    );

    const rawRes = await router.handle(jsonRequest('http://localhost/raw-skip-validate', 'POST', { a: 1 }));
    const parsedRes = await router.handle(jsonRequest('http://localhost/parsed-skip-validate', 'POST', { a: 1 }));

    expect(rawRes.status).toBe(200);
    expect(parsedRes.status).toBe(200);
    expect(rawValidateCalled).toBe(false);
    expect(parsedValidateCalled).toBe(false);
  });

  it('validates raw requests by default when schema.input exists', async () => {
    const { router } = makeRouter();
    let bodySeenByValidator: unknown;
    let validatedSeenByHandler: any;

    const input = standardSchema(async (value) => {
      const payload = value as any;
      bodySeenByValidator = payload.body;
      return {
        value: {
          ...payload,
          body: { parsed: true },
        },
      };
    });

    let contentSeenByHandler: any;
    router.route(
      {
        method: 'POST',
        path: '/raw-validate',
        expose: true,
        rawRequest: true,
        schema: { input },
      },
      async (req) => {
        contentSeenByHandler = req.content;
        validatedSeenByHandler = req.validatedInput;
        return { ok: true };
      }
    );

    const res = await router.handle(jsonRequest('http://localhost/raw-validate', 'POST', { a: 1 }));
    expect(res.status).toBe(200);
    expect(typeof bodySeenByValidator).toBe('string');
    expect(contentSeenByHandler).toBeUndefined();
    expect(validatedSeenByHandler.body).toEqual({ parsed: true });
  });

  it('preserves non-checkpoint stream passthrough when only non-body fields are validated', async () => {
    const { router } = makeRouter();
    let validationCalls = 0;
    let bodyUsedBeforeHandler = true;
    let streamedBody = '';

    const input = standardSchema(async (value) => {
      const payload = value as any;
      validationCalls += 1;
      if (!payload.query?.token) {
        return {
          issues: [{ message: 'token required', path: ['query', 'token'] }],
        };
      }
      return { value: payload };
    });

    router.route(
      {
        method: 'POST',
        path: '/streaming-raw-non-body',
        expose: true,
        rawRequest: true,
        schema: { input },
      },
      async (req) => {
        bodyUsedBeforeHandler = req.request.bodyUsed;
        streamedBody = await req.request.text();
        return { ok: true };
      }
    );

    const response = await router.handle(
      new Request('http://localhost/streaming-raw-non-body?token=abc', {
        method: 'POST',
        headers: {
          'content-type': 'application/octet-stream',
          'transfer-encoding': 'chunked',
        },
        body: createChunkedTextBody(['chunk-1', 'chunk-2']),
        duplex: 'half',
      } as any)
    );

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ ok: true });
    // Early validation succeeds, but the body is still parsed and the schema re-validated
    // so an optional `body` cannot silently skip body reading.
    expect(validationCalls).toBe(2);
    expect(bodyUsedBeforeHandler).toBe(false);
    expect(streamedBody).toBe('chunk-1chunk-2');
  });

  it('defers then re-validates body for non-checkpoint streaming raw requests', async () => {
    const { router } = makeRouter();
    let validationCalls = 0;
    let bodyUsedBeforeHandler = true;
    let streamedBody = '';

    const input = standardSchema(async (value) => {
      const payload = value as any;
      validationCalls += 1;

      if (typeof payload.body !== 'string') {
        return {
          issues: [{ message: 'body required', path: ['body'] }],
        };
      }

      let parsedBody: any;
      try {
        parsedBody = JSON.parse(payload.body);
      } catch {
        return {
          issues: [{ message: 'body must be valid json', path: ['body'] }],
        };
      }

      if (parsedBody.name !== 'alice') {
        return {
          issues: [{ message: 'name required', path: ['body', 'name'] }],
        };
      }

      return { value: payload };
    });

    router.route(
      {
        method: 'POST',
        path: '/streaming-raw-body',
        expose: true,
        rawRequest: true,
        schema: { input },
      },
      async (req) => {
        bodyUsedBeforeHandler = req.request.bodyUsed;
        streamedBody = await req.request.text();
        return { ok: true };
      }
    );

    const response = await router.handle(
      new Request('http://localhost/streaming-raw-body', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'transfer-encoding': 'chunked',
        },
        body: createChunkedTextBody(['{"name":"al', 'ice"}']),
        duplex: 'half',
      } as any)
    );

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ ok: true });
    expect(validationCalls).toBe(2);
    expect(bodyUsedBeforeHandler).toBe(false);
    expect(streamedBody).toBe('{"name":"alice"}');
  });

  it('parses chunked bodies for schemas that accept a missing body', async () => {
    const { router } = makeRouter();
    let validationCalls = 0;
    let seenContent: any = 'untouched';
    let seenValidated: any = 'untouched';

    const input = standardSchema(async (value) => {
      const payload = value as any;
      validationCalls += 1;
      if (payload.body !== undefined && typeof payload.body !== 'object') {
        return { issues: [{ message: 'body must be an object', path: ['body'] }] };
      }
      return { value: payload };
    });

    router.route(
      {
        method: 'POST',
        path: '/streaming-optional-body',
        expose: true,
        schema: { input },
      },
      async (req) => {
        seenContent = req.content;
        seenValidated = (req.validatedInput as { body?: unknown } | undefined)?.body;
        return { ok: true };
      }
    );

    const response = await router.handle(
      new Request('http://localhost/streaming-optional-body', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'transfer-encoding': 'chunked',
        },
        body: createChunkedTextBody(['{"name":"al', 'ice"}']),
        duplex: 'half',
      } as any)
    );

    expect(response.status).toBe(200);
    expect(validationCalls).toBe(2);
    expect(seenContent).toEqual({ name: 'alice' });
    expect(seenValidated).toEqual({ name: 'alice' });
  });

  it('returns 422 without reading the chunked body when only non-body fields fail', async () => {
    const { router } = makeRouter();
    let validationCalls = 0;

    const input = standardSchema(async (value) => {
      const payload = value as any;
      validationCalls += 1;
      if (!payload.query?.token) {
        return { issues: [{ message: 'token required', path: ['query', 'token'] }] };
      }
      return { value: payload };
    });

    let handlerRan = false;
    router.route(
      {
        method: 'POST',
        path: '/streaming-early-reject',
        expose: true,
        schema: { input },
      },
      async () => {
        handlerRan = true;
        return { ok: true };
      }
    );

    const request = new Request('http://localhost/streaming-early-reject', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'transfer-encoding': 'chunked',
      },
      body: createChunkedTextBody(['{"name":"al', 'ice"}']),
      duplex: 'half',
    } as any);

    const response = await router.handle(request);

    expect(response.status).toBe(422);
    expect(validationCalls).toBe(1);
    expect(handlerRan).toBe(false);
    // The early reject must not consume the stream: read() would set bodyUsed.
    expect(request.bodyUsed).toBe(false);
  });

  it('returns 413 before parsing when Content-Length exceeds route bodyLimit', async () => {
    const { router } = makeRouter();
    let handlerRan = false;

    router.route({ method: 'POST', path: '/body-limit-length', expose: true, bodyLimit: 100 }, async () => {
      handlerRan = true;
      return { ok: true };
    });

    const response = await router.handle(
      new Request('http://localhost/body-limit-length', {
        method: 'POST',
        headers: { 'content-type': 'text/plain', 'content-length': '200' },
        body: 'x'.repeat(200),
      })
    );

    expect(response.status).toBe(413);
    expect(handlerRan).toBe(false);
  });

  it('returns 413 while reading a chunked body that exceeds route bodyLimit', async () => {
    const { router } = makeRouter();
    let handlerRan = false;

    router.route({ method: 'POST', path: '/body-limit-chunked', expose: true, bodyLimit: 100 }, async () => {
      handlerRan = true;
      return { ok: true };
    });

    const response = await router.handle(
      new Request('http://localhost/body-limit-chunked', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'transfer-encoding': 'chunked',
        },
        body: createChunkedTextBody(['x'.repeat(60), 'y'.repeat(60)]),
        duplex: 'half',
      } as any)
    );

    expect(response.status).toBe(413);
    expect(handlerRan).toBe(false);
  });

  it('maps thrown validation issues to 422', async () => {
    const { router } = makeRouter();

    const input = standardSchema(async () => {
      // Standard-schema validate() rejects with an issues object, not an Error.
      // oxlint-disable-next-line no-throw-literal -- spec-compliant validation rejection
      throw {
        issues: [{ message: 'Broken payload', path: ['body'] }],
      };
    });

    router.route(
      {
        method: 'POST',
        path: '/throw-issues',
        expose: true,
        schema: { input },
      },
      async () => ({ ok: true })
    );

    const res = await router.handle(jsonRequest('http://localhost/throw-issues', 'POST', { a: 1 }));
    const body = await json<{ message: string; issues: Array<{ message: string }> }>(res);

    expect(res.status).toBe(422);
    expect(body.message).toBe('Validation failed');
    expect(body.issues[0]).toBeDefined();
    expect(body.issues[0]!.message).toBe('Broken payload');
  });

  it('maps thrown cause.issues to 422', async () => {
    const { router } = makeRouter();

    const input = standardSchema(async () => {
      const error = new Error('wrapped');
      (error as any).cause = {
        issues: [{ message: 'Nested issue', path: ['query', 'q'] }],
      };
      throw error;
    });

    router.route(
      {
        method: 'POST',
        path: '/throw-cause-issues',
        expose: true,
        schema: { input },
      },
      async () => ({ ok: true })
    );

    const res = await router.handle(jsonRequest('http://localhost/throw-cause-issues', 'POST', { q: 1 }));
    const body = await json<{ issues: Array<{ message: string; path: string[] }> }>(res);

    expect(res.status).toBe(422);
    expect(body.issues[0]).toBeDefined();
    expect(body.issues[0]!.message).toBe('Nested issue');
    expect(body.issues[0]!.path).toEqual(['query', 'q']);
  });

  it('returns 422 for rawRequest schema when raw body fails validation', async () => {
    const { router } = makeRouter();

    const input = standardSchema(async (value) => {
      const payload = value as any;
      const rawBody = payload.body;
      if (typeof rawBody !== 'string' || !rawBody.trim().startsWith('{')) {
        return {
          issues: [{ message: 'Raw JSON body is required', path: ['body'], code: 'invalid_type' }],
        };
      }
      return { value: payload };
    });

    router.route(
      {
        method: 'POST',
        path: '/validate-raw-body-fail',
        expose: true,
        rawRequest: true,
        schema: { input },
      },
      async () => ({ ok: true })
    );

    const res = await router.handle(
      new Request('http://localhost/validate-raw-body-fail', {
        method: 'POST',
        headers: { 'content-type': 'text/plain' },
        body: 'not-json',
      })
    );
    const body = await json<{ target: string; issues: unknown[] }>(res);

    expect(res.status).toBe(422);
    expect(body.target).toBe('input');
    expect(body.issues[0]).toMatchObject({
      path: ['body'],
      code: 'invalid_type',
    });
  });

  it('validates GET requests with schema input and keeps body undefined', async () => {
    const { router } = makeRouter();
    let payloadSeenByValidator: any;

    const input = standardSchema(async (value) => {
      payloadSeenByValidator = value;
      return { value };
    });

    router.route(
      {
        method: 'GET',
        path: '/schema-get/:id',
        expose: true,
        schema: { input },
      },
      async () => ({ ok: true })
    );

    const res = await router.handle(new Request('http://localhost/schema-get/99?page=1'));
    expect(res.status).toBe(200);
    expect(payloadSeenByValidator.params).toEqual({ id: '99' });
    expect(payloadSeenByValidator.query).toEqual({ page: '1' });
    expect(payloadSeenByValidator.body).toBeUndefined();
  });
});
