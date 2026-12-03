import { describe, expect, it } from 'bun:test';
import { makeRouter } from '../../helpers/router';

describe('Checkpoint config hooks', () => {
  it('uses config cache for both live and tagged checkpoint requests', async () => {
    expect.hasAssertions();
    const { router, cache } = makeRouter();
    const store = new Map<string, unknown>();
    const cacheKeys: string[] = [];
    let liveHandlerCalls = 0;
    let checkpointGatewayCalls = 0;

    cache.setCacheHandler(async (key, factory) => {
      cacheKeys.push(key);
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
        path: '/cached-source',
        expose: true,
        cache: 60,
      },
      async () => {
        liveHandlerCalls += 1;
        return { source: 'live', call: liveHandlerCalls };
      }
    );

    router.setCheckpointGateway({
      handle: async (request: Request) => {
        const version = request.headers.get('x-vector-checkpoint-version');
        if (!version) {
          return null;
        }
        checkpointGatewayCalls += 1;
        return Response.json({ source: 'checkpoint', version, call: checkpointGatewayCalls });
      },
      getRequestedVersion: (request: Request) => request.headers.get('x-vector-checkpoint-version'),
    } as any);

    const liveOne = await router.handle(new Request('http://localhost/cached-source'));
    const liveTwo = await router.handle(new Request('http://localhost/cached-source'));
    expect(await liveOne.json()).toEqual({ source: 'live', call: 1 });
    expect(await liveTwo.json()).toEqual({ source: 'live', call: 1 });
    expect(liveHandlerCalls).toBe(1);

    const taggedOne = await router.handle(
      new Request('http://localhost/cached-source', {
        headers: { 'x-vector-checkpoint-version': '1.0.0' },
      })
    );
    const taggedTwo = await router.handle(
      new Request('http://localhost/cached-source', {
        headers: { 'x-vector-checkpoint-version': '1.0.0' },
      })
    );
    expect(await taggedOne.json()).toEqual({ source: 'checkpoint', version: '1.0.0', call: 1 });
    expect(await taggedTwo.json()).toEqual({ source: 'checkpoint', version: '1.0.0', call: 1 });
    expect(checkpointGatewayCalls).toBe(1);

    expect(cacheKeys.some((key) => key.includes(':checkpoint=1.0.0'))).toBe(true);
    expect(cacheKeys.some((key) => !key.includes(':checkpoint='))).toBe(true);
  });

  it('validates non-body fields and preserves stream passthrough for checkpoint-tagged streaming requests', async () => {
    const { router } = makeRouter();
    let validationCalls = 0;
    let gatewayCalls = 0;
    let bodyUsedBeforeForward = true;
    let forwardedBody = '';

    const inputSchema = {
      '~standard': {
        version: 1,
        vendor: 'test',
        validate: async (value: unknown) => {
          const payload = value as any;
          validationCalls += 1;
          if (!payload.query?.token) {
            return {
              issues: [{ message: 'token required', path: ['query', 'token'] }],
            };
          }

          return {
            value: payload,
          };
        },
      },
    } as any;

    router.route(
      {
        method: 'POST',
        path: '/checkpoint-stream',
        expose: true,
        schema: { input: inputSchema },
      },
      async () => ({ source: 'live' })
    );

    router.setCheckpointGateway({
      handle: async (request: Request) => {
        if (!request.headers.get('x-vector-checkpoint-version')) {
          return null;
        }
        gatewayCalls += 1;
        bodyUsedBeforeForward = request.bodyUsed;
        forwardedBody = await request.text();
        return Response.json({ source: 'checkpoint' });
      },
      // CheckpointGateway always declares both resolver methods; mirror the resolver defaults.
      getRequestedVersion: (request: Request) => request.headers.get('x-vector-checkpoint-version'),
      getCacheKeyOverrideValue: () => null,
    } as any);

    const requestBody = new ReadableStream({
      async start(controller) {
        controller.enqueue(new TextEncoder().encode('chunk-1'));
        await Bun.sleep(5);
        controller.enqueue(new TextEncoder().encode('chunk-2'));
        controller.close();
      },
    });

    const response = await router.handle(
      new Request('http://localhost/checkpoint-stream?token=abc', {
        method: 'POST',
        headers: {
          'x-vector-checkpoint-version': '1.0.0',
          'content-type': 'application/octet-stream',
          'transfer-encoding': 'chunked',
        },
        body: requestBody,
        duplex: 'half',
      } as any)
    );

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ source: 'checkpoint' });
    expect(gatewayCalls).toBe(1);
    // Early validation succeeds, but the body is still parsed (from a clone) and the
    // schema re-validated; the unknown media type leaves both streams unread.
    expect(validationCalls).toBe(2);
    expect(bodyUsedBeforeForward).toBe(false);
    expect(forwardedBody).toBe('chunk-1chunk-2');
  });

  it('reads body for checkpoint-tagged streaming requests when schema validates body', async () => {
    const { router } = makeRouter();
    let validationCalls = 0;
    let gatewayCalls = 0;
    let bodyUsedBeforeForward = true;
    let forwardedBody = '';

    const inputSchema = {
      '~standard': {
        version: 1,
        vendor: 'test',
        validate: async (value: unknown) => {
          const payload = value as any;
          validationCalls += 1;
          if (!payload.body || payload.body.name !== 'alice') {
            return {
              issues: [{ message: 'name required', path: ['body', 'name'] }],
            };
          }

          return {
            value: payload,
          };
        },
      },
    } as any;

    router.route(
      {
        method: 'POST',
        path: '/checkpoint-stream-body',
        expose: true,
        schema: { input: inputSchema },
      },
      async () => ({ source: 'live' })
    );

    router.setCheckpointGateway({
      handle: async (request: Request) => {
        if (!request.headers.get('x-vector-checkpoint-version')) {
          return null;
        }
        gatewayCalls += 1;
        bodyUsedBeforeForward = request.bodyUsed;
        forwardedBody = await request.text();
        return Response.json({ source: 'checkpoint' });
      },
      // CheckpointGateway always declares both resolver methods; mirror the resolver defaults.
      getRequestedVersion: (request: Request) => request.headers.get('x-vector-checkpoint-version'),
      getCacheKeyOverrideValue: () => null,
    } as any);

    const requestBody = new ReadableStream({
      async start(controller) {
        controller.enqueue(new TextEncoder().encode('{"name":"al'));
        await Bun.sleep(5);
        controller.enqueue(new TextEncoder().encode('ice"}'));
        controller.close();
      },
    });

    const response = await router.handle(
      new Request('http://localhost/checkpoint-stream-body?token=abc', {
        method: 'POST',
        headers: {
          'x-vector-checkpoint-version': '1.0.0',
          'content-type': 'application/json',
          'transfer-encoding': 'chunked',
        },
        body: requestBody,
        duplex: 'half',
      } as any)
    );

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ source: 'checkpoint' });
    expect(gatewayCalls).toBe(1);
    expect(validationCalls).toBe(2);
    expect(bodyUsedBeforeForward).toBe(false);
    expect(forwardedBody).toBe('{"name":"alice"}');
  });

  it('returns 422 without forwarding when non-body validation fails for checkpoint-tagged streaming requests', async () => {
    const { router } = makeRouter();
    let validationCalls = 0;
    let gatewayCalls = 0;

    const inputSchema = {
      '~standard': {
        version: 1,
        vendor: 'test',
        validate: async (value: unknown) => {
          const payload = value as any;
          validationCalls += 1;
          if (!payload.query?.token) {
            return {
              issues: [{ message: 'token required', path: ['query', 'token'] }],
            };
          }
          return { value: payload };
        },
      },
    } as any;

    router.route(
      {
        method: 'POST',
        path: '/checkpoint-stream-non-body-fail',
        expose: true,
        schema: { input: inputSchema },
      },
      async () => ({ source: 'live' })
    );

    router.setCheckpointGateway({
      handle: async (request: Request) => {
        if (!request.headers.get('x-vector-checkpoint-version')) {
          return null;
        }
        gatewayCalls += 1;
        return Response.json({ source: 'checkpoint' });
      },
      // CheckpointGateway always declares both resolver methods; mirror the resolver defaults.
      getRequestedVersion: (request: Request) => request.headers.get('x-vector-checkpoint-version'),
      getCacheKeyOverrideValue: () => null,
    } as any);

    const request = new Request('http://localhost/checkpoint-stream-non-body-fail', {
      method: 'POST',
      headers: {
        'x-vector-checkpoint-version': '1.0.0',
        'content-type': 'application/octet-stream',
        'transfer-encoding': 'chunked',
      },
      body: new ReadableStream({
        start(controller) {
          controller.enqueue(new TextEncoder().encode('raw-stream-data'));
          controller.close();
        },
      }),
      duplex: 'half',
    } as any);

    const response = await router.handle(request);
    const body = (await response.json()) as { message: string; issues: unknown[] };

    expect(response.status).toBe(422);
    expect(body.message).toBe('Validation failed');
    expect(body.issues[0]).toMatchObject({ path: ['query', 'token'] });
    expect(validationCalls).toBe(1);
    expect(gatewayCalls).toBe(0);
    expect(request.bodyUsed).toBe(false);
  });

  it('defers then re-validates when validator throws body-path issues for checkpoint streaming', async () => {
    const { router } = makeRouter();
    let validationCalls = 0;
    let gatewayCalls = 0;
    let bodyUsedBeforeForward = true;
    let forwardedBody = '';

    const inputSchema = {
      '~standard': {
        version: 1,
        vendor: 'test',
        validate: async (value: unknown) => {
          const payload = value as any;
          validationCalls += 1;
          if (!payload.body) {
            // Standard-schema validate() rejects with an issues object, not an Error.
            // oxlint-disable-next-line no-throw-literal -- spec-compliant validation rejection
            throw {
              issues: [{ message: 'body required', path: ['body'] }],
            };
          }
          return { value: payload };
        },
      },
    } as any;

    router.route(
      {
        method: 'POST',
        path: '/checkpoint-stream-body-throw',
        expose: true,
        schema: { input: inputSchema },
      },
      async () => ({ source: 'live' })
    );

    router.setCheckpointGateway({
      handle: async (request: Request) => {
        if (!request.headers.get('x-vector-checkpoint-version')) {
          return null;
        }
        gatewayCalls += 1;
        bodyUsedBeforeForward = request.bodyUsed;
        forwardedBody = await request.text();
        return Response.json({ source: 'checkpoint' });
      },
      // CheckpointGateway always declares both resolver methods; mirror the resolver defaults.
      getRequestedVersion: (request: Request) => request.headers.get('x-vector-checkpoint-version'),
      getCacheKeyOverrideValue: () => null,
    } as any);

    const request = new Request('http://localhost/checkpoint-stream-body-throw', {
      method: 'POST',
      headers: {
        'x-vector-checkpoint-version': '1.0.0',
        'content-type': 'application/json',
        'transfer-encoding': 'chunked',
      },
      body: new ReadableStream({
        start(controller) {
          controller.enqueue(new TextEncoder().encode('{"ok":true}'));
          controller.close();
        },
      }),
      duplex: 'half',
    } as any);

    const response = await router.handle(request);
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ source: 'checkpoint' });
    expect(validationCalls).toBe(2);
    expect(gatewayCalls).toBe(1);
    expect(bodyUsedBeforeForward).toBe(false);
    expect(forwardedBody).toBe('{"ok":true}');
  });

  it('defers when validator returns pathless issues and request has body', async () => {
    const { router } = makeRouter();
    let validationCalls = 0;
    let gatewayCalls = 0;
    let forwardedBody = '';

    const inputSchema = {
      '~standard': {
        version: 1,
        vendor: 'test',
        validate: async (value: unknown) => {
          const payload = value as any;
          validationCalls += 1;
          if (!payload.body) {
            return {
              issues: [{ message: 'invalid request' }],
            };
          }
          return { value: payload };
        },
      },
    } as any;

    router.route(
      {
        method: 'POST',
        path: '/checkpoint-stream-body-pathless',
        expose: true,
        schema: { input: inputSchema },
      },
      async () => ({ source: 'live' })
    );

    router.setCheckpointGateway({
      handle: async (request: Request) => {
        if (!request.headers.get('x-vector-checkpoint-version')) {
          return null;
        }
        gatewayCalls += 1;
        forwardedBody = await request.text();
        return Response.json({ source: 'checkpoint' });
      },
      // CheckpointGateway always declares both resolver methods; mirror the resolver defaults.
      getRequestedVersion: (request: Request) => request.headers.get('x-vector-checkpoint-version'),
      getCacheKeyOverrideValue: () => null,
    } as any);

    const response = await router.handle(
      new Request('http://localhost/checkpoint-stream-body-pathless', {
        method: 'POST',
        headers: {
          'x-vector-checkpoint-version': '1.0.0',
          'content-type': 'application/json',
          'transfer-encoding': 'chunked',
        },
        body: new ReadableStream({
          start(controller) {
            controller.enqueue(new TextEncoder().encode('{"x":1}'));
            controller.close();
          },
        }),
        duplex: 'half',
      } as any)
    );

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ source: 'checkpoint' });
    expect(validationCalls).toBe(2);
    expect(gatewayCalls).toBe(1);
    expect(forwardedBody).toBe('{"x":1}');
  });
});
