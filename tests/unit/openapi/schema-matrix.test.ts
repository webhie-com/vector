import { describe, expect, it } from 'bun:test';
import { type as arktype } from 'arktype';
import * as v from 'valibot';
import { z } from 'zod';
import type { RegisteredRouteDefinition } from '../../../src/core/router';
import { generateOpenAPIDocument } from '../../../src/openapi/generator';
import { assertOpenAPISemantics, assertValidOpenAPIDocument } from '../.././helpers/openapi-assert';

function route(method: string, path: string, schema: Record<string, unknown>): RegisteredRouteDefinition {
  return {
    method,
    path,
    options: {
      method,
      path,
      expose: true,
      schema,
    },
  } as RegisteredRouteDefinition;
}

function outputSchemaOf(document: Record<string, unknown>, path: string, method: string, status: string) {
  return (document.paths as any)[path][method].responses[status].content['application/json'].schema;
}

describe.each(['openapi-3.0', 'draft-2020-12'] as const)('OpenAPI schema matrix (%s)', (target) => {
  const is30 = target === 'openapi-3.0';

  it('zod: recursive lazy schema lifts root self-ref into components', async () => {
    interface NodeShape {
      name: string;
      children: NodeShape[];
    }
    const Node: z.ZodType<NodeShape> = z.object({
      name: z.string(),
      children: z.lazy(() => Node).array(),
    });

    const result = generateOpenAPIDocument([route('GET', '/matrix-zod-recursive', { output: { 200: Node } })], {
      target,
    });

    await assertValidOpenAPIDocument(result.document);
    assertOpenAPISemantics(result.document);

    const responseSchema = outputSchemaOf(result.document, '/matrix-zod-recursive', 'get', '200');
    const components = (result.document.components as any).schemas;
    const selfRef = components.get__matrix_zod_recursive_200;

    expect(selfRef).toBeDefined();
    const expectedItemRef = is30
      ? { allOf: [{ $ref: '#/components/schemas/get__matrix_zod_recursive_200' }] }
      : { $ref: '#/components/schemas/get__matrix_zod_recursive_200' };
    expect(responseSchema.properties.children.items).toEqual(expectedItemRef);
    expect(selfRef.properties.children.items).toEqual(expectedItemRef);
  });

  it('zod: reused .meta({id}) schema is lifted once into components.schemas.User', async () => {
    const User = z.object({ name: z.string() }).meta({ id: 'User' });
    const Wrapper = z.object({ user: User, admin: User });

    const result = generateOpenAPIDocument(
      [
        route('GET', '/matrix-zod-user-a', { output: { 200: Wrapper } }),
        route('GET', '/matrix-zod-user-b', { output: { 200: Wrapper } }),
      ],
      { target }
    );

    await assertValidOpenAPIDocument(result.document);
    assertOpenAPISemantics(result.document);

    const components = (result.document.components as any).schemas;
    expect(components.User).toBeDefined();
    expect(components.User_2).toBeUndefined();
    expect(Object.keys(components).filter((name) => name.startsWith('User'))).toEqual(['User']);
    expect(components.User.properties.name.type).toBe('string');
    expect(components.User.id).toBeUndefined();
    expect(components.User.$id).toBeUndefined();

    const responseSchema = outputSchemaOf(result.document, '/matrix-zod-user-a', 'get', '200');
    expect(responseSchema.properties.user).toEqual({ $ref: '#/components/schemas/User' });
    expect(responseSchema.properties.admin).toEqual({ $ref: '#/components/schemas/User' });
  });

  it('arktype: scope cycle route stays valid (converter or fallback path)', async () => {
    const scope = arktype.scope({ node: { name: 'string', 'children?': 'node[]' } } as never);
    const node = (scope as any).node ?? scope;

    const result = generateOpenAPIDocument([route('GET', '/matrix-ark-scope', { output: { 200: node } })], {
      target,
    });

    await assertValidOpenAPIDocument(result.document);
    assertOpenAPISemantics(result.document);

    const response = (result.document.paths as any)['/matrix-ark-scope'].get.responses['200'];
    expect(response.description).toBe('OK');
  });

  it('valibot: nullable, tuple and literal produce valid shapes', async () => {
    const outputSchema = v.object({
      maybe: v.nullable(v.string()),
      pair: v.tuple([v.string(), v.number()]),
      kind: v.literal('exact'),
    });

    const result = generateOpenAPIDocument(
      [route('POST', '/matrix-valibot-shapes', { output: { 200: outputSchema } })],
      {
        target,
      }
    );

    await assertValidOpenAPIDocument(result.document);
    assertOpenAPISemantics(result.document);

    const responseSchema = outputSchemaOf(result.document, '/matrix-valibot-shapes', 'post', '200');

    if (is30) {
      expect(responseSchema.properties.maybe.nullable).toBe(true);
      expect(responseSchema.properties.maybe.type).toBe('string');
      expect(responseSchema.properties.maybe.anyOf).toBeUndefined();
      expect(responseSchema.properties.pair.type).toBe('array');
      expect(responseSchema.properties.pair.prefixItems).toBeUndefined();
      expect(responseSchema.properties.pair.items).toEqual({
        anyOf: [{ type: 'string' }, { type: 'number' }],
      });
      expect(responseSchema.properties.pair.minItems).toBe(2);
      expect(responseSchema.properties.pair.maxItems).toBe(2);
      expect(responseSchema.properties.kind.const).toBeUndefined();
      expect(responseSchema.properties.kind.enum).toEqual(['exact']);
    } else {
      expect(responseSchema.properties.maybe.anyOf).toEqual([{ type: 'string' }, { type: 'null' }]);
      expect(responseSchema.properties.pair.prefixItems).toEqual([{ type: 'string' }, { type: 'number' }]);
      expect(responseSchema.properties.kind.const).toBe('exact');
    }
  });

  it('arktype: string | null yields nullable on 3.0 and anyOf on 3.1', async () => {
    const schema = arktype({ maybe: 'string|null' });

    const result = generateOpenAPIDocument([route('GET', '/matrix-ark-nullable', { output: { 200: schema } })], {
      target,
    });

    await assertValidOpenAPIDocument(result.document);
    assertOpenAPISemantics(result.document);

    const responseSchema = outputSchemaOf(result.document, '/matrix-ark-nullable', 'get', '200');

    if (is30) {
      expect(responseSchema.properties.maybe.nullable).toBe(true);
      expect(responseSchema.properties.maybe.type).toBe('string');
      expect(responseSchema.properties.maybe.anyOf).toBeUndefined();
      expect(result.warnings.some((warning) => warning.includes('using draft-07 conversion output'))).toBe(true);
    } else {
      expect(responseSchema.properties.maybe.anyOf).toEqual([{ type: 'string' }, { type: 'null' }]);
    }
  });

  it('zod: falls back date/custom to OpenAPI-safe shapes on converter throw', async () => {
    const schema = z.object({
      createdAt: z.date(),
      metadata: z.custom<unknown>(),
    });

    const result = generateOpenAPIDocument([route('GET', '/matrix-zod', { output: { 200: schema } })], { target });
    await assertValidOpenAPIDocument(result.document);
    assertOpenAPISemantics(result.document);

    const responseSchema = outputSchemaOf(result.document, '/matrix-zod', 'get', '200');
    expect(responseSchema.properties.createdAt.type).toBe('string');
    expect(responseSchema.properties.createdAt.format).toBe('date-time');
    expect(responseSchema.properties.metadata.type).toBe('object');
    expect(responseSchema.properties.metadata.additionalProperties).toBe(true);
  });

  it('valibot: builds fallback schemas when jsonSchema converters are unavailable', async () => {
    const outputSchema = v.object({
      createdAt: v.date(),
      status: v.picklist(['NEW', 'ACTIVE']),
      maybe: v.nullable(v.string()),
      metadata: v.custom(() => true),
    });
    const inputSchema = v.object({
      body: outputSchema,
    });

    const result = generateOpenAPIDocument(
      [route('POST', '/matrix-valibot', { input: inputSchema, output: { 200: outputSchema } })],
      { target }
    );
    await assertValidOpenAPIDocument(result.document);
    assertOpenAPISemantics(result.document);

    const operation = (result.document.paths as any)['/matrix-valibot'].post;
    expect(operation).toBeDefined();
    expect(operation.requestBody.content['application/json'].schema.properties.createdAt.format).toBe('date-time');
    expect(operation.requestBody.content['application/json'].schema.properties.status.enum).toEqual(
      expect.arrayContaining(['NEW', 'ACTIVE'])
    );
    if (is30) {
      expect(operation.requestBody.content['application/json'].schema.properties.maybe.nullable).toBe(true);
    } else {
      expect(operation.requestBody.content['application/json'].schema.properties.maybe.anyOf).toBeDefined();
    }
    expect(operation.responses['200'].content['application/json'].schema.properties.metadata.type).toBe('object');
  });

  it('zod: preserves enum values in fallback path', async () => {
    const schema = z.object({
      createdAt: z.date(),
      status: z.enum(['NEW', 'ACTIVE']),
    });

    const result = generateOpenAPIDocument([route('GET', '/matrix-zod-enum', { output: { 200: schema } })], {
      target,
    });
    await assertValidOpenAPIDocument(result.document);
    assertOpenAPISemantics(result.document);

    const responseSchema = outputSchemaOf(result.document, '/matrix-zod-enum', 'get', '200');
    expect(responseSchema.properties.status.type).toBe('string');
    expect(responseSchema.properties.status.enum).toEqual(expect.arrayContaining(['NEW', 'ACTIVE']));
  });

  it('matrix: emits operation docs and status descriptions across zod/valibot/arktype routes', async () => {
    const zodSchema = z.object({
      id: z.string().describe('Zod id field'),
    });
    const valibotSchema = v.object({
      // @ts-expect-error -- test deliberately passes (description, schema): valibot v1 types declare a
      // 1-arg pipe action, but the runtime ignores the extra schema arg and the generator reads
      // the entry's `description` string. Kept to preserve exact runtime behavior.
      id: v.description('Valibot id field', v.string()),
    });
    const arktypeSchema = arktype({
      id: 'string',
    });

    const result = generateOpenAPIDocument(
      [
        route('POST', '/matrix-docs-zod', {
          summary: 'Create Zod Thing',
          description: 'Creates an entity using Zod schema.',
          output: { 201: zodSchema, 404: zodSchema },
        }),
        route('POST', '/matrix-docs-valibot', {
          summary: 'Create Valibot Thing',
          descrition: 'Creates an entity using Valibot schema.',
          output: { 201: valibotSchema, 429: valibotSchema },
        }),
        route('POST', '/matrix-docs-arktype', {
          summary: 'Create ArkType Thing',
          description: 'Creates an entity using ArkType schema.',
          output: { 202: arktypeSchema, 503: arktypeSchema },
        }),
      ],
      { target }
    );
    await assertValidOpenAPIDocument(result.document);
    assertOpenAPISemantics(result.document);

    const paths = result.document.paths as Record<string, any>;

    const zodOp = paths['/matrix-docs-zod'].post;
    expect(zodOp.summary).toBe('Create Zod Thing');
    expect(zodOp.description).toBe('Creates an entity using Zod schema.');
    expect(zodOp.responses['201'].description).toBe('Created');
    expect(zodOp.responses['404'].description).toBe('Not Found');
    expect(zodOp.responses['201'].content['application/json'].schema.properties.id.description).toBe('Zod id field');

    const valibotOp = paths['/matrix-docs-valibot'].post;
    expect(valibotOp.summary).toBe('Create Valibot Thing');
    expect(valibotOp.description).toBe('Creates an entity using Valibot schema.');
    expect(valibotOp.responses['201'].description).toBe('Created');
    expect(valibotOp.responses['429'].description).toBe('Too Many Requests');
    // Current valibot conversion path does not preserve field descriptions.
    expect(valibotOp.responses['201'].content['application/json'].schema.properties.id.description).toBeUndefined();

    const arktypeOp = paths['/matrix-docs-arktype'].post;
    expect(arktypeOp.summary).toBe('Create ArkType Thing');
    expect(arktypeOp.description).toBe('Creates an entity using ArkType schema.');
    expect(arktypeOp.responses['202'].description).toBe('Accepted');
    expect(arktypeOp.responses['503'].description).toBe('Service Unavailable');
  });

  it(`openapi version label is ${is30 ? '3.0.3' : '3.1.0'}`, () => {
    const result = generateOpenAPIDocument([route('GET', '/matrix-version', { output: { 200: z.object({}) } })], {
      target,
    });
    expect(result.document.openapi).toBe(is30 ? '3.0.3' : '3.1.0');
  });
});

describe('OpenAPI schema matrix (cross-target)', () => {
  it('arktype: keeps equivalent schema shape between openapi-3.0 fallback and draft-07 target', () => {
    const schema = arktype({
      status: '"NEW"|"ACTIVE"',
      maybe: 'string|null',
    });

    const routes = [route('GET', '/matrix-ark-equivalence', { output: { 200: schema } })];

    const openapiResult = generateOpenAPIDocument(routes, { target: 'openapi-3.0' });
    const draftResult = generateOpenAPIDocument(routes, { target: 'draft-07' });

    const openapiSchema = outputSchemaOf(openapiResult.document, '/matrix-ark-equivalence', 'get', '200');
    const draftSchema = outputSchemaOf(draftResult.document, '/matrix-ark-equivalence', 'get', '200');

    expect(openapiSchema.properties.status.enum).toEqual(draftSchema.properties.status.enum);
    expect(openapiSchema.properties.maybe.type).toBe('string');
    expect(openapiSchema.properties.maybe.nullable).toBe(true);
    expect(draftSchema.properties.maybe.anyOf).toEqual([{ type: 'string' }, { type: 'null' }]);
  });
});
