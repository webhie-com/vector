import { describe, expect, it } from 'bun:test';
import { CheckpointConnectionError, type CheckpointContextPayload } from '../../../src/checkpoint/forwarder';
import { CheckpointGateway } from '../../../src/checkpoint/gateway';
import { CheckpointInvalidVersionError, CheckpointUnknownVersionError } from '../../../src/checkpoint/resolver';

interface ForwardCall {
  socketPath: string;
  contextPayload?: CheckpointContextPayload;
  contextProtocol?: number;
  secret?: string;
}

interface ResolvedTarget {
  socketPath: string;
  secret: string;
}

function stubGateway(options: {
  resolve: (request: Request) => Promise<ResolvedTarget | null>;
  protocols?: Record<string, number>;
  forward?: (request: Request, call: ForwardCall) => Promise<Response>;
}) {
  const calls: ForwardCall[] = [];
  const invalidated: string[] = [];
  const resolver = {
    getRequestedVersion: (request: Request) => request.headers.get('x-vector-checkpoint-version'),
    getCacheKeyOverrideValue: (request: Request) =>
      `override:${request.headers.get('x-vector-checkpoint-version') ?? ''}`,
    resolve: options.resolve,
    invalidate: (version: string) => invalidated.push(version),
    getContextProtocol: (version: string) => options.protocols?.[version] ?? 1,
  };
  const forwarder = {
    forward: async (request: Request, socketPath: string, contextPayload?: CheckpointContextPayload) => {
      const call: ForwardCall = { socketPath, contextPayload, contextProtocol: undefined };
      calls.push(call);
      if (options.forward) {
        return await options.forward(request, call);
      }
      return new Response('ok');
    },
  };
  // The gateway calls forward(request, socketPath, contextPayload, { contextProtocol, secret });
  // capture the 4th argument too.
  const forwarderWithProtocol = {
    forward: async (
      request: Request,
      socketPath: string,
      contextPayload?: CheckpointContextPayload,
      opts?: { contextProtocol?: number; secret?: string }
    ) => {
      const call: ForwardCall = {
        socketPath,
        contextPayload,
        contextProtocol: opts?.contextProtocol,
        secret: opts?.secret,
      };
      calls.push(call);
      if (options.forward) {
        return await options.forward(request, call);
      }
      return new Response('ok');
    },
  };
  const gateway = new CheckpointGateway(resolver as any, forwarderWithProtocol as any);
  return { gateway, calls, invalidated, unusedForwarder: forwarder };
}

function tagged(version: string | null, method = 'GET'): Request {
  const headers = new Headers();
  if (version !== null) {
    headers.set('x-vector-checkpoint-version', version);
  }
  return new Request('http://localhost/x', { method, headers });
}

describe('CheckpointGateway context protocol wiring', () => {
  it('delegates getRequestedVersion and getCacheKeyOverrideValue to the resolver', () => {
    const { gateway } = stubGateway({ resolve: async () => ({ socketPath: '/s.sock', secret: 'test-secret' }) });
    expect(gateway.getRequestedVersion(tagged('2.0.0'))).toBe('2.0.0');
    expect(gateway.getCacheKeyOverrideValue(tagged('2.0.0'))).toBe('override:2.0.0');
  });

  it('passes the manifest contextProtocol to the forwarder for version-tagged requests', async () => {
    const { gateway, calls } = stubGateway({
      resolve: async () => ({ socketPath: '/s.sock', secret: 'test-secret' }),
      protocols: { '1.0.0': 3 },
    });
    const response = await gateway.handle(tagged('1.0.0'));
    expect(response!.status).toBe(200);
    expect(calls[0]!.contextProtocol).toBe(3);
  });

  it('omits contextProtocol for untagged requests', async () => {
    const { gateway, calls } = stubGateway({
      resolve: async () => ({ socketPath: '/s.sock', secret: 'test-secret' }),
      protocols: { '1.0.0': 3 },
    });
    await gateway.handle(tagged(null));
    expect(calls[0]!.contextProtocol).toBeUndefined();
  });

  it('retries GET with fresh contextProtocol after a connection error and invalidates', async () => {
    let attempts = 0;
    const { gateway, calls, invalidated } = stubGateway({
      resolve: async () =>
        attempts++ === 0
          ? { socketPath: '/stale.sock', secret: 'stale-secret' }
          : { socketPath: '/fresh.sock', secret: 'fresh-secret' },
      protocols: { '1.0.0': 3 },
      forward: async (_request, call) => {
        if (call.socketPath === '/stale.sock') {
          throw new CheckpointConnectionError('ECONNREFUSED');
        }
        return new Response('recovered');
      },
    });

    const response = await gateway.handle(tagged('1.0.0'));
    expect(await response!.text()).toBe('recovered');
    expect(invalidated).toEqual(['1.0.0']);
    expect(calls).toHaveLength(2);
    expect(calls[0]!.secret).toBe('stale-secret');
    expect(calls[1]!.socketPath).toBe('/fresh.sock');
    expect(calls[1]!.contextProtocol).toBe(3);
    expect(calls[1]!.secret).toBe('fresh-secret');
  });

  it('returns 503 with retry-after when the retry also fails', async () => {
    const { gateway } = stubGateway({
      resolve: async () => ({ socketPath: '/stale.sock', secret: 'stale-secret' }),
      protocols: { '1.0.0': 2 },
      forward: async () => {
        throw new CheckpointConnectionError('ENOENT');
      },
    });

    const response = await gateway.handle(tagged('1.0.0'));
    expect(response!.status).toBe(503);
    expect(response!.headers.get('retry-after')).toBe('1');
    expect(await response!.json()).toEqual({
      error: true,
      message: 'Requested checkpoint version "1.0.0" is unavailable',
      statusCode: 503,
    });
  });

  it('passes contextPayload through on the retry path', async () => {
    let attempts = 0;
    const { gateway, calls } = stubGateway({
      resolve: async () =>
        attempts++ === 0
          ? { socketPath: '/stale.sock', secret: 'stale-secret' }
          : { socketPath: '/fresh.sock', secret: 'fresh-secret' },
      protocols: { '1.0.0': 3 },
      forward: async (_request, call) => {
        if (call.socketPath === '/stale.sock') {
          throw new CheckpointConnectionError('ECONNREFUSED');
        }
        return new Response('ok');
      },
    });

    await gateway.handle(tagged('1.0.0'), { metadata: { user: 'ada' } });
    expect(calls[1]!.contextPayload).toEqual({ metadata: { user: 'ada' } });
  });

  it('returns 400 for invalid versions and 404 for unknown versions', async () => {
    const invalid = stubGateway({
      resolve: async () => {
        throw new CheckpointInvalidVersionError('1..0');
      },
    });
    const invalidResponse = await invalid.gateway.handle(tagged('1..0'));
    expect(invalidResponse!.status).toBe(400);

    const unknown = stubGateway({
      resolve: async () => {
        throw new CheckpointUnknownVersionError('9.9.9');
      },
    });
    const unknownResponse = await unknown.gateway.handle(tagged('9.9.9'));
    expect(unknownResponse!.status).toBe(404);
  });

  it('returns 503 with retry-after when resolve yields null for a tagged request, null otherwise', async () => {
    const { gateway } = stubGateway({ resolve: async () => null });
    const taggedResponse = await gateway.handle(tagged('1.0.0'));
    expect(taggedResponse!.status).toBe(503);
    expect(taggedResponse!.headers.get('retry-after')).toBe('1');
    expect(await gateway.handle(tagged(null))).toBeNull();
  });
});
