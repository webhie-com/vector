import { describe, expect, it } from 'bun:test';
import { AuthManager } from '../src/auth/protected';
import { CacheManager } from '../src/cache/manager';
import { VectorRouter } from '../src/core/router';
import {
  AuthenticationError,
  ConfigurationError,
  RouteNotFoundError,
  ServerError,
  ValidationError,
} from '../src/errors';
import { APIError, createResponse } from '../src/http';
import { MiddlewareManager } from '../src/middleware/manager';
import { AuthKind, type DefaultAuthUser, type StandardSchemaV1 } from '../src/types';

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

describe('Router — request body parsing', () => {
  it('exposes params/query/cookies on context for non-schema routes', async () => {
    const { router } = makeRouter();
    let captured: any;

    router.route({ method: 'GET', path: '/ctx/:id', expose: true }, async (ctx) => {
      captured = {
        params: ctx.params,
        query: ctx.query,
        cookies: ctx.cookies,
      };
      return { ok: true };
    });

    const response = await router.handle(
      new Request('http://localhost/ctx/abc?page=2&page=3', {
        headers: { cookie: 'session=xyz; theme=dark' },
      })
    );

    expect(response.status).toBe(200);
    expect(captured).toEqual({
      params: { id: 'abc' },
      query: { page: ['2', '3'] },
      cookies: { session: 'xyz', theme: 'dark' },
    });
  });

  it('parses JSON body on POST', async () => {
    const { router } = makeRouter();
    let captured: any;

    router.route({ method: 'POST', path: '/data', expose: true }, async (req) => {
      captured = req.content;
      return { ok: true };
    });

    await router.handle(jsonRequest('http://localhost/data', 'POST', { name: 'Alice' }));
    expect(captured).toEqual({ name: 'Alice' });
  });

  it('parses application/x-www-form-urlencoded body', async () => {
    const { router } = makeRouter();
    let captured: any;

    router.route({ method: 'POST', path: '/form', expose: true }, async (req) => {
      captured = req.content;
      return { ok: true };
    });

    const req = new Request('http://localhost/form', {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: 'username=bob&age=30',
    });
    await router.handle(req);

    expect(captured).toMatchObject({ username: 'bob', age: '30' });
  });

  it('parses plain text body', async () => {
    const { router } = makeRouter();
    let captured: any;

    router.route({ method: 'POST', path: '/text', expose: true }, async (req) => {
      captured = req.content;
      return { ok: true };
    });

    const req = new Request('http://localhost/text', {
      method: 'POST',
      headers: { 'content-type': 'text/plain' },
      body: 'hello world',
    });
    await router.handle(req);

    expect(captured).toBe('hello world');
  });

  it('does not throw when content field is readonly during body parse', async () => {
    const { router } = makeRouter();
    let captured: any;

    router.route({ method: 'POST', path: '/readonly-content-parse', expose: true }, async (req) => {
      captured = {
        content: req.content,
      };
      return { ok: true };
    });

    const req = new Request('http://localhost/readonly-content-parse', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'Alice' }),
    });
    Object.defineProperty(req, 'content', {
      value: 'locked',
      writable: false,
      configurable: true,
    });

    const res = await router.handle(req);

    expect(res.status).toBe(200);
    expect(captured.content).toEqual({ name: 'Alice' });
  });

  it('does not parse body for GET requests', async () => {
    const { router } = makeRouter();
    let captured: any = 'untouched';

    router.route({ method: 'GET', path: '/read', expose: true }, async (req) => {
      captured = req.content;
      return { ok: true };
    });

    await router.handle(new Request('http://localhost/read'));
    expect(captured).toBeUndefined();
  });

  it('skips parsing when rawRequest is true', async () => {
    const { router } = makeRouter();
    let captured: any = 'untouched';

    router.route({ method: 'POST', path: '/raw', expose: true, rawRequest: true }, async (req) => {
      captured = req.content;
      return new Response('ok');
    });

    await router.handle(jsonRequest('http://localhost/raw', 'POST', { x: 1 }));
    expect(captured).toBeUndefined();
  });

  it('parses +json and mixed-case JSON media types', async () => {
    const { router } = makeRouter();
    const seen: any = {};

    router.route({ method: 'POST', path: '/media-types', expose: true }, async (req) => {
      seen.content = req.content;
      return { ok: true };
    });

    await router.handle(
      new Request('http://localhost/media-types', {
        method: 'POST',
        headers: { 'content-type': 'application/vnd.api+json' },
        body: JSON.stringify({ data: 'vnd' }),
      })
    );
    expect(seen.content).toEqual({ data: 'vnd' });

    await router.handle(
      new Request('http://localhost/media-types', {
        method: 'POST',
        headers: { 'content-type': 'Application/JSON; charset=utf-8' },
        body: JSON.stringify({ data: 'mixed' }),
      })
    );
    expect(seen.content).toEqual({ data: 'mixed' });
  });

  it('returns 400 for malformed JSON without running the handler', async () => {
    const { router } = makeRouter();
    let handlerRan = false;

    router.route({ method: 'POST', path: '/malformed-json', expose: true }, async () => {
      handlerRan = true;
      return { ok: true };
    });

    const response = await router.handle(
      new Request('http://localhost/malformed-json', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: '{bad',
      })
    );

    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({ message: 'Malformed JSON body', statusCode: 400 });
    expect(handlerRan).toBe(false);
  });

  it('parses an empty JSON body as undefined content', async () => {
    const { router } = makeRouter();
    let seen: any = 'untouched';

    router.route({ method: 'POST', path: '/empty-json', expose: true }, async (req) => {
      seen = req.content;
      return { ok: true };
    });

    const response = await router.handle(
      new Request('http://localhost/empty-json', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: '',
      })
    );

    expect(response.status).toBe(200);
    expect(seen).toBeUndefined();
  });

  it('collects repeated urlencoded fields into arrays', async () => {
    const { router } = makeRouter();
    let captured: any;

    router.route({ method: 'POST', path: '/form-repeats', expose: true }, async (req) => {
      captured = req.content;
      return { ok: true };
    });

    await router.handle(
      new Request('http://localhost/form-repeats', {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: 'a=1&a=2',
      })
    );

    expect(captured).toEqual({ a: ['1', '2'] });
  });

  it('does not read unknown media type bodies, leaving the stream for the handler', async () => {
    const { router } = makeRouter();
    let seen: any = 'untouched';
    let bodyBytes: number[] = [];

    router.route({ method: 'POST', path: '/octet-unread', expose: true }, async (req) => {
      seen = req.content;
      bodyBytes = Array.from(new Uint8Array(await req.request.arrayBuffer()));
      return { ok: true };
    });

    const response = await router.handle(
      new Request('http://localhost/octet-unread', {
        method: 'POST',
        headers: { 'content-type': 'application/octet-stream' },
        body: new Uint8Array([0, 255, 1, 2]),
      })
    );

    expect(response.status).toBe(200);
    expect(seen).toBeUndefined();
    expect(bodyBytes).toEqual([0, 255, 1, 2]);
  });

  it('exposes prototype-named query keys as own properties', async () => {
    const { router } = makeRouter();
    let captured: any;

    router.route({ method: 'GET', path: '/query-prototype', expose: true }, async (req) => {
      captured = req.query;
      return { ok: true };
    });

    await router.handle(new Request('http://localhost/query-prototype?constructor=a&toString=b&__proto__=c'));

    expect(Object.getPrototypeOf(captured)).toBe(Object.prototype);
    expect(Object.keys(captured).sort()).toEqual(['__proto__', 'constructor', 'toString']);
    expect(Object.hasOwn(captured, '__proto__')).toBe(true);
    expect(captured.constructor).toBe('a');
    expect(captured.toString).toBe('b');
    expect(captured.__proto__).toBe('c');
  });

  it('exposes prototype-named cookie names as own properties', async () => {
    const { router } = makeRouter();
    let captured: any;

    router.route({ method: 'GET', path: '/cookie-prototype', expose: true }, async (req) => {
      captured = req.cookies;
      return { ok: true };
    });

    await router.handle(
      new Request('http://localhost/cookie-prototype', { headers: { cookie: 'constructor=a; __proto__=c' } })
    );

    expect(Object.getPrototypeOf(captured)).toBe(Object.prototype);
    expect(Object.keys(captured).sort()).toEqual(['__proto__', 'constructor']);
    expect(Object.hasOwn(captured, '__proto__')).toBe(true);
    expect(captured.constructor).toBe('a');
    expect(captured.__proto__).toBe('c');
  });
});

