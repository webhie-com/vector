// Regression tests for VEC-105 (audit OAS-3, OAS-4, OAS-5, OAS-6, OAS-7), driven through a real server
// started by Vector. OAS-9 (the docs UI's response media types) is client-side and is tested in
// tests/unit/openapi/vec-105-docs-ui-response-media.test.ts; the cached generation failure needs a
// route added after start, which has no public API, so it is in tests/unit/openapi/serve-generation-failure.test.ts.
//
// OAS-3: a duplicate operationId surfaced only at request time, as a 500 on every request, and the
//        message said a route "declared" an id it only had generated.
// OAS-4: methods that are not OpenAPI Path Item fields (PROPFIND, QUERY, ALL, ...) became path item keys
//        and invalidated the whole document.
// OAS-5: equivalent templated paths (`/users/{id}` vs `/users/{userId}`) were emitted silently, and two
//        routes converting to the same path and method silently lost one operation.
// OAS-6: `docs.path: '/'` made the docs page load the unfiltered `/openapi.json`, and `openapi.path`
//        equal to `docs.path` was accepted.
// OAS-7: local `$ref`s other than `#/$defs/<name>` / `#/definitions/<name>` were left dangling.
//
// Documented contract: docs/openapi.md (Endpoints and Notes).
import { describe, expect, test } from 'bun:test';
import { route, type StandardJSONSchemaV1, type StandardSchemaV1 } from '../../../src/index';
import { type StartAppOptions, startApp, type TestApp } from '../../harness';
import { assertOpenAPISemantics, assertValidOpenAPIDocument } from '../../helpers/openapi-assert';

type Json = Record<string, any>;

/** One 3.0 and one 3.1 target: every document below is validated against both meta-schemas. */
const TARGETS = ['openapi-3.0', 'draft-2020-12'] as const;

/** The OpenAPI 3.x Path Item operation fields. */
const PATH_ITEM_METHODS = ['get', 'put', 'post', 'delete', 'options', 'head', 'patch', 'trace'];

/** A validator that accepts any value and whose JSON Schema (input and output) is `jsonSchema`. */
function jsonSchemaValidator(jsonSchema: Json): StandardSchemaV1 & StandardJSONSchemaV1 {
  const convert = () => structuredClone(jsonSchema);
  return {
    '~standard': {
      version: 1,
      vendor: 'vec-105',
      validate: (value: unknown) => ({ value }),
      jsonSchema: { input: convert, output: convert },
    },
  };
}

const getRoute = (path: string, operationId?: string) =>
  route({ method: 'GET', path, expose: true, schema: { operationId } }, () => ({ ok: true }));

/** Fetch a document, check it is a valid OpenAPI document with sound semantics, and return it. */
async function fetchValidDocument(app: TestApp, path = '/openapi.json'): Promise<Json> {
  const res = await app.fetch(path);
  expect(res.status).toBe(200);
  const doc = (await res.json()) as Json;
  await assertValidOpenAPIDocument(doc);
  assertOpenAPISemantics(doc);
  return doc;
}

const warnLines = (app: TestApp, ...needles: string[]) =>
  app.logs.filter((entry) => entry.level === 'warn' && needles.every((needle) => entry.text.includes(needle)));

const openapiWarnings = (app: TestApp) => warnLines(app, '[OpenAPI]').map((entry) => entry.text);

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

