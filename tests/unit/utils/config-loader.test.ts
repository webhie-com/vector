import { afterEach, describe, expect, it } from 'bun:test';
import { realpathSync, rmSync } from 'node:fs';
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
    // The loader resolves against `process.cwd()`, which reports the real path (on macOS the temp
    // dir is under the `/var` -> `/private/var` symlink), so expect the real path too.
    const dir = realpathSync(await makeTempDir('vec-config-loader-'));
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

  // `thrown: true` modules store the value they throw on `globalThis.__vectorConfigThrown`, so the
  // test can check the rejection keeps that exact value as its `cause`.
  const importFailures: { name: string; source: string; cause: string | RegExp; thrown?: true }[] = [
    // The parser's and resolver's wording is Bun's; the cause must still say what failed.
    { name: 'a syntax error', source: 'export default { port: ;\n', cause: /\S/ },
    {
      name: 'an import of a missing module',
      source: "import './vec-90-no-such-module.mjs';\nexport default {};\n",
      cause: /vec-90-no-such-module\.mjs/,
    },
    {
      name: 'a thrown Error',
      source:
        "const error = new Error('DATABASE_URL is not set');\nglobalThis.__vectorConfigThrown = error;\nthrow error;\n",
      cause: 'DATABASE_URL is not set',
      thrown: true,
    },
    {
      name: 'a rejected top-level await',
      source:
        "const error = new Error('secrets unavailable');\nglobalThis.__vectorConfigThrown = error;\nawait Promise.reject(error);\nexport default {};\n",
      cause: 'secrets unavailable',
      thrown: true,
    },
    {
      name: 'a thrown non-Error value',
      source: "globalThis.__vectorConfigThrown = 'plain string thrown';\nthrow 'plain string thrown';\n",
      cause: 'plain string thrown',
      thrown: true,
    },
  ];

  for (const failure of importFailures) {
    it(`config file with ${failure.name}: rejects naming the path and the cause, keeping the original error`, async () => {
      const tempPath = join(process.cwd(), `.tmp.vector.config.import-failure.${Date.now()}.${Math.random()}.mjs`);
      tempFiles.push(tempPath);
      await Bun.write(tempPath, failure.source);
      const scope = globalThis as { __vectorConfigThrown?: unknown };
      delete scope.__vectorConfigThrown;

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
      // The cause is the original error: the very value thrown, or (for parser and resolver
      // errors, which the module cannot capture) an error carrying the reported text.
      if (failure.thrown) {
        expect(scope.__vectorConfigThrown).toBeDefined();
        expect(cause).toBe(scope.__vectorConfigThrown);
      } else {
        expect(cause).toBeInstanceOf(Error);
        expect((cause as Error).message).toBe(reported);
      }
      delete scope.__vectorConfigThrown;
    });
  }

  // A config file that loads but does not default-export an object would otherwise run on the
  // defaults (no auth, no middleware), so it is rejected too.
  const missingConfigObjects: { name: string; source: string }[] = [
    { name: 'a number', source: 'export default 42;\n' },
    { name: 'a string', source: "export default 'config';\n" },
    { name: 'an array', source: 'export default [{ port: 8080 }];\n' },
    { name: 'a function', source: 'export default function config() {\n  return { port: 8080 };\n}\n' },
    { name: 'null, next to named exports', source: 'export const port = 8080;\nexport default null;\n' },
    { name: 'undefined', source: 'export default undefined;\n' },
    { name: 'nothing: only named exports', source: 'export const config = { port: 8080 };\n' },
    { name: 'nothing: an empty file', source: '' },
  ];

  for (const { name, source } of missingConfigObjects) {
    it(`config file whose default export is ${name}: rejects naming the path`, async () => {
      const tempPath = join(process.cwd(), `.tmp.vector.config.no-object.${Date.now()}.${Math.random()}.mjs`);
      tempFiles.push(tempPath);
      await Bun.write(tempPath, source);

      await expect(new ConfigLoader(tempPath).load()).rejects.toThrow(
        new Error(`Config file ${tempPath} must default-export a config object`)
      );
    });
  }

  it('config file whose default export is an empty object: loads it as the user config', async () => {
    const tempPath = join(process.cwd(), `.tmp.vector.config.empty-object.${Date.now()}.mjs`);
    tempFiles.push(tempPath);
    await Bun.write(tempPath, 'export default {};\n');

    const loader = new ConfigLoader(tempPath);
    const config = await loader.load();

    expect(loader.getConfigSource()).toBe('user');
    expect(config.routesDir).toBe('./routes');
  });

  const thenables: { name: string; source: string }[] = [
    { name: 'a Promise', source: 'export default Promise.resolve({ port: 8080 });\n' },
    { name: 'an async function call', source: 'export default (async () => ({ port: 8080 }))();\n' },
    { name: 'a thenable object', source: 'export default { then(resolve) { resolve({ port: 8080 }); } };\n' },
  ];

  for (const { name, source } of thenables) {
    it(`config file whose default export is ${name}: rejects with a top-level await hint`, async () => {
      const tempPath = join(process.cwd(), `.tmp.vector.config.thenable.${Date.now()}.${Math.random()}.mjs`);
      tempFiles.push(tempPath);
      await Bun.write(tempPath, source);

      await expect(new ConfigLoader(tempPath).load()).rejects.toThrow(
        new Error(
          `Config file ${tempPath} must default-export a config object, not a Promise: await it at the top level (export default await ...)`
        )
      );
    });
  }

  it('CommonJS config (module.exports = {...}): loads it as the user config', async () => {
    const tempPath = join(process.cwd(), `.tmp.vector.config.commonjs.${Date.now()}.cjs`);
    tempFiles.push(tempPath);
    await Bun.write(tempPath, "module.exports = { port: 4321, routesDir: './cjs-routes' };\n");

    const loader = new ConfigLoader(tempPath);
    const config = await loader.load();

    expect(loader.getConfigSource()).toBe('user');
    expect(config.port).toBe(4321);
    expect(config.routesDir).toBe('./cjs-routes');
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
