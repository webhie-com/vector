// VEC-105 (audit OAS-3): a document that fails to generate is not regenerated on every request.
// Startup generates the document, so a failure can only appear when a route is added after start, and
// there is no public API for that: this drives VectorServer and a real router, as serve-warnings.test.ts
// does. Startup failures themselves are tested over HTTP in tests/integration/audit/vec-105-openapi-polish.test.ts.
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { VectorServer } from '../../../src/core/server';
import type { StandardJSONSchemaV1, StandardSchemaV1 } from '../../../src/types';
import { setLogSink } from '../../../src/utils/logger';
import { makeRouter } from '../../helpers/router';

const errors: string[] = [];
let savedLevel: string | undefined;

beforeEach(() => {
  errors.length = 0;
  // Vector's default log level (`info`); the bun test preload sets `silent`.
  savedLevel = process.env.VECTOR_LOG_LEVEL;
  delete process.env.VECTOR_LOG_LEVEL;
  setLogSink({
    debug: () => {},
    info: () => {},
    warn: () => {},
    error: (message, ...args) => errors.push([message, ...args.map(String)].join(' ')),
  });
});

afterEach(() => {
  setLogSink(null);
  if (savedLevel === undefined) {
    delete process.env.VECTOR_LOG_LEVEL;
  } else {
    process.env.VECTOR_LOG_LEVEL = savedLevel;
  }
});

/** A schema whose JSON Schema conversions are counted: one per document generation. */
function countingSchema(): { schema: StandardSchemaV1 & StandardJSONSchemaV1; conversions: () => number } {
  let conversions = 0;
  const convert = () => {
    conversions += 1;
    return { type: 'object' };
  };
  return {
    schema: {
      '~standard': {
        version: 1,
        vendor: 'vec-105',
        validate: (value: unknown) => ({ value }),
        jsonSchema: { input: convert, output: convert },
      },
    },
    conversions: () => conversions,
  };
}

describe('OpenAPI generation failures after start', () => {
  // @behaviour OAS-064
  test('a late duplicate operationId fails every request without regenerating until routes change', async () => {
    const { router } = makeRouter();
    const counted = countingSchema();
    router.route(
      {
        method: 'GET',
        path: '/users',
        expose: true,
        schema: { operationId: 'listUsers', output: { 200: counted.schema } },
      },
      async () => ({})
    );
    const server = new VectorServer(router, {
      port: 0,
      hostname: '127.0.0.1',
      development: true,
      openapi: { enabled: true, docs: true },
    });
    const bunServer = await server.start();
    const get = (path: string) => fetch(`http://127.0.0.1:${bunServer.port}${path}`);

    try {
      expect(counted.conversions()).toBe(1); // generated at startup
      expect((await get('/openapi.json')).status).toBe(200);
      expect(counted.conversions()).toBe(1);

      router.route(
        { method: 'GET', path: '/admins', expose: true, schema: { operationId: 'listUsers' } },
        async () => ({})
      );

      for (const path of ['/openapi.json', '/openapi.json', '/docs', '/docs/openapi.json', '/openapi.json']) {
        expect({ path, status: (await get(path)).status }).toEqual({ path, status: 500 });
      }
      // Generated once after the change; the failure is reused for every later request.
      expect(counted.conversions()).toBe(2);
      expect(errors.length).toBeGreaterThan(0);
      for (const line of errors) {
        expect(line).toContain('Duplicate schema.operationId "listUsers"');
        expect(line).toContain('GET /users (declared)');
        expect(line).toContain('GET /admins (declared)');
      }

      // Another route change discards the cached failure: the next request generates again.
      router.route({ method: 'GET', path: '/health', expose: true }, async () => ({}));
      expect((await get('/openapi.json')).status).toBe(500);
      expect(counted.conversions()).toBe(3);
      // The rest of the app keeps serving.
      expect((await get('/health')).status).toBe(200);
    } finally {
      await server.stop();
    }
  });
});