describe('VEC-105 (OAS-3): operationIds are checked when the server starts', () => {
  // @behaviour OAS-017 OAS-019 OAS-064
  test.each(
    TARGETS
  )('%s: any non-blank schema.operationId is used verbatim; blank ones are generated', async (target) => {
    const declared = ['listUsers', 'list_users-v2.json', 'list users', 'användare/列表', 'a{b}:c#d?e'];
    await using app = await startApp({
      routes: [
        ...declared.map((operationId, index) => getRoute(`/declared/${index}`, operationId)),
        getRoute('/empty', ''),
        getRoute('/blank', ' \t '),
        getRoute('/padded', '  padded  '),
      ],
      config: { development: true, openapi: { target } },
    });

    const doc = await fetchValidDocument(app);
    declared.forEach((operationId, index) => {
      expect(doc.paths[`/declared/${index}`].get.operationId).toBe(operationId);
    });
    expect(doc.paths['/empty'].get.operationId).toBe('get__empty');
    expect(doc.paths['/blank'].get.operationId).toBe('get__blank');
    expect(doc.paths['/padded'].get.operationId).toBe('padded');
  });

  // @behaviour OAS-019 OAS-064
  test('two routes declaring the same operationId fail startup, naming both routes as declared', async () => {
    const message = await startupError({
      routes: [getRoute('/users', 'listUsers'), getRoute('/admins', 'listUsers')],
      config: { development: true },
    });

    expect(message).toContain('"listUsers"');
    expect(message).toContain('GET /users (declared)');
    expect(message).toContain('GET /admins (declared)');
  });

  // @behaviour OAS-019 OAS-064
  test('a declared operationId equal to an id generated earlier fails startup and says which was generated (repro)', async () => {
    const message = await startupError({
      routes: [
        getRoute('/users'),
        route({ method: 'POST', path: '/people', expose: true, schema: { operationId: 'get__users' } }, () => ({
          ok: true,
        })),
      ],
      config: { development: true, openapi: { docs: true } },
    });

    expect(message).toContain('"get__users"');
    expect(message).toContain('GET /users (generated)');
    expect(message).toContain('POST /people (declared)');
    expect(message).not.toContain('GET /users (declared)');
  });

  // @behaviour OAS-019 OAS-064
  test('the duplicate check runs in production too when OpenAPI is enabled there', async () => {
    const message = await startupError({
      routes: [getRoute('/users', 'listUsers'), getRoute('/admins', 'listUsers')],
      config: { development: false, openapi: { enabled: true } },
    });
    expect(message).toContain('"listUsers"');
  });

  // @behaviour OAS-020 OAS-064
  test.each(TARGETS)('%s: a generated id that collides with an earlier id gets a suffix instead', async (target) => {
    await using app = await startApp({
      routes: [
        route({ method: 'POST', path: '/people', expose: true, schema: { operationId: 'get__users' } }, () => ({
          ok: true,
        })),
        getRoute('/users'),
        getRoute('/a-b'),
        getRoute('/a_b'),
        getRoute('/a.b'),
      ],
      config: { development: true, openapi: { target } },
    });

    const doc = await fetchValidDocument(app);
    expect(doc.paths['/people'].post.operationId).toBe('get__users');
    expect(doc.paths['/users'].get.operationId).toBe('get__users_2');
    expect(doc.paths['/a-b'].get.operationId).toBe('get__a_b');
    expect(doc.paths['/a_b'].get.operationId).toBe('get__a_b_2');
    expect(doc.paths['/a.b'].get.operationId).toBe('get__a_b_3');
  });

  // @behaviour OAS-014 OAS-015 OAS-064
  test('duplicates on undocumented routes, or with OpenAPI off, do not stop the server', async () => {
    const hidden = [
      getRoute('/users', 'listUsers'),
      route({ method: 'GET', path: '/internal', openapi: false, schema: { operationId: 'listUsers' } }, () => ({
        ok: true,
      })),
      route({ method: 'GET', path: '/blocked', expose: false, schema: { operationId: 'listUsers' } }, () => ({
        ok: true,
      })),
    ];
    await using documented = await startApp({ routes: hidden, config: { development: true } });
    expect(Object.keys((await fetchValidDocument(documented)).paths)).toEqual(['/users']);
    expect((await documented.fetch('/internal')).status).toBe(200);

    const duplicates = [getRoute('/users', 'listUsers'), getRoute('/admins', 'listUsers')];
    for (const config of [{ development: true, openapi: false }, { development: false }] as const) {
      await using app = await startApp({ routes: duplicates, config });
      expect((await app.fetch('/admins')).status).toBe(200);
      expect((await app.fetch('/openapi.json')).status).toBe(404);
    }
  });

  // @behaviour OAS-063 OAS-064
  test('the document is generated at startup: its warnings are logged before any request', async () => {
    const unconvertible: StandardSchemaV1 & StandardJSONSchemaV1 = {
      '~standard': {
        version: 1,
        vendor: 'vec-105',
        validate: (value: unknown) => ({ value }),
        jsonSchema: {
          input: () => {
            throw new Error('no JSON Schema for this type');
          },
          output: () => {
            throw new Error('no JSON Schema for this type');
          },
        },
      },
    };
    await using app = await startApp({
      routes: [
        route({ method: 'GET', path: '/opaque', expose: true, schema: { output: { 200: unconvertible } } }, () => ({})),
      ],
      config: { development: true },
    });

    expect(warnLines(app, '[OpenAPI]', '/opaque')).toHaveLength(1);
    await fetchValidDocument(app);
    expect(warnLines(app, '[OpenAPI]', '/opaque')).toHaveLength(1);
  });
});

