import { afterEach, beforeEach, describe, expect, it, spyOn } from 'bun:test';
import { rmSync } from 'node:fs';
import { join } from 'node:path';
import { AuthManager } from '../../src/auth/protected';
import { CacheManager } from '../../src/cache/manager';
import { VectorRouter } from '../../src/core/router';
import { VectorServer } from '../../src/core/server';
import { getVectorInstance, Vector } from '../../src/core/vector';
import { MiddlewareManager } from '../../src/middleware/manager';
import { startVector } from '../../src/start-vector';
import { setLogSink } from '../../src/utils/logger';
import { withTempDir } from '../helpers/tmp';

const tempDir = await withTempDir('vec-start-');
const tempFiles: string[] = [];

describe('startVector', () => {
  let startSpy: ReturnType<typeof spyOn<typeof VectorServer.prototype, 'start'>>;

  beforeEach(() => {
    Vector.resetInstance();
    startSpy = spyOn(VectorServer.prototype, 'start').mockImplementation(function (this: any) {
      return Promise.resolve({
        port: this?.config?.port ?? 3000,
        hostname: this?.config?.hostname ?? 'localhost',
      } as any);
    });
  });

  afterEach(() => {
    startSpy.mockRestore();
    Vector.resetInstance();
    for (const file of tempFiles.splice(0)) {
      try {
        rmSync(file, { force: true });
      } catch {
        // Best-effort cleanup; ignore removal errors.
      }
    }
  });

  it('keeps before/finally middleware when a second startServer() is called without config', async () => {
    expect.hasAssertions();
    const vector = getVectorInstance();
    let beforeCalls = 0;
    let finallyCalls = 0;

    vector.addRoute({ method: 'GET', path: '/restart-middleware', expose: true }, async () => 'ok');

    await vector.startServer({
      autoDiscover: false,
      before: [
        async () => {
          beforeCalls += 1;
        },
      ],
      finally: [
        async (response) => {
          finallyCalls += 1;
          return response;
        },
      ],
    });

    await vector.getRouter().handle(new Request('http://localhost/restart-middleware'));
    expect(beforeCalls).toBe(1);
    expect(finallyCalls).toBe(1);

    await vector.startServer();

    await vector.getRouter().handle(new Request('http://localhost/restart-middleware'));
    expect(beforeCalls).toBe(2);
    expect(finallyCalls).toBe(2);
  });

  it('applies defaults.route.auth to routes registered before startServer()', async () => {
    expect.hasAssertions();
    const vector = getVectorInstance();

    vector.setProtectedHandler(async (context) => {
      if (!context.request.headers.get('authorization')) {
        throw new Error('missing token');
      }
      return { id: 'u-1' } as any;
    });

    vector.addRoute({ method: 'GET', path: '/late-route-defaults', expose: true }, async () => 'ok');

    await vector.startServer({ autoDiscover: false, defaults: { route: { auth: true } } });

    const response = await vector.getRouter().handle(new Request('http://localhost/late-route-defaults'));
    expect(response.status).toBe(401);
  });

  it('loads handlers from config and returns lifecycle helpers', async () => {
    const tempPath = join(tempDir, `config.${Date.now()}.mjs`);
    tempFiles.push(tempPath);

    await Bun.write(
      tempPath,
      `
      export default {
        auth: async () => ({ id: "user_1" }),
        cache: async (_key, factory) => factory(),
      };
    `
    );

    const app = await startVector({ configPath: tempPath, autoDiscover: false });
    const vector = getVectorInstance();

    expect(app.server.port).toBe(3000);
    expect(app.config.port).toBe(3000);
    expect(app.config.hostname).toBe('localhost');
    expect(app.config.reusePort).toBe(false);
    expect(app.config.idleTimeout).toBe(60);
    expect(typeof app.stop).toBe('function');
    expect(typeof app.shutdown).toBe('function');
    expect(vector.getProtectedHandler()).not.toBeNull();
    expect(vector.getCacheHandler()).not.toBeNull();

    app.stop();
  });

  it('supports config mutation context and override precedence', async () => {
    const tempPath = join(tempDir, `override.${Date.now()}.mjs`);
    tempFiles.push(tempPath);

    await Bun.write(
      tempPath,
      `
      export default {
        port: 1111
      };
    `
    );

    const app = await startVector({
      configPath: tempPath,
      autoDiscover: false,
      mutateConfig: (config, context) => {
        expect(context.configSource).toBe('user');
        return { ...config, port: 2222 };
      },
      config: {
        port: 3333,
      },
    });

    expect(app.config.port).toBe(3333);
    expect(app.config.hostname).toBe('localhost');
    expect(app.config.reusePort).toBe(false);
    expect(app.config.idleTimeout).toBe(60);
    app.stop();
  });

  it('allows explicitly clearing handlers', async () => {
    const withHandlersPath = join(tempDir, `with.handlers.${Date.now()}.mjs`);
    const withoutHandlersPath = join(tempDir, `without.handlers.${Date.now()}.mjs`);
    tempFiles.push(withHandlersPath, withoutHandlersPath);

    await Bun.write(
      withHandlersPath,
      `
      export default {
        auth: async () => ({ id: "user_1" }),
        cache: async (_key, factory) => factory(),
      };
    `
    );

    await Bun.write(
      withoutHandlersPath,
      `
      export default {
        port: 3000
      };
    `
    );

    const vector = getVectorInstance();

    const firstApp = await startVector({ configPath: withHandlersPath, autoDiscover: false });
    expect(vector.getProtectedHandler()).not.toBeNull();
    expect(vector.getCacheHandler()).not.toBeNull();
    firstApp.stop();

    const secondApp = await startVector({
      configPath: withoutHandlersPath,
      autoDiscover: false,
      protectedHandler: null,
      cacheHandler: null,
    });

    expect(vector.getProtectedHandler()).toBeNull();
    expect(vector.getCacheHandler()).toBeNull();
    secondApp.stop();
  });

  it('preserves idleTimeout when explicitly set to 0', async () => {
    const tempPath = join(tempDir, `idle-timeout.${Date.now()}.mjs`);
    tempFiles.push(tempPath);

    await Bun.write(
      tempPath,
      `
      export default {
        idleTimeout: 0
      };
    `
    );

    const app = await startVector({ configPath: tempPath, autoDiscover: false });
    expect(app.config.idleTimeout).toBe(0);
    app.stop();
  });

  it('does not enable checkpoint gateway when checkpoint.enabled is false', async () => {
    expect.hasAssertions();
    const tempPath = join(tempDir, `checkpoint-disabled.${Date.now()}.mjs`);
    tempFiles.push(tempPath);

    await Bun.write(
      tempPath,
      `
      export default {
        checkpoint: {
          enabled: false,
          versionHeader: "x-custom-checkpoint-version"
        }
      };
    `
    );

    const enableSpy = spyOn(Vector.prototype as any, 'enableCheckpointGateway').mockImplementation(async () => {});

    try {
      const app = await startVector({ configPath: tempPath, autoDiscover: false });
      expect(enableSpy).not.toHaveBeenCalled();
      app.stop();
    } finally {
      enableSpy.mockRestore();
    }
  });

  it('throws at startup when an auth route exists without an auth handler', async () => {
    const tempPath = join(tempDir, `auth-missing.${Date.now()}.mjs`);
    tempFiles.push(tempPath);

    await Bun.write(
      tempPath,
      `
      export default {
        port: 3000
      };
    `
    );

    const vector = getVectorInstance();
    vector.addRoute({ method: 'GET', path: '/x', auth: true }, async () => ({ ok: true }));

    await expect(startVector({ configPath: tempPath, autoDiscover: false })).rejects.toThrow(
      'Route GET /x has auth enabled but no auth handler is configured (vector.config.ts → auth)'
    );
  });

  it('starts when an auth route has a configured auth handler', async () => {
    const tempPath = join(tempDir, `auth-configured.${Date.now()}.mjs`);
    tempFiles.push(tempPath);

    await Bun.write(
      tempPath,
      `
      export default {
        auth: async () => ({ id: "user_1" }),
      };
    `
    );

    const vector = getVectorInstance();
    vector.addRoute({ method: 'GET', path: '/x', auth: true }, async () => ({ ok: true }));

    const app = await startVector({ configPath: tempPath, autoDiscover: false });
    expect(app.server.port).toBe(3000);
    app.stop();
  });

  it('enables checkpoint gateway when checkpoint.enabled is true', async () => {
    expect.hasAssertions();
    const tempPath = join(tempDir, `checkpoint-enabled.${Date.now()}.mjs`);
    tempFiles.push(tempPath);

    await Bun.write(
      tempPath,
      `
      export default {
        experimental: { checkpoints: true },
        checkpoint: {
          enabled: true,
          versionHeader: "x-custom-checkpoint-version"
        }
      };
    `
    );

    const enableSpy = spyOn(Vector.prototype as any, 'enableCheckpointGateway').mockImplementation(async () => {});

    try {
      const app = await startVector({ configPath: tempPath, autoDiscover: false });
      expect(enableSpy).toHaveBeenCalledTimes(1);
      app.stop();
    } finally {
      enableSpy.mockRestore();
    }
  });

  it('rejects startup when a route file throws at import (strict default outside development)', async () => {
    const tempPath = join(tempDir, `broken-strict.${Date.now()}.mjs`);
    tempFiles.push(tempPath);

    await Bun.write(
      tempPath,
      `
      export default {
        port: 3000,
        development: false,
        routesDir: './tests/fixtures/routes-broken',
      };
    `
    );

    await expect(startVector({ configPath: tempPath })).rejects.toThrow(
      /tests[/\\]+fixtures[/\\]+routes-broken[/\\]+broken\.ts/
    );
  });

  it('logs and continues when a route file throws at import in development', async () => {
    const tempPath = join(tempDir, `broken-dev.${Date.now()}.mjs`);
    tempFiles.push(tempPath);

    await Bun.write(
      tempPath,
      `
      export default {
        port: 3000,
        development: true,
        routesDir: './tests/fixtures/routes-broken',
      };
    `
    );

    const errors: string[] = [];
    const previousLevel = process.env.VECTOR_LOG_LEVEL;
    process.env.VECTOR_LOG_LEVEL = 'error';
    setLogSink({
      debug: () => {},
      info: () => {},
      warn: () => {},
      error: (message) => {
        errors.push(message);
      },
    });

    try {
      const app = await startVector({ configPath: tempPath });
      expect(app.server.port).toBe(3000);
      expect(errors.some((message) => message.includes('broken.ts'))).toBe(true);
      app.stop();
    } finally {
      setLogSink(null);
      if (previousLevel === undefined) {
        delete process.env.VECTOR_LOG_LEVEL;
      } else {
        process.env.VECTOR_LOG_LEVEL = previousLevel;
      }
    }
  });

  it('does not leak cors, middleware, shutdown hooks, or checkpoint gateway across explicit startVector calls', async () => {
    expect.hasAssertions();
    const vector = getVectorInstance();
    let beforeRuns = 0;
    let finallyRuns = 0;
    let shutdownRuns = 0;
    let gatewayCalls = 0;

    vector.addRoute({ method: 'GET', path: '/isolation', expose: true }, async () => ({ source: 'live' }));

    const first = await startVector({
      autoDiscover: false,
      config: {
        cors: { origin: 'https://first.example' },
        before: [
          () => {
            beforeRuns += 1;
          },
        ],
        finally: [
          (res) => {
            finallyRuns += 1;
            return res;
          },
        ],
        shutdown: () => {
          shutdownRuns += 1;
        },
      },
    });
    vector.getRouter().setCheckpointGateway({
      handle: async () => {
        gatewayCalls += 1;
        return Response.json({ source: 'checkpoint' });
      },
      getRequestedVersion: (req: Request) => req.headers.get('x-vector-checkpoint-version'),
    } as any);

    const firstRes = await vector.getRouter().handle(
      new Request('http://localhost/isolation', {
        headers: { origin: 'https://first.example', 'x-vector-checkpoint-version': '1.0.0' },
      })
    );
    expect(await firstRes.json()).toEqual({ source: 'checkpoint' });
    expect(firstRes.headers.get('access-control-allow-origin')).toBe('https://first.example');
    expect(beforeRuns).toBe(1);
    expect(finallyRuns).toBe(1);
    expect(gatewayCalls).toBe(1);

    await first.shutdown();
    expect(shutdownRuns).toBe(1);

    // After shutdown, the stale checkpoint gateway must already be cleared.
    const afterShutdown = await vector.getRouter().handle(
      new Request('http://localhost/isolation', {
        headers: { 'x-vector-checkpoint-version': '1.0.0' },
      })
    );
    expect(await afterShutdown.json()).toEqual({ source: 'live' });
    expect(gatewayCalls).toBe(1);

    const beforeRunsBeforeSecond = beforeRuns;
    const finallyRunsBeforeSecond = finallyRuns;

    // Second startVector with no cors/before/finally/shutdown/checkpoint must not inherit stale config.
    const second = await startVector({
      autoDiscover: false,
      config: { port: 3001 },
    });
    const secondRes = await vector.getRouter().handle(
      new Request('http://localhost/isolation', {
        headers: { origin: 'https://first.example', 'x-vector-checkpoint-version': '1.0.0' },
      })
    );
    expect(await secondRes.json()).toEqual({ source: 'live' });
    expect(secondRes.headers.get('access-control-allow-origin')).toBeNull();
    expect(beforeRuns).toBe(beforeRunsBeforeSecond);
    expect(finallyRuns).toBe(finallyRunsBeforeSecond);

    await second.shutdown();
    expect(shutdownRuns).toBe(1);
  });
});

