// Reusable and recursive schemas as `components.schemas`, and JSON Schema forms rewritten for an
// OpenAPI 3.0.3 document, in `/openapi.json` of real servers. Documented contract: docs/openapi.md
// ("Notes": the openapi-3.0 conversions and local `$ref`s).
import { describe, expect, test } from 'bun:test';
import { z } from 'zod';
import { route, type StandardJSONSchemaV1, type StandardSchemaV1 } from '../../../src/index';
import { startApp, type TestApp } from '../../harness';
import { assertOpenAPISemantics, assertValidOpenAPIDocument } from '../../helpers/openapi-assert';

type Json = Record<string, any>;

const TARGETS = ['openapi-3.0', 'draft-2020-12'] as const;

async function fetchValidDocument(app: TestApp): Promise<Json> {
  const res = await app.fetch('/openapi.json');
  expect(res.status).toBe(200);
  const doc = (await res.json()) as Json;
  await assertValidOpenAPIDocument(doc);
  assertOpenAPISemantics(doc);
  return doc;
}

/** A validator that accepts any value and whose JSON Schema (input and output) is `jsonSchema`. */
function jsonSchemaValidator(jsonSchema: Json): StandardSchemaV1 & StandardJSONSchemaV1 {
  const convert = () => structuredClone(jsonSchema);
  return {
    '~standard': {
      version: 1,
      vendor: 'w6',
      validate: (value: unknown) => ({ value }),
      jsonSchema: { input: convert, output: convert },
    },
  };
}

const responseSchema = (doc: Json, path: string, method = 'get', status = '200') =>
  doc.paths[path][method].responses[status].content['application/json'].schema;

const ref = (name: string) => `#/components/schemas/${name}`;

describe('components.schemas', () => {
  // @behaviour OAS-028
  test.each(
    TARGETS
  )('%s: one schema id is one component; different schemas with the same id get _2, _3', async (target) => {
    const User = z.object({ id: z.string(), name: z.string() }).meta({ id: 'User' });
    const OtherUser = z.object({ id: z.number(), email: z.string() }).meta({ id: 'User' });
    const ThirdUser = z.object({ handle: z.string() }).meta({ id: 'User' });
    await using app = await startApp({
      routes: [
        route({ method: 'GET', path: '/a', expose: true, schema: { output: z.object({ user: User }) } }, () => ({})),
        route({ method: 'GET', path: '/b', expose: true, schema: { output: z.object({ owner: User }) } }, () => ({})),
        route(
          { method: 'GET', path: '/c', expose: true, schema: { output: z.object({ user: OtherUser }) } },
          () => ({})
        ),
        route(
          { method: 'GET', path: '/d', expose: true, schema: { output: z.object({ user: ThirdUser }) } },
          () => ({})
        ),
        route(
          { method: 'GET', path: '/e', expose: true, schema: { output: z.object({ user: OtherUser }) } },
          () => ({})
        ),
      ],
      config: { development: true, openapi: { target } },
    });
    const doc = await fetchValidDocument(app);

    expect(responseSchema(doc, '/a').properties.user).toEqual({ $ref: ref('User') });
    expect(responseSchema(doc, '/b').properties.owner).toEqual({ $ref: ref('User') });
    expect(responseSchema(doc, '/c').properties.user).toEqual({ $ref: ref('User_2') });
    expect(responseSchema(doc, '/d').properties.user).toEqual({ $ref: ref('User_3') });
    expect(responseSchema(doc, '/e').properties.user).toEqual({ $ref: ref('User_2') });
    expect(Object.keys(doc.components.schemas).sort()).toEqual(['User', 'User_2', 'User_3']);
    expect(doc.components.schemas.User_2.properties).toMatchObject({ id: { type: expect.any(String) }, email: {} });
  });

  // Definitions are named by their `$id`, `id` or `title` when that is a safe component name, and
  // otherwise after the operation and the local name.
  test('definition names come from $id, id or title, else from the operation', async () => {
    await using app = await startApp({
      routes: [
        route(
          {
            method: 'POST',
            path: '/defs',
            expose: true,
            schema: {
              input: jsonSchemaValidator({
                type: 'object',
                properties: {
                  body: {
                    type: 'object',
                    properties: {
                      a: { $ref: '#/$defs/ById' },
                      b: { $ref: '#/$defs/ByTitle' },
                      c: { $ref: '#/definitions/Plain' },
                      d: { $ref: '#/$defs/Spaced' },
                      e: { $ref: '#/$defs/Escaped~1Name' },
                    },
                  },
                },
                $defs: {
                  ById: { $id: 'Account', type: 'string' },
                  ByTitle: { title: 'Money.Amount', type: 'number' },
                  Spaced: { title: 'has spaces', type: 'boolean' },
                  'Escaped/Name': { type: 'integer' },
                },
                definitions: { Plain: { type: 'string', format: 'uuid' } },
              }),
            },
          },
          () => ({})
        ),
      ],
      config: { development: true },
    });
    const doc = await fetchValidDocument(app);
    const body = doc.paths['/defs'].post.requestBody.content['application/json'].schema.properties;

    expect(body).toEqual({
      a: { $ref: ref('Account') },
      b: { $ref: ref('Money.Amount') },
      c: { $ref: ref('post__defs_input_Plain') },
      d: { $ref: ref('post__defs_input_Spaced') },
      e: { $ref: ref('post__defs_input_Escaped_Name') },
    });
    expect(doc.components.schemas).toEqual({
      Account: { type: 'string' },
      'Money.Amount': { title: 'Money.Amount', type: 'number' },
      post__defs_input_Plain: { type: 'string', format: 'uuid' },
      post__defs_input_Spaced: { title: 'has spaces', type: 'boolean' },
      post__defs_input_Escaped_Name: { type: 'integer' },
    });
  });
});