describe('VEC-105 (OAS-4): only OpenAPI Path Item methods are documented', () => {
  const NON_STANDARD = ['PROPFIND', 'CONNECT', 'QUERY', 'ALL', 'PURGE', 'LINK', 'M-SEARCH', 'X_CUSTOM'];

  // @behaviour OAS-065
  test.each(TARGETS)('%s: other methods are skipped with a warning naming each; TRACE stays', async (target) => {
    const standard = ['GET', 'PUT', 'POST', 'DELETE', 'PATCH', 'HEAD', 'TRACE'];
    await using app = await startApp({
      routes: [...standard, ...NON_STANDARD].map((method) =>
        route({ method, path: '/resource', expose: true }, () => ({ ok: true }))
      ),
      config: { development: true, openapi: { target } },
    });

    const doc = await fetchValidDocument(app);
    expect(Object.keys(doc.paths)).toEqual(['/resource']);
    expect(Object.keys(doc.paths['/resource']).sort()).toEqual(standard.map((method) => method.toLowerCase()).sort());
    for (const method of NON_STANDARD) {
      expect(warnLines(app, '[OpenAPI]', `${method} /resource`)).toHaveLength(1);
    }
    expect(openapiWarnings(app)).toHaveLength(NON_STANDARD.length);
  });

  // @behaviour OAS-065
  test.each(TARGETS)('%s: a path whose only routes use other methods is left out entirely', async (target) => {
    // Greedy and wildcard paths: Bun.serve's native router rejects a path whose only methods are
    // non-standard, so these stay on Vector's JS router.
    await using app = await startApp({
      routes: [
        route({ method: 'PROPFIND', path: '/dav/:file+', expose: true }, () => ({ ok: true })),
        route({ method: 'PURGE', path: '/cache/*', expose: true }, () => ({ ok: true })),
        getRoute('/health'),
      ],
      config: { development: true, openapi: { target } },
    });

    const doc = await fetchValidDocument(app);
    expect(Object.keys(doc.paths)).toEqual(['/health']);
    for (const method of Object.keys(doc.paths['/health'])) {
      expect(PATH_ITEM_METHODS).toContain(method);
    }
    // Left out of the document only: the routes still serve.
    expect((await app.fetch('/dav/a/b', { method: 'PROPFIND' })).status).toBe(200);
    expect((await app.fetch('/cache/x', { method: 'PURGE' })).status).toBe(200);
  });
});

