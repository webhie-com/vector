// Unit tests for OpenAPI generation from less common route shapes: HTTP Basic and Digest auth,
// response statuses without a standard description, greedy path parameters declared in the input
// schema, input roots that are not object schemas, empty output maps, and best-effort
// introspection of Zod Mini and Valibot schemas (which have no JSON Schema converter) when a
// field cannot be converted. Every document must still validate.
import { describe, expect, test } from 'bun:test';
import * as v from 'valibot';
import { z } from 'zod';
import * as zm from 'zod/mini';
import type { RegisteredRouteDefinition } from '../../../src/core/router';
import { generateOpenAPIDocument } from '../../../src/openapi/generator';
import { AuthKind } from '../../../src/types';
import { assertOpenAPISemantics, assertValidOpenAPIDocument, jsonSchemaValidator } from '../../helpers/openapi-assert';

function route(method: string, path: string, options: Record<string, unknown> = {}): RegisteredRouteDefinition {
  return { method, path, options: { method, path, expose: true, ...options } } as RegisteredRouteDefinition;
}

async function generate(
  routes: RegisteredRouteDefinition[],
  target: 'openapi-3.0' | 'draft-2020-12' = 'draft-2020-12'
) {
  const result = generateOpenAPIDocument(routes, { target });
  await assertValidOpenAPIDocument(result.document);
  assertOpenAPISemantics(result.document);
  return { ...result, paths: result.document.paths as Record<string, Record<string, any>> };
}

describe.each(['openapi-3.0', 'draft-2020-12'] as const)('OpenAPI route shapes (%s)', (target) => {
  // @behaviour OAS-040
  test('HTTP Basic and Digest auth become http security schemes', async () => {
    const { document, paths } = await generate(
      [route('GET', '/basic', { auth: AuthKind.HttpBasic }), route('GET', '/digest', { auth: AuthKind.HttpDigest })],
      target
    );
    expect((document.components as any).securitySchemes).toEqual({
      basicAuth: { type: 'http', scheme: 'basic' },
      digestAuth: { type: 'http', scheme: 'digest' },
    });
    expect(paths['/basic']?.get.security).toEqual([{ basicAuth: [] }]);
    expect(paths['/digest']?.get.security).toEqual([{ digestAuth: [] }]);
  });

  // @behaviour OAS-023
  test('statuses without a standard description are described by their class', async () => {
    const statuses = ['199', '299', '399', '499', '599'];
    const { paths } = await generate(
      [
        route('GET', '/odd', {
          schema: { output: Object.fromEntries(statuses.map((s) => [s, z.object({ ok: z.boolean() })])) },
        }),
      ],
      target
    );
    const responses = paths['/odd']?.get.responses as Record<string, { description: string }>;
    expect(Object.fromEntries(statuses.map((s) => [s, responses[s]?.description]))).toEqual({
      '199': 'Informational Response',
      '299': 'Successful Response',
      '399': 'Redirection',
      '499': 'Client Error',
      '599': 'Server Error',
    });
  });

  // Not in the spec: OpenAPI requires every operation to list a response.
  test('an empty output map still documents a 200 response', async () => {
    const { paths } = await generate([route('GET', '/nothing', { schema: { output: {} } })], target);
    expect(paths['/nothing']?.get.responses).toEqual({ '200': { description: 'OK' } });
  });

  // @behaviour OAS-027
  test('a greedy path parameter declared without a description gets one', async () => {
    const { paths } = await generate(
      [route('GET', '/files/:path+', { schema: { input: z.object({ params: z.object({ path: z.string() }) }) } })],
      target
    );
    expect(paths['/files/{path}']?.get.parameters).toEqual([
      expect.objectContaining({
        name: 'path',
        in: 'path',
        required: true,
        'x-vector-greedy': true,
        description: 'Greedy path parameter; may contain "/".',
      }),
    ]);
  });

  // @behaviour OAS-028 OAS-029
  test('an input root that is not an object schema is the request body, except for methods without a body', async () => {
    const { paths, warnings } = await generate(
      [
        route('POST', '/text', { schema: { input: z.string() } }),
        route('PUT', '/mixed', { schema: { input: z.union([z.object({ a: z.string() }), z.string()]) } }),
        route('GET', '/search', { schema: { input: z.union([z.string(), z.number()]) } }),
      ],
      target
    );
    expect(paths['/text']?.post.requestBody).toEqual({
      required: true,
      content: { 'application/json': { schema: { type: 'string' } } },
    });
    expect(paths['/mixed']?.put.requestBody.content['application/json'].schema.anyOf).toHaveLength(2);
    expect(paths['/search']?.get.requestBody).toBeUndefined();
    expect(warnings).toEqual(
      expect.arrayContaining([
        expect.stringContaining('/text: input schema root is not an object schema'),
        expect.stringContaining('/mixed: input schema root is not an object schema'),
        expect.stringMatching(/\/search: input schema root is not an object schema.*omitting requestBody/),
      ])
    );
  });

  // @behaviour OAS-028
  test('allOf branches that give a parameter different schemas combine them, leaving out true and {} and writing false as { not: {} }', async () => {
    const query = (properties: Record<string, unknown>) => ({
      type: 'object',
      properties: { query: { type: 'object', properties } },
    });
    const input = jsonSchemaValidator({
      allOf: [
        query({ a: true, b: {}, c: false, d: { type: 'string' } }),
        query({ a: { type: 'string' }, b: true, c: { type: 'string' }, d: { type: 'string', minLength: 1 } }),
      ],
    });
    const { paths } = await generate([route('GET', '/merged', { schema: { input } })], target);
    const parameters: Array<{ name: string; schema: unknown }> = paths['/merged']?.get.parameters;
    expect(Object.fromEntries(parameters.map((p) => [p.name, p.schema]))).toEqual({
      a: { type: 'string' },
      b: {},
      c: { allOf: [{ not: {} }, { type: 'string' }] },
      d: { allOf: [{ type: 'string' }, { type: 'string', minLength: 1 }] },
    });
  });
});