describe('VectorServer port binding', () => {
  const createRouter = () => new VectorRouter(new MiddlewareManager(), new AuthManager(), new CacheManager());

  afterEach(() => {
    Vector.resetInstance();
  });

  // 'localhost' is dual-stack: on runners where it resolves to ::1 first, the two binds can land
  // in different address families and never collide. Pin both servers to one IPv4 family.
  it('fails with "Port N is already in use" when a second server binds the same port', async () => {
    const first = new VectorServer(createRouter(), { port: 0, hostname: '127.0.0.1' });
    const bunServer = await first.start();
    const port = bunServer.port;

    const second = new VectorServer(createRouter(), { port, hostname: '127.0.0.1' });
    await expect(second.start()).rejects.toThrow(`Port ${port} is already in use`);

    first.stop();
  });

  it('starts two servers on the same port when both set reusePort: true', async () => {
    const first = new VectorServer(createRouter(), { port: 0, hostname: '127.0.0.1', reusePort: true });
    const bunServer = await first.start();
    const port = bunServer.port;

    const second = new VectorServer(createRouter(), { port, hostname: '127.0.0.1', reusePort: true });
    await expect(second.start()).resolves.toBeDefined();

    second.stop();
    first.stop();
  });

  it('rejects empty or whitespace port strings instead of binding ephemeral port 0', async () => {
    for (const blank of ['', '   ', '3000abc', '8080.5', '1e3']) {
      const server = new VectorServer(createRouter(), { port: blank as any, hostname: '127.0.0.1' });
      await expect(server.start()).rejects.toThrow(/Invalid port/);
    }
  });

  it('stops a previously running server on restart and rolls back if enableCheckpointGateway throws', async () => {
    const vector = getVectorInstance();
    const first = await vector.startServer({ port: 0, hostname: '127.0.0.1', autoDiscover: false, openapi: false });
    const firstPort = first.port;

    // Starting again on the same port succeeds only because the previous server was stopped first.
    const second = await vector.startServer({
      port: firstPort,
      hostname: '127.0.0.1',
      autoDiscover: false,
      openapi: false,
    });
    expect(second.port).toBe(firstPort);

    // If enableCheckpointGateway throws, the newly started server must be stopped and nulled.
    const enableSpy = spyOn(vector, 'enableCheckpointGateway').mockRejectedValueOnce(new Error('gateway failed'));
    try {
      await expect(
        vector.startServer({
          port: firstPort,
          hostname: '127.0.0.1',
          autoDiscover: false,
          openapi: false,
          experimental: { checkpoints: true },
          checkpoint: { enabled: true },
        })
      ).rejects.toThrow('gateway failed');

      expect(vector.getServer()).toBeNull();
      // Port must be free now because rollback stopped the bound server.
      const rebound = new VectorServer(createRouter(), { port: firstPort, hostname: '127.0.0.1', openapi: false });
      await expect(rebound.start()).resolves.toBeDefined();
      await rebound.stop();
    } finally {
      enableSpy.mockRestore();
      await vector.shutdown();
    }
  });
});
