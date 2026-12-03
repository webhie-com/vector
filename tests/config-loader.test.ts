import { afterEach, describe, expect, it } from 'bun:test';
import { rmSync } from 'node:fs';
import { join } from 'node:path';
import { ConfigLoader } from '../src/core/config-loader';
import { AuthKind } from '../src/types';
import { setLogSink } from '../src/utils/logger';

const tempFiles: string[] = [];

afterEach(() => {
  for (const file of tempFiles.splice(0)) {
    try {
      rmSync(file, { force: true });
    } catch {
      // Best-effort cleanup; ignore removal errors.
    }
  }
});

describe('ConfigLoader', () => {
  it('maps routeExcludePatterns from vector.config.ts', async () => {
    const tempPath = join(process.cwd(), `.tmp.vector.config.${Date.now()}.mjs`);
    tempFiles.push(tempPath);

    await Bun.write(
      tempPath,
      `
      export default {
        routesDir: "./src/controllers",
        routeExcludePatterns: ["*.spec.ts", "*.spec.pause.ts"]
      };
    `
    );

    const loader = new ConfigLoader(tempPath);
    const config = await loader.load();

    expect(config.routesDir).toBe('./src/controllers');
    expect(config.routeExcludePatterns).toEqual(['*.spec.ts', '*.spec.pause.ts']);
  });

  it('coerces string port values to numbers', async () => {
    const tempPath = join(process.cwd(), `.tmp.vector.config.port-string.${Date.now()}.mjs`);
    tempFiles.push(tempPath);

    await Bun.write(
      tempPath,
      `
      export default {
        port: "4321"
      };
    `
    );

    const loader = new ConfigLoader(tempPath);
    const config = await loader.load();

    expect(config.port).toBe(4321);
    expect(typeof config.port).toBe('number');
  });

  it('maps all major config fields from VectorConfigSchema', async () => {
    const tempPath = join(process.cwd(), `.tmp.vector.config.full.${Date.now()}.mjs`);
    tempFiles.push(tempPath);

    await Bun.write(
      tempPath,
      `
      export default {
        port: 4321,
        hostname: "127.0.0.1",
        reusePort: false,
        development: true,
        routesDir: "./src/controllers",
        routeExcludePatterns: ["*.spec.ts", "*.spec.pause.ts", "**/__tests__/**"],
        idleTimeout: 15,
        defaults: {
          route: {
            expose: false,
            auth: "HttpBearer",
            rawRequest: true,
            validate: false,
            rawResponse: true
          }
        },
        cors: {
          origin: ["https://example.com"],
          credentials: true,
          allowHeaders: ["Content-Type", "Authorization"],
          allowMethods: ["GET", "POST"],
          exposeHeaders: ["Authorization"],
          maxAge: 120
        },
        openapi: {
          enabled: true,
          path: "/openapi.json",
          target: "openapi-3.0",
          auth: {
            securitySchemeNames: {
              HttpBearer: "jwtAuth"
            }
          },
          docs: {
            enabled: true,
            path: "/docs",
            exposePaths: ["/health", "/users*"]
          },
          info: {
            title: "Test API",
            version: "1.0.0",
            description: "Config loader coverage test"
          }
        },
        startup: async () => {},
        shutdown: async () => {},
        checkpoint: {
          enabled: true,
          storageDir: "./.vector/checkpoints",
          maxCheckpoints: 25,
          versionHeader: "x-vector-checkpoint-version",
          idleTimeoutMs: 300000,
          cacheKeyOverride: true
        },
        auth: async () => ({ userId: "u_1" }),
        cache: async (key, factory) => factory(),
        before: [async (request) => request],
        after: [async (response) => response]
      };
    `
    );

    const loader = new ConfigLoader(tempPath);
    const config = await loader.load();

    expect(config.port).toBe(4321);
    expect(config.hostname).toBe('127.0.0.1');
    expect(config.reusePort).toBe(false);
    expect(config.development).toBe(true);
    expect(config.routesDir).toBe('./src/controllers');
    expect(config.routeExcludePatterns).toEqual(['*.spec.ts', '*.spec.pause.ts', '**/__tests__/**']);
    expect(config.idleTimeout).toBe(15);
    expect(config.defaults).toEqual({
      route: {
        expose: false,
        auth: AuthKind.HttpBearer,
        rawRequest: true,
        validate: false,
        rawResponse: true,
      },
    });

    expect(config.cors).toEqual({
      origin: ['https://example.com'],
      credentials: true,
      allowHeaders: ['Content-Type', 'Authorization'],
      allowMethods: ['GET', 'POST'],
      exposeHeaders: ['Authorization'],
      maxAge: 120,
    });

    expect(config.openapi).toEqual({
      enabled: true,
      path: '/openapi.json',
      target: 'openapi-3.0',
      auth: {
        securitySchemeNames: {
          [AuthKind.HttpBearer]: 'jwtAuth',
        },
      },
      docs: {
        enabled: true,
        path: '/docs',
        exposePaths: ['/health', '/users*'],
      },
      info: {
        title: 'Test API',
        version: '1.0.0',
        description: 'Config loader coverage test',
      },
    });

    expect(config.checkpoint).toEqual({
      enabled: true,
      storageDir: './.vector/checkpoints',
      maxCheckpoints: 25,
      versionHeader: 'x-vector-checkpoint-version',
      idleTimeoutMs: 300000,
      cacheKeyOverride: true,
    });

    expect(typeof config.startup).toBe('function');
    expect(typeof config.shutdown).toBe('function');
    expect(Array.isArray(config.before)).toBe(true);
    expect(Array.isArray(config.finally)).toBe(true);
    expect(config.before?.length).toBe(1);
    expect(config.finally?.length).toBe(1);

    const authHandler = await loader.loadAuthHandler();
    const cacheHandler = await loader.loadCacheHandler();
    expect(typeof authHandler).toBe('function');
    expect(typeof cacheHandler).toBe('function');
  });

  it('expands cors: true to a wildcard origin without credentials', async () => {
    const tempPath = join(process.cwd(), `.tmp.vector.config.cors-true.${Date.now()}.mjs`);
    tempFiles.push(tempPath);

    await Bun.write(
      tempPath,
      `
      export default {
        cors: true
      };
    `
    );

    const loader = new ConfigLoader(tempPath);
    const config = await loader.load();

    expect(config.cors).toEqual({
      origin: '*',
      credentials: false,
      allowHeaders: 'Content-Type, Authorization',
      allowMethods: 'GET, POST, PUT, PATCH, DELETE, OPTIONS',
      exposeHeaders: 'Authorization',
      maxAge: 86400,
    });
  });

  it('preserves cors: false as explicitly disabled', async () => {
    const tempPath = join(process.cwd(), `.tmp.vector.config.cors-false.${Date.now()}.mjs`);
    tempFiles.push(tempPath);

    await Bun.write(
      tempPath,
      `
      export default {
        cors: false
      };
    `
    );

    const loader = new ConfigLoader(tempPath);
    const config = await loader.load();

    expect(config.cors).toBe(false);
  });
});