describe('VEC-105 (OAS-5): equivalent and colliding route paths are reported', () => {
  // @behaviour OAS-024 OAS-066
  test.each(TARGETS)('%s: paths that differ only in parameter names or a trailing slash warn', async (target) => {
    const pairs: [string, string, string, string][] = [
      ['GET', '/users/:id', 'DELETE', '/users/:userId'],
      ['GET', '/orgs/:org/teams/:team', 'PUT', '/orgs/:o/teams/:t'],
      ['GET', '/files/:name.:ext', 'POST', '/files/:base.:type'],
      ['GET', '/items/:id', 'PATCH', '/items/:id/'],
      ['GET', '/plain', 'POST', '/plain/'],
    ];
    await using app = await startApp({
      routes: pairs.flatMap(([firstMethod, first, secondMethod, second]) => [
        route({ method: firstMethod, path: first, expose: true }, () => ({ ok: true })),
        route({ method: secondMethod, path: second, expose: true }, () => ({ ok: true })),
      ]),
      config: { development: true, openapi: { target } },
    });

    const doc = await fetchValidDocument(app);
    expect(Object.keys(doc.paths).sort()).toEqual(
      [
        '/users/{id}',
        '/users/{userId}',
        '/orgs/{org}/teams/{team}',
        '/orgs/{o}/teams/{t}',
        '/files/{name}.{ext}',
        '/files/{base}.{type}',
        '/items/{id}',
        '/items/{id}/',
        '/plain',
        '/plain/',
      ].sort()
    );
    // Every pair matches the same URL paths in Vector; only differing parameter names break the
    // OpenAPI rule against equivalent templated paths (a trailing slash makes a distinct OpenAPI path).
    for (const [first, second, namesDiffer] of [
      ['/users/{id}', '/users/{userId}', true],
      ['/orgs/{org}/teams/{team}', '/orgs/{o}/teams/{t}', true],
      ['/files/{name}.{ext}', '/files/{base}.{type}', true],
      ['/items/{id}', '/items/{id}/', false],
      ['/plain', '/plain/', false],
    ] as const) {
      const lines = warnLines(app, '[OpenAPI]', 'equivalent', `${second} `, `${first}:`, 'same URL paths');
      expect(lines).toHaveLength(1);
      expect({ first, second, forbids: lines[0]!.text.includes('OpenAPI forbids') }).toEqual({
        first,
        second,
        forbids: namesDiffer,
      });
    }
    expect(openapiWarnings(app)).toHaveLength(pairs.length);
  });

  // @behaviour OAS-066
  test('a trailing-slash twin really is the same route path in Vector', async () => {
    await using app = await startApp({
      routes: [
        route({ method: 'GET', path: '/users/:id', expose: true }, () => ({ route: 'plain' })),
        route({ method: 'POST', path: '/users/:id/', expose: true }, () => ({ route: 'slash' })),
      ],
      config: { development: true },
    });

    for (const path of ['/users/1', '/users/1/']) {
      expect(await (await app.fetch(path)).json()).toEqual({ route: 'plain' });
      expect(await (await app.fetch(path, { method: 'POST' })).json()).toEqual({ route: 'slash' });
    }
    expect(warnLines(app, '[OpenAPI]', '/users/{id}/ is equivalent to /users/{id}:')).toHaveLength(1);
  });

  // @behaviour OAS-025 OAS-066
  test.each(
    TARGETS
  )('%s: a second route converting to the same path and method warns; the last one is documented', async (target) => {
    await using app = await startApp({
      routes: [
        route({ method: 'GET', path: '/blobs/*', expose: true, schema: { operationId: 'getBlob' } }, () => ({
          ok: true,
        })),
        route(
          { method: 'GET', path: '/blobs/:wildcard+', expose: true, schema: { operationId: 'getBlobGreedy' } },
          () => ({ ok: true })
        ),
        route({ method: 'DELETE', path: '/blobs/:wildcard+', expose: true }, () => ({ ok: true })),
      ],
      config: { development: true, openapi: { target } },
    });

    const doc = await fetchValidDocument(app);
    expect(Object.keys(doc.paths)).toEqual(['/blobs/{wildcard}']);
    expect(doc.paths['/blobs/{wildcard}'].get.operationId).toBe('getBlobGreedy');
    expect(doc.paths['/blobs/{wildcard}'].delete).toBeDefined();
    expect(warnLines(app, '[OpenAPI]', 'GET /blobs/:wildcard+', 'GET /blobs/*')).toHaveLength(1);
    expect(openapiWarnings(app)).toHaveLength(1);
  });

  // @behaviour OAS-066
  test('distinct paths do not warn', async () => {
    await using app = await startApp({
      routes: [
        getRoute('/users/:id'),
        getRoute('/users/me'),
        getRoute('/users/:id/posts'),
        getRoute('/users/:id.:format'),
        getRoute('/users'),
        getRoute('/'),
      ],
      config: { development: true },
    });

    await fetchValidDocument(app);
    expect(openapiWarnings(app)).toEqual([]);
  });
});

