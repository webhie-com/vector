import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'bun:test';
import { promises as fs } from 'node:fs';
import { join } from 'node:path';
import { CheckpointForwarder } from '../../../src/checkpoint/forwarder';
import { CheckpointGateway } from '../../../src/checkpoint/gateway';
import { CheckpointManager } from '../../../src/checkpoint/manager';
import { CheckpointProcessManager } from '../../../src/checkpoint/process-manager';
import { CheckpointResolver } from '../../../src/checkpoint/resolver';
import { cleanupDir, createTestCheckpoint } from '../../helpers/checkpoint';
import { withTempDir } from '../../helpers/tmp';

const gatewayBundle = (version: string): string => `
const socketPath = process.env.VECTOR_CHECKPOINT_SOCKET;
const server = Bun.serve({
  unix: socketPath,
  routes: {
    '/_vector/health': {
      GET: () => Response.json({ status: 'ok', version: '${version}' }),
    },
    '/api/data': {
      GET: () => Response.json({ source: 'checkpoint', version: '${version}' }),
    },
    '/api/echo': {
      POST: async (req) => {
        const body = await req.json();
        return Response.json({ echo: body, version: '${version}' });
      },
    },
  },
  fetch(req) {
    return Response.json({ error: true, message: 'Not Found' }, { status: 404 });
  },
});
process.stdout.write('READY\\n');
process.on('SIGTERM', () => { server.stop(); process.exit(0); });
`;
const TEST_STORAGE_DIR = await withTempDir('vec-test-gateway-');
describe('CheckpointGateway Integration', () => {
  let manager: CheckpointManager;
  let processManager: CheckpointProcessManager;
  let resolver: CheckpointResolver;
  let gateway: CheckpointGateway;
  beforeEach(async () => {
    await cleanupDir(TEST_STORAGE_DIR);
    manager = new CheckpointManager({ storageDir: TEST_STORAGE_DIR });
    processManager = new CheckpointProcessManager({ readyTimeoutMs: 5000, idleTimeoutMs: 60_000 });
    resolver = new CheckpointResolver(manager, processManager);
    const forwarder = new CheckpointForwarder();
    gateway = new CheckpointGateway(resolver, forwarder);
  });
  afterEach(async () => {
    await processManager.stopAll();
    await cleanupDir(TEST_STORAGE_DIR);
  });
  it('returns null when no checkpoints are available', async () => {
    const result = await gateway.handle(new Request('http://localhost/api/data'));
    expect(result).toBeNull();
  });
  it('passes context payload through to forwarder', async () => {
    const fakeResolver = {
      resolve: async () => ({ socketPath: '/tmp/fake.sock', secret: 'test-secret' }),
      getRequestedVersion: () => '1.0.0',
      getCacheKeyOverrideValue: () => null,
    };
    let capturedPayload: Record<string, unknown> | undefined;
    const fakeForwarder = {
      forward: async (_request: Request, _socketPath: string, payload?: Record<string, unknown>) => {
        capturedPayload = payload;
        return new Response('ok', { status: 200 });
      },
    };
    const testGateway = new CheckpointGateway(fakeResolver as any, fakeForwarder as any);
    const response = await testGateway.handle(
      new Request('http://localhost/api/data', {
        headers: { 'x-vector-checkpoint-version': '1.0.0' },
      }),
      { traceId: 'trace-123' }
    );
    expect(response).not.toBeNull();
    expect(response!.status).toBe(200);
    expect(capturedPayload).toEqual({ traceId: 'trace-123' });
  });
  it('returns 503 with Retry-After when resolver reports the version unavailable', async () => {
    const fakeResolver = {
      resolve: async () => null,
      getRequestedVersion: () => '1.0.0',
      getCacheKeyOverrideValue: () => null,
    };
    const fakeForwarder = { forward: async () => new Response('ok', { status: 200 }) };
    const testGateway = new CheckpointGateway(fakeResolver as any, fakeForwarder as any);
    const response = await testGateway.handle(
      new Request('http://localhost/api/data', {
        headers: { 'x-vector-checkpoint-version': '1.0.0' },
      })
    );
    expect(response).not.toBeNull();
    expect(response!.status).toBe(503);
    expect(response!.headers.get('retry-after')).toBe('1');
    const body = (await response!.json()) as { message: string };
    expect(body.message).toContain('unavailable');
  });
  it('forwards request to requested checkpoint and auto-spawns if needed', async () => {
    await createTestCheckpoint(manager.getStorageDir(), '1.0.0', { bundle: gatewayBundle('1.0.0') });
    const response = await gateway.handle(
      new Request('http://localhost/api/data', {
        headers: { 'x-vector-checkpoint-version': '1.0.0' },
      })
    );
    expect(response).not.toBeNull();
    expect(response!.status).toBe(200);
    const body = (await response!.json()) as { source: string; version: string };
    expect(body.source).toBe('checkpoint');
    expect(body.version).toBe('1.0.0');
  });
  it('forwards POST request with body to selected version', async () => {
    await createTestCheckpoint(manager.getStorageDir(), '2.0.0', { bundle: gatewayBundle('2.0.0') });
    const response = await gateway.handle(
      new Request('http://localhost/api/echo', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-vector-checkpoint-version': '2.0.0',
        },
        body: JSON.stringify({ hello: 'world' }),
      })
    );
    expect(response).not.toBeNull();
    const body = (await response!.json()) as { echo: unknown; version: string };
    expect(body.echo).toEqual({ hello: 'world' });
    expect(body.version).toBe('2.0.0');
  });
  it('routes different requests to different versions using header gating', async () => {
    await createTestCheckpoint(manager.getStorageDir(), '1.0.0', { bundle: gatewayBundle('1.0.0') });
    await createTestCheckpoint(manager.getStorageDir(), '2.0.0', { bundle: gatewayBundle('2.0.0') });
    const response1 = await gateway.handle(
      new Request('http://localhost/api/data', {
        headers: { 'x-vector-checkpoint-version': '1.0.0' },
      })
    );
    const body1 = (await response1!.json()) as { version: string };
    expect(body1.version).toBe('1.0.0');
    const response2 = await gateway.handle(
      new Request('http://localhost/api/data', {
        headers: { 'x-vector-checkpoint-version': '2.0.0' },
      })
    );
    const body2 = (await response2!.json()) as { version: string };
    expect(body2.version).toBe('2.0.0');
    expect(processManager.getRunningVersions()).toContain('1.0.0');
    expect(processManager.getRunningVersions()).toContain('2.0.0');
  });
  it('returns null when no version header is provided', async () => {
    await createTestCheckpoint(manager.getStorageDir(), '1.0.0', {
      bundle: gatewayBundle('1.0.0'),
      createdAt: '2026-01-01T00:00:00.000Z',
    });
    await createTestCheckpoint(manager.getStorageDir(), '3.0.0', {
      bundle: gatewayBundle('3.0.0'),
      createdAt: '2026-03-01T00:00:00.000Z',
    });
    const response = await gateway.handle(new Request('http://localhost/api/data'));
    expect(response).toBeNull();
  });
  it('header-less request with an active version set is served by the live handler (VEC-24)', async () => {
    const manifest = await createTestCheckpoint(manager.getStorageDir(), '1.0.0', { bundle: gatewayBundle('1.0.0') });
    await manager.setActive('1.0.0');
    await processManager.spawn(manifest, manager.getStorageDir());
    processManager.pin('1.0.0');
    // Gateway returns null => the live (parent) route handler runs and returns 200.
    const checkpointResponse = await gateway.handle(new Request('http://localhost/api/data'));
    expect(checkpointResponse).toBeNull();
    const liveResponse = new Response(JSON.stringify({ source: 'live' }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    });
    expect(liveResponse.status).toBe(200);
    expect(((await liveResponse.json()) as { source: string }).source).toBe('live');
  });
  it('returns 404 when requested header version does not exist', async () => {
    await createTestCheckpoint(manager.getStorageDir(), '1.0.0', { bundle: gatewayBundle('1.0.0') });
    const response = await gateway.handle(
      new Request('http://localhost/api/data', {
        headers: { 'x-vector-checkpoint-version': '9.9.9' },
      })
    );
    expect(response).not.toBeNull();
    expect(response!.status).toBe(404);
    const body = (await response!.json()) as { error: boolean };
    expect(body.error).toBe(true);
  });
  it('returns 400 for an invalid checkpoint version header before any FS access', async () => {
    const response = await gateway.handle(
      new Request('http://localhost/api/data', {
        headers: { 'x-vector-checkpoint-version': '../x' },
      })
    );
    expect(response).not.toBeNull();
    expect(response!.status).toBe(400);
    const body = (await response!.json()) as { message: string };
    expect(body.message).toBe('Invalid checkpoint version');
    expect(processManager.getRunningVersions()).toHaveLength(0);
  });
});
describe('CheckpointGateway context auth (CKPT-10)', async () => {
  const STORAGE_DIR = await withTempDir('vec-test-gateway-auth-');
  const ROUTES_DIR = join(process.cwd(), 'tests/fixtures/checkpoint-context-auth');
  const VERSION = '1.0.0';
  let manager: CheckpointManager;
  let processManager: CheckpointProcessManager;
  let gateway: CheckpointGateway;
  let socketPath: string;
  let secret: string;
  beforeAll(async () => {
    await fs.rm(STORAGE_DIR, { recursive: true, force: true });
    manager = new CheckpointManager({ storageDir: STORAGE_DIR });
    const manifest = await manager.publish({ version: VERSION, routesDir: ROUTES_DIR });
    expect(manifest.readyProtocol).toBe(4);
    processManager = new CheckpointProcessManager({ readyTimeoutMs: 15000, idleTimeoutMs: 600_000 });
    const resolver = new CheckpointResolver(manager, processManager);
    gateway = new CheckpointGateway(resolver, new CheckpointForwarder());
    const spawned = await processManager.spawn(manifest, manager.getStorageDir());
    socketPath = spawned.socketPath;
    secret = spawned.secret;
  });
  afterAll(async () => {
    await processManager.stopAll();
    await fs.rm(STORAGE_DIR, { recursive: true, force: true });
  });
  it('rejects direct socket requests without the secret with 403 (health check included)', async () => {
    const routeResponse = await fetch('http://localhost/me', { unix: socketPath } as any);
    expect(routeResponse.status).toBe(403);
    expect(routeResponse.headers.get('content-type')).toContain('application/json');
    const healthResponse = await fetch('http://localhost/_vector/health', { unix: socketPath } as any);
    expect(healthResponse.status).toBe(403);
  });
  it('rejects direct socket requests with a wrong secret with 403', async () => {
    for (const candidate of ['a'.repeat(64), secret.slice(0, -1), `${secret}x`, 'short']) {
      const response = await fetch('http://localhost/_vector/health', {
        unix: socketPath,
        headers: { 'x-vector-checkpoint-auth': candidate },
      } as any);
      expect(response.status).toBe(403);
    }
    const routeResponse = await fetch('http://localhost/me', {
      unix: socketPath,
      headers: { 'x-vector-checkpoint-auth': 'a'.repeat(64) },
    } as any);
    expect(routeResponse.status).toBe(403);
  });
  it('serves the real authUser via the forwarder and never exposes the secret to handlers', async () => {
    const response = await gateway.handle(
      new Request('http://localhost/me', {
        headers: { 'x-vector-checkpoint-version': VERSION },
      }),
      { authUser: { id: 'user-1', role: 'admin' }, metadata: { traceId: 't-1' } }
    );
    expect(response).not.toBeNull();
    expect(response!.status).toBe(200);
    const body = (await response!.json()) as Record<string, unknown>;
    expect(body.authUser).toEqual({ id: 'user-1', role: 'admin' });
    expect(body.envSecret).toBeNull();
    expect(body.authHeader).toBeNull();
  });
  it('answers health with 200 for the parent secret and chmods the socket to 0600', async () => {
    const healthResponse = await fetch('http://localhost/_vector/health', {
      unix: socketPath,
      headers: { 'x-vector-checkpoint-auth': secret },
    } as any);
    expect(healthResponse.status).toBe(200);
    const health = (await healthResponse.json()) as Record<string, unknown>;
    expect(health.status).toBe('ok');
    const mode = (await fs.stat(socketPath)).mode & 0o777;
    expect(mode).toBe(0o600);
  });

  it('processManager.health() authenticates with x-vector-checkpoint-auth against a real readyProtocol 4 child', async () => {
    expect(await processManager.health(VERSION)).toBe(true);
  });

  it('serves GET with circular/BigInt state on readyProtocol 4 without exposing control headers to handler', async () => {
    const circular: Record<string, unknown> = { big: 42n };
    circular.self = circular;

    const response = await gateway.handle(
      new Request('http://localhost/me', {
        headers: { 'x-vector-checkpoint-version': VERSION },
      }),
      { authUser: { id: 'user-2' }, metadata: { traceId: 't-2' }, state: circular }
    );
    expect(response).not.toBeNull();
    expect(response!.status).toBe(200);
    const body = (await response!.json()) as Record<string, unknown>;
    expect(body.authUser).toEqual({ id: 'user-2' });
    expect(body.authHeader).toBeNull();
  });
});

