// How `schema.input` and `schema.output` become parameters, request bodies and response schemas in
// `/openapi.json` of real servers: input sections, non-object input roots, converter fallbacks and
// validators without JSON Schema. Documented contract: docs/openapi.md ("Notes"), docs/schema-validation.md
// ("Compatibility") and README.md (schema validation).
import { describe, expect, test } from 'bun:test';
import { type } from 'arktype';
import * as v from 'valibot';
import { z } from 'zod';
import * as zm from 'zod/mini';
import { z as z3 } from 'zod/v3';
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

const openapiWarnings = (app: TestApp) =>
  app.logs.filter((entry) => entry.level === 'warn' && entry.text.includes('[OpenAPI]')).map((entry) => entry.text);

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

const bodyOf = (operation: Json) => operation.requestBody?.content?.['application/json']?.schema;
const paramsOf = (operation: Json) =>
  Object.fromEntries((operation.parameters ?? []).map((p: Json) => [`${p.in}:${p.name}`, p.required]));

const post = (body: unknown) => ({
  method: 'POST',
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify(body),
});

describe('input sections', () => {
  // @behaviour OAS-030
  test.each(
    TARGETS
  )('%s: body is the requestBody; params, query, headers and cookies are parameters', async (target) => {
    await using app = await startApp({
      routes: [
        route(
          {
            method: 'PATCH',
            path: '/orgs/:org/members/:id',
            expose: true,
            schema: {
              input: z.object({
                params: z.object({ org: z.string(), id: z.string() }),
                query: z.object({ notify: z.enum(['yes', 'no']), dryRun: z.string().optional() }),
                headers: z.object({ 'if-match': z.string(), 'x-trace': z.string().optional() }),
                cookies: z.object({ session: z.string(), theme: z.string().optional() }),
                body: z.object({ role: z.string() }),
              }),
            },
          },
          () => ({ ok: true })
        ),
        route(
          {
            method: 'POST',
            path: '/notes',
            expose: true,
            schema: { input: z.object({ body: z.object({ text: z.string() }).optional() }) },
          },
          () => ({ ok: true })
        ),
      ],
      config: { development: true, openapi: { target } },
    });
    const doc = await fetchValidDocument(app);
    const patch = doc.paths['/orgs/{org}/members/{id}'].patch;

    expect(paramsOf(patch)).toEqual({
      'path:org': true,
      'path:id': true,
      'query:notify': true,
      'query:dryRun': false,
      'header:if-match': true,
      'header:x-trace': false,
      'cookie:session': true,
      'cookie:theme': false,
    });
    expect(patch.parameters.find((p: Json) => p.name === 'notify').schema).toEqual({
      type: 'string',
      enum: ['yes', 'no'],
    });
    expect(patch.requestBody).toEqual({
      required: true,
      content: {
        'application/json': { schema: expect.objectContaining({ properties: { role: { type: 'string' } } }) },
      },
    });
    // An optional body is a requestBody that is not required.
    expect(doc.paths['/notes'].post.requestBody.required).toBe(false);
    expect(doc.paths['/notes'].post).not.toHaveProperty('parameters');
  });
});