describe('recursive schemas', () => {
  type Node = { value: number; next?: Node };
  const Node: z.ZodType<Node> = z.object({ value: z.number(), next: z.lazy(() => Node).optional() });

  type Tree = { name: string; children: Tree[] };
  const Category: z.ZodType<Tree> = z
    .object({ name: z.string(), children: z.array(z.lazy(() => Category)) })
    .meta({ id: 'Category' });
  const OtherCategory: z.ZodType<{ title: string; children: unknown[] }> = z
    .object({ title: z.string(), children: z.array(z.lazy(() => OtherCategory)) })
    .meta({ id: 'Category' });

  type Person = { pet?: Pet };
  type Pet = { owner?: Person };
  const Person: z.ZodType<Person> = z.object({ pet: z.lazy(() => Pet).optional() }).meta({ id: 'Person' });
  const Pet: z.ZodType<Pet> = z.object({ owner: z.lazy(() => Person).optional() }).meta({ id: 'Pet' });
  type Person2 = { animal?: Pet2 };
  type Pet2 = { keeper?: Person2 };
  const Person2: z.ZodType<Person2> = z.object({ animal: z.lazy(() => Pet2).optional() }).meta({ id: 'Person' });
  const Pet2: z.ZodType<Pet2> = z.object({ keeper: z.lazy(() => Person2).optional() }).meta({ id: 'Pet' });

  // @behaviour OAS-028
  test.each(TARGETS)('%s: a schema that refers to itself at the root becomes a component', async (target) => {
    await using app = await startApp({
      routes: [route({ method: 'GET', path: '/list', expose: true, schema: { output: { 200: Node } } }, () => ({}))],
      config: { development: true, openapi: { target } },
    });
    const doc = await fetchValidDocument(app);

    expect(JSON.stringify(responseSchema(doc, '/list').properties.next)).toContain(ref('get__list_200'));
    expect(doc.components.schemas.get__list_200).toMatchObject({ type: 'object', required: ['value'] });
  });

  // A definition that refers back to the document root: the root becomes a component for it to refer to.
  // @behaviour OAS-028
  test('a definition that refers to the root makes the root a component', async () => {
    await using app = await startApp({
      routes: [
        route(
          {
            method: 'GET',
            path: '/folder',
            expose: true,
            schema: {
              output: {
                200: jsonSchemaValidator({
                  type: 'object',
                  properties: { name: { type: 'string' } },
                  $defs: { Parent: { type: 'object', properties: { folder: { $ref: '#' } } } },
                }),
              },
            },
          },
          () => ({})
        ),
      ],
      config: { development: true },
    });
    const doc = await fetchValidDocument(app);

    expect(responseSchema(doc, '/folder')).toEqual({ type: 'object', properties: { name: { type: 'string' } } });
    expect(doc.components.schemas).toEqual({
      get__folder_200: { type: 'object', properties: { name: { type: 'string' } } },
      get__folder_200_Parent: { type: 'object', properties: { folder: { $ref: ref('get__folder_200') } } },
    });
  });

  // @behaviour OAS-028
  test.each(TARGETS)('%s: a recursive component used by several routes is emitted once', async (target) => {
    await using app = await startApp({
      routes: [
        route({ method: 'GET', path: '/categories', expose: true, schema: { output: z.array(Category) } }, () => []),
        route(
          { method: 'GET', path: '/tree', expose: true, schema: { output: z.object({ root: Category }) } },
          () => ({})
        ),
        route(
          { method: 'GET', path: '/other', expose: true, schema: { output: z.object({ c: OtherCategory }) } },
          () => ({})
        ),
        route(
          { method: 'GET', path: '/people', expose: true, schema: { output: z.object({ p: Person }) } },
          () => ({})
        ),
        route({ method: 'GET', path: '/pets', expose: true, schema: { output: z.object({ p: Pet }) } }, () => ({})),
        route(
          { method: 'GET', path: '/people2', expose: true, schema: { output: z.object({ p: Person2 }) } },
          () => ({})
        ),
        route({ method: 'GET', path: '/pets2', expose: true, schema: { output: z.object({ p: Pet2 }) } }, () => ({})),
      ],
      config: { development: true, openapi: { target } },
    });
    const doc = await fetchValidDocument(app);
    const schemas = doc.components.schemas;

    expect(responseSchema(doc, '/categories').items).toEqual({ $ref: ref('Category') });
    expect(responseSchema(doc, '/tree').properties.root).toEqual({ $ref: ref('Category') });
    // A different schema with the same id is another component.
    expect(responseSchema(doc, '/other').properties.c).toEqual({ $ref: ref('Category_2') });
    expect(JSON.stringify(schemas.Category_2.properties.children)).toContain(ref('Category_2'));

    // Mutually recursive components are matched as a group, so /pets reuses /people's pair.
    expect(responseSchema(doc, '/people').properties.p).toEqual({ $ref: ref('Person') });
    expect(responseSchema(doc, '/pets').properties.p).toEqual({ $ref: ref('Pet') });
    expect(JSON.stringify(schemas.Person.properties.pet)).toContain(ref('Pet'));
    expect(JSON.stringify(schemas.Pet.properties.owner)).toContain(ref('Person'));
    // Another pair with the same ids is a new pair that refers to itself.
    expect(responseSchema(doc, '/people2').properties.p).toEqual({ $ref: ref('Person_2') });
    expect(JSON.stringify(schemas.Person_2.properties.animal)).toContain(ref('Pet_2'));
    expect(JSON.stringify(schemas.Pet_2.properties.keeper)).toContain(ref('Person_2'));
    // ... and is matched again too, among both pairs.
    expect(responseSchema(doc, '/pets2').properties.p).toEqual({ $ref: ref('Pet_2') });

    expect(Object.keys(schemas).sort()).toEqual(['Category', 'Category_2', 'Person', 'Person_2', 'Pet', 'Pet_2']);
  });
});