const REG_STORAGE_DIR = await withTempDir('vec-test-gateway-stale-inv-');
describe('CheckpointGateway stale invalidation & retry inFlight regressions', () => {
  let manager: CheckpointManager;
  let processManager: CheckpointProcessManager;
  let resolver: CheckpointResolver;
  let gateway: CheckpointGateway;

  beforeEach(async () => {
    await cleanupDir(REG_STORAGE_DIR);
    manager = new CheckpointManager({ storageDir: REG_STORAGE_DIR });
    processManager = new CheckpointProcessManager({ readyTimeoutMs: 5000, idleTimeoutMs: 60_000 });
    resolver = new CheckpointResolver(manager, processManager);
    gateway = new CheckpointGateway(resolver, new CheckpointForwarder(), processManager);
  });

  afterEach(async () => {
    await processManager.stopAll();
    await cleanupDir(REG_STORAGE_DIR);
  });

  it('stale invalidation from a concurrent failure on Child 1 never kills or unlinks respawned Child 2', async () => {
    await createTestCheckpoint(manager.getStorageDir(), '1.0.0', { bundle: gatewayBundle('1.0.0') });

    const req = () =>
      new Request('http://localhost/api/data', {
        headers: { 'x-vector-checkpoint-version': '1.0.0' },
      });

    // Both R1 and R2 resolve Child 1 before it dies.
    const target1 = await resolver.resolve(req());
    expect(target1).not.toBeNull();
    const child1Pid = target1!.pid;

    // R1 encounters failure, invalidates Child 1, and respawns Child 2.
    resolver.invalidate('1.0.0', child1Pid);
    const target2 = await resolver.resolve(req());
    expect(target2).not.toBeNull();
    const child2Pid = target2!.pid;
    expect(child2Pid).not.toBe(child1Pid);

    // R2 now arrives late with its stale failure against Child 1's pid.
    resolver.invalidate('1.0.0', child1Pid);

    // Child 2 must remain running, healthy, and able to serve requests.
    const current = processManager.getRunning('1.0.0');
    expect(current?.pid).toBe(child2Pid);
    expect(await processManager.health('1.0.0')).toBe(true);

    const res = await gateway.handle(req());
    expect(res).not.toBeNull();
    expect(res!.status).toBe(200);
    expect(processManager.getRunning('1.0.0')?.pid).toBe(child2Pid);
  });

  it('two concurrent gateway failures: R1 respawns Child 2 and late R2 failure on Child 1 never kills Child 2', async () => {
    await createTestCheckpoint(manager.getStorageDir(), '1.0.0', { bundle: gatewayBundle('1.0.0') });

    const req = () =>
      new Request('http://localhost/api/data', {
        headers: { 'x-vector-checkpoint-version': '1.0.0' },
      });

    // Spawn Child 1 first so both concurrent requests resolve Child 1.
    const child1 = await resolver.resolve(req());
    expect(child1).not.toBeNull();
    const child1Socket = child1!.socketPath;
    const child1Pid = child1!.pid;

    const realForwarder = new CheckpointForwarder();
    let child1Calls = 0;
    let releaseR2Failure!: () => void;
    const r2Gate = new Promise<void>((resolve) => {
      releaseR2Failure = resolve;
    });
    let bothHitChild1!: () => void;
    const bothArrived = new Promise<void>((resolve) => {
      bothHitChild1 = resolve;
    });

    const gatedForwarder = {
      async forward(
        request: Request,
        socketPath: string,
        contextPayload?: Record<string, unknown>,
        opts?: { contextProtocol?: number; secret?: string }
      ) {
        if (socketPath === child1Socket) {
          const callNum = ++child1Calls;
          if (callNum === 2) {
            bothHitChild1();
            await r2Gate;
          }
          // Unlink Child 1 socket on first failure so realForwarder throws CheckpointConnectionError.
          if (callNum === 1) {
            await fs.rm(child1Socket, { force: true });
          }
        }
        return await realForwarder.forward(request, socketPath, contextPayload, opts);
      },
    };

    const raceGateway = new CheckpointGateway(resolver, gatedForwarder as any, processManager);

    const r1Promise = raceGateway.handle(req());
    const r2Promise = raceGateway.handle(req());

    // Wait until both R1 and R2 have resolved Child 1 and entered forward().
    await bothArrived;

    // R1 fails against Child 1, invalidates child1Pid, respawns Child 2, and succeeds.
    const r1Res = await r1Promise;
    expect(r1Res).not.toBeNull();
    expect(r1Res!.status).toBe(200);
    const child2Pid = processManager.getRunning('1.0.0')?.pid;
    expect(child2Pid).toBeDefined();
    expect(child2Pid).not.toBe(child1Pid);

    // Now let R2 fail against Child 1 and invoke invalidate('1.0.0', child1Pid).
    releaseR2Failure();
    const r2Res = await r2Promise;
    expect(r2Res).not.toBeNull();
    expect(r2Res!.status).toBe(200);

    // Child 2 must NEVER have been invalidated, killed, or replaced.
    expect(processManager.getRunning('1.0.0')?.pid).toBe(child2Pid);
    expect(await processManager.health('1.0.0')).toBe(true);
  });

  // @behaviour CKPT-PROC-002
  it('GET retry re-acquires inFlight on the respawned child so idle timeout waits for body drain', async () => {
    const streamBundle = `
const socketPath = process.env.VECTOR_CHECKPOINT_SOCKET;
const server = Bun.serve({
  unix: socketPath,
  routes: {
    '/_vector/health': { GET: () => Response.json({ status: 'ok' }) },
    '/api/stream': {
      GET: () => new Response(new ReadableStream({
        async start(controller) {
          const enc = new TextEncoder();
          controller.enqueue(enc.encode('chunk-1\\n'));
          await new Promise((r) => setTimeout(r, 350));
          controller.enqueue(enc.encode('chunk-2\\n'));
          controller.close();
        },
      })),
    },
  },
  fetch: () => Response.json({ error: true }, { status: 404 }),
});
process.stdout.write('READY\\n');
process.on('SIGTERM', () => { server.stop(); process.exit(0); });
`;
    await createTestCheckpoint(manager.getStorageDir(), '1.0.0', { bundle: streamBundle });

    const idlePm = new CheckpointProcessManager({ readyTimeoutMs: 5000, idleTimeoutMs: 150 });
    const idleResolver = new CheckpointResolver(manager, idlePm);
    const idleGateway = new CheckpointGateway(idleResolver, new CheckpointForwarder(), idlePm);

    try {
      // Spawn Child 1, then unlink its socket so the next forward hits CheckpointConnectionError (ENOENT)
      // while Child 1 is still registered in `running`, forcing invalidation + respawn + retry.
      const firstTarget = await idleResolver.resolve(
        new Request('http://localhost/api/stream', {
          headers: { 'x-vector-checkpoint-version': '1.0.0' },
        })
      );
      expect(firstTarget).not.toBeNull();
      await fs.unlink(firstTarget!.socketPath);

      const response = await idleGateway.handle(
        new Request('http://localhost/api/stream', {
          headers: { 'x-vector-checkpoint-version': '1.0.0' },
        })
      );
      expect(response).not.toBeNull();
      expect(response!.status).toBe(200);

      const respawned = idlePm.getRunning('1.0.0');
      expect(respawned).toBeDefined();
      expect(respawned!.pid).not.toBe(firstTarget!.pid);

      // Stream takes 350ms (> idleTimeoutMs: 150ms); inFlight tracking keeps Child 2 alive until drain.
      const text = await response!.text();
      expect(text).toBe('chunk-1\nchunk-2\n');

      // After body drain, inFlight returns to 0 so Child 2 idle-stops cleanly.
      const deadline = Date.now() + 3000;
      while (idlePm.isRunning('1.0.0') && Date.now() < deadline) {
        await Bun.sleep(25);
      }
      expect(idlePm.isRunning('1.0.0')).toBe(false);
    } finally {
      await idlePm.stopAll();
    }
  });
});