describe('non-object input roots', () => {
  const A = z.object({
    query: z.object({ a: z.string(), shared: z.string() }),
    body: z.object({ x: z.number() }),
  });
  const B = z.object({ query: z.object({ b: z.string().optional(), shared: z.string() }) });

  // @behaviour OAS-028
  test.each(TARGETS)('%s: anyOf, oneOf and allOf roots are merged before the split', async (target) => {
    await using app = await startApp({
      routes: [
        route({ method: 'POST', path: '/any', expose: true, schema: { input: z.union([A, B]) } }, () => ({})),
        route(
          {
            method: 'POST',
            path: '/all',
            expose: true,
            schema: { input: z.intersection(A, z.object({ headers: z.object({ 'x-tenant': z.string() }) })) },
          },
          () => ({})
        ),
        route(
          {
            method: 'POST',
            path: '/one',
            expose: true,
            schema: {
              input: z.discriminatedUnion('kind', [
                z.object({ kind: z.literal('a'), body: z.object({ a: z.string() }) }),
                z.object({ kind: z.literal('b'), body: z.object({ b: z.number() }) }),
              ]),
            },
          },
          () => ({})
        ),
      ],
      config: { development: true, openapi: { target } },
    });
    const doc = await fetchValidDocument(app);

    // anyOf: a parameter is required only when every branch requires it; a body only one branch has is optional.
    const any = doc.paths['/any'].post;
    expect(paramsOf(any)).toEqual({ 'query:a': false, 'query:shared': true, 'query:b': false });
    expect(any.requestBody.required).toBe(false);
    expect(bodyOf(any)).toMatchObject({ type: 'object', properties: { x: { type: 'number' } } });

    // allOf: the branches' sections are combined.
    const all = doc.paths['/all'].post;
    expect(paramsOf(all)).toEqual({ 'query:a': true, 'query:shared': true, 'header:x-tenant': true });
    expect(all.requestBody.required).toBe(true);

    // oneOf: each branch's body is one alternative of the requestBody.
    const one = doc.paths['/one'].post;
    expect(one.requestBody.required).toBe(true);
    expect(bodyOf(one).anyOf).toEqual([
      expect.objectContaining({ properties: { a: { type: 'string' } } }),
      expect.objectContaining({ properties: { b: { type: 'number' } } }),
    ]);
  });

  // Ticket to be filed: an allOf root is merged one top-level key at a time, so when two branches both
  // have `query` (or `params`, `headers`, `cookies`, `body`), the last branch's section replaces the
  // others and their parameters are missing from the document (here `a` from the first branch).
  // @behaviour OAS-028
  test.failing('an allOf root whose branches share a section documents the parameters of both (ticket to be filed)', async () => {
    await using app = await startApp({
      routes: [
        route({ method: 'POST', path: '/all', expose: true, schema: { input: z.intersection(A, B) } }, () => ({})),
      ],
      config: { development: true },
    });
    const all = (await fetchValidDocument(app)).paths['/all'].post;
    expect(paramsOf(all)).toEqual({ 'query:a': true, 'query:shared': true, 'query:b': false });
  });

  // @behaviour OAS-028
  test.each(TARGETS)('%s: a root $ref and $ref or allOf sections are resolved', async (target) => {
    const paging = z.object({ page: z.number(), size: z.number().optional() }).meta({ id: 'Paging' });
    await using app = await startApp({
      routes: [
        route(
          {
            method: 'GET',
            path: '/search',
            expose: true,
            schema: {
              input: jsonSchemaValidator({
                $ref: '#/$defs/SearchInput',
                $defs: {
                  SearchInput: {
                    type: 'object',
                    properties: {
                      query: { type: 'object', properties: { q: { type: 'string' } }, required: ['q'] },
                      headers: { $ref: '#/$defs/Tenant' },
                    },
                  },
                  Tenant: { type: 'object', properties: { 'x-tenant': { type: 'string' } } },
                },
              }),
            },
          },
          () => ({})
        ),
        route(
          { method: 'GET', path: '/pages', expose: true, schema: { input: z.object({ query: paging }) } },
          () => ({})
        ),
        route(
          {
            method: 'GET',
            path: '/filters',
            expose: true,
            schema: {
              input: z.object({
                query: z.intersection(z.object({ from: z.string() }), z.object({ to: z.string().optional() })),
              }),
            },
          },
          () => ({})
        ),
      ],
      config: { development: true, openapi: { target } },
    });
    const doc = await fetchValidDocument(app);

    expect(paramsOf(doc.paths['/search'].get)).toEqual({ 'query:q': true, 'header:x-tenant': false });
    expect(paramsOf(doc.paths['/pages'].get)).toEqual({ 'query:page': true, 'query:size': false });
    expect(paramsOf(doc.paths['/filters'].get)).toEqual({ 'query:from': true, 'query:to': false });
    expect(openapiWarnings(app)).toEqual([]);
  });

  // @behaviour OAS-029
  test.each([
    'GET',
    'HEAD',
    'DELETE',
  ] as const)('%s never gets a requestBody from an unsplit root, and the warning says so', async (method) => {
    await using app = await startApp({
      routes: [
        route(
          { method, path: '/thing', expose: true, schema: { input: z.union([z.string(), z.number()]) } },
          () => ({})
        ),
      ],
      config: { development: true },
    });
    const operation = (await fetchValidDocument(app)).paths['/thing'][method.toLowerCase()];

    expect(operation).not.toHaveProperty('requestBody');
    expect(operation).not.toHaveProperty('parameters');
    expect(openapiWarnings(app)).toEqual([
      expect.stringContaining(
        '[OpenAPI] /thing: input schema root is not an object schema (resolved $ref/allOf/anyOf produced no object properties); omitting requestBody.'
      ),
    ]);
  });

  // @behaviour OAS-029 OAS-028
  test('other methods attach an unsplit root as the requestBody; outside development nothing is logged', async () => {
    const routes = [
      route(
        {
          method: 'PUT',
          path: '/thing',
          expose: true,
          schema: { input: z.union([z.object({ query: z.object({ q: z.string() }) }), z.string()]) },
        },
        () => ({})
      ),
      route({ method: 'GET', path: '/list', expose: true, schema: { input: z.array(z.string()) } }, () => ({})),
    ];

    await using dev = await startApp({ routes, config: { development: true } });
    const doc = await fetchValidDocument(dev);
    expect(doc.paths['/thing'].put.requestBody).toEqual({
      required: true,
      content: {
        'application/json': { schema: { anyOf: [expect.objectContaining({ type: 'object' }), { type: 'string' }] } },
      },
    });
    expect(doc.paths['/list'].get).not.toHaveProperty('requestBody');
    expect(openapiWarnings(dev)).toEqual([
      expect.stringContaining('/thing: input schema root is not an object schema'),
      expect.stringContaining('/list: input schema root is not an object schema'),
    ]);
    expect(openapiWarnings(dev)[0]).toContain('attaching it as requestBody.');

    await using prod = await startApp({ routes, config: { development: false, openapi: true } });
    expect((await fetchValidDocument(prod)).paths['/list'].get).not.toHaveProperty('requestBody');
    expect(openapiWarnings(prod)).toEqual([]);
  });
});

