// Reserved paths, through a real server: with OpenAPI enabled, the document path is reserved, and
// with the docs UI enabled so are the page, its document and its assets. A user route on a
// reserved path fails startup with a clear error instead of shadowing (or being shadowed by) the
// built-in endpoint. Written from docs/openapi.md ("Notes") and docs/migration.md.
import { describe, expect, test } from 'bun:test';
import { route, type VectorConfigSchema } from '../../../src/index';
import { type StartAppOptions, startApp } from '../../harness';

const ok = () => ({ ok: true });
const health = route({ method: 'GET', path: '/health', expose: true }, ok);

/** `startApp` rejects; returns the error message. */
async function startupError(options: StartAppOptions): Promise<string> {
  try {
    const app = await startApp(options);
    await app.stop();
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
  throw new Error('expected startup to fail');
}

const docsOn: VectorConfigSchema = { development: true, openapi: { docs: { enabled: true, path: '/docs' } } };
const docsOff: VectorConfigSchema = { development: true, openapi: { docs: { enabled: false, path: '/docs' } } };

describe('the OpenAPI document path is reserved while OpenAPI is enabled', () => {
  // @behaviour OAS-037
  test.each([
    { label: 'GET /openapi.json', method: 'GET', path: '/openapi.json', config: docsOff },
    { label: 'POST /openapi.json', method: 'POST', path: '/openapi.json', config: docsOff },
    { label: 'GET /openapi.json, docs on', method: 'GET', path: '/openapi.json', config: docsOn },
    {
      label: 'GET on a custom openapi.path',
      method: 'GET',
      path: '/api/spec.json',
      config: { development: true, openapi: { path: '/api/spec.json/' } },
    },
    { label: 'GET /openapi.json, openapi: true', method: 'GET', path: '/openapi.json', config: { openapi: true } },
  ] as const)('$label fails startup naming the route', async ({ method, path, config }) => {
    const message = await startupError({ routes: [health, route({ method, path, expose: true }, ok)], config });
    expect(message).toBe(
      `OpenAPI reserved path conflict: ${method} ${path}. Change your route path(s) or reconfigure openapi.path/docs.path.`
    );
  });

  // @behaviour OAS-037
  test('every conflicting route is named in one error', async () => {
    const message = await startupError({
      routes: [
        route({ method: 'GET', path: '/openapi.json', expose: true }, ok),
        route({ method: 'GET', path: '/docs', expose: true }, ok),
        route({ method: 'PUT', path: '/docs/openapi.json', expose: true }, ok),
      ],
      config: docsOn,
    });
    expect(message).toContain('GET /openapi.json, GET /docs, PUT /docs/openapi.json');
  });

  // @behaviour OAS-037
  test('with OpenAPI off, a route on /openapi.json starts and is served', async () => {
    for (const config of [{ development: false }, { development: true, openapi: false }] as VectorConfigSchema[]) {
      await using app = await startApp({
        routes: [route({ method: 'GET', path: '/openapi.json', expose: true }, () => ({ mine: true }))],
        config,
      });
      expect(await (await app.fetch('/openapi.json')).json()).toEqual({ mine: true });
    }
  });
});

describe('the docs paths are reserved only while the docs UI is enabled', () => {
  const docsPaths = [
    '/docs',
    '/docs/openapi.json',
    '/_vector/openapi/docs.js',
    '/_vector/openapi/docs.css',
    '/_vector/openapi/logo_dark.svg',
    '/_vector/openapi/logo_white.svg',
    '/_vector/openapi/favicon/site.webmanifest',
    '/_vector/openapi/favicon/favicon.ico',
  ];

  // @behaviour OAS-038
  test.each(docsPaths)('GET %s fails startup with the docs UI enabled', async (path) => {
    const message = await startupError({
      routes: [health, route({ method: 'GET', path, expose: true }, ok)],
      config: docsOn,
    });
    expect(message).toContain(`OpenAPI reserved path conflict: GET ${path}.`);
  });

  // @behaviour OAS-038
  test('the same routes start and are served with the docs UI disabled', async () => {
    for (const config of [docsOff, { development: true }, { development: true, openapi: { docs: false } }]) {
      await using app = await startApp({
        routes: docsPaths.map((path) => route({ method: 'GET', path, expose: true }, () => ({ path }))),
        config,
      });
      for (const path of docsPaths) {
        expect(await (await app.fetch(path)).json(), path).toEqual({ path });
      }
    }
  });

  // @behaviour OAS-038
  test('a custom docs.path is the reserved one', async () => {
    const config: VectorConfigSchema = { development: true, openapi: { docs: { enabled: true, path: '/reference' } } };
    const message = await startupError({
      routes: [route({ method: 'GET', path: '/reference', expose: true }, ok)],
      config,
    });
    expect(message).toContain('OpenAPI reserved path conflict: GET /reference.');

    // `/docs` is an ordinary path then.
    await using app = await startApp({ routes: [route({ method: 'GET', path: '/docs', expose: true }, ok)], config });
    expect(await (await app.fetch('/docs')).json()).toEqual({ ok: true });
    expect((await app.fetch('/reference')).status).toBe(200);
    expect((await app.fetch('/reference/openapi.json')).status).toBe(200);
  });
});