// VEC-41: bad-config error paths (missing file, syntax error, non-object
// default export) — `ConfigLoader.load()` must fall back to defaults instead
// of crashing startup, logging the failure through the injectable sink.
describe('ConfigLoader error paths', () => {
  function captureSink() {
    const messages: string[] = [];
    const previousLevel = process.env.VECTOR_LOG_LEVEL;
    process.env.VECTOR_LOG_LEVEL = 'error';
    setLogSink({
      debug: () => {},
      info: () => {},
      warn: () => {},
      error: (message: string) => {
        messages.push(message);
      },
    });
    return {
      messages,
      restore: () => {
        setLogSink(null);
        if (previousLevel === undefined) {
          delete process.env.VECTOR_LOG_LEVEL;
        } else {
          process.env.VECTOR_LOG_LEVEL = previousLevel;
        }
      },
    };
  }

  it('missing config file: silent defaults, source "default"', async () => {
    const loader = new ConfigLoader(join(process.cwd(), `.tmp.vector.config.missing.${Date.now()}.mjs`));

    const config = await loader.load();

    expect(loader.getConfigSource()).toBe('default');
    expect(loader.getConfig()).toEqual({});
    expect(config.routesDir).toBe('./routes');
    expect(config.autoDiscover).toBe(true);
    expect(config.port).toBeUndefined();
  });

  it('syntax error in the config file: logged, falls back to defaults, source "default"', async () => {
    const tempPath = join(process.cwd(), `.tmp.vector.config.syntax.${Date.now()}.mjs`);
    tempFiles.push(tempPath);
    await Bun.write(tempPath, 'export default { port: ;\n');

    const sink = captureSink();
    try {
      const loader = new ConfigLoader(tempPath);
      const config = await loader.load();

      expect(loader.getConfigSource()).toBe('default');
      expect(config.routesDir).toBe('./routes');
      expect(config.autoDiscover).toBe(true);
      expect(sink.messages.some((m) => m.includes(`Failed to load config from ${tempPath}`))).toBe(true);
      expect(sink.messages.some((m) => m.includes('using default configuration'))).toBe(true);
    } finally {
      sink.restore();
    }
  });

  it('non-object default export (number): does not throw, legacy config keeps defaults', async () => {
    const tempPath = join(process.cwd(), `.tmp.vector.config.scalar.${Date.now()}.mjs`);
    tempFiles.push(tempPath);
    await Bun.write(tempPath, 'export default 42;\n');

    const loader = new ConfigLoader(tempPath);
    const config = await loader.load();

    expect(loader.getConfigSource()).toBe('user');
    expect(config.routesDir).toBe('./routes');
    expect(config.autoDiscover).toBe(true);
    expect(config.port).toBeUndefined();
    expect(config.hostname).toBeUndefined();
  });

  it('null default export falls back to the module namespace (still defaults)', async () => {
    const tempPath = join(process.cwd(), `.tmp.vector.config.null-default.${Date.now()}.mjs`);
    tempFiles.push(tempPath);
    await Bun.write(tempPath, 'export const port = 8080;\nexport default null;\n');

    const loader = new ConfigLoader(tempPath);
    const config = await loader.load();

    // `null || module` → namespace object; its `port` is picked up, others default.
    expect(config.port).toBe(8080);
    expect(config.routesDir).toBe('./routes');
  });
});