describe('converter failures', () => {
  // zod has no JSON Schema for `z.date()` or `z.custom()`: its converter throws for the whole schema,
  // and the document falls back to introspecting the schema.
  const Event = z.object({
    title: z.string(),
    when: z.date(),
    payload: z.custom<Uint8Array>(() => true),
    count: z.number().int(),
    tags: z.array(z.string()),
    scores: z.record(z.string(), z.number()),
    pair: z.tuple([z.string(), z.number()]),
    either: z.union([z.string(), z.boolean()]),
    both: z.intersection(z.object({ a: z.string() }), z.object({ b: z.number() })),
    color: z.enum(['red', 'green']),
    note: z.string().nullable(),
    nothing: z.null(),
    big: z.bigint(),
    anything: z.unknown(),
    later: z.lazy(() => z.string()),
    maybe: z.string().optional(),
    withDefault: z.number().default(1),
    safe: z.string().catch('x'),
  });

  // @behaviour OAS-031 OAS-032 OAS-060
  test.each(TARGETS)('%s: z.date() is a date-time string and z.custom() a free-form object', async (target) => {
    await using app = await startApp({
      routes: [
        route(
          {
            method: 'POST',
            path: '/events',
            expose: true,
            schema: { input: z.object({ body: Event }), output: { 201: Event } },
          },
          () => ({})
        ),
      ],
      config: { development: true, openapi: { target } },
    });
    const operation = (await fetchValidDocument(app)).paths['/events'].post;
    const input = bodyOf(operation);
    const output = operation.responses['201'].content['application/json'].schema;

    for (const schema of [input, output]) {
      expect(schema.properties.when).toEqual({ type: 'string', format: 'date-time' });
      expect(schema.properties.payload).toEqual({ type: 'object', additionalProperties: true });
    }
    // The rest of the schema is introspected too, optional fields included.
    expect(input).toMatchObject({
      type: 'object',
      additionalProperties: true,
      properties: {
        title: { type: 'string' },
        count: { type: 'number' },
        tags: { type: 'array', items: { type: 'string' } },
        scores: { type: 'object', additionalProperties: { type: 'number' } },
        either: { anyOf: [{ type: 'string' }, { type: 'boolean' }] },
        both: { allOf: [expect.objectContaining({ required: ['a'] }), expect.objectContaining({ required: ['b'] })] },
        color: { type: 'string', enum: ['red', 'green'] },
        big: { type: 'string' },
        anything: {},
        later: { type: 'string' },
        maybe: { type: 'string' },
        withDefault: { type: 'number' },
        safe: { type: 'string' },
      },
    });
    expect(input.required).not.toContain('maybe');
    expect(input.required).not.toContain('withDefault');
    expect(input.required).not.toContain('safe');
    expect(input.required).toContain('when');
    // Each target still gets its own forms.
    if (target === 'openapi-3.0') {
      expect(input.properties.note).toEqual({ type: 'string', nullable: true });
      expect(input.properties.pair).toEqual({
        type: 'array',
        minItems: 2,
        maxItems: 2,
        items: { anyOf: [{ type: 'string' }, { type: 'number' }] },
      });
    } else {
      expect(input.properties.note).toEqual({ anyOf: [{ type: 'string' }, { type: 'null' }] });
      expect(input.properties.pair).toMatchObject({ prefixItems: [{ type: 'string' }, { type: 'number' }] });
    }
    expect(openapiWarnings(app)).toEqual([
      expect.stringContaining(
        '[OpenAPI] Failed input schema conversion for /events: Date cannot be represented in JSON Schema. Falling back to a permissive JSON Schema.'
      ),
      expect.stringContaining('[OpenAPI] Failed output schema conversion for /events (201):'),
    ]);
  });

  // ArkType's converter has no openapi-3.0 target, so the 3.0 document uses its draft-07 output; a
  // converter with only draft-2020-12 is used through that target.
  // @behaviour OAS-062 OAS-009
  test('a converter without the openapi-3.0 target is used through draft-07 or draft-2020-12', async () => {
    const only2020 = (schema: Json): StandardSchemaV1 & StandardJSONSchemaV1 => {
      const convert = ({ target }: { target: string }) => {
        if (target !== 'draft-2020-12') throw new Error(`no ${target}`);
        return structuredClone(schema);
      };
      return {
        '~standard': {
          version: 1,
          vendor: 'w6',
          validate: (value) => ({ value }),
          jsonSchema: { input: convert, output: convert },
        },
      };
    };
    await using app = await startApp({
      routes: [
        route(
          {
            method: 'POST',
            path: '/ark',
            expose: true,
            schema: {
              input: type({ body: { score: 'number > 0', 'label?': 'string | null' } }),
              output: { 200: type({ id: 'string' }) },
            },
          },
          () => ({ id: 'a' })
        ),
        route(
          {
            method: 'POST',
            path: '/modern',
            expose: true,
            schema: {
              input: only2020({ type: 'object', properties: { body: { type: ['string', 'null'] } } }),
              output: { 200: only2020({ const: 'done' }) },
            },
          },
          () => 'done'
        ),
      ],
      config: { development: true },
    });
    const doc = await fetchValidDocument(app);

    expect(bodyOf(doc.paths['/ark'].post).properties).toEqual({
      score: { type: 'number', minimum: 0, exclusiveMinimum: true },
      label: { type: 'string', nullable: true },
    });
    expect(doc.paths['/ark'].post.responses['200'].content['application/json'].schema).toMatchObject({
      properties: { id: { type: 'string' } },
    });
    expect(bodyOf(doc.paths['/modern'].post)).toEqual({ type: 'string', nullable: true });
    expect(doc.paths['/modern'].post.responses['200'].content['application/json'].schema).toEqual({ enum: ['done'] });
    expect(openapiWarnings(app)).toEqual([
      expect.stringContaining(
        '[OpenAPI] /ark converter does not support openapi-3.0 target; using draft-07 conversion output.'
      ),
      expect.stringContaining(
        '[OpenAPI] /ark (200) converter does not support openapi-3.0 target; using draft-07 conversion output.'
      ),
      expect.stringContaining(
        '[OpenAPI] /modern converter does not support openapi-3.0 target; using draft-2020-12 conversion output.'
      ),
      expect.stringContaining(
        '[OpenAPI] /modern (200) converter does not support openapi-3.0 target; using draft-2020-12 conversion output.'
      ),
    ]);
  });
});