describe('openapi-3.0 forms of JSON Schema', () => {
  // docs/openapi.md: type arrays, `const`, `examples`, `prefixItems` and numeric exclusive bounds are
  // converted to their 3.0 forms.
  // @behaviour OAS-062 OAS-009
  test('type arrays, null, const, examples, tuples and numeric exclusive bounds are converted', async () => {
    const schema = {
      type: 'object',
      properties: {
        nullableString: { type: ['string', 'null'] },
        multi: { type: ['string', 'integer'] },
        multiNull: { type: ['string', 'integer', 'null'] },
        onlyNull: { type: 'null' },
        constant: { const: 'fixed' },
        sampled: { type: 'string', examples: ['first', 'second'] },
        noSamples: { type: 'string', examples: [] },
        above: { type: 'number', exclusiveMinimum: 1 },
        aboveWithMin: { type: 'number', minimum: 0, exclusiveMinimum: 5 },
        minWins: { type: 'number', minimum: 10, exclusiveMinimum: 5 },
        below: { type: 'number', exclusiveMaximum: 9 },
        belowWithMax: { type: 'number', maximum: 10, exclusiveMaximum: 3 },
        maxWins: { type: 'number', maximum: 2, exclusiveMaximum: 5 },
        closedTuple: { type: 'array', prefixItems: [{ type: 'string' }, { type: 'string' }], maxItems: 5 },
        openTuple: { type: 'array', prefixItems: [{ type: 'string' }], items: { type: 'number' } },
        anyRest: { type: 'array', prefixItems: [{ type: 'string' }], items: true },
        legacyTuple: {
          type: 'array',
          items: [{ type: 'string' }, { type: 'boolean' }],
          additionalItems: { type: 'null' },
        },
        legacyAny: { type: 'array', items: [{ type: 'string' }], additionalItems: true },
        emptyTuple: { type: 'array', prefixItems: [] },
        single: { type: 'array', prefixItems: [{ type: 'boolean' }] },
        strayAdditional: { type: 'array', items: { type: 'string' }, additionalItems: false },
        nullOnlyUnion: { anyOf: [{ type: 'null' }] },
        refOrNull: { anyOf: [{ $ref: '#/$defs/Thing' }, { type: 'null' }], description: 'Maybe a thing.' },
        objectOrNull: { oneOf: [{ type: 'object', properties: { a: { type: 'string' } } }, { type: 'null' }] },
        refAlongsideAllOf: {
          allOf: [{ description: 'A thing or nothing.' }],
          anyOf: [{ $ref: '#/$defs/Thing', title: 'Thing' }, { type: 'null' }],
        },
        severalOrNull: { anyOf: [{ type: 'string' }, { type: 'number' }, { type: 'null' }] },
      },
      $defs: { Thing: { type: 'object', properties: { id: { type: 'string' } } } },
    };
    await using app = await startApp({
      routes: [
        route(
          { method: 'GET', path: '/forms', expose: true, schema: { output: { 200: jsonSchemaValidator(schema) } } },
          () => ({})
        ),
      ],
      config: { development: true },
    });
    const doc = await fetchValidDocument(app);

    expect(responseSchema(doc, '/forms').properties).toEqual({
      nullableString: { type: 'string', nullable: true },
      multi: { anyOf: [{ type: 'string' }, { type: 'integer' }] },
      multiNull: { anyOf: [{ type: 'string' }, { type: 'integer' }], nullable: true },
      onlyNull: { nullable: true },
      constant: { enum: ['fixed'] },
      sampled: { type: 'string', example: 'first' },
      noSamples: { type: 'string' },
      above: { type: 'number', minimum: 1, exclusiveMinimum: true },
      aboveWithMin: { type: 'number', minimum: 5, exclusiveMinimum: true },
      minWins: { type: 'number', minimum: 10 },
      below: { type: 'number', maximum: 9, exclusiveMaximum: true },
      belowWithMax: { type: 'number', maximum: 3, exclusiveMaximum: true },
      maxWins: { type: 'number', maximum: 2 },
      closedTuple: { type: 'array', items: { type: 'string' }, minItems: 2, maxItems: 2 },
      openTuple: { type: 'array', items: { anyOf: [{ type: 'string' }, { type: 'number' }] }, minItems: 1 },
      anyRest: { type: 'array', items: {}, minItems: 1 },
      legacyTuple: {
        type: 'array',
        items: { anyOf: [{ type: 'string' }, { type: 'boolean' }, { nullable: true }] },
        minItems: 2,
      },
      legacyAny: { type: 'array', items: {}, minItems: 1 },
      emptyTuple: { type: 'array', items: {}, minItems: 0, maxItems: 0 },
      single: { type: 'array', items: { type: 'boolean' }, minItems: 1, maxItems: 1 },
      strayAdditional: { type: 'array', items: { type: 'string' } },
      nullOnlyUnion: { nullable: true },
      refOrNull: {
        allOf: [{ $ref: expect.stringMatching(/^#\/components\/schemas\//) }],
        description: 'Maybe a thing.',
        nullable: true,
      },
      objectOrNull: { type: 'object', properties: { a: { type: 'string' } }, nullable: true },
      refAlongsideAllOf: {
        allOf: [{ description: 'A thing or nothing.' }, { $ref: expect.stringMatching(/^#\/components\/schemas\//) }],
        title: 'Thing',
        nullable: true,
      },
      severalOrNull: { anyOf: [{ type: 'string' }, { type: 'number' }], nullable: true },
    });
  });
});
