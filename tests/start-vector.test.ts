import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { rmSync } from 'node:fs';
import { join } from 'node:path';
import { AuthManager } from '../src/auth/protected';
import { CacheManager } from '../src/cache/manager';
import { VectorRouter } from '../src/core/router';
import { VectorServer } from '../src/core/server';
import { getVectorInstance, Vector } from '../src/core/vector';
import { MiddlewareManager } from '../src/middleware/manager';
import { startVector } from '../src/start-vector';
import { setLogSink } from '../src/utils/logger';

const tempFiles: string[] = [];

describe('startVector', () => {
  let originalStart: typeof VectorServer.prototype.start;

  beforeEach(() => {
    Vector.resetInstance();
    originalStart = VectorServer.prototype.start;
    (VectorServer.prototype as any).start = async function () {
      return {
        port: (this as any).config?.port ?? 3000,
        hostname: (this as any).config?.hostname ?? 'localhost',
      } as any;
    };
  });

  afterEach(() => {
    (VectorServer.prototype as any).start = originalStart;
    Vector.resetInstance();
    for (const file of tempFiles.splice(0)) {
      try {
        rmSync(file, { force: true });
      } catch {
        // Best-effort cleanup; ignore removal errors.
      }
    }
  });

  it('loads handlers from config and returns lifecycle helpers', async () => {
    const tempPath = join(process.cwd(), `.tmp.vector.start.config.${Date.now()}.mjs`);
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
    const tempPath = join(process.cwd(), `.tmp.vector.start.override.${Date.now()}.mjs`);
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
    const withHandlersPath = join(process.cwd(), `.tmp.vector.start.with.handlers.${Date.now()}.mjs`);
    const withoutHandlersPath = join(process.cwd(), `.tmp.vector.start.without.handlers.${Date.now()}.mjs`);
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
    const tempPath = join(process.cwd(), `.tmp.vector.start.idle-timeout.${Date.now()}.mjs`);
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
    const tempPath = join(process.cwd(), `.tmp.vector.start.checkpoint-disabled.${Date.now()}.mjs`);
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

    const originalEnableCheckpointGateway = (Vector.prototype as any).enableCheckpointGateway;
    let enableCalls = 0;
    (Vector.prototype as any).enableCheckpointGateway = async function () {
      enableCalls += 1;
    };

    try {
      const app = await startVector({ configPath: tempPath, autoDiscover: false });
      expect(enableCalls).toBe(0);
      app.stop();
    } finally {
      (Vector.prototype as any).enableCheckpointGateway = originalEnableCheckpointGateway;
    }
  });

  it('throws at startup when an auth route exists without an auth handler', async () => {
    const tempPath = join(process.cwd(), `.tmp.vector.start.auth-missing.${Date.now()}.mjs`);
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
    const tempPath = join(process.cwd(), `.tmp.vector.start.auth-configured.${Date.now()}.mjs`);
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
    const tempPath = join(process.cwd(), `.tmp.vector.start.checkpoint-enabled.${Date.now()}.mjs`);
    tempFiles.push(tempPath);

    await Bun.write(
      tempPath,
      `
      export default {
        checkpoint: {
          enabled: true,
          versionHeader: "x-custom-checkpoint-version"
        }
      };
    `
    );

    const originalEnableCheckpointGateway = (Vector.prototype as any).enableCheckpointGateway;
    let enableCalls = 0;
    (Vector.prototype as any).enableCheckpointGateway = async function () {
      enableCalls += 1;
    };

    try {
      const app = await startVector({ configPath: tempPath, autoDiscover: false });
      expect(enableCalls).toBe(1);
      app.stop();
    } finally {
      (Vector.prototype as any).enableCheckpointGateway = originalEnableCheckpointGateway;
    }
  });

  it('rejects startup when a route file throws at import (strict default outside development)', async () => {
    const tempPath = join(process.cwd(), `.tmp.vector.start.broken-strict.${Date.now()}.mjs`);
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
    const tempPath = join(process.cwd(), `.tmp.vector.start.broken-dev.${Date.now()}.mjs`);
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
});