describe('Router — metadata handling', () => {
  it('does not leak mutable route metadata across requests', async () => {
    const { router, middleware } = makeRouter();

    middleware.addBefore((ctx) => {
      if (!ctx.metadata?.count) {
        ctx.metadata = {
          count: 0,
        };
      }

      ctx.metadata.count += 1;
    });

    router.route(
      {
        method: 'GET',
        path: '/metadata-leak',
        expose: true,
        metadata: { count: 0 },
      },
      async (req) => ({ count: req.metadata?.count })
    );

    const first = await router.handle(new Request('http://localhost/metadata-leak'));
    const second = await router.handle(new Request('http://localhost/metadata-leak'));

    expect(await first.json()).toEqual({ count: 1 });
    expect(await second.json()).toEqual({ count: 1 });
  });

  it('allows before middleware to override context metadata', async () => {
    const { router, middleware } = makeRouter();

    middleware.addBefore((ctx) => {
      ctx.metadata = { fromMiddleware: true };
    });

    router.route(
      {
        method: 'GET',
        path: '/metadata-forward',
        expose: true,
        metadata: { fromRoute: true },
      },
      async (ctx) => ({
        fromMiddleware: ctx.metadata?.fromMiddleware === true,
        fromRoute: ctx.metadata?.fromRoute === true,
      })
    );

    const response = await router.handle(new Request('http://localhost/metadata-forward'));

    expect(await response.json()).toEqual({
      fromMiddleware: true,
      fromRoute: false,
    });
  });
});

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

describe('Router — authentication integration', () => {
  it('calls authenticate on auth:true routes', async () => {
    const { router, auth } = makeRouter();
    auth.setProtectedHandler(async () => ({ id: '1' }));

    let authUserOnRequest: any;
    router.route({ method: 'GET', path: '/protected', expose: true, auth: true }, async (req) => {
      authUserOnRequest = req.authUser;
      return { secret: true };
    });

    const res = await router.handle(new Request('http://localhost/protected'));
    expect(res.status).toBe(200);
    expect(authUserOnRequest).toEqual({ id: '1' });
  });

  it('calls authenticate on enum auth routes', async () => {
    const { router, auth } = makeRouter();
    auth.setProtectedHandler(async () => ({ id: '2' }));

    let authUserOnRequest: any;
    router.route({ method: 'GET', path: '/protected-enum', expose: true, auth: AuthKind.HttpBasic }, async (req) => {
      authUserOnRequest = req.authUser;
      return { secret: true };
    });

    const res = await router.handle(new Request('http://localhost/protected-enum'));
    expect(res.status).toBe(200);
    expect(authUserOnRequest).toEqual({ id: '2' });
  });

  it('returns 401 when authenticate throws', async () => {
    const { router, auth } = makeRouter();
    auth.setProtectedHandler(async () => {
      throw new Error('invalid token');
    });

    router.route({ method: 'GET', path: '/protected', expose: true, auth: true }, async () => ({
      secret: true,
    }));

    const res = await router.handle(new Request('http://localhost/protected'));
    expect(res.status).toBe(401);
  });

  it('returns 401 when no handler configured', async () => {
    const { router } = makeRouter();

    router.route({ method: 'GET', path: '/protected', expose: true, auth: true }, async () => ({
      secret: true,
    }));

    const res = await router.handle(new Request('http://localhost/protected'));
    expect(res.status).toBe(401);
  });

  it('skips authenticate on auth:false routes', async () => {
    const { router } = makeRouter();
    // No handler set — would throw if called
    let handlerCalled = false;

    router.route({ method: 'GET', path: '/public', expose: true, auth: false }, async () => {
      handlerCalled = true;
      return { public: true };
    });

    const res = await router.handle(new Request('http://localhost/public'));
    expect(res.status).toBe(200);
    expect(handlerCalled).toBe(true);
  });
});

