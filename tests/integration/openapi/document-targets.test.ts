// The OpenAPI document's version, dialect and info for each `openapi.target`, read from `/openapi.json`
// of real servers. Documented contract: docs/openapi.md ("Enable OpenAPI", "OpenAPI Options" and the
// openapi-3.0 note under "Notes") and docs/configuration.md (the `openapi` block).
import { describe, expect, test } from 'bun:test';
import { type } from 'arktype';
import { z } from 'zod';
import { route } from '../../../src/index';
import { type StartAppOptions, startApp, type TestApp } from '../../harness';
import { assertOpenAPISemantics, assertValidOpenAPIDocument } from '../../helpers/openapi-assert';

type Json = Record<string, any>;

const TARGETS = [
  { target: 'openapi-3.0', openapi: '3.0.3', dialect: undefined },
  { target: 'draft-2020-12', openapi: '3.1.0', dialect: undefined },
  { target: 'draft-07', openapi: '3.1.0', dialect: 'http://json-schema.org/draft-07/schema#' },
] as const;

async function fetchValidDocument(app: TestApp): Promise<Json> {
  const res = await app.fetch('/openapi.json');
  expect(res.status).toBe(200);
  const doc = (await res.json()) as Json;
  await assertValidOpenAPIDocument(doc);
  assertOpenAPISemantics(doc);
  return doc;
}