describe('VEC-105 (OAS-6): the docs page gets its own paths', () => {
  const routes = [getRoute('/public'), getRoute('/secret')];

  // @behaviour OAS-051 OAS-054 OAS-067
  test.each([
    { docsPath: '/', specPath: '/openapi.json', openapiPath: '/spec.json' },
    { docsPath: '/docs', specPath: '/docs/openapi.json', openapiPath: '/openapi.json' },
    { docsPath: '/a/b/', specPath: '/a/b/openapi.json', openapiPath: 'openapi.json' },
  ])('docs at $docsPath load the filtered $specPath', async ({ docsPath, specPath, openapiPath }) => {
    for (const target of TARGETS) {
      await using app = await startApp({
        routes,
        config: {
          development: true,
          openapi: { target, path: openapiPath, docs: { enabled: true, path: docsPath, exposePaths: ['/public'] } },
        },
      });

      const html = await (await app.fetch(docsPath.replace(/(.)\/$/, '$1'))).text();
      expect(html).toContain(`data-spec-url="${specPath}"`);
      expect(Object.keys((await fetchValidDocument(app, specPath)).paths)).toEqual(['/public']);
      const unfiltered = await fetchValidDocument(app, openapiPath.startsWith('/') ? openapiPath : `/${openapiPath}`);
      expect(Object.keys(unfiltered.paths)).toEqual(['/public', '/secret']);
    }
  });

  // @behaviour OAS-067
  test.each([
    ['/docs', '/docs'],
    ['docs', '/docs/'],
    ['/api/', 'api'],
  ])('openapi.path %p equal to docs.path %p fails startup', async (path, docs) => {
    for (const exposePaths of [undefined, ['/public']]) {
      const message = await startupError({
        routes,
        config: { development: true, openapi: { path, docs: { enabled: true, path: docs, exposePaths } } },
      });
      expect(message).toContain('openapi.path');
      expect(message).toContain('docs.path');
      expect(message).toContain('unreachable');
    }
  });

  // @behaviour OAS-067
  test.each([
    [undefined, '/'],
    ['/openapi.json', '/'],
    ['/docs/openapi.json', undefined],
    ['/a/openapi.json', '/a/'],
  ])('openapi.path %p at the docs page document (docs.path %p) fails startup only with exposePaths', async (path, docs) => {
    const message = await startupError({
      routes,
      config: { development: true, openapi: { path, docs: { enabled: true, path: docs, exposePaths: ['/public'] } } },
    });
    expect(message).toContain('docs.exposePaths');
    expect(message).toContain('openapi.path');

    // Without a filter the docs page wants the unfiltered document anyway: it starts and shows every path.
    for (const exposePaths of [undefined, []]) {
      for (const target of TARGETS) {
        await using app = await startApp({
          routes,
          config: { development: true, openapi: { target, path, docs: { enabled: true, path: docs, exposePaths } } },
        });
        const specPath = path ?? '/openapi.json';
        const html = await (await app.fetch(docs?.replace(/(.)\/$/, '$1') ?? '/docs')).text();
        expect(html).toContain(`data-spec-url="${specPath}"`);
        expect(Object.keys((await fetchValidDocument(app, specPath)).paths)).toEqual(['/public', '/secret']);
      }
    }
  });

  // @behaviour OAS-067
  test('the same paths are fine while the docs UI or OpenAPI is off', async () => {
    const configs = [
      { development: true, openapi: { path: '/docs', docs: { enabled: false, path: '/docs' } } },
      { development: true, openapi: { path: '/docs', docs: false } },
      { development: true, openapi: { enabled: false, path: '/docs', docs: { enabled: true, path: '/docs' } } },
      { development: true, openapi: { docs: { enabled: false, path: '/' } } },
    ];
    for (const config of configs) {
      await using app = await startApp({ routes, config });
      const res = await app.fetch(config.openapi.path ?? '/openapi.json');
      expect(res.status).toBe(config.openapi.enabled === false ? 404 : 200);
    }
  });
});

