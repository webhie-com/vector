import { afterEach, describe, expect, it } from 'bun:test';
import { rmSync } from 'node:fs';
import { join } from 'node:path';
import { ConfigLoader } from '../../../src/core/config-loader';
import { AuthKind } from '../../../src/types';
import { setLogSink } from '../../../src/utils/logger';
import { makeTempDir } from '../../helpers/tmp';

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
    const tempPath = join(import.meta.dir, '../../fixtures/configs/route-exclude.mjs');
    const loader = new ConfigLoader(tempPath);
    const config = await loader.load();

    expect(config.routesDir).toBe('./src/controllers');
    expect(config.routeExcludePatterns).toEqual(['*.spec.ts', '*.spec.pause.ts']);
  });

  it('coerces string port values to numbers', async () => {
    const tempPath = join(import.meta.dir, '../../fixtures/configs/port-string.mjs');
    const loader = new ConfigLoader(tempPath);
    const config = await loader.load();

    expect(config.port).toBe(4321);
    expect(typeof config.port).toBe('number');
  });

  it('maps all major config fields from VectorConfigSchema', async () => {
    const tempPath = join(import.meta.dir, '../../fixtures/configs/full.mjs');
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
    const tempPath = join(import.meta.dir, '../../fixtures/configs/cors-true.mjs');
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
    const tempPath = join(import.meta.dir, '../../fixtures/configs/cors-false.mjs');
    const loader = new ConfigLoader(tempPath);
    const config = await loader.load();

    expect(config.cors).toBe(false);
  });
});

// VEC-90: `ConfigLoader.load()` fails closed. An explicit path that does not exist, or a config
// file that fails to import, rejects with an error naming the file (and the cause); only an absent
// default `vector.config.ts` falls back to the defaults, logging one info line.
describe('ConfigLoader error paths', () => {
  function captureSink() {
    const messages: { level: string; message: string }[] = [];
    const previousLevel = process.env.VECTOR_LOG_LEVEL;
    process.env.VECTOR_LOG_LEVEL = 'debug';
    const record = (level: string) => (message: string) => {
      messages.push({ level, message });
    };
    setLogSink({ debug: record('debug'), info: record('info'), warn: record('warn'), error: record('error') });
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

  it('explicit path that does not exist: rejects with "Config file not found" and the absolute path', async () => {
    const absolute = join(process.cwd(), `.tmp.vector.config.missing.${Date.now()}.mjs`);
    const relative = `./.tmp.vector.config.missing-rel.${Date.now()}.mjs`;

    await expect(new ConfigLoader(absolute).load()).rejects.toThrow(`Config file not found: ${absolute}`);
    await expect(new ConfigLoader(relative).load()).rejects.toThrow(
      `Config file not found: ${join(process.cwd(), relative)}`
    );
  });

  it('no path and no vector.config.ts in cwd: defaults, source "default", one info line', async () => {
    const dir = await makeTempDir('vec-config-loader-');
    const previousCwd = process.cwd();
    const sink = captureSink();
    try {
      process.chdir(dir);
      const loader = new ConfigLoader();
      const config = await loader.load();

      expect(loader.getConfigSource()).toBe('default');
      expect(loader.getConfig()).toEqual({});
      expect(config.routesDir).toBe('./routes');
      expect(config.autoDiscover).toBe(true);
      expect(config.port).toBeUndefined();
      expect(sink.messages).toEqual([
        { level: 'info', message: `[vector] No config file found at ${join(dir, 'vector.config.ts')}; using defaults` },
      ]);
    } finally {
      process.chdir(previousCwd);
      sink.restore();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  const importFailures: { name: string; source: string; cause: string | RegExp }[] = [
    { name: 'a syntax error', source: 'export default { port: ;\n', cause: /\S/ },
    {
      name: 'a thrown Error',
      source: "throw new Error('DATABASE_URL is not set');\n",
      cause: 'DATABASE_URL is not set',
    },
    { name: 'a thrown non-Error value', source: "throw 'plain string thrown';\n", cause: 'plain string thrown' },
  ];

  for (const failure of importFailures) {
    it(`config file with ${failure.name}: rejects naming the path and the cause, keeping the original error`, async () => {
      const tempPath = join(process.cwd(), `.tmp.vector.config.import-failure.${Date.now()}.${Math.random()}.mjs`);
      tempFiles.push(tempPath);
      await Bun.write(tempPath, failure.source);

      const error = await new ConfigLoader(tempPath).load().then(
        () => null,
        (rejection: unknown) => rejection
      );

      expect(error).toBeInstanceOf(Error);
      const { message, cause } = error as Error;
      const prefix = `Failed to load config from ${tempPath}: `;
      expect(message.startsWith(prefix)).toBe(true);
      const reported = message.slice(prefix.length);
      if (typeof failure.cause === 'string') {
        expect(reported).toBe(failure.cause);
      } else {
        expect(reported).toMatch(failure.cause);
      }
      expect(cause).toBeDefined();
    });
  }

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

  it('rejects empty or whitespace port strings instead of coercing them to 0', async () => {
    for (const rawPort of ['', '   ', '3000abc']) {
      const tempPath = join(process.cwd(), `.tmp.vector.config.bad-port.${Date.now()}.${Math.random()}.mjs`);
      tempFiles.push(tempPath);
      await Bun.write(tempPath, `export default { port: ${JSON.stringify(rawPort)} };\n`);

      const loader = new ConfigLoader(tempPath);
      await expect(loader.load()).rejects.toThrow(/Invalid port/);
    }
  });
});
