import { describe, expect, it } from 'bun:test';
import { json } from '../../../helpers/http';
import { chunkedBody, jsonRequest, makeRouter } from '../../../helpers/router';
import { standardSchema } from '../../../helpers/schema';

describe('Router — schema validation', () => {
  it('returns 422 with normalized issues when input validation fails', async () => {
    expect.hasAssertions();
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
    expect.hasAssertions();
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
    expect.hasAssertions();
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
    expect.hasAssertions();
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
        body: chunkedBody(['chunk-1', 'chunk-2']),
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
    expect.hasAssertions();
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
        body: chunkedBody(['{"name":"al', 'ice"}']),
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
    expect.hasAssertions();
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
        body: chunkedBody(['{"name":"al', 'ice"}']),
        duplex: 'half',
      } as any)
    );
    expect(response.status).toBe(200);
    expect(validationCalls).toBe(2);
    expect(seenContent).toEqual({ name: 'alice' });
    expect(seenValidated).toEqual({ name: 'alice' });
  });
  it('returns 422 without reading the chunked body when only non-body fields fail', async () => {
    expect.hasAssertions();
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
      body: chunkedBody(['{"name":"al', 'ice"}']),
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
    expect.hasAssertions();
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
    expect.hasAssertions();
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
        body: chunkedBody(['x'.repeat(60), 'y'.repeat(60)]),
        duplex: 'half',
      } as any)
    );
    expect(response.status).toBe(413);
    expect(handlerRan).toBe(false);
  });

  it('returns 413 for chunked multipart/form-data exceeding route bodyLimit and 400 for malformed multipart', async () => {
    expect.hasAssertions();
    const { router } = makeRouter();
    let handlerRan = false;
    router.route({ method: 'POST', path: '/upload', expose: true, bodyLimit: 100 }, async () => {
      handlerRan = true;
      return { ok: true };
    });

    const boundary = '----RouteBoundary';
    const overLimit = await router.handle(
      new Request('http://localhost/upload', {
        method: 'POST',
        headers: {
          'content-type': `multipart/form-data; boundary=${boundary}`,
          'transfer-encoding': 'chunked',
        },
        body: chunkedBody([
          `--${boundary}\r\nContent-Disposition: form-data; name="data"\r\n\r\n${'x'.repeat(80)}`,
          `${'y'.repeat(80)}\r\n--${boundary}--\r\n`,
        ]),
        duplex: 'half',
      } as any)
    );
    expect(overLimit.status).toBe(413);
    expect(handlerRan).toBe(false);

    const malformed = await router.handle(
      new Request('http://localhost/upload', {
        method: 'POST',
        headers: { 'content-type': 'multipart/form-data' },
        body: 'bad-multipart',
      })
    );
    expect(malformed.status).toBe(400);
    expect(handlerRan).toBe(false);
  });

  it('enforces bodyLimit on rawRequest: true routes for Content-Length and chunked streams', async () => {
    expect.hasAssertions();
    const { router } = makeRouter();
    let handlerRan = false;
    let sawInstanceOfRequest = false;
    let receivedText = '';

    router.route(
      {
        method: 'POST',
        path: '/raw-limited',
        expose: true,
        rawRequest: true,
        bodyLimit: 100,
        responseContentType: 'text/plain',
      },
      async (ctx) => {
        handlerRan = true;
        sawInstanceOfRequest = ctx.request instanceof Request;
        receivedText = await ctx.request.text();
        return 'ok';
      }
    );

    // 1. Content-Length over limit rejects BEFORE handler runs
    const overContentLength = await router.handle(
      new Request('http://localhost/raw-limited', {
        method: 'POST',
        headers: { 'content-type': 'application/octet-stream', 'content-length': '200' },
        body: 'x'.repeat(200),
      })
    );
    expect(overContentLength.status).toBe(413);
    expect(overContentLength.headers.get('content-type')).toBe('text/plain');
    expect(handlerRan).toBe(false);

    // 2. Chunked stream without Content-Length exceeding limit aborts with 413 when read
    const overChunked = await router.handle(
      new Request('http://localhost/raw-limited', {
        method: 'POST',
        headers: { 'content-type': 'application/octet-stream', 'transfer-encoding': 'chunked' },
        body: chunkedBody(['a'.repeat(60), 'b'.repeat(60)]),
        duplex: 'half',
      } as any)
    );
    expect(overChunked.status).toBe(413);
    expect(overChunked.headers.get('content-type')).toBe('text/plain');

    // 3. Chunked stream under limit streams cleanly and preserves Request instance
    const underLimit = await router.handle(
      new Request('http://localhost/raw-limited', {
        method: 'POST',
        headers: { 'content-type': 'text/plain', 'transfer-encoding': 'chunked' },
        body: chunkedBody(['hello ', 'stream']),
        duplex: 'half',
      } as any)
    );
    expect(underLimit.status).toBe(200);
    expect(sawInstanceOfRequest).toBe(true);
    expect(receivedText).toBe('hello stream');
  });

  it('propagates responseContentType on 413 for rawRequest routes with schema.input', async () => {
    expect.hasAssertions();
    const { router } = makeRouter();
    let handlerRan = false;
    const input = standardSchema((value) => ({ value }));

    router.route(
      {
        method: 'POST',
        path: '/raw-schema-limit',
        expose: true,
        rawRequest: true,
        bodyLimit: 50,
        responseContentType: 'text/plain',
        schema: { input },
      },
      async () => {
        handlerRan = true;
        return 'ok';
      }
    );

    const res = await router.handle(
      new Request('http://localhost/raw-schema-limit', {
        method: 'POST',
        headers: { 'content-type': 'text/plain', 'transfer-encoding': 'chunked' },
        body: chunkedBody(['x'.repeat(40), 'y'.repeat(40)]),
        duplex: 'half',
      } as any)
    );
    expect(res.status).toBe(413);
    expect(res.headers.get('content-type')).toBe('text/plain');
    expect(handlerRan).toBe(false);
  });

  it('preserves request.signal (live and pre-aborted) when wrapping with bodyLimit', async () => {
    expect.hasAssertions();
    const { router } = makeRouter();
    let liveAbortedInHandler = false;
    let liveAbortReason: unknown;
    let preAbortedInHandler = false;
    let preAbortReason: unknown;

    let notifyLiveEntered!: () => void;
    const liveEntered = new Promise<void>((resolve) => {
      notifyLiveEntered = resolve;
    });

    router.route(
      { method: 'POST', path: '/signal-live', expose: true, rawRequest: true, bodyLimit: 100 },
      async (ctx) => {
        expect(ctx.request.signal.aborted).toBe(false);
        const abortPromise = new Promise<void>((resolve) => {
          ctx.request.signal.addEventListener('abort', () => {
            liveAbortedInHandler = ctx.request.signal.aborted;
            liveAbortReason = ctx.request.signal.reason;
            resolve();
          });
        });
        notifyLiveEntered();
        await abortPromise;
        return { ok: true };
      }
    );

    router.route(
      { method: 'POST', path: '/signal-pre', expose: true, rawRequest: true, bodyLimit: 100 },
      async (ctx) => {
        preAbortedInHandler = ctx.request.signal.aborted;
        preAbortReason = ctx.request.signal.reason;
        return { ok: true };
      }
    );

    // Live abort propagated to ctx.request.signal
    const liveController = new AbortController();
    const liveReq = new Request('http://localhost/signal-live', {
      method: 'POST',
      headers: { 'content-type': 'text/plain', 'transfer-encoding': 'chunked' },
      body: chunkedBody(['hello']),
      signal: liveController.signal,
      duplex: 'half',
    } as any);
    const livePromise = router.handle(liveReq);
    await liveEntered;
    liveController.abort('client-disconnected');
    const liveRes = await livePromise;
    expect(liveRes.status).toBe(200);
    expect(liveAbortedInHandler).toBe(true);
    expect(liveAbortReason).toBe('client-disconnected');

    // Pre-aborted signal preserved on ctx.request.signal
    const preController = new AbortController();
    preController.abort('already-cancelled');
    const preReq = new Request('http://localhost/signal-pre', {
      method: 'POST',
      headers: { 'content-type': 'text/plain', 'transfer-encoding': 'chunked' },
      body: chunkedBody(['hello']),
      signal: preController.signal,
      duplex: 'half',
    } as any);
    const preRes = await router.handle(preReq);
    expect(preRes.status).toBe(200);
    expect(preAbortedInHandler).toBe(true);
    expect(preAbortReason).toBe('already-cancelled');
  });

  it('enforces bodyLimit on non-rawRequest chunked binary (application/octet-stream) bodies', async () => {
    expect.hasAssertions();
    const { router } = makeRouter();
    let receivedLength = 0;

    router.route(
      {
        method: 'POST',
        path: '/binary-limited',
        expose: true,
        bodyLimit: 100,
        responseContentType: 'text/plain',
      },
      async (ctx) => {
        const buf = await ctx.request.arrayBuffer();
        receivedLength = buf.byteLength;
        return 'ok';
      }
    );

    const overLimit = await router.handle(
      new Request('http://localhost/binary-limited', {
        method: 'POST',
        headers: { 'content-type': 'application/octet-stream', 'transfer-encoding': 'chunked' },
        body: chunkedBody(['a'.repeat(60), 'b'.repeat(60)]),
        duplex: 'half',
      } as any)
    );
    expect(overLimit.status).toBe(413);
    expect(overLimit.headers.get('content-type')).toBe('text/plain');

    const underLimit = await router.handle(
      new Request('http://localhost/binary-limited', {
        method: 'POST',
        headers: { 'content-type': 'application/octet-stream', 'transfer-encoding': 'chunked' },
        body: chunkedBody(['a'.repeat(20), 'b'.repeat(30)]),
        duplex: 'half',
      } as any)
    );
    expect(underLimit.status).toBe(200);
    expect(receivedLength).toBe(50);
  });
  it('maps thrown validation issues to 422', async () => {
    expect.hasAssertions();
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
    expect.hasAssertions();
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
    expect.hasAssertions();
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
