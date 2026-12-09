// What each document shows, through a real server: `docs.exposePaths` filters only the docs
// page's document (and prunes the components that page no longer needs), `/openapi.json` is never
// filtered, and `openapi: false` routes stay out of both. Written from docs/openapi.md ("Hiding
// Routes", "Docs Path Filtering (`docs.exposePaths`)", "Notes").
import { describe, expect, test } from 'bun:test';
import { z } from 'zod';
import { AuthKind, route, type StandardJSONSchemaV1, type StandardSchemaV1 } from '../../../src/index';
import { startApp, type TestApp } from '../../harness';
import { assertOpenAPISemantics, assertValidOpenAPIDocument } from '../../helpers/openapi-assert';

type Json = Record<string, any>;

const ok = () => ({ ok: true });

/** A validator that accepts any value and whose JSON Schema (input and output) is `jsonSchema`. */
function jsonSchemaValidator(jsonSchema: Json): StandardSchemaV1 & StandardJSONSchemaV1 {
  const convert = () => structuredClone(jsonSchema);
  return {
    '~standard': {
      version: 1,
      vendor: 'exposure-test',
      validate: (value: unknown) => ({ value }),
      jsonSchema: { input: convert, output: convert },
    },
  };
}

const get = (path: string, options: Record<string, unknown> = {}) =>
  route({ method: 'GET', path, expose: true, ...options }, ok);

/**
 * Both documents of an app with the docs UI enabled, each checked to be a valid OpenAPI document
 * (`validate: false` for documents with external `$ref`s, which the validator cannot resolve).
 */
async function documents(app: TestApp, { validate = true } = {}): Promise<{ full: Json; docs: Json }> {
  const read = async (path: string) => {
    const res = await app.fetch(path);
    expect(res.status, path).toBe(200);
    const doc = (await res.json()) as Json;
    if (validate) await assertValidOpenAPIDocument(doc);
    assertOpenAPISemantics(doc);
    return doc;
  };
  return { full: await read('/openapi.json'), docs: await read('/docs/openapi.json') };
}

async function startWithExposePaths(routes: ReturnType<typeof get>[], exposePaths?: readonly string[]) {
  return startApp({
    routes,
    config: {
      development: true,
      auth: () => ({ id: 'u1' }),
      openapi: { docs: { enabled: true, path: '/docs', exposePaths: exposePaths && [...exposePaths] } },
    },
  });
}