describe('VEC-105 (OAS-7): local $refs that are not root definitions are inlined', () => {
  /** Output schema with local refs into properties, items, combinators, nested and root definitions. */
  const RESOLVABLE = {
    type: 'object',
    properties: {
      address: {
        type: 'object',
        description: 'An address',
        properties: { city: { type: 'string' } },
        required: ['city'],
      },
      billing: { $ref: '#/properties/address' },
      // Keywords next to the $ref win over the target's.
      shipping: { $ref: '#/properties/address', description: 'Where to ship' },
      list: { type: 'array', items: { type: 'integer', minimum: 1 } },
      first: { $ref: '#/properties/list/items' },
      choice: { anyOf: [{ type: 'string' }, { type: 'number' }] },
      second: { $ref: '#/properties/choice/anyOf/1' },
      'a/b': { type: 'boolean' },
      slash: { $ref: '#/properties/a~1b' },
      'c~d': { type: 'string', format: 'date' },
      tilde: { $ref: '#/properties/c~0d' },
      nested: { $ref: '#/$defs/Outer/$defs/Inner' },
      field: { $ref: '#/$defs/Outer/properties/code' },
      legacy: { $ref: '#/definitions/Legacy/properties/id' },
      chained: { $ref: '#/properties/billing' },
      outer: { $ref: '#/$defs/Outer' },
    },
    $defs: {
      Outer: {
        type: 'object',
        properties: { code: { type: 'string', pattern: '^[A-Z]{3}$' } },
        $defs: { Inner: { type: 'string', enum: ['x', 'y'] } },
      },
    },
    definitions: { Legacy: { type: 'object', properties: { id: { type: 'integer', format: 'int64' } } } },
  };

  // @behaviour OAS-068
  test.each(TARGETS)('%s: refs into the schema itself are replaced by the schema they point at', async (target) => {
    await using app = await startApp({
      routes: [
        route(
          {
            method: 'POST',
            path: '/orders',
            expose: true,
            schema: {
              input: jsonSchemaValidator({
                type: 'object',
                properties: {
                  query: { type: 'object', properties: { name: { $ref: '#/properties/body/properties/name' } } },
                  body: { type: 'object', properties: { name: { type: 'string', minLength: 2 } } },
                },
              }),
              output: { 200: jsonSchemaValidator(RESOLVABLE) },
            },
          },
          () => ({})
        ),
      ],
      config: { development: true, openapi: { target } },
    });

    const doc = await fetchValidDocument(app);
    const operation = doc.paths['/orders'].post;
    expect(operation.parameters).toEqual([
      expect.objectContaining({ name: 'name', in: 'query', schema: { type: 'string', minLength: 2 } }),
    ]);
    const output = operation.responses['200'].content['application/json'].schema.properties;
    const address = {
      type: 'object',
      description: 'An address',
      properties: { city: { type: 'string' } },
      required: ['city'],
    };
    expect(output.billing).toEqual(address);
    expect(output.shipping).toEqual({ ...address, description: 'Where to ship' });
    expect(output.chained).toEqual(address);
    expect(output.first).toEqual({ type: 'integer', minimum: 1 });
    expect(output.second).toEqual({ type: 'number' });
    expect(output.slash).toEqual({ type: 'boolean' });
    expect(output.tilde).toEqual({ type: 'string', format: 'date' });
    expect(output.nested).toEqual({ type: 'string', enum: ['x', 'y'] });
    expect(output.field).toEqual({ type: 'string', pattern: '^[A-Z]{3}$' });
    expect(output.legacy).toEqual({ type: 'integer', format: 'int64' });
    // `#/$defs/<name>` is still lifted into a component, not inlined.
    expect(output.outer.$ref).toMatch(/^#\/components\/schemas\//);
    expect(warnLines(app, '[OpenAPI]', '$ref')).toEqual([]);
  });

  // @behaviour OAS-068
  test.each(TARGETS)('%s: unresolvable or self-referencing local refs become {} with a warning', async (target) => {
    const unresolvable = [
      '#/properties/nope',
      '#/$defs/Nope',
      '#/properties/list/items/7',
      '#node',
      '#/properties/list/items/type',
    ];
    const properties: Json = {
      list: { type: 'array', items: { type: 'string' } },
      tree: { type: 'object', properties: { child: { $ref: '#/properties/tree' } } },
    };
    unresolvable.forEach((ref, index) => {
      properties[`broken${index}`] = { $ref: ref };
    });
    await using app = await startApp({
      routes: [
        route(
          {
            method: 'GET',
            path: '/broken',
            expose: true,
            schema: { output: { 200: jsonSchemaValidator({ type: 'object', properties }) } },
          },
          () => ({})
        ),
      ],
      config: { development: true, openapi: { target } },
    });

    const doc = await fetchValidDocument(app);
    const output = doc.paths['/broken'].get.responses['200'].content['application/json'].schema.properties;
    unresolvable.forEach((ref, index) => {
      expect(output[`broken${index}`]).toEqual({});
      expect(warnLines(app, '[OpenAPI]', '/broken', `"${ref}"`)).toHaveLength(1);
    });
    // The recursive ref is inlined once; its copy of itself cannot be, so it becomes {}.
    expect(output.tree).toEqual({
      type: 'object',
      properties: { child: { type: 'object', properties: { child: {} } } },
    });
    expect(warnLines(app, '[OpenAPI]', '/broken', '"#/properties/tree"')).toHaveLength(1);
  });
});