describe('converters that always fail', () => {
  const unconvertible: StandardSchemaV1 & StandardJSONSchemaV1 = {
    '~standard': {
      version: 1,
      vendor: 'w6',
      validate: (value: unknown) => ({ value }),
      jsonSchema: {
        input: () => {
          throw new Error('cannot convert');
        },
        output: () => {
          throw new Error('cannot convert');
        },
      },
    },
  };

  // @behaviour OAS-033 OAS-060
  test('the route is still documented: no requestBody for the input, a {} schema for the output', async () => {
    await using app = await startApp({
      routes: [
        route(
          {
            method: 'POST',
            path: '/opaque',
            expose: true,
            schema: { input: unconvertible, output: { 201: unconvertible } },
          },
          () => ({})
        ),
      ],
      config: { development: true },
    });
    const operation = (await fetchValidDocument(app)).paths['/opaque'].post;

    expect(operation).not.toHaveProperty('requestBody');
    expect(operation.responses['201']).toEqual({
      description: 'Created',
      content: { 'application/json': { schema: {} } },
    });
    expect(openapiWarnings(app)).toEqual([
      expect.stringContaining('[OpenAPI] Failed input schema conversion for /opaque: cannot convert.'),
      expect.stringContaining('[OpenAPI] Failed output schema conversion for /opaque (201): cannot convert.'),
    ]);
  });
});

