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
import { makeTempDir, withTempDir } from '../../helpers/tmp';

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

describe('Checkpoint JS fallback routing parity over Unix socket (VEC-82)', () => {
  let storageDir: string;
  let routesDir: string;
  let processManager: CheckpointProcessManager;
  let gateway: CheckpointGateway;
  let router: VectorRouter;

  beforeAll(async () => {
    storageDir = await makeTempDir('vec-test-parity-routing-storage-');
    routesDir = await makeTempDir('vec-test-parity-routing-routes-');

    await fs.writeFile(
      join(routesDir, 'routing.ts'),
      `
export const user = {
  entry: { method: 'GET', path: '/users/:id' },
  options: { method: 'GET', path: '/users/:id' },
  handler: async (ctx: any) => ({ route: 'user', id: ctx.params.id }),
};
export const greedy = {
  entry: { method: 'GET', path: '/files/:path+' },
  options: { method: 'GET', path: '/files/:path+' },
  handler: async (ctx: any) => ({ route: 'files', path: ctx.params.path }),
};
export const dotParam = {
  entry: { method: 'GET', path: '/items/:id.:ext' },
  options: { method: 'GET', path: '/items/:id.:ext' },
  handler: async (ctx: any) => ({ route: 'item', id: ctx.params.id, ext: ctx.params.ext }),
};
export const wildcard = {
  entry: { method: 'GET', path: '/a/*/b' },
  options: { method: 'GET', path: '/a/*/b' },
  handler: async () => ({ route: 'wild' }),
};
export const staticRoute = {
  entry: { method: 'GET', path: '/static' },
  options: { method: 'GET', path: '/static' },
  handler: async (ctx: any) => ({
    route: 'static',
    params: ctx.params,
    plainObject: Object.getPrototypeOf(ctx.params) === Object.prototype,
  }),
};
`,
      'utf-8'
    );

    const manager = new CheckpointManager({ storageDir });
    const manifest = await manager.publish({ version: VERSION, routesDir });

    processManager = new CheckpointProcessManager({ readyTimeoutMs: 15000, idleTimeoutMs: 600_000 });
    const resolver = new CheckpointResolver(manager, processManager);
    gateway = new CheckpointGateway(resolver, new CheckpointForwarder());
    await processManager.spawn(manifest, manager.getStorageDir());

    router = new VectorRouter(new MiddlewareManager(), new AuthManager(), new CacheManager());
    const module = await import(join(routesDir, 'routing.ts'));
    for (const value of Object.values(module) as Array<{ options: any; handler: any }>) {
      router.route(value.options, value.handler);
    }
  });

  afterAll(async () => {
    await processManager.stopAll();
    await fs.rm(storageDir, { recursive: true, force: true });
    await fs.rm(routesDir, { recursive: true, force: true });
  });

  for (const path of ['/users/123/', '/users/a%20b/', '/files/docs/readme.md', '/items/42.json', '/a/foo/bar/b']) {
    it(`matches live router for ${path}`, async () => {
      const liveRes = await router.handle(new Request(`http://localhost${path}`));
      const ckptRes = await gateway.handle(versionTagged(new Request(`http://localhost${path}`)));

      expect(ckptRes).not.toBeNull();
      expect(ckptRes!.status).toBe(200);
      expect(ckptRes!.status).toBe(liveRes.status);
      expect(await ckptRes!.json()).toEqual(await liveRes.json());
    });
  }

  // @behaviour CKPT-CTX-003
  it('gives a static (Bun-native) child route an empty ctx.params, like the live router (VEC-88)', async () => {
    // Bun calls native route handlers as `(request, server)`; the server must never become ctx.params.
    const expected = { route: 'static', params: {}, plainObject: true };
    const liveRes = await router.handle(new Request('http://localhost/static'));
    const ckptRes = await gateway.handle(versionTagged(new Request('http://localhost/static')));

    expect(ckptRes).not.toBeNull();
    expect(ckptRes!.status).toBe(200);
    expect(await ckptRes!.json()).toEqual(expected);
    expect(await liveRes.json()).toEqual(expected);
  });
});
