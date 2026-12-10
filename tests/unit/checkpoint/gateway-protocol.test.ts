import { afterEach, describe, expect, it } from 'bun:test';
import { promises as fs } from 'node:fs';
import { join } from 'node:path';
import { createCheckpointGateway } from '../../../src/checkpoint';
import { sha256Hex } from '../../../src/checkpoint/artifacts/hasher';
import { CheckpointConnectionError, type CheckpointContextPayload } from '../../../src/checkpoint/forwarder';
import { CheckpointGateway, type CheckpointGatewayHooks } from '../../../src/checkpoint/gateway';
import { CheckpointInvalidVersionError, CheckpointUnknownVersionError } from '../../../src/checkpoint/resolver';
import { CHECKPOINT_FORMAT_VERSION } from '../../../src/checkpoint/types';
import { makeTempDir } from '../../helpers/tmp';

interface ForwardCall {
  socketPath: string;
  contextPayload?: CheckpointContextPayload;
  contextProtocol?: number;
  secret?: string;
  matchedRoute?: string;
  onTimeout?: () => void;
}

interface ResolvedTarget {
  version?: string;
  socketPath: string;
  secret: string;
  pid?: number;
  contextProtocol?: number;
}

function stubGateway(options: {
  resolve: (request: Request) => Promise<ResolvedTarget | null>;
  protocols?: Record<string, number>;
  retryAfterSeconds?: Record<string, number>;
  forward?: (request: Request, call: ForwardCall) => Promise<Response>;
  lifecycle?: {
    acquire(version: string, pid?: number): void;
    release(version: string, pid?: number): void;
    health?(version: string, pid?: number): Promise<boolean>;
  };
  hooks?: CheckpointGatewayHooks;
}) {
  const calls: ForwardCall[] = [];
  const invalidated: Array<{ version: string; pid: number | undefined }> = [];
  const resolver = {
    getRequestedVersion: (request: Request) => request.headers.get('x-vector-checkpoint-version'),
    getCacheKeyOverrideValue: (request: Request) =>
      `override:${request.headers.get('x-vector-checkpoint-version') ?? ''}`,
    resolve: options.resolve,
    invalidate: (version: string, pid?: number) => invalidated.push({ version, pid }),
    getContextProtocol: (version: string) => options.protocols?.[version] ?? 1,
    ...(options.retryAfterSeconds
      ? { getRetryAfterSeconds: (version: string) => options.retryAfterSeconds![version] ?? 1 }
      : {}),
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
  // The gateway calls forward(request, socketPath, contextPayload, { contextProtocol, secret, matchedRoute, onTimeout });
  // capture the 4th argument too.
  const forwarderWithProtocol = {
    forward: async (
      request: Request,
      socketPath: string,
      contextPayload?: CheckpointContextPayload,
      opts?: { contextProtocol?: number; secret?: string; matchedRoute?: string; onTimeout?: () => void }
    ) => {
      const call: ForwardCall = {
        socketPath,
        contextPayload,
        contextProtocol: opts?.contextProtocol,
        secret: opts?.secret,
        matchedRoute: opts?.matchedRoute,
        onTimeout: opts?.onTimeout,
      };
      calls.push(call);
      if (options.forward) {
        return await options.forward(request, call);
      }
      return new Response('ok');
    },
  };
  const gateway = new CheckpointGateway(
    resolver as any,
    forwarderWithProtocol as any,
    options.lifecycle,
    options.hooks
  );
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
          ? { version: '1.0.0', socketPath: '/stale.sock', secret: 'stale-secret', pid: 101 }
          : { version: '1.0.0', socketPath: '/fresh.sock', secret: 'fresh-secret', pid: 202 },
      protocols: { '1.0.0': 3 },
      forward: async (_request, call) => {
        if (call.socketPath === '/stale.sock') {
          throw new CheckpointConnectionError('ECONNREFUSED');
        }
        return new Response('recovered');
      },
    });

    const response = await gateway.handle(tagged('1.0.0'), undefined, 'GET /users/:id');
    expect(await response!.text()).toBe('recovered');
    expect(invalidated).toEqual([{ version: '1.0.0', pid: 101 }]);
    expect(calls).toHaveLength(2);
    expect(calls[0]!.secret).toBe('stale-secret');
    expect(calls[0]!.matchedRoute).toBe('GET /users/:id');
    expect(calls[1]!.socketPath).toBe('/fresh.sock');
    expect(calls[1]!.contextProtocol).toBe(3);
    expect(calls[1]!.secret).toBe('fresh-secret');
    expect(calls[1]!.matchedRoute).toBe('GET /users/:id');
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

  it('GET retry re-acquires and releases inFlight on the respawned child without corrupting unrelated slots', async () => {
    expect.hasAssertions();
    const events: Array<{ op: 'acquire' | 'release'; version: string; pid?: number }> = [];
    const inFlightByPid = new Map<number, number>();
    let releaseStream!: () => void;
    const streamGate = new Promise<void>((resolve) => {
      releaseStream = resolve;
    });

    let attempts = 0;
    const lifecycle = {
      acquire(version: string, pid?: number) {
        events.push({ op: 'acquire', version, pid });
        if (pid !== undefined) {
          inFlightByPid.set(pid, (inFlightByPid.get(pid) ?? 0) + 1);
        }
      },
      release(version: string, pid?: number) {
        events.push({ op: 'release', version, pid });
        if (pid !== undefined) {
          const next = (inFlightByPid.get(pid) ?? 0) - 1;
          if (next > 0) {
            inFlightByPid.set(pid, next);
          } else {
            inFlightByPid.delete(pid);
          }
        }
      },
    };

    const { gateway, invalidated } = stubGateway({
      lifecycle,
      resolve: async () =>
        attempts++ === 0
          ? { version: '1.0.0', socketPath: '/child1.sock', secret: 's1', pid: 1001, contextProtocol: 4 }
          : { version: '1.0.0', socketPath: '/child2.sock', secret: 's2', pid: 2002, contextProtocol: 4 },
      forward: async (_request, call) => {
        if (call.socketPath === '/child1.sock') {
          throw new CheckpointConnectionError('ECONNREFUSED');
        }
        return new Response(
          new ReadableStream<Uint8Array>({
            async start(controller) {
              controller.enqueue(new TextEncoder().encode('part-1-'));
              await streamGate;
              controller.enqueue(new TextEncoder().encode('part-2'));
              controller.close();
            },
          })
        );
      },
    });

    // Simulate an unrelated concurrent request already active on child 2 (pid 2002).
    lifecycle.acquire('1.0.0', 2002);
    expect(inFlightByPid.get(2002)).toBe(1);

    const response = await gateway.handle(tagged('1.0.0', 'GET'));
    expect(response!.status).toBe(200);
    expect(invalidated).toEqual([{ version: '1.0.0', pid: 1001 }]);

    // While retry response body is still open, child 2 has 2 in-flight (unrelated + retry)
    // and child 1 is back at 0.
    expect(inFlightByPid.get(1001)).toBeUndefined();
    expect(inFlightByPid.get(2002)).toBe(2);

    releaseStream();
    expect(await response!.text()).toBe('part-1-part-2');

    // After drain, only the retry slot is released; unrelated request still holds 1.
    expect(inFlightByPid.get(2002)).toBe(1);
    lifecycle.release('1.0.0', 2002);
    expect(inFlightByPid.get(2002)).toBeUndefined();

    expect(events).toEqual([
      { op: 'acquire', version: '1.0.0', pid: 2002 },
      { op: 'acquire', version: '1.0.0', pid: 1001 },
      { op: 'release', version: '1.0.0', pid: 1001 },
      { op: 'acquire', version: '1.0.0', pid: 2002 },
      { op: 'release', version: '1.0.0', pid: 2002 },
      { op: 'release', version: '1.0.0', pid: 2002 },
    ]);
  });

  it('HEAD retry also acquires and releases the retry slot cleanly on failure', async () => {
    const events: Array<{ op: 'acquire' | 'release'; version: string; pid?: number }> = [];
    let attempts = 0;
    const { gateway } = stubGateway({
      lifecycle: {
        acquire: (version, pid) => events.push({ op: 'acquire', version, pid }),
        release: (version, pid) => events.push({ op: 'release', version, pid }),
      },
      resolve: async () =>
        attempts++ === 0
          ? { version: '1.0.0', socketPath: '/child1.sock', secret: 's1', pid: 111, contextProtocol: 4 }
          : { version: '1.0.0', socketPath: '/child2.sock', secret: 's2', pid: 222, contextProtocol: 4 },
      forward: async () => {
        throw new CheckpointConnectionError('ECONNREFUSED');
      },
    });

    const response = await gateway.handle(tagged('1.0.0', 'HEAD'));
    expect(response!.status).toBe(503);
    expect(events).toEqual([
      { op: 'acquire', version: '1.0.0', pid: 111 },
      { op: 'release', version: '1.0.0', pid: 111 },
      { op: 'acquire', version: '1.0.0', pid: 222 },
      { op: 'release', version: '1.0.0', pid: 222 },
    ]);
  });

  it('rethrows unexpected resolver errors and non-connection forwarder errors while releasing the slot', async () => {
    const unexpectedResolver = stubGateway({
      resolve: async () => {
        throw new Error('unexpected-resolver-boom');
      },
    });
    await expect(unexpectedResolver.gateway.handle(tagged('1.0.0'))).rejects.toThrow('unexpected-resolver-boom');

    const events: Array<{ op: 'acquire' | 'release'; version: string; pid?: number }> = [];
    const unexpectedForward = stubGateway({
      lifecycle: {
        acquire: (version, pid) => events.push({ op: 'acquire', version, pid }),
        release: (version, pid) => events.push({ op: 'release', version, pid }),
      },
      resolve: async () => ({ version: '1.0.0', socketPath: '/s.sock', secret: 'sec', pid: 77 }),
      forward: async () => {
        throw new Error('unexpected-forward-boom');
      },
    });
    await expect(unexpectedForward.gateway.handle(tagged('1.0.0'))).rejects.toThrow('unexpected-forward-boom');
    expect(events).toEqual([
      { op: 'acquire', version: '1.0.0', pid: 77 },
      { op: 'release', version: '1.0.0', pid: 77 },
    ]);
  });

  it('does not retry POST on CheckpointConnectionError and returns 503 when GET retry resolve fails', async () => {
    const postCase = stubGateway({
      resolve: async () => ({ version: '1.0.0', socketPath: '/s.sock', secret: 'sec', pid: 88 }),
      forward: async () => {
        throw new CheckpointConnectionError('ECONNREFUSED');
      },
    });
    const postRes = await postCase.gateway.handle(tagged('1.0.0', 'POST'));
    expect(postRes!.status).toBe(503);
    expect(postCase.calls).toHaveLength(1);
    expect(postCase.invalidated).toEqual([{ version: '1.0.0', pid: 88 }]);

    let attempts = 0;
    const retryResolveFail = stubGateway({
      resolve: async () => {
        if (attempts++ === 0) {
          return { version: '1.0.0', socketPath: '/s.sock', secret: 'sec', pid: 89 };
        }
        throw new Error('resolve-failed-on-retry');
      },
      forward: async () => {
        throw new CheckpointConnectionError('ECONNREFUSED');
      },
    });
    const getRes = await retryResolveFail.gateway.handle(tagged('1.0.0', 'GET'));
    expect(getRes!.status).toBe(503);
    expect(retryResolveFail.calls).toHaveLength(1);
  });

  it('releases the slot immediately for null-body responses and on cancelled/errored streams', async () => {
    const nullBodyEvents: string[] = [];
    const nullBodyGateway = stubGateway({
      lifecycle: {
        acquire: (v) => nullBodyEvents.push(`acquire:${v}`),
        release: (v) => nullBodyEvents.push(`release:${v}`),
      },
      resolve: async () => ({ version: '1.0.0', socketPath: '/s.sock', secret: 'sec', pid: 10 }),
      forward: async () => new Response(null, { status: 204 }),
    });
    const noContent = await nullBodyGateway.gateway.handle(tagged('1.0.0'));
    expect(noContent!.status).toBe(204);
    expect(noContent!.body).toBeNull();
    expect(nullBodyEvents).toEqual(['acquire:1.0.0', 'release:1.0.0']);

    const cancelEvents: string[] = [];
    let onReleased!: () => void;
    const releasedPromise = new Promise<void>((resolve) => {
      onReleased = resolve;
    });
    const cancelGateway = stubGateway({
      lifecycle: {
        acquire: (v) => cancelEvents.push(`acquire:${v}`),
        release: (v) => {
          cancelEvents.push(`release:${v}`);
          onReleased();
        },
      },
      resolve: async () => ({ version: '1.0.0', socketPath: '/s.sock', secret: 'sec', pid: 11 }),
      forward: async () =>
        new Response(
          new ReadableStream<Uint8Array>({
            start(controller) {
              controller.enqueue(new TextEncoder().encode('chunk'));
            },
          })
        ),
    });
    const streamRes = await cancelGateway.gateway.handle(tagged('1.0.0'));
    expect(cancelEvents).toEqual(['acquire:1.0.0']);
    await streamRes!.body!.cancel('client-gone');
    await releasedPromise;
    expect(cancelEvents).toEqual(['acquire:1.0.0', 'release:1.0.0']);

    const errorEvents: string[] = [];
    let onErrorReleased!: () => void;
    const errorReleasedPromise = new Promise<void>((resolve) => {
      onErrorReleased = resolve;
    });
    const errorGateway = stubGateway({
      lifecycle: {
        acquire: (v) => errorEvents.push(`acquire:${v}`),
        release: (v) => {
          errorEvents.push(`release:${v}`);
          onErrorReleased();
        },
      },
      resolve: async () => ({ version: '1.0.0', socketPath: '/s.sock', secret: 'sec', pid: 12 }),
      forward: async () =>
        new Response(
          new ReadableStream<Uint8Array>({
            pull(controller) {
              controller.error(new Error('upstream-stream-boom'));
            },
          })
        ),
    });
    const errRes = await errorGateway.gateway.handle(tagged('1.0.0'));
    await expect(errRes!.text()).rejects.toThrow('upstream-stream-boom');
    await errorReleasedPromise;
    expect(errorEvents).toEqual(['acquire:1.0.0', 'release:1.0.0']);
  });

  it('delegates start, stop, setDevelopmentMode, and setMaxRequestBodySize to lifecycle hooks when provided', async () => {
    const hookCalls: string[] = [];
    const { gateway } = stubGateway({
      resolve: async () => null,
      hooks: {
        start: async () => {
          hookCalls.push('start');
        },
        stop: async () => {
          hookCalls.push('stop');
        },
        setDevelopmentMode: (dev) => {
          hookCalls.push(`dev:${String(dev)}`);
        },
        setMaxRequestBodySize: (size) => {
          hookCalls.push(`body:${String(size)}`);
        },
      },
    });
    await gateway.start();
    gateway.setDevelopmentMode(true);
    gateway.setMaxRequestBodySize(150_000_000);
    await gateway.stop();
    expect(hookCalls).toEqual(['start', 'dev:true', 'body:150000000', 'stop']);

    const withoutHooks = stubGateway({ resolve: async () => null }).gateway;
    await withoutHooks.start();
    withoutHooks.setDevelopmentMode(false);
    withoutHooks.setMaxRequestBodySize(1024);
    await withoutHooks.stop();
  });

  it('probes health after a forward timeout, recycles unhealthy children, keeps healthy slow children, and deduplicates concurrent probes (CKPT-5)', async () => {
    // 1. Unhealthy child on timeout -> invalidated; concurrent timeouts share ONE health probe
    let releaseHealth!: (healthy: boolean) => void;
    let healthCalls = 0;
    const events: string[] = [];
    const unhealthyGw = stubGateway({
      resolve: async () => ({ version: '1.0.0', socketPath: '/s.sock', secret: 'sec', pid: 401 }),
      lifecycle: {
        acquire: (v, p) => events.push(`acq:${v}:${p}`),
        release: (v, p) => events.push(`rel:${v}:${p}`),
        health: async () => {
          healthCalls += 1;
          return await new Promise<boolean>((resolve) => {
            releaseHealth = resolve;
          });
        },
      },
      forward: async (_req, call) => {
        call.onTimeout?.();
        return new Response(JSON.stringify({ error: true, message: 'Checkpoint timed out', statusCode: 504 }), {
          status: 504,
        });
      },
    });

    const p1 = unhealthyGw.gateway.handle(tagged('1.0.0'));
    const p2 = unhealthyGw.gateway.handle(tagged('1.0.0'));
    await Bun.sleep(10);
    expect(healthCalls).toBe(1);
    releaseHealth(false);
    const [r1, r2] = await Promise.all([p1, p2]);
    expect(r1!.status).toBe(504);
    expect(r2!.status).toBe(504);
    expect(healthCalls).toBe(1);
    expect(unhealthyGw.invalidated).toEqual([{ version: '1.0.0', pid: 401 }]);
    expect(events).toEqual(['acq:1.0.0:401', 'acq:1.0.0:401', 'rel:1.0.0:401', 'rel:1.0.0:401']);

    // 2. Slow but healthy child -> NOT invalidated
    let healthyProbeCalls = 0;
    const healthyGw = stubGateway({
      resolve: async () => ({ version: '1.0.0', socketPath: '/s.sock', secret: 'sec', pid: 402 }),
      lifecycle: {
        acquire: () => {},
        release: () => {},
        health: async () => {
          healthyProbeCalls += 1;
          return true;
        },
      },
      forward: async (_req, call) => {
        call.onTimeout?.();
        return new Response('timeout', { status: 504 });
      },
    });
    const slowRes = await healthyGw.gateway.handle(tagged('1.0.0'));
    expect(slowRes!.status).toBe(504);
    expect(healthyProbeCalls).toBe(1);
    expect(healthyGw.invalidated).toEqual([]);

    // 3. Throwing (both async rejection and synchronous throw) health probe -> treated as unhealthy and invalidated
    const throwingProbeGw = stubGateway({
      resolve: async () => ({ version: '1.0.0', socketPath: '/s.sock', secret: 'sec', pid: 403 }),
      lifecycle: {
        acquire: () => {},
        release: () => {},
        health: async () => {
          throw new Error('probe boom');
        },
      },
      forward: async (_req, call) => {
        call.onTimeout?.();
        return new Response('timeout', { status: 504 });
      },
    });
    const asyncThrowRes = await throwingProbeGw.gateway.handle(tagged('1.0.0'));
    expect(asyncThrowRes!.status).toBe(504);
    expect(throwingProbeGw.invalidated).toEqual([{ version: '1.0.0', pid: 403 }]);

    const syncThrowingProbeGw = stubGateway({
      resolve: async () => ({ version: '1.0.0', socketPath: '/s.sock', secret: 'sec', pid: 405 }),
      lifecycle: {
        acquire: () => {},
        release: () => {},
        health: () => {
          throw new Error('sync probe boom');
        },
      },
      forward: async (_req, call) => {
        call.onTimeout?.();
        return new Response('timeout', { status: 504 });
      },
    });
    const syncThrowRes = await syncThrowingProbeGw.gateway.handle(tagged('1.0.0'));
    expect(syncThrowRes!.status).toBe(504);
    expect(syncThrowingProbeGw.invalidated).toEqual([{ version: '1.0.0', pid: 405 }]);

    // 4. Missing lifecycle.health hook -> safely returns 504 without invalidating
    const noHealthGw = stubGateway({
      resolve: async () => ({ version: '1.0.0', socketPath: '/s.sock', secret: 'sec', pid: 404 }),
      lifecycle: { acquire: () => {}, release: () => {} },
      forward: async (_req, call) => {
        call.onTimeout?.();
        return new Response('timeout', { status: 504 });
      },
    });
    const noHealthRes = await noHealthGw.gateway.handle(tagged('1.0.0'));
    expect(noHealthRes!.status).toBe(504);
    expect(noHealthGw.invalidated).toEqual([]);

    // 5. Dynamic Retry-After header from resolver.getRetryAfterSeconds
    const backoffGw = stubGateway({
      resolve: async () => null,
      retryAfterSeconds: { '1.0.0': 4 },
    });
    const backoffRes = await backoffGw.gateway.handle(tagged('1.0.0'));
    expect(backoffRes!.status).toBe(503);
    expect(backoffRes!.headers.get('retry-after')).toBe('4');
  });

  // @behaviour CKPT-GW-001 CKPT-GW-002 CKPT-GW-003
  it('createCheckpointGateway returns a gateway with the documented methods and null semantics for untagged requests', async () => {
    const gateway = createCheckpointGateway({
      enabled: true,
      storageDir: '/tmp/vec-nonexistent-ckpt-gw-test',
    });

    expect(typeof gateway.getRequestedVersion).toBe('function');
    expect(typeof gateway.getCacheKeyOverrideValue).toBe('function');
    expect(typeof gateway.handle).toBe('function');
    expect(typeof gateway.start).toBe('function');
    expect(typeof gateway.stop).toBe('function');

    const untagged = new Request('http://localhost/health');
    expect(gateway.getRequestedVersion(untagged)).toBeNull();
    expect(await gateway.handle(untagged)).toBeNull();

    const versioned = new Request('http://localhost/health', {
      headers: { 'x-vector-checkpoint-version': '1.2.3' },
    });
    expect(gateway.getRequestedVersion(versioned)).toBe('1.2.3');
    expect(gateway.getCacheKeyOverrideValue(versioned)).toBe('x-vector-checkpoint-version:1.2.3');

    await gateway.stop();
  });
});