describe('validators without ~standard.jsonSchema', () => {
  // A Standard Schema with no JSON Schema converter and nothing to introspect.
  const opaque: StandardSchemaV1<unknown, unknown> = {
    '~standard': {
      version: 1,
      vendor: 'w6',
      validate: (value) => {
        const body = (value as { body?: { name?: unknown } }).body;
        return typeof body?.name === 'string'
          ? { value }
          : { issues: [{ message: 'name is required', path: ['body', 'name'] }] };
      },
    },
  };

  // Valibot (1.x) and zod 3 implement Standard Schema without JSON Schema: their schemas are introspected.
  // @behaviour OAS-034
  test.each(TARGETS)('%s: valibot and zod 3 schemas are introspected and still validate requests', async (target) => {
    enum Color {
      Red = 'red',
      Blue = 'blue',
    }
    await using app = await startApp({
      routes: [
        route(
          {
            method: 'POST',
            path: '/valibot',
            expose: true,
            schema: {
              input: v.object({
                body: v.object({
                  name: v.pipe(v.string(), v.minLength(1)),
                  age: v.optional(v.number()),
                  role: v.picklist(['admin', 'user']),
                  kind: v.literal('person'),
                  nick: v.nullable(v.string()),
                  tags: v.array(v.string()),
                  pair: v.tuple([v.string(), v.number()]),
                  either: v.union([v.string(), v.number()]),
                  when: v.date(),
                  later: v.lazy(() => v.boolean()),
                  both: v.intersect([v.object({ a: v.string() }), v.object({ b: v.number() })]),
                }),
              }),
              output: { 201: v.object({ id: v.string() }) },
            },
          },
          () => ({ id: 'v1' })
        ),
        route(
          {
            method: 'PUT',
            path: '/mini',
            expose: true,
            schema: {
              input: zm.object({ query: zm.object({ q: zm.string(), page: zm.optional(zm.number()) }) }),
              output: zm.object({ hits: zm.array(zm.string()) }),
            },
          },
          () => ({ hits: [] })
        ),
        route(
          {
            method: 'POST',
            path: '/zod3',
            expose: true,
            schema: {
              input: z3.object({
                body: z3.object({
                  name: z3.string().min(1),
                  age: z3.number().optional(),
                  role: z3.enum(['admin', 'user']),
                  color: z3.nativeEnum(Color),
                  kind: z3.literal('person'),
                  tags: z3.array(z3.string()),
                  meta: z3.record(z3.number()),
                  pair: z3.tuple([z3.string(), z3.number()]),
                  both: z3.intersection(z3.object({ a: z3.string() }), z3.object({ b: z3.number() })),
                  trimmed: z3.string().transform((s) => s.trim()),
                  branded: z3.string().brand<'Id'>(),
                  piped: z3.string().pipe(z3.string().min(1)),
                  dflt: z3.number().default(3),
                }),
              }),
              output: z3.object({ id: z3.string() }),
            },
          },
          () => ({ id: 'z1' })
        ),
      ],
      config: { development: true, openapi: { target } },
    });
    const doc = await fetchValidDocument(app);

    const valibot = bodyOf(doc.paths['/valibot'].post);
    expect(valibot).toMatchObject({
      type: 'object',
      properties: {
        name: { type: 'string' },
        age: { type: 'number' },
        role: { type: 'string', enum: ['admin', 'user'] },
        either: { anyOf: [{ type: 'string' }, { type: 'number' }] },
        when: { type: 'string', format: 'date-time' },
        later: { type: 'boolean' },
        // Nothing to introspect in a valibot intersection: any value.
        both: {},
      },
    });
    expect(valibot.required).not.toContain('age');
    expect(valibot.required).toContain('nick');
    expect(doc.paths['/valibot'].post.responses['201'].content['application/json'].schema).toMatchObject({
      properties: { id: { type: 'string' } },
    });

    // zod/mini has no JSON Schema converter in its Standard Schema either.
    expect(paramsOf(doc.paths['/mini'].put)).toEqual({ 'query:q': true, 'query:page': false });
    expect(doc.paths['/mini'].put.responses['200'].content['application/json'].schema).toMatchObject({
      properties: { hits: { type: 'array', items: { type: 'string' } } },
    });

    const zod3 = bodyOf(doc.paths['/zod3'].post);
    expect(zod3).toMatchObject({
      type: 'object',
      properties: {
        name: { type: 'string' },
        role: { type: 'string', enum: ['admin', 'user'] },
        color: { type: 'string', enum: ['red', 'blue'] },
        tags: { type: 'array', items: { type: 'string' } },
        meta: { type: 'object', additionalProperties: { type: 'number' } },
        both: { allOf: [expect.objectContaining({ required: ['a'] }), expect.objectContaining({ required: ['b'] })] },
        trimmed: { type: 'string' },
        branded: { type: 'string' },
        piped: { type: 'string' },
        dflt: { type: 'number' },
      },
    });
    expect(zod3.required).not.toContain('age');
    expect(zod3.required).not.toContain('dflt');
    expect(doc.paths['/zod3'].post.responses['200'].content['application/json'].schema).toMatchObject({
      properties: { id: { type: 'string' } },
    });

    // Runtime validation is unaffected.
    expect((await app.fetch('/valibot', post({ body: 'nope' }))).status).toBe(422);
    expect((await app.fetch('/zod3', post({ name: '' }))).status).toBe(422);
    const valid = await app.fetch(
      '/zod3',
      post({
        name: 'ann',
        role: 'admin',
        color: 'red',
        kind: 'person',
        tags: [],
        meta: {},
        pair: ['a', 1],
        both: { a: 'a', b: 1 },
        trimmed: ' x ',
        branded: 'id',
        piped: 'p',
      })
    );
    expect(valid.status).toBe(200);
  });

  // Ticket to be filed: zod 3's `ZodNullable` is introspected as the `null` type (its type name contains
  // "ZodNull"), so `z.string().nullable()` is documented as "always null" instead of "string or null".
  // @behaviour OAS-034
  test.failing('a zod 3 nullable field keeps its inner type (ticket to be filed)', async () => {
    await using app = await startApp({
      routes: [
        route(
          {
            method: 'POST',
            path: '/zod3',
            expose: true,
            schema: { input: z3.object({ body: z3.object({ nick: z3.string().nullable() }) }) },
          },
          () => ({})
        ),
      ],
      config: { development: true, openapi: { target: 'draft-2020-12' } },
    });
    const nick = bodyOf((await fetchValidDocument(app)).paths['/zod3'].post).properties.nick;
    expect(nick).toEqual({ anyOf: [{ type: 'string' }, { type: 'null' }] });
  });

  // @behaviour OAS-034
  test('with nothing to introspect the schema is omitted, and validation still runs', async () => {
    await using app = await startApp({
      routes: [
        route(
          { method: 'POST', path: '/opaque', expose: true, schema: { input: opaque, output: { 200: opaque } } },
          (ctx) => ({ name: (ctx.validatedInput as { body: { name: string } }).body.name })
        ),
        route({ method: 'GET', path: '/short', expose: true, schema: { output: opaque } }, () => ({})),
      ],
      config: { development: true },
    });
    const doc = await fetchValidDocument(app);
    const operation = doc.paths['/opaque'].post;

    expect(operation).not.toHaveProperty('requestBody');
    expect(operation).not.toHaveProperty('parameters');
    expect(operation.responses).toEqual({ 200: { description: 'OK' } });
    expect(doc.paths['/short'].get.responses).toEqual({ 200: { description: 'OK' } });
    expect(openapiWarnings(app)).toEqual([]);

    const rejected = await app.fetch('/opaque', post({}));
    expect(rejected.status).toBe(422);
    const accepted = await app.fetch('/opaque', post({ name: 'ann' }));
    expect(accepted.status).toBe(200);
    expect(await accepted.json()).toEqual({ name: 'ann' });
  });
});
