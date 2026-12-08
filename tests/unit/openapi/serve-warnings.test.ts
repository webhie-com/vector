// OpenAPI generation warnings (src/openapi/serve.ts, VEC-100 / audit OAS-8). Driven through
// VectorServer and a real router so a route registered after start goes through the real
// route-change hook; there is no public API for late routes, so this lives at the unit layer.
// The rest of the contract (default log level, VECTOR_LOG_LEVEL, production) is tested over HTTP
// in tests/integration/audit/vec-100-openapi-30-warnings.test.ts.
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { VectorServer } from '../../../src/core/server';
import type { StandardJSONSchemaV1, StandardSchemaV1 } from '../../../src/types';
import { type LogSink, setLogSink } from '../../../src/utils/logger';
import { makeRouter } from '../../helpers/router';

const logged: { level: keyof LogSink; message: string }[] = [];
const captureSink: LogSink = {
  debug: (message) => logged.push({ level: 'debug', message }),
  info: (message) => logged.push({ level: 'info', message }),
  warn: (message) => logged.push({ level: 'warn', message }),
  error: (message) => logged.push({ level: 'error', message }),
};
const openapiLines = () => logged.filter((line) => line.message.startsWith('[OpenAPI]'));

const ENV_NAMES = ['VECTOR_LOG_LEVEL', 'LOG_LEVEL'] as const;
let savedEnv: Record<string, string | undefined> = {};

beforeEach(() => {
  logged.length = 0;
  setLogSink(captureSink);
  savedEnv = Object.fromEntries(ENV_NAMES.map((name) => [name, process.env[name]]));
  // Vector's default log level (`info`); the bun test preload sets `silent`.
  delete process.env.VECTOR_LOG_LEVEL;
  delete process.env.LOG_LEVEL;
});

afterEach(() => {
  setLogSink(null);
  for (const name of ENV_NAMES) {
    if (savedEnv[name] === undefined) {
      delete process.env[name];
    } else {
      process.env[name] = savedEnv[name];
    }
  }
});

/** A schema no converter target supports, so generation falls back to `{}` and warns naming the route. */
const unconvertible: StandardSchemaV1 & StandardJSONSchemaV1 = {
  '~standard': {
    version: 1,
    vendor: 'test',
    validate: (value: unknown) => ({ value }),
    jsonSchema: {
      input: () => {
        throw new Error('unsupported');
      },
      output: () => {
        throw new Error('unsupported');
      },
    },
  },
};

type Router = ReturnType<typeof makeRouter>['router'];

const addOpaqueRoute = (router: Router, path: string) =>
  router.route({ method: 'GET', path, expose: true, schema: { output: { 200: unconvertible } } }, async () => ({}));

async function withServer(
  router: Router,
  development: boolean,
  run: (fetchSpec: () => Promise<Record<string, any>>) => Promise<void>
): Promise<void> {
  const server = new VectorServer(router, {
    port: 0,
    hostname: '127.0.0.1',
    development,
    openapi: { enabled: true, docs: true },
  });
  const bunServer = await server.start();
  try {
    await run(async () => {
      const res = await fetch(`http://127.0.0.1:${bunServer.port}/openapi.json`);
      expect(res.status).toBe(200);
      return (await res.json()) as Record<string, any>;
    });
  } finally {
    await server.stop();
  }
}

describe('OpenAPI generation warnings across rebuilds', () => {
  // @behaviour OAS-063
  test('a route added after the first build logs its warning; earlier warnings are not repeated', async () => {
    // LOG_LEVEL=debug was the old (undocumented) switch for these warnings. It is set here so that,
    // before VEC-100, only the rebuild path fails; it no longer has any effect.
    process.env.LOG_LEVEL = 'debug';
    const { router } = makeRouter();
    addOpaqueRoute(router, '/first');

    await withServer(router, true, async (fetchSpec) => {
      await fetchSpec();
      expect(openapiLines()).toEqual([{ level: 'warn', message: expect.stringContaining('/first') }]);

      addOpaqueRoute(router, '/late');
      expect((await fetchSpec()).paths['/late']).toBeDefined();
      await fetchSpec();

      expect(openapiLines()).toEqual([
        { level: 'warn', message: expect.stringContaining('/first') },
        { level: 'warn', message: expect.stringContaining('/late') },
      ]);
    });
  });

  // @behaviour OAS-063
  test('outside development neither the first build nor a rebuild logs', async () => {
    const { router } = makeRouter();
    addOpaqueRoute(router, '/first');

    await withServer(router, false, async (fetchSpec) => {
      await fetchSpec();
      addOpaqueRoute(router, '/late');
      expect((await fetchSpec()).paths['/late']).toBeDefined();
    });

    expect(openapiLines()).toEqual([]);
    // Control: the startup notice for a public document outside development still reaches the sink.
    expect(logged.some((line) => line.level === 'warn' && line.message.includes('OpenAPI is enabled'))).toBe(true);
  });
});