describe('best-effort introspection when a schema has no usable JSON Schema converter', () => {
  const responseSchema = (paths: Record<string, Record<string, any>>, path: string) =>
    paths[path]?.get.responses['200'].content['application/json'].schema;

  // @behaviour OAS-034
  test('Zod Mini schemas are introspected like Zod schemas', async () => {
    const schema = zm.object({
      when: zm.date(),
      name: zm.string(),
      tags: zm.optional(zm.array(zm.string())),
      both: zm.intersection(zm.object({ a: zm.string() }), zm.object({ b: zm.number() })),
      level: zm.enum({ LOW: 1, HIGH: 2 }),
      mixed: zm.enum({ A: 1, B: 'b' }),
    });
    const { paths } = await generate([route('GET', '/mini', { schema: { output: schema } })]);
    expect(responseSchema(paths, '/mini')).toEqual({
      type: 'object',
      properties: {
        when: { type: 'string', format: 'date-time' },
        name: { type: 'string' },
        tags: { type: 'array', items: { type: 'string' } },
        both: {
          allOf: [
            { type: 'object', properties: { a: { type: 'string' } }, additionalProperties: true, required: ['a'] },
            { type: 'object', properties: { b: { type: 'number' } }, additionalProperties: true, required: ['b'] },
          ],
        },
        level: { type: 'number', enum: [1, 2] },
        mixed: { enum: [1, 'b'] },
      },
      additionalProperties: true,
      required: ['when', 'name', 'both', 'level', 'mixed'],
    });
  });

  // @behaviour OAS-034
  test('Valibot schemas are introspected, including enums, picklists, literals and lazy schemas', async () => {
    const Tree: v.GenericSchema = v.object({ name: v.string(), child: v.optional(v.lazy(() => Tree)) });
    const schema = v.object({
      flags: v.enum({ On: true, Off: false } as never),
      choice: v.picklist(['a', 1] as never),
      word: v.literal('w'),
      tree: Tree,
      broken: v.lazy(() => {
        throw new Error('not ready');
      }),
      piped: v.pipe(v.string(), v.minLength(1)),
    });
    const { paths } = await generate([route('GET', '/valibot', { schema: { output: schema } })]);
    const out = responseSchema(paths, '/valibot');
    expect(out.properties.flags).toEqual({ type: 'boolean', enum: [true, false] });
    expect(out.properties.choice).toEqual({ enum: ['a', 1] });
    expect(out.properties.word).toEqual({ type: 'string', const: 'w' });
    expect(out.properties.tree.properties.name).toEqual({ type: 'string' });
    expect(out.properties.broken).toEqual({});
    expect(out.properties.piped).toEqual({ type: 'string' });
  });
});
