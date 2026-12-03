import { afterAll, beforeAll, describe, expect, it } from 'bun:test';
import { existsSync, promises as fs } from 'node:fs';
import { join } from 'node:path';
import { AuthManager } from '../../../src/auth/protected';
import { CacheManager } from '../../../src/cache/manager';
import { CheckpointForwarder } from '../../../src/checkpoint/forwarder';
import { CheckpointGateway } from '../../../src/checkpoint/gateway';
import { CheckpointManager } from '../../../src/checkpoint/manager';
import { CheckpointProcessManager } from '../../../src/checkpoint/process-manager';
import { CheckpointResolver } from '../../../src/checkpoint/resolver';
import { VectorRouter } from '../../../src/core/router';
import { MiddlewareManager } from '../../../src/middleware/manager';
import { withTempDir } from '../.././helpers/tmp';

const TEST_STORAGE_DIR = await withTempDir('vec-test-parity-');
const ROUTES_DIR = join(process.cwd(), 'tests/fixtures/checkpoint-parity');
const VERSION = '1.0.0';

interface ParityCase {
  name: string;
  request: () => Request;
}

function versionTagged(request: Request): Request {
  const headers = new Headers(request.headers);
  headers.set('x-vector-checkpoint-version', VERSION);
  return new Request(request.url, {
    method: request.method,
    headers,
    body: request.body,
    duplex: request.body ? 'half' : undefined,
  } as any);
}

async function jsonWithoutTimestamp(body: string): Promise<unknown> {
  const parsed = JSON.parse(body) as Record<string, unknown>;
  delete parsed.timestamp;
  return parsed;
}

describe('Checkpoint live-router parity', () => {
  let manager: CheckpointManager;
  let processManager: CheckpointProcessManager;
  let gateway: CheckpointGateway;
  let router: VectorRouter;
  let publishedManifest: Awaited<ReturnType<CheckpointManager['publish']>>;

  beforeAll(async () => {
    await fs.rm(TEST_STORAGE_DIR, { recursive: true, force: true });

    manager = new CheckpointManager({ storageDir: TEST_STORAGE_DIR });
    publishedManifest = await manager.publish({ version: VERSION, routesDir: ROUTES_DIR });

    processManager = new CheckpointProcessManager({ readyTimeoutMs: 15000, idleTimeoutMs: 600_000 });
    const resolver = new CheckpointResolver(manager, processManager);
    gateway = new CheckpointGateway(resolver, new CheckpointForwarder());
    await processManager.spawn(publishedManifest, manager.getStorageDir());

    const middlewareManager = new MiddlewareManager();
    const authManager = new AuthManager();
    const cacheManager = new CacheManager();
    router = new VectorRouter(middlewareManager, authManager, cacheManager);

    const fixtureModules = ['obj', 'bad', 'resp', 'txt', 'ct', 'nul', 'err', 'form'];
    for (const name of fixtureModules) {
      const module = await import(join(ROUTES_DIR, `${name}.ts`));
      for (const value of Object.values(module) as Array<{ options: any; handler: any }>) {
        router.route(value.options, value.handler);
      }
    }
  });

  afterAll(async () => {
    await processManager.stopAll();
    if (existsSync(TEST_STORAGE_DIR)) {
      await fs.rm(TEST_STORAGE_DIR, { recursive: true, force: true });
    }
  });

  const cases: ParityCase[] = [
    {
      name: 'returned object',
      request: () =>
        new Request('http://localhost/obj', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ a: 1 }),
        }),
    },
    { name: 'thrown APIError.badRequest', request: () => new Request('http://localhost/bad') },
    { name: 'thrown Response', request: () => new Request('http://localhost/resp') },
    { name: 'rawResponse text', request: () => new Request('http://localhost/txt') },
    { name: 'responseContentType', request: () => new Request('http://localhost/ct') },
    { name: 'undefined', request: () => new Request('http://localhost/nul') },
    { name: 'thrown generic Error', request: () => new Request('http://localhost/err') },
    {
      name: 'multipart FormData body',
      request: () => {
        const data = new FormData();
        data.append('name', 'ada');
        data.append('file', new Blob(['contents'], { type: 'text/plain' }), 'upload.txt');
        return new Request('http://localhost/form', { method: 'POST', body: data });
      },
    },
  ];

  for (const testCase of cases) {
    it(`matches live router for ${testCase.name}`, async () => {
      const liveResponse = await router.handle(testCase.request());
      const checkpointResponse = await gateway.handle(versionTagged(testCase.request()));

      expect(checkpointResponse).not.toBeNull();
      expect(checkpointResponse!.status).toBe(liveResponse.status);
      expect(checkpointResponse!.headers.get('content-type')).toBe(liveResponse.headers.get('content-type'));

      const liveBody = await liveResponse.text();
      const checkpointBody = await checkpointResponse!.text();

      if (liveBody.startsWith('{') || liveBody.startsWith('[')) {
        expect(await jsonWithoutTimestamp(checkpointBody)).toEqual(await jsonWithoutTimestamp(liveBody));
      } else {
        expect(checkpointBody).toBe(liveBody);
      }

      // CKPT-05: the child must never surface Bun's HTML development error page.
      expect(checkpointBody).not.toContain('<html');
      expect(checkpointBody).not.toContain('<!DOCTYPE');
    });
  }

  it('manifest routes equal the declared {method, path} of every route export', () => {
    const declared = [
      { method: 'POST', path: '/obj' },
      { method: 'GET', path: '/bad' },
      { method: 'GET', path: '/resp' },
      { method: 'GET', path: '/txt' },
      { method: 'GET', path: '/ct' },
      { method: 'GET', path: '/nul' },
      { method: 'GET', path: '/err' },
      { method: 'POST', path: '/form' },
    ].sort((a, b) => a.path.localeCompare(b.path));

    const recorded = publishedManifest.routes
      .map((route) => ({ method: route.method, path: route.path }))
      .sort((a, b) => a.path.localeCompare(b.path));

    expect(recorded).toEqual(declared);
  });

  it('returns 404 JSON (not the HTML dev page) for unknown checkpoint paths', async () => {
    const response = await gateway.handle(versionTagged(new Request('http://localhost/missing-route')));

    expect(response).not.toBeNull();
    expect(response!.status).toBe(404);
    expect(response!.headers.get('content-type')).toContain('application/json');
    const body = await response!.text();
    expect(body).not.toContain('<html');
  });
});