async function startupError(options: StartAppOptions): Promise<string> {
  try {
    const app = await startApp(options);
    await app.stop();
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
  throw new Error('expected startup to fail');
}

// A recursive schema with an id becomes a component that refers to itself.
const Category: z.ZodType<{ name: string; children: unknown[] }> = z
  .object({ name: z.string(), children: z.array(z.lazy(() => Category)) })
  .meta({ id: 'Category' });

/** Zod and ArkType schemas whose JSON Schema differs between the targets. */
const routes = [
  route(
    {
      method: 'POST',
      path: '/items/:id',
      expose: true,
      schema: {
        input: z.object({
          params: z.object({ id: z.string() }),
          query: z.object({ page: z.coerce.number().int().min(1).optional() }),
          body: z.object({
            name: z.string().min(1),
            note: z.string().nullable(),
            kind: z.literal('book'),
            tags: z.array(z.string()).max(5),
            tree: Category,
          }),
        }),
        output: { 201: z.object({ id: z.string(), price: z.number().gt(0) }) },
      },
    },
    () => ({ id: 'i1', price: 1 })
  ),
  route(
    {
      method: 'PUT',
      path: '/ark',
      expose: true,
      schema: {
        input: type({ body: { title: 'string', 'rating?': 'number | null', pair: ['string', 'number'] } }),
        output: type({ ok: 'boolean' }),
      },
    },
    () => ({ ok: true })
  ),
];

describe('openapi.target', () => {
  // @behaviour OAS-007 OAS-008
  test.each(TARGETS)('$target: the document is OpenAPI $openapi and valid', async ({ target, openapi, dialect }) => {
    await using app = await startApp({ routes, config: { development: true, openapi: { target } } });
    const doc = await fetchValidDocument(app);

    expect(doc.openapi).toBe(openapi);
    expect(doc.jsonSchemaDialect).toBe(dialect);
    expect(Object.keys(doc.paths).sort()).toEqual(['/ark', '/items/{id}']);
    expect(doc.paths['/items/{id}'].post.responses['201'].content['application/json'].schema).toMatchObject({
      type: 'object',
      required: ['id', 'price'],
    });
    // The recursive schema is a component whose children refer back to it.
    expect(doc.components.schemas.Category).toMatchObject({ type: 'object', required: ['name', 'children'] });
    expect(JSON.stringify(doc.components.schemas.Category.properties.children.items)).toContain(
      '"$ref":"#/components/schemas/Category"'
    );
    expect(doc.paths['/items/{id}'].post.requestBody.content['application/json'].schema.properties.tree).toEqual({
      $ref: '#/components/schemas/Category',
    });
  });

  // OpenAPI 3.0.3 has no `const`, type arrays, `null` type, tuples or numeric exclusive bounds: the
  // openapi-3.0 document uses their 3.0 forms, the 3.1 targets keep JSON Schema.
  // @behaviour OAS-007 OAS-062
  test('openapi-3.0 converts what JSON Schema expresses differently; the 3.1 targets keep it', async () => {
    const shapes: Record<string, Json> = {};
    for (const { target } of TARGETS) {
      await using app = await startApp({ routes, config: { development: true, openapi: { target } } });
      const doc = await fetchValidDocument(app);
      shapes[target] = {
        item: doc.paths['/items/{id}'].post.requestBody.content['application/json'].schema.properties,
        price: doc.paths['/items/{id}'].post.responses['201'].content['application/json'].schema.properties.price,
        ark: doc.paths['/ark'].put.requestBody.content['application/json'].schema.properties,
      };
    }

    const v30 = shapes['openapi-3.0'] as Json;
    expect(v30.item.note).toEqual({ type: 'string', nullable: true });
    expect(v30.item.kind).toEqual({ type: 'string', enum: ['book'] });
    expect(v30.price).toEqual({ type: 'number', minimum: 0, exclusiveMinimum: true });
    // ArkType has no openapi-3.0 converter: its draft-07 output is converted to 3.0.
    expect(v30.ark.rating).toEqual({ type: 'number', nullable: true });
    expect(v30.ark.pair).toEqual({
      type: 'array',
      items: { anyOf: [{ type: 'string' }, { type: 'number' }] },
      minItems: 2,
      maxItems: 2,
    });

    for (const target of ['draft-2020-12', 'draft-07']) {
      const v31 = shapes[target] as Json;
      expect(v31.item.kind).toEqual({ type: 'string', const: 'book' });
      expect(v31.price).toEqual({ type: 'number', exclusiveMinimum: 0 });
      expect(v31.ark.rating).toEqual({ anyOf: [{ type: 'number' }, { type: 'null' }] });
    }
    expect((shapes['draft-2020-12'] as Json).ark.pair).toMatchObject({
      prefixItems: [{ type: 'string' }, { type: 'number' }],
    });
    expect((shapes['draft-07'] as Json).ark.pair).toMatchObject({ items: [{ type: 'string' }, { type: 'number' }] });
  });

  // @behaviour OAS-007
  test.each([
    'openapi-3.1',
    'draft-04',
    'OPENAPI-3.0',
  ])('any other target (%s) fails startup and names the accepted ones', async (target) => {
    const message = await startupError({ routes, config: { development: true, openapi: { target: target as never } } });
    expect(message).toContain(`Invalid openapi.target "${target}"`);
    expect(message).toContain('openapi-3.0, draft-2020-12, draft-07');
  });
});

describe('openapi.info', () => {
  // @behaviour OAS-010
  test.each(TARGETS)('$target: title, version and description are the info object', async ({ target }) => {
    await using app = await startApp({
      routes,
      config: {
        development: true,
        openapi: { target, info: { title: 'Bookshop', version: '2.4.1', description: 'Books and more.' } },
      },
    });
    const doc = await fetchValidDocument(app);
    expect(doc.info).toEqual({ title: 'Bookshop', version: '2.4.1', description: 'Books and more.' });
  });

  // @behaviour OAS-010
  test('without info the document is "Vector API" 1.0.0 with no description; a partial info keeps the other default', async () => {
    await using bare = await startApp({ routes, config: { development: true } });
    expect((await fetchValidDocument(bare)).info).toEqual({ title: 'Vector API', version: '1.0.0' });

    await using titled = await startApp({
      routes,
      config: { development: true, openapi: { info: { title: 'Shop' } } },
    });
    expect((await fetchValidDocument(titled)).info).toEqual({ title: 'Shop', version: '1.0.0' });
  });
});
