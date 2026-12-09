// How `schema.input` and `schema.output` become parameters, request bodies and response schemas in
// `/openapi.json` of real servers: input sections, non-object input roots, converter fallbacks and
// validators without JSON Schema. Documented contract: docs/openapi.md ("Notes"), docs/schema-validation.md
// ("Compatibility") and README.md (schema validation).
import { describe, expect, test } from 'bun:test';
import { Validator } from '@seriousme/openapi-schema-validator';
import { type } from 'arktype';
import * as fc from 'fast-check';
import * as v from 'valibot';
import { z } from 'zod';
import * as zm from 'zod/mini';
import { z as z3 } from 'zod/v3';
import { route, type StandardJSONSchemaV1, type StandardSchemaV1 } from '../../../src/index';
import { startApp } from '../../harness';
import { fetchValidDocument, jsonSchemaValidator, openapiWarnings } from '../../helpers/openapi-assert';

type Json = Record<string, any>;

const TARGETS = ['openapi-3.0', 'draft-2020-12'] as const;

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

  // VEC-145: when two allOf branches both have `query`, the parameters of both are documented, and one
  // both declare appears once.
  // @behaviour OAS-028
  test.each(
    TARGETS
  )('%s: an allOf root whose branches share a section documents the parameters of both (VEC-145)', async (target) => {
    await using app = await startApp({
      routes: [
        route({ method: 'POST', path: '/all', expose: true, schema: { input: z.intersection(A, B) } }, () => ({})),
      ],
      config: { development: true, openapi: { target } },
    });
    const all = (await fetchValidDocument(app)).paths['/all'].post;

    expect(paramsOf(all)).toEqual({ 'query:a': true, 'query:shared': true, 'query:b': false });
    expect(all.parameters).toHaveLength(3);
    expect(all.parameters.find((p: Json) => p.name === 'shared').schema).toEqual({ type: 'string' });
    expect(all.requestBody.required).toBe(true);
    expect(bodyOf(all)).toMatchObject({ type: 'object', properties: { x: { type: 'number' } } });
    expect(openapiWarnings(app)).toHaveLength(0);
  });

  // @behaviour OAS-028
  test.each(
    TARGETS
  )('%s: allOf branches merge every section; any branch requiring a parameter or the body makes it required, and different schemas must all hold', async (target) => {
    const Left = z.object({
      params: z.object({ org: z.string() }),
      query: z.object({ page: z.number(), tag: z.string().optional(), q: z.string() }),
      headers: z.object({ 'x-tenant': z.string() }),
      cookies: z.object({ session: z.string().optional() }),
      body: z.object({ name: z.string() }).optional(),
    });
    const Right = z.object({
      params: z.object({ id: z.string() }),
      query: z.object({ size: z.number().optional(), tag: z.string(), q: z.string().min(2) }),
      headers: z.object({ 'x-trace': z.string().optional() }),
      cookies: z.object({ session: z.string(), theme: z.string().optional() }),
      body: z.object({ email: z.string() }),
    });
    await using app = await startApp({
      routes: [
        route(
          { method: 'PUT', path: '/orgs/:org/items/:id', expose: true, schema: { input: z.intersection(Left, Right) } },
          () => ({})
        ),
        route(
          {
            method: 'POST',
            path: '/drafts',
            expose: true,
            schema: {
              input: z.intersection(Left.pick({ body: true }), z.object({ query: z.object({ q: z.string() }) })),
            },
          },
          () => ({})
        ),
      ],
      config: { development: true, openapi: { target } },
    });
    const doc = await fetchValidDocument(app);
    const put = doc.paths['/orgs/{org}/items/{id}'].put;
    const schemaOf = (name: string) => put.parameters.find((p: Json) => p.name === name).schema;

    expect(paramsOf(put)).toEqual({
      'path:org': true,
      'path:id': true,
      'query:page': true,
      'query:tag': true,
      'query:q': true,
      'query:size': false,
      'header:x-tenant': true,
      'header:x-trace': false,
      'cookie:session': true,
      'cookie:theme': false,
    });
    expect(put.parameters).toHaveLength(10);
    // A schema both branches give is kept once; different ones are combined, since a value must satisfy both.
    expect(schemaOf('tag')).toEqual({ type: 'string' });
    expect(schemaOf('q')).toEqual({ allOf: [{ type: 'string' }, { type: 'string', minLength: 2 }] });
    expect(put.requestBody.required).toBe(true);
    expect(bodyOf(put)).toEqual({
      allOf: [
        expect.objectContaining({ properties: { name: { type: 'string' } } }),
        expect.objectContaining({ properties: { email: { type: 'string' } } }),
      ],
    });

    // A body that only one branch has, as optional, stays optional.
    const drafts = doc.paths['/drafts'].post;
    expect(paramsOf(drafts)).toEqual({ 'query:q': true });
    expect(drafts.requestBody.required).toBe(false);
    expect(bodyOf(drafts)).toMatchObject({ properties: { name: { type: 'string' } } });
    expect(openapiWarnings(app)).toHaveLength(0);
  });

  // zod converts its intersections to allOf; zod 3 and zod/mini intersections are introspected as allOf; a
  // JSON Schema converter may give allOf branches as refs. (ArkType merges an intersection of objects into
  // one object schema, and a valibot intersect has nothing to introspect, so neither gives an allOf root.)
  // @behaviour OAS-028
  test.each(TARGETS)('%s: allOf roots from zod, zod 3, zod/mini and JSON Schema are merged alike', async (target) => {
    const json = jsonSchemaValidator({
      allOf: [{ $ref: '#/$defs/Paging' }, { $ref: '#/$defs/Filter' }],
      $defs: {
        Paging: {
          type: 'object',
          properties: {
            query: {
              type: 'object',
              properties: { page: { type: 'number' }, q: { type: 'string' } },
              required: ['page'],
            },
          },
        },
        Filter: {
          type: 'object',
          properties: {
            query: { type: 'object', properties: { tag: { type: 'string' }, q: { type: 'string' } }, required: ['q'] },
          },
        },
      },
    });
    const inputs = {
      '/zod': z
        .object({ query: z.object({ page: z.number(), q: z.string().optional() }) })
        .and(z.object({ query: z.object({ tag: z.string().optional(), q: z.string() }) })),
      '/mini': zm.intersection(
        zm.object({ query: zm.object({ page: zm.number(), q: zm.optional(zm.string()) }) }),
        zm.object({ query: zm.object({ tag: zm.optional(zm.string()), q: zm.string() }) })
      ),
      '/zod3': z3.intersection(
        z3.object({ query: z3.object({ page: z3.number(), q: z3.string().optional() }) }),
        z3.object({ query: z3.object({ tag: z3.string().optional(), q: z3.string() }) })
      ),
      '/json': json,
    };
    await using app = await startApp({
      routes: Object.entries(inputs).map(([path, input]) =>
        route({ method: 'GET', path, expose: true, schema: { input } }, () => ({}))
      ),
      config: { development: true, openapi: { target } },
    });
    const doc = await fetchValidDocument(app);

    for (const path of Object.keys(inputs)) {
      expect({ path, params: paramsOf(doc.paths[path].get) }).toEqual({
        path,
        params: { 'query:page': true, 'query:q': true, 'query:tag': false },
      });
      expect(doc.paths[path].get.parameters).toHaveLength(3);
    }
    expect(openapiWarnings(app)).toHaveLength(0);
  });

  // An intersection of intersections: zod flattens it into one allOf, zod 3 and zod/mini introspection nest
  // one allOf inside another, and so may a JSON Schema converter, through a ref or not.
  // @behaviour OAS-028
  test.each(TARGETS)('%s: nested allOf roots are merged into one', async (target) => {
    const objectWith = (section: string, name: string) => ({
      type: 'object',
      properties: { [section]: { type: 'object', properties: { [name]: { type: 'string' } }, required: [name] } },
      required: [section],
    });
    const inputs = {
      '/zod': z.intersection(
        z.intersection(
          z.object({ query: z.object({ a: z.string() }) }),
          z.object({ query: z.object({ b: z.string() }) })
        ),
        z.object({ query: z.object({ c: z.string() }) })
      ),
      '/mini': zm.intersection(
        zm.intersection(
          zm.object({ query: zm.object({ a: zm.string() }) }),
          zm.object({ query: zm.object({ b: zm.string() }) })
        ),
        zm.object({ query: zm.object({ c: zm.string() }) })
      ),
      '/zod3': z3.intersection(
        z3.object({ query: z3.object({ a: z3.string() }) }),
        z3.intersection(
          z3.object({ query: z3.object({ b: z3.string() }) }),
          z3.object({ query: z3.object({ c: z3.string() }) })
        )
      ),
      '/json': jsonSchemaValidator({
        allOf: [{ allOf: [objectWith('query', 'a'), { $ref: '#/$defs/B' }] }, { $ref: '#/$defs/C' }],
        $defs: {
          B: objectWith('query', 'b'),
          C: { allOf: [objectWith('query', 'c'), objectWith('body', 'd'), { allOf: [objectWith('body', 'e')] }] },
        },
      }),
    };
    await using app = await startApp({
      routes: Object.entries(inputs).map(([path, input]) =>
        route({ method: 'POST', path, expose: true, schema: { input } }, () => ({}))
      ),
      config: { development: true, openapi: { target } },
    });
    const doc = await fetchValidDocument(app);

    for (const path of Object.keys(inputs)) {
      expect({ path, params: paramsOf(doc.paths[path].post) }).toEqual({
        path,
        params: { 'query:a': true, 'query:b': true, 'query:c': true },
      });
    }
    // The bodies of every nested branch form one flat allOf.
    expect(doc.paths['/json'].post.requestBody).toEqual({
      required: true,
      content: {
        'application/json': {
          schema: {
            allOf: [
              { type: 'object', properties: { d: { type: 'string' } }, required: ['d'] },
              { type: 'object', properties: { e: { type: 'string' } }, required: ['e'] },
            ],
          },
        },
      },
    });
    expect(openapiWarnings(app)).toHaveLength(0);
  });

  // `true` and `{}` accept every value, so a branch giving one adds nothing to another branch's schema;
  // `false` accepts none and is written `{ not: {} }`, since OpenAPI 3.0 has no boolean schemas.
  // @behaviour OAS-028
  test.each(TARGETS)('%s: true, {} and false branch schemas merge into a valid document', async (target) => {
    const json = jsonSchemaValidator({
      allOf: [
        {
          type: 'object',
          properties: { query: { type: 'object', properties: { a: true, b: {}, c: false, d: true } }, body: true },
        },
        {
          type: 'object',
          properties: {
            query: {
              type: 'object',
              properties: { a: { type: 'string' }, b: { type: 'integer' }, c: { type: 'string' }, d: {} },
            },
            body: { type: 'object', properties: { n: { type: 'number' } } },
          },
        },
      ],
    });
    const anyAndString = z.intersection(
      z.object({ query: z.object({ e: z.any() }) }),
      z.object({ query: z.object({ e: z.string() }) })
    );
    await using app = await startApp({
      routes: [
        route({ method: 'POST', path: '/json', expose: true, schema: { input: json } }, () => ({})),
        route({ method: 'POST', path: '/zod', expose: true, schema: { input: anyAndString } }, () => ({})),
      ],
      config: { development: true, openapi: { target } },
    });
    const doc = await fetchValidDocument(app);
    const schemasOf = (operation: Json) =>
      Object.fromEntries(operation.parameters.map((p: Json) => [`${p.in}:${p.name}`, p.schema]));

    expect(schemasOf(doc.paths['/json'].post)).toEqual({
      'query:a': { type: 'string' },
      'query:b': { type: 'integer' },
      'query:c': { allOf: [{ not: {} }, { type: 'string' }] },
      'query:d': {},
    });
    expect(bodyOf(doc.paths['/json'].post)).toEqual({ type: 'object', properties: { n: { type: 'number' } } });
    expect(schemasOf(doc.paths['/zod'].post)).toEqual({ 'query:e': { type: 'string' } });
    expect(openapiWarnings(app)).toHaveLength(0);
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

describe('generated allOf input roots', () => {
  // Trees of JSON Schema allOfs, nested up to three deep, whose leaves are object schemas with any of
  // `query`, `headers`, `cookies` and `body`. Names and schemas come from small pools, so branches often
  // share a parameter, with the same schema or a different one, required or not.
  type Param = { schema: number; required: boolean };
  type Leaf = {
    query?: Record<string, Param>;
    headers?: Record<string, Param>;
    cookies?: Record<string, Param>;
    body?: Param;
  };
  type Tree = Leaf | Tree[];

  const SECTIONS = [
    ['query', 'query'],
    ['headers', 'header'],
    ['cookies', 'cookie'],
  ] as const;
  const PARAM_SCHEMAS: Json[] = [{ type: 'string' }, { type: 'integer' }, { type: 'string', minLength: 1 }];
  const BODY_SCHEMAS: Json[] = [
    { type: 'object', properties: { n: { type: 'number' } } },
    { type: 'object', properties: { s: { type: 'string' } } },
  ];

  const param = (schemas: Json[]) => fc.record({ schema: fc.nat(schemas.length - 1), required: fc.boolean() });
  const section = fc.option(fc.dictionary(fc.constantFrom('a', 'b', 'c'), param(PARAM_SCHEMAS), { maxKeys: 3 }), {
    nil: undefined,
  });
  const leaf: fc.Arbitrary<Leaf> = fc.record({
    query: section,
    headers: section,
    cookies: section,
    body: fc.option(param(BODY_SCHEMAS), { nil: undefined }),
  });
  const { tree } = fc.letrec<{ tree: Tree }>((tie) => ({
    tree: fc.oneof({ depthSize: 'small', maxDepth: 2 }, leaf, fc.array(tie('tree'), { minLength: 1, maxLength: 3 })),
  }));
  const allOfRoot = fc.array(tree, { minLength: 1, maxLength: 3 });

  const toSchema = (node: Tree): Json => {
    if (Array.isArray(node)) return { allOf: node.map(toSchema) };
    const properties: Json = {};
    for (const [key] of SECTIONS) {
      if (!node[key]) continue;
      const params = Object.entries(node[key]);
      const required = params.filter(([, p]) => p.required).map(([name]) => name);
      properties[key] = {
        type: 'object',
        properties: Object.fromEntries(params.map(([name, p]) => [name, PARAM_SCHEMAS[p.schema]])),
        ...(required.length > 0 ? { required } : {}),
      };
    }
    if (node.body) properties.body = BODY_SCHEMAS[node.body.schema];
    return { type: 'object', properties, ...(node.body?.required ? { required: ['body'] } : {}) };
  };
  const leaves = (node: Tree): Leaf[] => (Array.isArray(node) ? node.flatMap(leaves) : [node]);

  // What the document must say: each parameter and the body once, required when any leaf requires it, with
  // the one schema the leaves give it or an allOf of the different ones, in the order they appear.
  const expected = (entries: Tree[]) => {
    const merged = new Map<string, { required: boolean; schemas: Json[] }>();
    const add = (key: string, p: Param, schemas: Json[]) => {
      const entry = merged.get(key) ?? { required: false, schemas: [] };
      entry.required ||= p.required;
      if (!entry.schemas.includes(schemas[p.schema]!)) entry.schemas.push(schemas[p.schema]!);
      merged.set(key, entry);
    };
    for (const node of entries.flatMap(leaves)) {
      for (const [key, location] of SECTIONS) {
        for (const [name, p] of Object.entries(node[key] ?? {})) add(`${location}:${name}`, p, PARAM_SCHEMAS);
      }
      if (node.body) add('body', node.body, BODY_SCHEMAS);
    }
    const documented = (entry: { required: boolean; schemas: Json[] }) => ({
      required: entry.required,
      schema: entry.schemas.length === 1 ? entry.schemas[0] : { allOf: entry.schemas },
    });
    const { body, ...params } = Object.fromEntries([...merged].map(([key, entry]) => [key, documented(entry)]));
    return { params, body };
  };

  // Default ~100 runs in PR CI; nightly sets FC_NUM_RUNS (e.g. 2000).
  const numRuns = Number(process.env.FC_NUM_RUNS ?? 100);
  // One validator per target for every run: compiling the meta-schema dominates validating a document.
  const validators = new Map(TARGETS.map((target) => [target, new Validator()]));

  // @behaviour OAS-028
  test('every branch parameter and body is documented once, required when any branch requires it', async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.constantFrom(...TARGETS),
        fc.array(allOfRoot, { minLength: 1, maxLength: 3 }),
        async (target, roots) => {
          await using app = await startApp({
            routes: roots.map((entries, i) =>
              route(
                {
                  method: 'POST',
                  path: `/r${i}`,
                  expose: true,
                  schema: { input: jsonSchemaValidator({ allOf: entries.map(toSchema) }) },
                },
                () => ({})
              )
            ),
            config: { development: true, openapi: { target } },
          });
          const doc = await fetchValidDocument(app, validators.get(target));

          roots.forEach((entries, i) => {
            const operation = doc.paths[`/r${i}`].post;
            const { params, body } = expected(entries);
            const parameters: Json[] = operation.parameters ?? [];
            expect(
              Object.fromEntries(
                parameters.map((p) => [`${p.in}:${p.name}`, { required: p.required, schema: p.schema }])
              )
            ).toEqual(params);
            expect(parameters).toHaveLength(Object.keys(params).length);
            if (body) {
              expect(operation.requestBody).toEqual({
                required: body.required,
                content: { 'application/json': { schema: body.schema } },
              });
            } else {
              expect(operation).not.toHaveProperty('requestBody');
            }
          });
          expect(openapiWarnings(app)).toHaveLength(0);
        }
      ),
      { numRuns }
    );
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

  // VEC-146: zod 3 `.nullable()` fields are documented as the inner type plus null across all targets,
  // matching zod 4 output, while `z.null()` still documents as null and wrapper combinations keep `required`.
  // @behaviour OAS-034
  test.each([
    'openapi-3.0',
    'draft-2020-12',
    'draft-07',
  ] as const)('%s: zod 3 nullable fields keep their inner type and match zod 4 output (VEC-146)', async (target) => {
    const is30 = target === 'openapi-3.0';
    const parityFields = {
      nick: [z3.string().nullable(), z.string().nullable()],
      score: [z3.number().nullable(), z.number().nullable()],
      flag: [z3.boolean().nullable(), z.boolean().nullable()],
      tag: [z3.literal('ok').nullable(), z.literal('ok').nullable()],
      role: [z3.enum(['a', 'b']).nullable(), z.enum(['a', 'b']).nullable()],
      items: [z3.array(z3.string()).nullable(), z.array(z.string()).nullable()],
      either: [z3.union([z3.string(), z3.number()]).nullable(), z.union([z.string(), z.number()]).nullable()],
      maybeOpt: [z3.string().nullable().optional(), z.string().nullable().optional()],
      optMaybe: [z3.string().optional().nullable(), z.string().optional().nullable()],
      doubleNull: [z3.string().nullable().nullable(), z.string().nullable().nullable()],
      anyNull: [z3.any().nullable(), z.any().nullable()],
      unknownNull: [z3.unknown().nullable(), z.unknown().nullable()],
    } as const;

    const zod3ParityBody = z3.object(Object.fromEntries(Object.entries(parityFields).map(([k, [s3]]) => [k, s3])));
    const zod4ParityBody = z.object(Object.fromEntries(Object.entries(parityFields).map(([k, [, s4]]) => [k, s4])));

    const zod3ExtrasBody = z3.object({
      count: z3.number().int().nullable(),
      nested: z3.object({ id: z3.string() }).nullable(),
      discriminated: z3
        .discriminatedUnion('kind', [
          z3.object({ kind: z3.literal('a'), a: z3.string() }),
          z3.object({ kind: z3.literal('b'), b: z3.number() }),
        ])
        .nullable(),
      both: z3.intersection(z3.object({ a: z3.string() }), z3.object({ b: z3.number() })).nullable(),
      dfltNull: z3.string().nullable().default(null),
      dfltInner: z3.string().default('x').nullable(),
      nullNull: z3.null().nullable(),
      onlyNull: z3.null(),
      readonlyOpt: z3.string().optional().readonly(),
      brandedNull: z3.string().brand<'Id'>().nullable(),
      transformedNull: z3
        .string()
        .transform((s) => s.trim())
        .nullable(),
      pipedNull: z3.string().pipe(z3.string().min(1)).nullable(),
      listOfOpt: z3.array(z3.string().optional()),
    });

    await using app = await startApp({
      routes: [
        route(
          {
            method: 'POST',
            path: '/zod3/:id',
            expose: true,
            schema: {
              input: z3.object({
                params: z3.object({ id: z3.string().nullable() }),
                query: z3.object({
                  q: z3.string().nullable(),
                  opt: z3.string().nullable().optional(),
                  rev: z3.string().optional().nullable(),
                }),
                headers: z3.object({ 'x-note': z3.string().nullable().optional() }),
                cookies: z3.object({ sid: z3.string().nullable() }),
                body: zod3ParityBody,
              }),
              output: {
                200: z3.string().nullable(),
                201: z3.object({ id: z3.string() }).nullable(),
                202: z3.null(),
              },
            },
          },
          () => null
        ),
        route(
          {
            method: 'POST',
            path: '/zod4',
            expose: true,
            schema: {
              input: z.object({ body: zod4ParityBody }),
              output: { 200: z.string().nullable() },
            },
          },
          () => null
        ),
        route(
          {
            method: 'POST',
            path: '/zod3-extras',
            expose: true,
            schema: {
              input: z3.object({ body: zod3ExtrasBody.optional().nullable() }),
              output: z3.object({ ok: z3.boolean() }).nullable(),
            },
          },
          () => ({ ok: true })
        ),
      ],
      config: { development: true, openapi: { target } },
    });

    const doc = await fetchValidDocument(app);
    const z3Op = doc.paths['/zod3/{id}'].post;
    const z4Op = doc.paths['/zod4'].post;
    const z3Body = bodyOf(z3Op);
    const z4Body = bodyOf(z4Op);

    for (const key of Object.keys(parityFields)) {
      expect({ target, key, schema: z3Body.properties[key] }).toEqual({
        target,
        key,
        schema: z4Body.properties[key],
      });
    }
    expect(new Set(z3Body.required)).toEqual(new Set(z4Body.required));
    expect(z3Body.required).toContain('nick');
    expect(z3Body.required).not.toContain('maybeOpt');
    expect(z3Body.required).not.toContain('optMaybe');

    // Parameters and top-level response schemas preserve nullability and requiredness.
    expect(paramsOf(z3Op)).toEqual({
      'path:id': true,
      'query:q': true,
      'query:opt': false,
      'query:rev': false,
      'header:x-note': false,
      'cookie:sid': true,
    });
    const nullableString = is30
      ? { type: 'string', nullable: true }
      : { anyOf: [{ type: 'string' }, { type: 'null' }] };
    for (const param of z3Op.parameters as Json[]) {
      expect(param.schema).toEqual(nullableString);
    }
    expect(z3Op.responses['200'].content['application/json'].schema).toEqual(
      z4Op.responses['200'].content['application/json'].schema
    );
    expect(z3Op.responses['201'].content['application/json'].schema).toEqual(
      is30
        ? {
            type: 'object',
            properties: { id: { type: 'string' } },
            additionalProperties: true,
            required: ['id'],
            nullable: true,
          }
        : {
            anyOf: [
              { type: 'object', properties: { id: { type: 'string' } }, additionalProperties: true, required: ['id'] },
              { type: 'null' },
            ],
          }
    );
    expect(z3Op.responses['202'].content['application/json'].schema).toEqual(
      is30 ? { nullable: true } : { type: 'null' }
    );

    // Extra inner types, wrappers, optional+nullable body, and `z.null()`.
    const extrasOp = doc.paths['/zod3-extras'].post;
    expect(extrasOp.requestBody.required).toBe(false);
    const extrasBody = bodyOf(extrasOp);
    const extrasObj = is30 ? extrasBody : extrasBody.anyOf[0];
    if (is30) {
      expect(extrasBody.nullable).toBe(true);
      expect(extrasObj.properties.count).toEqual({ type: 'number', nullable: true });
      expect(extrasObj.properties.nested).toEqual({
        type: 'object',
        properties: { id: { type: 'string' } },
        additionalProperties: true,
        required: ['id'],
        nullable: true,
      });
      expect(extrasObj.properties.discriminated).toMatchObject({
        nullable: true,
        anyOf: [
          expect.objectContaining({ properties: expect.objectContaining({ kind: { type: 'string', enum: ['a'] } }) }),
          expect.objectContaining({ properties: expect.objectContaining({ kind: { type: 'string', enum: ['b'] } }) }),
        ],
      });
      expect(extrasObj.properties.both).toMatchObject({
        nullable: true,
        allOf: [expect.objectContaining({ required: ['a'] }), expect.objectContaining({ required: ['b'] })],
      });
      expect(extrasObj.properties.dfltNull).toEqual({ type: 'string', nullable: true });
      expect(extrasObj.properties.dfltInner).toEqual({ type: 'string', nullable: true });
      expect(extrasObj.properties.nullNull).toEqual({ nullable: true });
      expect(extrasObj.properties.onlyNull).toEqual({ nullable: true });
      expect(extrasObj.properties.brandedNull).toEqual({ type: 'string', nullable: true });
      expect(extrasObj.properties.transformedNull).toEqual({ type: 'string', nullable: true });
      expect(extrasObj.properties.pipedNull).toEqual({ type: 'string', nullable: true });
    } else {
      expect(extrasBody.anyOf[1]).toEqual({ type: 'null' });
      expect(extrasObj.properties.count).toEqual({ anyOf: [{ type: 'number' }, { type: 'null' }] });
      expect(extrasObj.properties.nested).toEqual({
        anyOf: [
          { type: 'object', properties: { id: { type: 'string' } }, additionalProperties: true, required: ['id'] },
          { type: 'null' },
        ],
      });
      expect(extrasObj.properties.discriminated).toMatchObject({
        anyOf: [
          {
            anyOf: [
              expect.objectContaining({
                properties: expect.objectContaining({ kind: { type: 'string', const: 'a' } }),
              }),
              expect.objectContaining({
                properties: expect.objectContaining({ kind: { type: 'string', const: 'b' } }),
              }),
            ],
          },
          { type: 'null' },
        ],
      });
      expect(extrasObj.properties.both).toMatchObject({
        anyOf: [
          { allOf: [expect.objectContaining({ required: ['a'] }), expect.objectContaining({ required: ['b'] })] },
          { type: 'null' },
        ],
      });
      expect(extrasObj.properties.dfltNull).toEqual({ anyOf: [{ type: 'string' }, { type: 'null' }] });
      expect(extrasObj.properties.dfltInner).toEqual({ anyOf: [{ type: 'string' }, { type: 'null' }] });
      expect(extrasObj.properties.nullNull).toEqual({ anyOf: [{ type: 'null' }, { type: 'null' }] });
      expect(extrasObj.properties.onlyNull).toEqual({ type: 'null' });
      expect(extrasObj.properties.brandedNull).toEqual({ anyOf: [{ type: 'string' }, { type: 'null' }] });
      expect(extrasObj.properties.transformedNull).toEqual({ anyOf: [{ type: 'string' }, { type: 'null' }] });
      expect(extrasObj.properties.pipedNull).toEqual({ anyOf: [{ type: 'string' }, { type: 'null' }] });
    }
    expect(extrasObj.required).not.toContain('dfltNull');
    expect(extrasObj.required).not.toContain('dfltInner');
    expect(extrasObj.required).not.toContain('readonlyOpt');
    expect(extrasObj.required).toContain('listOfOpt');
    expect(extrasObj.required).toContain('onlyNull');
    expect(extrasObj.required).toContain('count');
    expect(openapiWarnings(app)).toEqual([]);

    // Runtime validation still accepts null and inner values and rejects invalid types.
    const validNullRes = await app.fetch('/zod3-extras', post(null));
    expect(validNullRes.status).toBe(200);
    const invalidRes = await app.fetch('/zod3-extras', post({ count: 'nope' }));
    expect(invalidRes.status).toBe(422);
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

describe('discriminator mappings in OpenAPI output (VEC-124)', () => {
  const ALL_TARGETS = ['openapi-3.0', 'draft-2020-12', 'draft-07'] as const;

  // VEC-124: discriminator.mapping values pointing at local definitions or pointers follow hoisted
  // schemas into components.schemas; unresolvable targets are dropped with a dev-only warning.
  test.each(
    ALL_TARGETS
  )('%s: rewrites local discriminator.mapping pointers into components.schemas across input and output', async (target) => {
    const petsInput = jsonSchemaValidator({
      type: 'object',
      properties: {
        body: {
          oneOf: [{ $ref: '#/$defs/Cat' }, { $ref: '#/$defs/Dog' }],
          discriminator: {
            propertyName: 'kind',
            mapping: {
              cat: '#/$defs/Cat',
              dog: '#/$defs/Dog',
              alias: '#/properties/body/oneOf/0',
            },
          },
        },
      },
      $defs: {
        Cat: { title: 'Cat', type: 'object', properties: { kind: { const: 'cat' } }, required: ['kind'] },
        Dog: { title: 'Dog', type: 'object', properties: { kind: { const: 'dog' } }, required: ['kind'] },
      },
    });
    const petsOutput = jsonSchemaValidator({
      type: 'object',
      properties: {
        inlinePet: { type: 'object', properties: { kind: { const: 'inline' } }, required: ['kind'] },
        inlineAlias: { $ref: '#/properties/inlinePet' },
        cyclic: { $ref: '#/definitions/BasePet' },
      },
      oneOf: [{ $ref: '#/definitions/Cat' }, { $ref: '#/definitions/Outer/definitions/Cat' }],
      discriminator: {
        propertyName: 'kind',
        mapping: {
          cat: '#/definitions/Cat',
          nestedCat: '#/definitions/Outer/definitions/Cat',
          nestedCatDup: '#/definitions/Outer/definitions/Cat',
          inline: '#/properties/inlineAlias',
          self: '#',
          external: 'https://example.com/pet.json',
        },
      },
      definitions: {
        Cat: {
          title: 'Cat',
          type: 'object',
          properties: { kind: { const: 'cat' }, lives: { type: 'integer' } },
          required: ['kind'],
        },
        Outer: {
          definitions: {
            Cat: {
              title: 'NestedCat',
              type: 'object',
              properties: { kind: { const: 'nested' } },
              required: ['kind'],
            },
          },
        },
        BasePet: {
          title: 'BasePet',
          type: 'object',
          required: ['kind'],
          properties: { kind: { type: 'string' } },
          discriminator: {
            propertyName: 'kind',
            mapping: {
              child: '#/definitions/ChildPet',
            },
          },
        },
        ChildPet: {
          title: 'ChildPet',
          allOf: [{ $ref: '#/definitions/BasePet' }, { type: 'object', properties: { badge: { type: 'string' } } }],
        },
      },
    });

    await using app = await startApp({
      routes: [
        route(
          {
            method: 'POST',
            path: '/pets',
            expose: true,
            schema: { input: petsInput, output: { 200: petsOutput } },
          },
          () => ({})
        ),
      ],
      config: { development: true, openapi: { target } },
    });

    const doc = await fetchValidDocument(app);
    const op = doc.paths['/pets'].post;
    const reqSchema = bodyOf(op);
    expect(reqSchema.discriminator.mapping).toEqual({
      cat: '#/components/schemas/Cat',
      dog: '#/components/schemas/Dog',
      alias: '#/components/schemas/Cat',
    });

    const resSchema = op.responses['200'].content['application/json'].schema;
    expect(resSchema.discriminator.mapping).toEqual({
      cat: '#/components/schemas/Cat_2',
      nestedCat: '#/components/schemas/NestedCat',
      nestedCatDup: '#/components/schemas/NestedCat',
      inline: '#/components/schemas/post__pets_200_inlinePet',
      self: '#/components/schemas/post__pets_200',
      external: 'https://example.com/pet.json',
    });
    expect(doc.components.schemas.BasePet.discriminator.mapping).toEqual({
      child: '#/components/schemas/ChildPet',
    });
  });

  test('drops unresolvable and cyclic discriminator mappings with a dev warning, silent outside development', async () => {
    const brokenPets = jsonSchemaValidator({
      type: 'object',
      properties: {
        kind: { type: 'string' },
        loop: { $ref: '#/properties/loop' },
      },
      discriminator: {
        propertyName: 'kind',
        mapping: {
          missing: '#/$defs/Missing',
          cyclic: '#/properties/loop',
        },
      },
    });

    await using devApp = await startApp({
      routes: [
        route(
          { method: 'GET', path: '/broken-pets', expose: true, schema: { output: { 200: brokenPets } } },
          () => ({})
        ),
      ],
      config: { development: true, openapi: { target: 'openapi-3.0' } },
    });
    const devDoc = await fetchValidDocument(devApp);
    const devSchema = devDoc.paths['/broken-pets'].get.responses['200'].content['application/json'].schema;
    expect(devSchema.discriminator).toEqual({ propertyName: 'kind' });
    expect(openapiWarnings(devApp)).toEqual(
      expect.arrayContaining([
        expect.stringContaining(
          '[OpenAPI] /broken-pets: discriminator mapping "#/$defs/Missing" does not resolve to a schema (or refers to itself); dropped it.'
        ),
        expect.stringContaining(
          '[OpenAPI] /broken-pets: discriminator mapping "#/properties/loop" does not resolve to a schema (or refers to itself); dropped it.'
        ),
      ])
    );

    await using prodApp = await startApp({
      routes: [
        route(
          { method: 'GET', path: '/broken-pets', expose: true, schema: { output: { 200: brokenPets } } },
          () => ({})
        ),
      ],
      config: { development: false, openapi: { enabled: true, target: 'openapi-3.0' } },
    });
    const prodDoc = await fetchValidDocument(prodApp);
    const prodSchema = prodDoc.paths['/broken-pets'].get.responses['200'].content['application/json'].schema;
    expect(prodSchema.discriminator).toEqual({ propertyName: 'kind' });
    expect(openapiWarnings(prodApp)).toEqual([]);
  });
});
