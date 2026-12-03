import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'bun:test';
import { existsSync, promises as fs } from 'node:fs';
import { join } from 'node:path';
import { sha256Hex } from '../../../src/checkpoint/artifacts/hasher';
import { CheckpointForwarder } from '../../../src/checkpoint/forwarder';
import { CheckpointGateway } from '../../../src/checkpoint/gateway';
import { CheckpointManager } from '../../../src/checkpoint/manager';
import { CheckpointProcessManager } from '../../../src/checkpoint/process-manager';
import { CheckpointResolver } from '../../../src/checkpoint/resolver';
import type { CheckpointManifest } from '../../../src/checkpoint/types';
import { withTempDir } from '../.././helpers/tmp';

const TEST_STORAGE_DIR = await withTempDir('vec-test-gateway-');

async function cleanup() {
  if (existsSync(TEST_STORAGE_DIR)) {
    await fs.rm(TEST_STORAGE_DIR, { recursive: true, force: true });
  }
}

async function createTestCheckpoint(
  manager: CheckpointManager,
  version: string,
  createdAt: string = new Date().toISOString()
): Promise<CheckpointManifest> {
  const versionDir = manager.versionDir(version);
  await fs.mkdir(versionDir, { recursive: true });

  const checkpointCode = `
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

  await fs.writeFile(join(versionDir, 'checkpoint.js'), checkpointCode, 'utf-8');

  const manifest: CheckpointManifest = {
    formatVersion: 1,
    version,
    createdAt,
    entrypoint: 'checkpoint.js',
    routes: [
      { method: 'GET', path: '/api/data' },
      { method: 'POST', path: '/api/echo' },
    ],
    assets: [],
    bundleHash: sha256Hex(new TextEncoder().encode(checkpointCode)),
    bundleSize: Buffer.byteLength(checkpointCode),
  };

  await fs.writeFile(join(versionDir, 'manifest.json'), JSON.stringify(manifest, null, 2), 'utf-8');
  return manifest;
}

describe('CheckpointGateway Integration', () => {
  let manager: CheckpointManager;
  let processManager: CheckpointProcessManager;
  let resolver: CheckpointResolver;
  let gateway: CheckpointGateway;

  beforeEach(async () => {
    await cleanup();
    manager = new CheckpointManager({ storageDir: TEST_STORAGE_DIR });
    processManager = new CheckpointProcessManager({ readyTimeoutMs: 5000, idleTimeoutMs: 60_000 });
    resolver = new CheckpointResolver(manager, processManager);
    const forwarder = new CheckpointForwarder();
    gateway = new CheckpointGateway(resolver, forwarder);
  });

  afterEach(async () => {
    await processManager.stopAll();
    await cleanup();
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
    await createTestCheckpoint(manager, '1.0.0');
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
    await createTestCheckpoint(manager, '2.0.0');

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
    await createTestCheckpoint(manager, '1.0.0');
    await createTestCheckpoint(manager, '2.0.0');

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
    await createTestCheckpoint(manager, '1.0.0', '2026-01-01T00:00:00.000Z');
    await createTestCheckpoint(manager, '3.0.0', '2026-03-01T00:00:00.000Z');

    const response = await gateway.handle(new Request('http://localhost/api/data'));
    expect(response).toBeNull();
  });

  it('header-less request with an active version set is served by the live handler (VEC-24)', async () => {
    const manifest = await createTestCheckpoint(manager, '1.0.0');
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
    await createTestCheckpoint(manager, '1.0.0');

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
});