describe('docs.exposePaths', () => {
  const routes = [get('/health'), get('/users'), get('/users/:id'), get('/users/search'), get('/v1/health')];
  const allPaths = ['/health', '/users', '/users/{id}', '/users/search', '/v1/health'];

  // @behaviour OAS-053 OAS-055
  test.each([
    { label: 'omitted', exposePaths: undefined },
    { label: '[]', exposePaths: [] },
    { label: 'only blank entries', exposePaths: ['', '   '] },
  ])('$label: the docs page shows every exposed path', async ({ exposePaths }) => {
    await using app = await startWithExposePaths(routes, exposePaths);
    const { full, docs } = await documents(app);
    expect(Object.keys(docs.paths)).toEqual(allPaths);
    expect(Object.keys(full.paths)).toEqual(allPaths);
  });

  // @behaviour OAS-054 OAS-055
  test.each([
    { exposePaths: ['/health'], shown: ['/health'] },
    { exposePaths: ['/users*'], shown: ['/users', '/users/{id}', '/users/search'] },
    { exposePaths: ['*/health'], shown: ['/health', '/v1/health'] },
    { exposePaths: [' /health ', '/users/{id}'], shown: ['/health', '/users/{id}'] },
    { exposePaths: ['*'], shown: allPaths },
    // Matching is against OpenAPI path keys, not route syntax.
    { exposePaths: ['/users/:id'], shown: [] },
  ])('$exposePaths: the docs page shows $shown; /openapi.json is unfiltered', async ({ exposePaths, shown }) => {
    await using app = await startWithExposePaths(routes, exposePaths);
    const { full, docs } = await documents(app);
    expect(Object.keys(docs.paths)).toEqual([...shown]);
    expect(Object.keys(full.paths)).toEqual(allPaths);
  });

  // @behaviour OAS-054 OAS-055
  test('components the filtered paths no longer reach are pruned, transitively; /openapi.json keeps them all', async () => {
    const PublicLeaf = z.object({ label: z.string() }).meta({ id: 'PublicLeaf' });
    const PublicMid = z.object({ leaf: PublicLeaf }).meta({ id: 'PublicMid' });
    const PublicRoot = z.object({ mid: PublicMid }).meta({ id: 'PublicRoot' });
    const SecretSub = z.object({ token: z.string() }).meta({ id: 'SecretSub' });
    const SecretAdmin = z.object({ secret: SecretSub }).meta({ id: 'SecretAdmin' });

    await using app = await startWithExposePaths(
      [
        get('/public', { auth: AuthKind.ApiKey, schema: { output: { 200: z.object({ data: PublicRoot }) } } }),
        get('/admin', { auth: AuthKind.HttpBearer, schema: { output: { 200: z.object({ admin: SecretAdmin }) } } }),
      ],
      ['/public']
    );
    const { full, docs } = await documents(app);

    expect(Object.keys(docs.paths)).toEqual(['/public']);
    expect(Object.keys(docs.components.schemas).sort()).toEqual(['PublicLeaf', 'PublicMid', 'PublicRoot']);
    expect(Object.keys(docs.components.securitySchemes)).toEqual(['apiKeyAuth']);

    expect(Object.keys(full.paths).sort()).toEqual(['/admin', '/public']);
    expect(Object.keys(full.components.schemas).sort()).toEqual([
      'PublicLeaf',
      'PublicMid',
      'PublicRoot',
      'SecretAdmin',
      'SecretSub',
    ]);
    expect(Object.keys(full.components.securitySchemes).sort()).toEqual(['apiKeyAuth', 'bearerAuth']);
  });

  // @behaviour OAS-054
  test('when the filtered paths need no schemas or security, the docs document has no components', async () => {
    const SecretModel = z.object({ secret: z.string() }).meta({ id: 'SecretModel' });
    await using app = await startWithExposePaths(
      [
        get('/health'),
        get('/admin', { auth: AuthKind.HttpBearer, schema: { output: { 200: z.object({ data: SecretModel }) } } }),
      ],
      ['/health']
    );
    const { full, docs } = await documents(app);
    expect(full.components.schemas.SecretModel).toBeDefined();
    expect(full.components.securitySchemes.bearerAuth).toBeDefined();
    expect(Object.keys(docs.paths)).toEqual(['/health']);
    expect(docs.components).toBeUndefined();
  });

  // @behaviour OAS-054
  test('pruning keeps the components that the remaining schemas still reach and drops the rest', async () => {
    // A diamond: Shared reaches Tag directly and through Owner.
    const Tag = z.object({ name: z.string() }).meta({ id: 'Tag' });
    const Owner = z.object({ tag: Tag }).meta({ id: 'Owner' });
    const Shared = z.object({ tags: z.array(Tag), owner: Owner }).meta({ id: 'Shared' });
    const Unused = z.object({ n: z.number() }).meta({ id: 'Unused' });
    await using app = await startWithExposePaths(
      [
        get('/a', { schema: { output: { 200: z.object({ shared: Shared }) } } }),
        get('/b', { schema: { output: { 200: z.object({ shared: Shared, unused: Unused }) } } }),
      ],
      ['/a']
    );
    const { docs } = await documents(app);
    expect(Object.keys(docs.components.schemas).sort()).toEqual(['Owner', 'Shared', 'Tag']);
    expect(docs.components.securitySchemes).toBeUndefined();
  });

  // @behaviour OAS-054
  test('a component reached only through a discriminator mapping is kept; external $refs are left alone', async () => {
    const Dog = z.object({ kind: z.literal('dog'), bark: z.string() }).meta({ id: 'Dog' });
    const Pet = jsonSchemaValidator({
      type: 'object',
      properties: { kind: { type: 'string' }, owner: { $ref: 'https://example.com/owner.json' } },
      // Mapping values that name no component are ignored by the pruning.
      discriminator: {
        propertyName: 'kind',
        mapping: {
          dog: '#/components/schemas/Dog',
          none: '#/components/schemas/',
          missing: '#/components/schemas/Cat',
        },
      },
    });
    const Unmapped = jsonSchemaValidator({
      type: 'object',
      properties: { owner: { $ref: 'https://example.com/owner.json' } },
    });
    await using app = await startWithExposePaths(
      [
        get('/dogs', { schema: { output: { 200: z.object({ dog: Dog }) } } }),
        get('/pets', { schema: { output: { 200: Pet } } }),
        get('/owners', { schema: { output: { 200: Unmapped } } }),
      ],
      ['/pets', '/owners']
    );
    const { full, docs } = await documents(app, { validate: false });
    expect(Object.keys(full.components.schemas)).toEqual(['Dog']);
    expect(Object.keys(docs.paths)).toEqual(['/pets', '/owners']);
    expect(Object.keys(docs.components.schemas)).toEqual(['Dog']);
    const owners = docs.paths['/owners'].get.responses['200'].content['application/json'].schema;
    expect(owners.properties.owner).toEqual({ $ref: 'https://example.com/owner.json' });

    // Without the mapping, nothing in the filtered paths reaches a component.
    await using unmapped = await startWithExposePaths(
      [
        get('/dogs', { schema: { output: { 200: z.object({ dog: Dog }) } } }),
        get('/owners', { schema: { output: { 200: Unmapped } } }),
      ],
      ['/owners']
    );
    expect((await documents(unmapped, { validate: false })).docs.components).toBeUndefined();
  });
});

describe('routes left out of the documents', () => {
  // @behaviour OAS-014
  test('an openapi: false route is served but absent from /openapi.json and the docs document', async () => {
    await using app = await startWithExposePaths([get('/secret-internal', { openapi: false }), get('/public')]);
    expect((await app.fetch('/secret-internal')).status).toBe(200);
    const { full, docs } = await documents(app);
    expect(Object.keys(full.paths)).toEqual(['/public']);
    expect(Object.keys(docs.paths)).toEqual(['/public']);
  });

  // @behaviour OAS-036 OAS-038
  test('with the docs UI disabled, a user route on /docs is served and documented', async () => {
    for (const docs of [false, { enabled: false, path: '/docs' }] as const) {
      await using app = await startApp({
        routes: [get('/docs'), get('/docs/openapi.json'), get('/health')],
        config: { development: true, openapi: { docs } },
      });
      expect(await (await app.fetch('/docs')).json()).toEqual({ ok: true });
      expect(await (await app.fetch('/docs/openapi.json')).json()).toEqual({ ok: true });
      const full = (await (await app.fetch('/openapi.json')).json()) as Json;
      expect(Object.keys(full.paths)).toEqual(['/docs', '/docs/openapi.json', '/health']);
    }
  });
});