describe('Router — caching integration', () => {
  it('caches handler result with numeric ttl', async () => {
    const { router } = makeRouter();
    let callCount = 0;

    router.route({ method: 'GET', path: '/cached', expose: true, cache: 60 }, async () => {
      callCount++;
      return { value: callCount };
    });

    await router.handle(new Request('http://localhost/cached'));
    await router.handle(new Request('http://localhost/cached'));

    expect(callCount).toBe(1);
  });

  it('caches handler result with object ttl', async () => {
    const { router } = makeRouter();
    let callCount = 0;

    router.route({ method: 'GET', path: '/cached-obj', expose: true, cache: { ttl: 60 } }, async () => {
      callCount++;
      return { value: callCount };
    });

    await router.handle(new Request('http://localhost/cached-obj'));
    await router.handle(new Request('http://localhost/cached-obj'));

    expect(callCount).toBe(1);
  });

  it('preserves binary response bodies when cached', async () => {
    const { router } = makeRouter();
    let callCount = 0;

    router.route({ method: 'GET', path: '/cached-binary', expose: true, cache: { ttl: 60 } }, async () => {
      callCount += 1;
      return new Response(new Uint8Array([0, 255, 1, 2]), {
        headers: { 'content-type': 'application/octet-stream' },
      });
    });

    const first = await router.handle(new Request('http://localhost/cached-binary'));
    const second = await router.handle(new Request('http://localhost/cached-binary'));

    expect(callCount).toBe(1);
    expect(Array.from(new Uint8Array(await first.arrayBuffer()))).toEqual([0, 255, 1, 2]);
    expect(Array.from(new Uint8Array(await second.arrayBuffer()))).toEqual([0, 255, 1, 2]);
  });

  it('does not cache when cache is undefined', async () => {
    const { router } = makeRouter();
    let callCount = 0;

    router.route({ method: 'GET', path: '/uncached', expose: true, cache: undefined }, async () => {
      callCount++;
      return { value: callCount };
    });

    await router.handle(new Request('http://localhost/uncached'));
    await router.handle(new Request('http://localhost/uncached'));

    expect(callCount).toBe(2);
  });

  it('applies cache to checkpoint-forwarded responses with version-isolated keys', async () => {
    const { router, cache } = makeRouter();
    const store = new Map<string, unknown>();
    const seenKeys: string[] = [];
    let liveCalls = 0;
    let checkpointCalls = 0;

    cache.setCacheHandler(async (key, factory) => {
      seenKeys.push(key);
      if (store.has(key)) {
        return store.get(key);
      }
      const value = await factory();
      store.set(key, value);
      return value;
    });

    router.route({ method: 'GET', path: '/cached-checkpoint', expose: true, cache: 30 }, async () => {
      liveCalls += 1;
      return { source: 'live', call: liveCalls };
    });

    router.setCheckpointGateway({
      handle: async (request: Request) => {
        const version = request.headers.get('x-vector-checkpoint-version');
        if (!version) {
          return null;
        }
        checkpointCalls += 1;
        return Response.json({ source: 'checkpoint', version, call: checkpointCalls });
      },
      getRequestedVersion: (request: Request) => request.headers.get('x-vector-checkpoint-version'),
    } as any);

    const live1 = await router.handle(new Request('http://localhost/cached-checkpoint'));
    const live2 = await router.handle(new Request('http://localhost/cached-checkpoint'));
    expect(await live1.json()).toEqual({ source: 'live', call: 1 });
    expect(await live2.json()).toEqual({ source: 'live', call: 1 });
    expect(liveCalls).toBe(1);

    const tagged1 = await router.handle(
      new Request('http://localhost/cached-checkpoint', {
        headers: { 'x-vector-checkpoint-version': '1.0.0' },
      })
    );
    const tagged2 = await router.handle(
      new Request('http://localhost/cached-checkpoint', {
        headers: { 'x-vector-checkpoint-version': '1.0.0' },
      })
    );
    expect(await tagged1.json()).toEqual({ source: 'checkpoint', version: '1.0.0', call: 1 });
    expect(await tagged2.json()).toEqual({ source: 'checkpoint', version: '1.0.0', call: 1 });
    expect(checkpointCalls).toBe(1);

    expect(seenKeys.some((key) => key.includes(':checkpoint=1.0.0'))).toBe(true);
    expect(seenKeys.some((key) => !key.includes(':checkpoint='))).toBe(true);
  });

  it('tags route cache.key with the checkpoint version when override is enabled', async () => {
    const { router, cache } = makeRouter();
    const store = new Map<string, unknown>();
    const seenKeys: string[] = [];
    let liveCalls = 0;
    let checkpointCalls = 0;

    cache.setCacheHandler(async (key, factory) => {
      seenKeys.push(key);
      if (store.has(key)) {
        return store.get(key);
      }
      const value = await factory();
      store.set(key, value);
      return value;
    });

    router.route(
      {
        method: 'GET',
        path: '/cache-key-override',
        expose: true,
        cache: { key: 'route-static-key', ttl: 30 },
      },
      async () => {
        liveCalls += 1;
        return { source: 'live', call: liveCalls };
      }
    );

    router.setCheckpointGateway({
      handle: async (request: Request) => {
        const version = request.headers.get('x-vector-checkpoint-version');
        if (!version) {
          return null;
        }
        checkpointCalls += 1;
        return Response.json({ source: 'checkpoint', version, call: checkpointCalls });
      },
      getRequestedVersion: (request: Request) => request.headers.get('x-vector-checkpoint-version'),
      getCacheKeyOverrideValue: (request: Request) => {
        const version = request.headers.get('x-vector-checkpoint-version');
        return version ? `x-vector-checkpoint-version:${version}` : null;
      },
    } as any);

    const live1 = await router.handle(new Request('http://localhost/cache-key-override'));
    const live2 = await router.handle(new Request('http://localhost/cache-key-override'));
    expect(await live1.json()).toEqual({ source: 'live', call: 1 });
    expect(await live2.json()).toEqual({ source: 'live', call: 1 });
    expect(liveCalls).toBe(1);

    const tagged1 = await router.handle(
      new Request('http://localhost/cache-key-override', {
        headers: { 'x-vector-checkpoint-version': '1.0.0' },
      })
    );
    const tagged2 = await router.handle(
      new Request('http://localhost/cache-key-override', {
        headers: { 'x-vector-checkpoint-version': '1.0.0' },
      })
    );
    expect(await tagged1.json()).toEqual({ source: 'checkpoint', version: '1.0.0', call: 1 });
    expect(await tagged2.json()).toEqual({ source: 'checkpoint', version: '1.0.0', call: 1 });
    expect(checkpointCalls).toBe(1);

    const liveKey = seenKeys[0];
    const taggedKeys = seenKeys.filter((key) => key.includes('checkpoint=1.0.0'));
    expect(taggedKeys).toHaveLength(2);
    expect(taggedKeys[0]).toContain('route-static-key');
    expect(taggedKeys[0]).toContain('1.0.0');
    expect(taggedKeys[0]).not.toBe(liveKey);
    expect(seenKeys.filter((key) => key === liveKey)).toHaveLength(2);
    expect(liveKey).not.toContain('checkpoint=');
  });

  it('keeps route cache.key when override is disabled', async () => {
    const { router, cache } = makeRouter();
    const store = new Map<string, unknown>();
    const seenKeys: string[] = [];
    let checkpointCalls = 0;

    cache.setCacheHandler(async (key, factory) => {
      seenKeys.push(key);
      if (store.has(key)) {
        return store.get(key);
      }
      const value = await factory();
      store.set(key, value);
      return value;
    });

    router.route(
      {
        method: 'GET',
        path: '/cache-key-no-override',
        expose: true,
        cache: { key: 'route-static-key', ttl: 30 },
      },
      async () => ({ source: 'live' })
    );

    router.setCheckpointGateway({
      handle: async (request: Request) => {
        const version = request.headers.get('x-vector-checkpoint-version');
        if (!version) {
          return null;
        }
        checkpointCalls += 1;
        return Response.json({ source: 'checkpoint', version, call: checkpointCalls });
      },
      getRequestedVersion: (request: Request) => request.headers.get('x-vector-checkpoint-version'),
      getCacheKeyOverrideValue: () => null,
    } as any);

    const tagged1 = await router.handle(
      new Request('http://localhost/cache-key-no-override', {
        headers: { 'x-vector-checkpoint-version': '1.0.0' },
      })
    );
    const tagged2 = await router.handle(
      new Request('http://localhost/cache-key-no-override', {
        headers: { 'x-vector-checkpoint-version': '1.0.0' },
      })
    );
    expect(await tagged1.json()).toEqual({ source: 'checkpoint', version: '1.0.0', call: 1 });
    expect(await tagged2.json()).toEqual({ source: 'checkpoint', version: '1.0.0', call: 1 });
    expect(checkpointCalls).toBe(1);
    expect(seenKeys).toHaveLength(2);
    expect(seenKeys[0]).toBe(seenKeys[1]);
    expect(seenKeys[0]).toContain('route-static-key');
  });

  it('isolates cached entries per sub claim on auth routes', async () => {
    const { router, auth, cache } = makeRouter();
    const store = new Map<string, unknown>();
    const seenKeys: string[] = [];
    let callCount = 0;

    cache.setCacheHandler(async (key, factory) => {
      seenKeys.push(key);
      if (store.has(key)) {
        return store.get(key);
      }
      const value = await factory();
      store.set(key, value);
      return value;
    });

    auth.setProtectedHandler(
      async (ctx: any) =>
        ({
          sub: ctx.request.headers.get('authorization') === 'token-b' ? 'user-b' : 'user-a',
        }) as unknown as DefaultAuthUser
    );

    router.route({ method: 'GET', path: '/me', expose: true, auth: true, cache: 60 }, async (ctx: any) => {
      callCount += 1;
      return { sub: ctx.authUser.sub, call: callCount };
    });

    const a1 = await router.handle(new Request('http://localhost/me', { headers: { authorization: 'token-a' } }));
    const a2 = await router.handle(new Request('http://localhost/me', { headers: { authorization: 'token-a' } }));
    const b1 = await router.handle(new Request('http://localhost/me', { headers: { authorization: 'token-b' } }));

    expect(await a1.json()).toEqual({ sub: 'user-a', call: 1 });
    expect(await a2.json()).toEqual({ sub: 'user-a', call: 1 });
    expect(await b1.json()).toEqual({ sub: 'user-b', call: 2 });
    expect(callCount).toBe(2);
    expect(new Set(seenKeys).size).toBe(2);
  });

  it('bypasses cache and warns once when an auth route exposes no identity', async () => {
    const { router, auth } = makeRouter();
    const originalWarn = console.warn;
    const warnings: unknown[][] = [];
    console.warn = (...args: unknown[]) => {
      warnings.push(args);
    };

    try {
      let callCount = 0;
      auth.setProtectedHandler(async () => ({}) as DefaultAuthUser);

      router.route({ method: 'GET', path: '/no-identity', expose: true, auth: true, cache: 60 }, async () => {
        callCount += 1;
        return { call: callCount };
      });

      const first = await router.handle(new Request('http://localhost/no-identity'));
      const second = await router.handle(new Request('http://localhost/no-identity'));

      expect(await first.json()).toEqual({ call: 1 });
      expect(await second.json()).toEqual({ call: 2 });
      expect(callCount).toBe(2);
      expect(warnings).toHaveLength(1);
      expect(String(warnings[0]![0])).toContain('/no-identity');
    } finally {
      console.warn = originalWarn;
    }
  });

  it('ignores cache on non-GET routes without a key function and warns at registration', async () => {
    const { router } = makeRouter();
    const originalWarn = console.warn;
    const warnings: unknown[][] = [];
    console.warn = (...args: unknown[]) => {
      warnings.push(args);
    };

    try {
      let callCount = 0;
      router.route({ method: 'POST', path: '/echo', expose: true, cache: 60 }, async (ctx: any) => {
        callCount += 1;
        return { echo: ctx.content, call: callCount };
      });

      expect(warnings).toHaveLength(1);
      expect(String(warnings[0]![0])).toBe(
        '[vector] cache ignored for POST /echo: non-GET routes need cache.key as a function'
      );

      const first = await router.handle(jsonRequest('http://localhost/echo', 'POST', { value: 'a' }));
      const second = await router.handle(jsonRequest('http://localhost/echo', 'POST', { value: 'b' }));

      expect(await first.json()).toEqual({ echo: { value: 'a' }, call: 1 });
      expect(await second.json()).toEqual({ echo: { value: 'b' }, call: 2 });
      expect(callCount).toBe(2);
    } finally {
      console.warn = originalWarn;
    }
  });

  it('caches non-GET routes only when cache.key is a function', async () => {
    const { router, cache } = makeRouter();
    const store = new Map<string, unknown>();
    const seenKeys: string[] = [];
    let callCount = 0;

    cache.setCacheHandler(async (key, factory) => {
      seenKeys.push(key);
      if (store.has(key)) {
        return store.get(key);
      }
      const value = await factory();
      store.set(key, value);
      return value;
    });

    router.route(
      {
        method: 'POST',
        path: '/sum',
        expose: true,
        cache: { ttl: 60, key: (ctx: any) => JSON.stringify(ctx.content) },
      },
      async (ctx: any) => {
        callCount += 1;
        return { sum: ctx.content.a + ctx.content.b, call: callCount };
      }
    );

    const first = await router.handle(jsonRequest('http://localhost/sum', 'POST', { a: 1, b: 2 }));
    const repeat = await router.handle(jsonRequest('http://localhost/sum', 'POST', { a: 1, b: 2 }));
    const other = await router.handle(jsonRequest('http://localhost/sum', 'POST', { a: 5, b: 5 }));

    expect(await first.json()).toEqual({ sum: 3, call: 1 });
    expect(await repeat.json()).toEqual({ sum: 3, call: 1 });
    expect(await other.json()).toEqual({ sum: 10, call: 2 });
    expect(callCount).toBe(2);
    expect(new Set(seenKeys).size).toBe(2);
    expect(seenKeys[0]).toContain('"POST"');
    expect(seenKeys[0]).toContain('"/sum"');
  });

  it('namespaces string keys per route so identical keys never collide', async () => {
    const { router, cache } = makeRouter();
    const store = new Map<string, unknown>();
    let usersCalls = 0;
    let postsCalls = 0;

    cache.setCacheHandler(async (key, factory) => {
      if (store.has(key)) {
        return store.get(key);
      }
      const value = await factory();
      store.set(key, value);
      return value;
    });

    router.route({ method: 'GET', path: '/ns-users', expose: true, cache: { ttl: 60, key: 'k' } }, async () => {
      usersCalls += 1;
      return { route: 'users', call: usersCalls };
    });

    router.route({ method: 'GET', path: '/ns-posts', expose: true, cache: { ttl: 60, key: 'k' } }, async () => {
      postsCalls += 1;
      return { route: 'posts', call: postsCalls };
    });

    const users = await router.handle(new Request('http://localhost/ns-users'));
    const posts = await router.handle(new Request('http://localhost/ns-posts'));
    const usersAgain = await router.handle(new Request('http://localhost/ns-users'));

    expect(await users.json()).toEqual({ route: 'users', call: 1 });
    expect(await posts.json()).toEqual({ route: 'posts', call: 1 });
    expect(await usersAgain.json()).toEqual({ route: 'users', call: 1 });
  });

  it('namespaces string keys per resolved route params', async () => {
    const { router, cache } = makeRouter();
    const store = new Map<string, unknown>();
    let callCount = 0;

    cache.setCacheHandler(async (key, factory) => {
      if (store.has(key)) {
        return store.get(key);
      }
      const value = await factory();
      store.set(key, value);
      return value;
    });

    router.route(
      { method: 'GET', path: '/users/:id', expose: true, cache: { ttl: 60, key: 'user' } },
      async (ctx: any) => {
        callCount += 1;
        return { id: ctx.params.id, call: callCount };
      }
    );

    const first = await router.handle(new Request('http://localhost/users/1'));
    const firstAgain = await router.handle(new Request('http://localhost/users/1'));
    const second = await router.handle(new Request('http://localhost/users/2'));

    expect(await first.json()).toEqual({ id: '1', call: 1 });
    expect(await firstAgain.json()).toEqual({ id: '1', call: 1 });
    expect(await second.json()).toEqual({ id: '2', call: 2 });
    expect(callCount).toBe(2);
  });

  it('shares one cache entry across users when shared is true', async () => {
    const { router, auth, cache } = makeRouter();
    const store = new Map<string, unknown>();
    const seenKeys: string[] = [];
    let callCount = 0;

    cache.setCacheHandler(async (key, factory) => {
      seenKeys.push(key);
      if (store.has(key)) {
        return store.get(key);
      }
      const value = await factory();
      store.set(key, value);
      return value;
    });

    auth.setProtectedHandler(
      async (ctx: any) =>
        ({
          sub: ctx.request.headers.get('authorization') === 'token-b' ? 'user-b' : 'user-a',
        }) as unknown as DefaultAuthUser
    );

    router.route(
      { method: 'GET', path: '/shared', expose: true, auth: true, cache: { ttl: 60, shared: true } },
      async () => {
        callCount += 1;
        return { call: callCount };
      }
    );

    const a = await router.handle(new Request('http://localhost/shared', { headers: { authorization: 'token-a' } }));
    const b = await router.handle(new Request('http://localhost/shared', { headers: { authorization: 'token-b' } }));

    expect(await a.json()).toEqual({ call: 1 });
    expect(await b.json()).toEqual({ call: 1 });
    expect(callCount).toBe(1);
    expect(seenKeys).toHaveLength(2);
    expect(seenKeys[0]).toBe(seenKeys[1]);
    expect(seenKeys[0]).not.toContain('user-a');
    expect(seenKeys[0]).not.toContain('user-b');
  });

  it('keeps parameterized paths distinct when shared is true with a string key', async () => {
    const { router, auth, cache } = makeRouter();
    const store = new Map<string, unknown>();
    const seenKeys: string[] = [];
    let callCount = 0;

    cache.setCacheHandler(async (key, factory) => {
      seenKeys.push(key);
      if (store.has(key)) {
        return store.get(key);
      }
      const value = await factory();
      store.set(key, value);
      return value;
    });

    auth.setProtectedHandler(
      async (ctx: any) =>
        ({
          sub: ctx.request.headers.get('authorization') === 'token-b' ? 'user-b' : 'user-a',
        }) as unknown as DefaultAuthUser
    );

    router.route(
      { method: 'GET', path: '/shared/:id', expose: true, auth: true, cache: { ttl: 60, key: 'k', shared: true } },
      async (ctx: any) => {
        callCount += 1;
        return { id: ctx.params.id, call: callCount };
      }
    );

    const one = await router.handle(
      new Request('http://localhost/shared/1', { headers: { authorization: 'token-a' } })
    );
    const two = await router.handle(
      new Request('http://localhost/shared/2', { headers: { authorization: 'token-b' } })
    );
    const oneAgain = await router.handle(
      new Request('http://localhost/shared/1', { headers: { authorization: 'token-b' } })
    );

    expect(await one.json()).toEqual({ id: '1', call: 1 });
    expect(await two.json()).toEqual({ id: '2', call: 2 });
    expect(await oneAgain.json()).toEqual({ id: '1', call: 1 });
    expect(seenKeys[0]).not.toContain('user-a');
    expect(seenKeys[0]).not.toContain('user-b');
  });

  it('appends checkpoint version to explicit keys without merging routes', async () => {
    const { router, cache } = makeRouter();
    const store = new Map<string, unknown>();
    const seenKeys: string[] = [];

    cache.setCacheHandler(async (key, factory) => {
      seenKeys.push(key);
      if (store.has(key)) {
        return store.get(key);
      }
      const value = await factory();
      store.set(key, value);
      return value;
    });

    router.route({ method: 'GET', path: '/users', expose: true, cache: { ttl: 30, key: 'users' } }, async () => ({
      route: 'users',
    }));

    router.route({ method: 'GET', path: '/posts', expose: true, cache: { ttl: 30, key: 'posts' } }, async () => ({
      route: 'posts',
    }));

    router.setCheckpointGateway({
      handle: async (request: Request) => {
        const version = request.headers.get('x-vector-checkpoint-version');
        if (!version) {
          return null;
        }
        return Response.json({ source: 'checkpoint', version, pathname: new URL(request.url).pathname });
      },
      getRequestedVersion: (request: Request) => request.headers.get('x-vector-checkpoint-version'),
      getCacheKeyOverrideValue: (request: Request) => {
        const version = request.headers.get('x-vector-checkpoint-version');
        return version ? `x-vector-checkpoint-version:${version}` : null;
      },
    } as any);

    const users = await router.handle(
      new Request('http://localhost/users', { headers: { 'x-vector-checkpoint-version': '1.0.0' } })
    );
    const posts = await router.handle(
      new Request('http://localhost/posts', { headers: { 'x-vector-checkpoint-version': '1.0.0' } })
    );

    expect(await users.json()).toEqual({ source: 'checkpoint', version: '1.0.0', pathname: '/users' });
    expect(await posts.json()).toEqual({ source: 'checkpoint', version: '1.0.0', pathname: '/posts' });
    expect(seenKeys[0]).toContain('users');
    expect(seenKeys[1]).toContain('posts');
    expect(seenKeys[0]).toContain('checkpoint=1.0.0');
    expect(seenKeys[1]).toContain('checkpoint=1.0.0');
    expect(seenKeys[0]).not.toBe(seenKeys[1]);
  });

  it('never caches validation failures even when an explicit string key ignores the query', async () => {
    const { router } = makeRouter();
    let callCount = 0;

    const input = standardSchema((value: any) => {
      const page = Number(value?.query?.page);
      return Number.isInteger(page)
        ? { value: { query: { page } } }
        : { issues: [{ message: 'page must be an integer', path: ['query', 'page'] }] };
    });

    router.route(
      {
        method: 'GET',
        path: '/products',
        expose: true,
        cache: { ttl: 60, key: 'products' },
        schema: { input },
      },
      async () => {
        callCount += 1;
        return { items: ['a'] };
      }
    );

    const invalid = await router.handle(new Request('http://localhost/products?page=abc'));
    expect(invalid.status).toBe(422);

    const valid = await router.handle(new Request('http://localhost/products?page=2'));
    expect(valid.status).toBe(200);
    expect(await valid.json()).toEqual({ items: ['a'] });
    expect(callCount).toBe(1);
  });

  it('runs the handler on every request and per-client cookies when the response sets cookies', async () => {
    const { router } = makeRouter();
    let callCount = 0;

    router.route({ method: 'GET', path: '/session', expose: true, cache: 60 }, async () => {
      callCount += 1;
      return createResponse(200, { ok: true }, { cookies: [{ name: 'sid', value: `session-${callCount}` }] });
    });

    const first = await router.handle(new Request('http://localhost/session'));
    const second = await router.handle(new Request('http://localhost/session'));

    expect(callCount).toBe(2);
    expect(first.headers.get('set-cookie')).toContain('sid=session-1');
    expect(second.headers.get('set-cookie')).toContain('sid=session-2');
  });

  it('does not cache non-2xx responses', async () => {
    const { router } = makeRouter();
    let callCount = 0;

    router.route({ method: 'GET', path: '/fail', expose: true, cache: 60 }, async () => {
      callCount += 1;
      return createResponse(500, { error: true, message: 'boom' });
    });

    const first = await router.handle(new Request('http://localhost/fail'));
    const second = await router.handle(new Request('http://localhost/fail'));

    expect(first.status).toBe(500);
    expect(second.status).toBe(500);
    expect(callCount).toBe(2);
  });

  it('does not cache thrown APIErrors', async () => {
    const { router } = makeRouter();
    let callCount = 0;

    router.route({ method: 'GET', path: '/throw', expose: true, cache: 60 }, async () => {
      callCount += 1;
      throw APIError.notFound('Missing');
    });

    const first = await router.handle(new Request('http://localhost/throw'));
    const second = await router.handle(new Request('http://localhost/throw'));

    expect(first.status).toBe(404);
    expect(second.status).toBe(404);
    expect(callCount).toBe(2);
  });

  it('does not cache responses with cache-control no-store or private', async () => {
    const { router } = makeRouter();
    let callCount = 0;

    router.route({ method: 'GET', path: '/no-store', expose: true, cache: 60 }, async () => {
      callCount += 1;
      return new Response('x', { status: 200, headers: { 'cache-control': 'no-store' } });
    });
    router.route({ method: 'GET', path: '/private', expose: true, cache: 60 }, async () => {
      callCount += 1;
      return new Response('x', { status: 200, headers: { 'cache-control': 'private, max-age=60' } });
    });

    await router.handle(new Request('http://localhost/no-store'));
    await router.handle(new Request('http://localhost/no-store'));
    await router.handle(new Request('http://localhost/private'));
    await router.handle(new Request('http://localhost/private'));

    expect(callCount).toBe(4);
  });

  it('round-trips responses through JSON-serializing custom cache handlers', async () => {
    const { router, cache } = makeRouter();
    const store = new Map<string, string>();
    let callCount = 0;

    cache.setCacheHandler(async (key, factory) => {
      const cached = store.get(key);
      if (cached !== undefined) {
        return JSON.parse(cached);
      }
      const value = await factory();
      store.set(key, JSON.stringify(value));
      return value;
    });

    router.route({ method: 'GET', path: '/created', expose: true, cache: 60 }, async () => {
      callCount += 1;
      return createResponse(201, { created: true }, { headers: { 'x-a': '1' } });
    });

    const first = await router.handle(new Request('http://localhost/created'));
    expect(first.status).toBe(201);
    expect(first.headers.get('x-a')).toBe('1');
    expect(await first.json()).toEqual({ created: true });

    const second = await router.handle(new Request('http://localhost/created'));
    expect(second.status).toBe(201);
    expect(second.headers.get('x-a')).toBe('1');
    expect(await second.json()).toEqual({ created: true });
    expect(callCount).toBe(1);
  });

  it('preserves binary response bodies through JSON-serializing custom cache handlers', async () => {
    const { router, cache } = makeRouter();
    const store = new Map<string, string>();
    let callCount = 0;

    cache.setCacheHandler(async (key, factory) => {
      const cached = store.get(key);
      if (cached !== undefined) {
        return JSON.parse(cached);
      }
      const value = await factory();
      store.set(key, JSON.stringify(value));
      return value;
    });

    router.route({ method: 'GET', path: '/cached-binary-json', expose: true, cache: { ttl: 60 } }, async () => {
      callCount += 1;
      return new Response(new Uint8Array([0, 255, 1, 2]), {
        headers: { 'content-type': 'application/octet-stream' },
      });
    });

    const first = await router.handle(new Request('http://localhost/cached-binary-json'));
    const second = await router.handle(new Request('http://localhost/cached-binary-json'));

    expect(callCount).toBe(1);
    expect(Array.from(new Uint8Array(await first.arrayBuffer()))).toEqual([0, 255, 1, 2]);
    expect(Array.from(new Uint8Array(await second.arrayBuffer()))).toEqual([0, 255, 1, 2]);
  });

  it('bounds the in-memory cache with maxEntries under high query cardinality', async () => {
    const cache = new CacheManager({ maxEntries: 100 });
    const router = new VectorRouter(new MiddlewareManager(), new AuthManager(), cache);
    let callCount = 0;

    router.route({ method: 'GET', path: '/r', expose: true, cache: 60 }, async () => {
      callCount += 1;
      return { call: callCount };
    });

    for (let i = 0; i < 5000; i++) {
      await router.handle(new Request(`http://localhost/r?r=${i}`));
    }

    expect(cache.size).toBeLessThanOrEqual(100);

    const before = callCount;
    const recent = await router.handle(new Request('http://localhost/r?r=4999'));
    expect(recent.status).toBe(200);
    expect(callCount).toBe(before);
  });

  it('does not cache checkpoint gateway 503 responses and serves the later 200 within TTL', async () => {
    const { router, cache } = makeRouter();
    let versionAvailable = false;
    let gatewayCalls = 0;

    router.setCheckpointGateway({
      handle: async () => {
        gatewayCalls += 1;
        if (!versionAvailable) {
          return new Response('version unavailable', { status: 503 });
        }
        return new Response(JSON.stringify({ ok: true }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      },
      getRequestedVersion: (request: Request) => request.headers.get('x-vector-checkpoint-version'),
      getCacheKeyOverrideValue: (request: Request) => {
        const version = request.headers.get('x-vector-checkpoint-version');
        return version ? `x-vector-checkpoint-version:${version}` : null;
      },
    } as any);

    router.route({ method: 'GET', path: '/cached-checkpoint-503', expose: true, cache: 60 }, async () => ({
      source: 'live',
    }));

    const request = () =>
      new Request('http://localhost/cached-checkpoint-503', {
        headers: { 'x-vector-checkpoint-version': '1.0.0' },
      });

    const unavailable = await router.handle(request());
    expect(unavailable.status).toBe(503);
    expect(cache.size).toBe(0);

    versionAvailable = true;
    const available = await router.handle(request());
    expect(available.status).toBe(200);
    expect(await available.json()).toEqual({ ok: true });

    const before = gatewayCalls;
    const cached = await router.handle(request());
    expect(cached.status).toBe(200);
    expect(await cached.json()).toEqual({ ok: true });
    expect(gatewayCalls).toBe(before);
  });
});

describe('Router — response customization', () => {
  it('supports createResponse options with all cookie fields on live routes', async () => {
    const { router } = makeRouter();
    const expiresAt = new Date('2030-01-01T00:00:00Z');

    router.route({ method: 'GET', path: '/response-options-live', expose: true }, async () =>
      createResponse(
        201,
        { ok: true },
        {
          contentType: 'application/json; charset=utf-8',
          statusText: 'Created',
          headers: {
            'x-request-id': 'req-123',
            'cache-control': 'no-store',
          },
          cookies: [
            {
              name: 'session',
              value: 'token',
              domain: 'example.com',
              path: '/app',
              maxAge: 3600,
              expires: expiresAt,
              httpOnly: true,
              secure: true,
              sameSite: 'None',
              partitioned: true,
              priority: 'High',
            },
          ],
        }
      )
    );

    const response = await router.handle(new Request('http://localhost/response-options-live'));

    expect(response.status).toBe(201);
    expect(response.statusText).toBe('Created');
    expect(response.headers.get('content-type')).toBe('application/json; charset=utf-8');
    expect(response.headers.get('x-request-id')).toBe('req-123');
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect(await response.text()).toBe('{"ok":true}');

    const cookies = response.headers.getSetCookie();
    expect(cookies).toHaveLength(1);
    const cookie = cookies[0];
    expect(cookie).toContain('session=token');
    expect(cookie).toContain('Domain=example.com');
    expect(cookie).toContain('Path=/app');
    expect(cookie).toContain('Max-Age=3600');
    expect(cookie).toContain(`Expires=${expiresAt.toUTCString()}`);
    expect(cookie).toContain('HttpOnly');
    expect(cookie).toContain('Secure');
    expect(cookie).toContain('SameSite=None');
    expect(cookie).toContain('Partitioned');
    expect(cookie).toContain('Priority=High');
  });

  it('ignores invalid cookie fallback fields but keeps valid attributes', async () => {
    const { router } = makeRouter();

    router.route({ method: 'GET', path: '/response-options-cookie-fallback', expose: true }, async () =>
      createResponse(
        200,
        { ok: true },
        {
          cookies: [
            {
              name: 'session',
              value: 'safe',
              maxAge: Number.NaN,
              expires: 'not-a-date',
              sameSite: 'Lax',
              path: '/',
            },
          ],
        }
      )
    );

    const response = await router.handle(new Request('http://localhost/response-options-cookie-fallback'));
    expect(response.status).toBe(200);

    const cookies = response.headers.getSetCookie();
    expect(cookies).toHaveLength(1);
    const cookie = cookies[0];
    expect(cookie).toContain('session=safe');
    expect(cookie).toContain('Path=/');
    expect(cookie).toContain('SameSite=Lax');
    expect(cookie).not.toContain('Max-Age=');
    expect(cookie).not.toContain('Expires=');
  });

  it('supports streaming responses from createResponse on live routes', async () => {
    const { router } = makeRouter();

    router.route({ method: 'GET', path: '/stream-live-response-options', expose: true }, async () =>
      createResponse(206, createChunkedTextBody(['live-', 'stream']), {
        contentType: 'text/plain; charset=utf-8',
        statusText: 'Partial Content',
        headers: { 'x-live-stream': '1' },
        cookies: ['live_stream=1; Path=/; HttpOnly'],
      })
    );

    const response = await router.handle(new Request('http://localhost/stream-live-response-options'));

    expect(response.status).toBe(206);
    expect(response.statusText).toBe('Partial Content');
    expect(response.headers.get('content-type')).toBe('text/plain; charset=utf-8');
    expect(response.headers.get('x-live-stream')).toBe('1');
    expect(await response.text()).toBe('live-stream');
    expect(response.headers.getSetCookie()).toEqual(['live_stream=1; Path=/; HttpOnly']);
  });

  it('preserves createResponse options for checkpoint-tagged responses', async () => {
    const { router } = makeRouter();
    const expiresAt = new Date('2032-02-03T04:05:06Z');
    let liveCalls = 0;

    router.route({ method: 'GET', path: '/response-options-checkpoint', expose: true }, async () => {
      liveCalls += 1;
      return { source: 'live' };
    });

    router.setCheckpointGateway({
      handle: async (request: Request) => {
        const version = request.headers.get('x-vector-checkpoint-version');
        if (!version) {
          return null;
        }

        return createResponse(
          202,
          { source: 'checkpoint', version },
          {
            contentType: 'application/json; charset=utf-8',
            statusText: 'Accepted',
            headers: { 'x-checkpoint-source': 'gateway' },
            cookies: [
              {
                name: 'checkpoint_session',
                value: version,
                path: '/',
                maxAge: 120,
                expires: expiresAt,
                httpOnly: true,
                secure: true,
                sameSite: 'Lax',
                priority: 'Medium',
              },
            ],
          }
        );
      },
      getRequestedVersion: (request: Request) => request.headers.get('x-vector-checkpoint-version'),
    } as any);

    const checkpointResponse = await router.handle(
      new Request('http://localhost/response-options-checkpoint', {
        headers: { 'x-vector-checkpoint-version': '1.0.0' },
      })
    );

    expect(checkpointResponse.status).toBe(202);
    expect(checkpointResponse.statusText).toBe('Accepted');
    expect(checkpointResponse.headers.get('content-type')).toBe('application/json; charset=utf-8');
    expect(checkpointResponse.headers.get('x-checkpoint-source')).toBe('gateway');
    expect(await checkpointResponse.json()).toEqual({ source: 'checkpoint', version: '1.0.0' });

    const checkpointCookies = checkpointResponse.headers.getSetCookie();
    expect(checkpointCookies).toHaveLength(1);
    const cookie = checkpointCookies[0];
    expect(cookie).toContain('checkpoint_session=1.0.0');
    expect(cookie).toContain('Path=/');
    expect(cookie).toContain('Max-Age=120');
    expect(cookie).toContain(`Expires=${expiresAt.toUTCString()}`);
    expect(cookie).toContain('HttpOnly');
    expect(cookie).toContain('Secure');
    expect(cookie).toContain('SameSite=Lax');
    expect(cookie).toContain('Priority=Medium');

    const liveResponse = await router.handle(new Request('http://localhost/response-options-checkpoint'));
    expect(liveResponse.status).toBe(200);
    expect(await liveResponse.json()).toEqual({ source: 'live' });
    expect(liveCalls).toBe(1);
  });

  it('preserves streaming responses for checkpoint-tagged requests', async () => {
    const { router } = makeRouter();

    router.route({ method: 'GET', path: '/stream-checkpoint-response-options', expose: true }, async () => ({
      source: 'live',
    }));

    router.setCheckpointGateway({
      handle: async (request: Request) => {
        if (!request.headers.get('x-vector-checkpoint-version')) {
          return null;
        }

        return createResponse(206, createChunkedTextBody(['checkpoint-', 'stream']), {
          contentType: 'text/plain; charset=utf-8',
          statusText: 'Partial Content',
          headers: { 'x-checkpoint-stream': '1' },
          cookies: ['checkpoint_stream=1; Path=/; HttpOnly'],
        });
      },
      getRequestedVersion: (request: Request) => request.headers.get('x-vector-checkpoint-version'),
    } as any);

    const response = await router.handle(
      new Request('http://localhost/stream-checkpoint-response-options', {
        headers: { 'x-vector-checkpoint-version': '2.0.0' },
      })
    );

    expect(response.status).toBe(206);
    expect(response.statusText).toBe('Partial Content');
    expect(response.headers.get('content-type')).toBe('text/plain; charset=utf-8');
    expect(response.headers.get('x-checkpoint-stream')).toBe('1');
    expect(await response.text()).toBe('checkpoint-stream');
    expect(response.headers.getSetCookie()).toEqual(['checkpoint_stream=1; Path=/; HttpOnly']);
  });
});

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