describe('createCheckpointGateway active startup lifecycle', () => {
  const dirs: string[] = [];
  afterEach(async () => {
    while (dirs.length > 0) {
      await fs.rm(dirs.pop()!, { recursive: true, force: true });
    }
  });

  it('pre-starts and pins a valid active checkpoint on start(), forwards setDevelopmentMode, ignores start() after stop(), and tolerates a broken active manifest', async () => {
    const storageDir = await makeTempDir('vec-gw-start-');
    dirs.push(storageDir);

    // 1. Broken active pointer (missing manifest) logs error and does not throw
    await fs.writeFile(
      join(storageDir, 'active.json'),
      JSON.stringify({ version: '9.9.9', activatedAt: '2026-01-01T00:00:00.000Z' })
    );
    const brokenGw = createCheckpointGateway({ enabled: true, storageDir });
    await brokenGw.start();
    await brokenGw.stop();

    // 2. Valid active checkpoint spawns with forwarded development mode, serves requests, and refuses restart after stop()
    const versionDir = join(storageDir, '1.0.0');
    await fs.mkdir(versionDir, { recursive: true });
    const bundleSource = `const server = Bun.serve({
  unix: process.env.VECTOR_CHECKPOINT_SOCKET,
  fetch() {
    return new Response(
      'from-active-child:dev=' +
        String(process.env.VECTOR_CHECKPOINT_DEVELOPMENT) +
        ':maxBody=' +
        String(process.env.VECTOR_CHECKPOINT_MAX_REQUEST_BODY_SIZE)
    );
  },
});
process.stdout.write(JSON.stringify({ type: 'ready', nonce: process.env.VECTOR_CHECKPOINT_READY_NONCE }) + '\\n');
process.on('SIGTERM', async () => { try { await server.stop(); } catch {} process.exit(0); });
`;
    const bundlePath = join(versionDir, 'checkpoint.js');
    await fs.writeFile(bundlePath, bundleSource, 'utf-8');
    const bytes = new Uint8Array(await fs.readFile(bundlePath));
    await fs.writeFile(
      join(versionDir, 'manifest.json'),
      JSON.stringify({
        formatVersion: CHECKPOINT_FORMAT_VERSION,
        version: '1.0.0',
        createdAt: '2026-01-01T00:00:00.000Z',
        entrypoint: 'checkpoint.js',
        compileMode: 'js',
        routes: [],
        assets: [],
        bundleHash: sha256Hex(bytes),
        bundleSize: bytes.byteLength,
        readyProtocol: 4,
      })
    );
    await fs.writeFile(
      join(storageDir, 'active.json'),
      JSON.stringify({ version: '1.0.0', activatedAt: '2026-01-01T00:00:00.000Z' })
    );

    const gw = createCheckpointGateway({ enabled: true, storageDir });
    gw.setDevelopmentMode?.(true);
    gw.setMaxRequestBodySize?.(150_000_000);
    try {
      await gw.start();
      const res = await gw.handle(
        new Request('http://localhost/ping', { headers: { 'x-vector-checkpoint-version': '1.0.0' } })
      );
      expect(res!.status).toBe(200);
      expect(await res!.text()).toBe('from-active-child:dev=true:maxBody=150000000');
    } finally {
      await gw.stop();
    }

    // Calling start() after stop() must not respawn the active child
    await gw.start();
    const afterStopRes = await gw.handle(
      new Request('http://localhost/ping', { headers: { 'x-vector-checkpoint-version': '1.0.0' } })
    );
    expect(afterStopRes!.status).toBe(503);
  });
});
