import { afterAll, afterEach, beforeAll, describe, expect, it } from 'bun:test';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { createCheckpointGateway } from '../../../src/checkpoint';
import { CheckpointManager } from '../../../src/checkpoint/manager';
import { Vector } from '../../../src/core/vector';
import { route } from '../../../src/http';
import { startVector } from '../../../src/start-vector';
import { startVector as startStaticVector } from '../../../src/static';
import { cleanupDir } from '../../helpers/checkpoint';
import { withTempDir } from '../../helpers/tmp';

const STORAGE_DIR = await withTempDir('vec-opt-in-static-ckpt-storage-');
const ROUTES_DIR = await withTempDir('vec-opt-in-static-ckpt-routes-');
const HTTP_IMPORT = join(import.meta.dir, '../../../src/http.ts');

function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code !== 'ESRCH';
  }
}

async function waitForPidExit(pid: number, timeoutMs = 5_000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (!isPidAlive(pid)) {
      return true;
    }
    await Bun.sleep(25);
  }
  return !isPidAlive(pid);
}

describe('opt-in checkpoint gateway with vector-framework/static and vector-framework', () => {
  const VERSION = '1.0.0';
  let manager: CheckpointManager;

  beforeAll(async () => {
    await cleanupDir(STORAGE_DIR);
    await mkdir(ROUTES_DIR, { recursive: true });
    await writeFile(
      join(ROUTES_DIR, 'versioned.ts'),
      `import { route } from ${JSON.stringify(HTTP_IMPORT)};
export const info = route({ method: 'GET', path: '/api/info' }, () => ({
  source: 'checkpoint',
  version: ${JSON.stringify(VERSION)},
  pid: process.pid,
}));
export const echo = route({ method: 'POST', path: '/api/echo' }, (ctx) => ({
  source: 'checkpoint',
  version: ${JSON.stringify(VERSION)},
  body: ctx.content,
}));
`
    );

    manager = new CheckpointManager({ storageDir: STORAGE_DIR });
    await manager.publish({ version: VERSION, routesDir: ROUTES_DIR });
  }, 30_000);

  afterEach(() => {
    Vector.resetInstance();
  });

  afterAll(async () => {
    await cleanupDir(STORAGE_DIR);
    await cleanupDir(ROUTES_DIR);
  });

  const liveRoutes = [
    route({ method: 'GET', path: '/api/info' }, () => ({
      source: 'live',
      version: 'live',
      pid: process.pid,
    })),
    route({ method: 'POST', path: '/api/echo' }, (ctx) => ({
      source: 'live',
      version: 'live',
      body: ctx.content,
    })),
  ];

  it('routes x-vector-checkpoint-version via vector-framework/static with an explicit createCheckpointGateway instance and terminates children on shutdown', async () => {
    const gateway = createCheckpointGateway({ storageDir: STORAGE_DIR, idleTimeoutMs: 60_000 });
    const app = await startStaticVector({
      config: { port: 0, hostname: '127.0.0.1', openapi: false, experimental: { checkpoints: true } },
      routes: liveRoutes,
      checkpointGateway: gateway,
    });

    const baseUrl = `http://127.0.0.1:${app.config.port}`;
    let childPid = -1;
    try {
      // Requests without checkpoint header hit live route.
      const liveRes = await fetch(`${baseUrl}/api/info`);
      expect(liveRes.status).toBe(200);
      const liveBody = (await liveRes.json()) as { source: string; version: string; pid: number };
      expect(liveBody.source).toBe('live');
      expect(liveBody.pid).toBe(process.pid);

      // Requests with x-vector-checkpoint-version forward to published checkpoint child.
      const ckptRes = await fetch(`${baseUrl}/api/info`, {
        headers: { 'x-vector-checkpoint-version': VERSION },
      });
      expect(ckptRes.status).toBe(200);
      const ckptBody = (await ckptRes.json()) as { source: string; version: string; pid: number };
      expect(ckptBody.source).toBe('checkpoint');
      expect(ckptBody.version).toBe(VERSION);
      expect(ckptBody.pid).not.toBe(process.pid);
      childPid = ckptBody.pid;

      // POST bodies forward cleanly to the checkpoint child too.
      const echoRes = await fetch(`${baseUrl}/api/echo`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-vector-checkpoint-version': VERSION,
        },
        body: JSON.stringify({ hello: 'static-checkpoint' }),
      });
      expect(echoRes.status).toBe(200);
      expect(await echoRes.json()).toEqual({
        source: 'checkpoint',
        version: VERSION,
        body: { hello: 'static-checkpoint' },
      });

      // Unknown version returns 404 from checkpoint gateway.
      const unknownRes = await fetch(`${baseUrl}/api/info`, {
        headers: { 'x-vector-checkpoint-version': '9.9.9' },
      });
      expect(unknownRes.status).toBe(404);
    } finally {
      await app.shutdown();
    }

    expect(childPid).toBeGreaterThan(0);
    expect(await waitForPidExit(childPid)).toBe(true);
  }, 30_000);

  it('supports passing createCheckpointGateway as a factory with config.checkpoint (matching generated static entrypoints) and pre-warms active checkpoints', async () => {
    await manager.setActive(VERSION);

    const app = await startStaticVector({
      config: {
        port: 0,
        hostname: '127.0.0.1',
        openapi: false,
        experimental: { checkpoints: true },
        checkpoint: {
          enabled: true,
          storageDir: STORAGE_DIR,
          idleTimeoutMs: 60_000,
        },
      },
      routes: liveRoutes,
      checkpointGateway: createCheckpointGateway,
    });

    const baseUrl = `http://127.0.0.1:${app.config.port}`;
    let childPid = -1;
    try {
      // Active checkpoint is pre-warmed, while untagged traffic still goes to live routes.
      const liveRes = await fetch(`${baseUrl}/api/info`);
      expect((await liveRes.json()) as { source: string }).toMatchObject({ source: 'live' });

      const ckptRes = await fetch(`${baseUrl}/api/info`, {
        headers: { 'x-vector-checkpoint-version': VERSION },
      });
      expect(ckptRes.status).toBe(200);
      const ckptBody = (await ckptRes.json()) as { source: string; version: string; pid: number };
      expect(ckptBody.source).toBe('checkpoint');
      expect(ckptBody.version).toBe(VERSION);
      childPid = ckptBody.pid;
    } finally {
      await app.shutdown();
    }

    expect(childPid).toBeGreaterThan(0);
    expect(await waitForPidExit(childPid)).toBe(true);
  }, 30_000);

  it('keeps dynamic startVector() checkpoint behavior unchanged and supports explicit opt-in or null disable on both entrypoints', async () => {
    // 1. Existing main `startVector()` with `config.checkpoint` works identically without passing `checkpointGateway`.
    const dynamicApp = await startVector({
      config: {
        port: 0,
        hostname: '127.0.0.1',
        openapi: false,
        experimental: { checkpoints: true },
        checkpoint: { enabled: true, storageDir: STORAGE_DIR, idleTimeoutMs: 60_000 },
      },
      routes: liveRoutes,
    });

    let dynamicChildPid = -1;
    try {
      const res = await fetch(`http://127.0.0.1:${dynamicApp.config.port}/api/info`, {
        headers: { 'x-vector-checkpoint-version': VERSION },
      });
      expect(res.status).toBe(200);
      const body = (await res.json()) as { source: string; version: string; pid: number };
      expect(body.source).toBe('checkpoint');
      expect(body.version).toBe(VERSION);
      dynamicChildPid = body.pid;
    } finally {
      await dynamicApp.shutdown();
    }
    expect(await waitForPidExit(dynamicChildPid)).toBe(true);

    // 2. Main `startVector()` with explicit `checkpointGateway` instance works cleanly.
    const dynamicOptIn = await startVector({
      config: { port: 0, hostname: '127.0.0.1', openapi: false, experimental: { checkpoints: true } },
      routes: liveRoutes,
      checkpointGateway: createCheckpointGateway({ storageDir: STORAGE_DIR, idleTimeoutMs: 60_000 }),
    });
    try {
      const res = await fetch(`http://127.0.0.1:${dynamicOptIn.config.port}/api/info`, {
        headers: { 'x-vector-checkpoint-version': VERSION },
      });
      expect(res.status).toBe(200);
      expect(await res.json()).toMatchObject({ source: 'checkpoint', version: VERSION });
    } finally {
      await dynamicOptIn.shutdown();
    }

    // 3. `checkpointGateway: null` disables checkpoints even if `config.checkpoint.enabled === true`.
    const disabledViaNull = await startVector({
      config: {
        port: 0,
        hostname: '127.0.0.1',
        openapi: false,
        checkpoint: { enabled: true, storageDir: STORAGE_DIR },
      },
      routes: liveRoutes,
      checkpointGateway: null,
    });
    try {
      const res = await fetch(`http://127.0.0.1:${disabledViaNull.config.port}/api/info`, {
        headers: { 'x-vector-checkpoint-version': VERSION },
      });
      expect(res.status).toBe(200);
      expect(await res.json()).toMatchObject({ source: 'live' });
    } finally {
      await disabledViaNull.shutdown();
    }

    // 4. Factory passed to `vector-framework/static` is NOT invoked when `checkpoint.enabled === false` or omitted.
    let factoryCalls = 0;
    const trackingFactory = (cfg?: Parameters<typeof createCheckpointGateway>[0]) => {
      factoryCalls += 1;
      return createCheckpointGateway(cfg);
    };

    const factoryDisabledApp = await startStaticVector({
      config: {
        port: 0,
        hostname: '127.0.0.1',
        openapi: false,
        checkpoint: { enabled: false, storageDir: STORAGE_DIR },
      },
      routes: liveRoutes,
      checkpointGateway: trackingFactory,
    });
    try {
      const res = await fetch(`http://127.0.0.1:${factoryDisabledApp.config.port}/api/info`, {
        headers: { 'x-vector-checkpoint-version': VERSION },
      });
      expect(await res.json()).toMatchObject({ source: 'live' });
    } finally {
      await factoryDisabledApp.shutdown();
    }

    const factoryOmittedApp = await startStaticVector({
      config: { port: 0, hostname: '127.0.0.1', openapi: false },
      routes: liveRoutes,
      checkpointGateway: trackingFactory,
    });
    try {
      const res = await fetch(`http://127.0.0.1:${factoryOmittedApp.config.port}/api/info`, {
        headers: { 'x-vector-checkpoint-version': VERSION },
      });
      expect(await res.json()).toMatchObject({ source: 'live' });
    } finally {
      await factoryOmittedApp.shutdown();
    }

    expect(factoryCalls).toBe(0);
  }, 30_000);

  it('rolls back and invokes gateway.stop() when an opt-in gateway start() throws', async () => {
    let stopCalls = 0;
    await expect(
      startStaticVector({
        config: { port: 0, hostname: '127.0.0.1', openapi: false, experimental: { checkpoints: true } },
        routes: liveRoutes,
        checkpointGateway: {
          getRequestedVersion: () => null,
          handle: async () => null,
          start: async () => {
            throw new Error('opt-in gateway start boom');
          },
          stop: async () => {
            stopCalls += 1;
          },
        },
      })
    ).rejects.toThrow('opt-in gateway start boom');

    expect(stopCalls).toBe(1);
  });
});
