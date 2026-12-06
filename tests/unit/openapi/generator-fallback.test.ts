import { describe, expect, it } from 'bun:test';
import { z } from 'zod';
import type { RegisteredRouteDefinition } from '../../../src/core/router';
import { generateOpenAPIDocument } from '../../../src/openapi/generator';
import { assertOpenAPISemantics, assertValidOpenAPIDocument } from '../../helpers/openapi-assert';

describe('OpenAPI generator', () => {
  it('adds warning when json schema conversion throws', () => {
    const throwingSchema = {
      '~standard': {
        version: 1 as const,
        vendor: 'test',
        validate: async (value: unknown) => ({ value }),
        jsonSchema: {
          input: () => {
            throw new Error('not supported');
          },
          output: () => ({ type: 'object' }),
        },
      },
    };

    const routes: RegisteredRouteDefinition[] = [
      {
        method: 'POST',
        path: '/broken',
        options: {
          method: 'POST',
          path: '/broken',
          expose: true,
          schema: { input: throwingSchema as any },
        },
      },
    ];

    const result = generateOpenAPIDocument(routes, {
      target: 'openapi-3.0',
    });

    expect(result.warnings.length).toBeGreaterThan(0);
    const paths = result.document.paths as Record<string, any>;
    expect(paths['/broken']).toBeDefined();
    expect(paths['/broken'].post.tags).toEqual(['broken']);
  });

  it('falls back z.date() fields to string date-time when converter throws', () => {
    const outputSchema = z.object({
      createdAt: z.date(),
      id: z.string(),
    });

    const routes: RegisteredRouteDefinition[] = [
      {
        method: 'GET',
        path: '/with-date',
        options: {
          method: 'GET',
          path: '/with-date',
          expose: true,
          schema: {
            output: {
              200: outputSchema as any,
            },
          },
        },
      },
    ];

    const result = generateOpenAPIDocument(routes, {
      target: 'openapi-3.0',
    });

    const paths = result.document.paths as Record<string, any>;
    const responseSchema = paths['/with-date'].get.responses['200'].content['application/json'].schema;
    expect(responseSchema.properties.createdAt.type).toBe('string');
    expect(responseSchema.properties.createdAt.format).toBe('date-time');
  });

  it('falls back z.custom() fields to permissive object when converter throws', () => {
    const outputSchema = z.object({
      metadata: z.custom<unknown>(),
    });

    const routes: RegisteredRouteDefinition[] = [
      {
        method: 'GET',
        path: '/with-custom',
        options: {
          method: 'GET',
          path: '/with-custom',
          expose: true,
          schema: {
            output: {
              200: outputSchema as any,
            },
          },
        },
      },
    ];

    const result = generateOpenAPIDocument(routes, {
      target: 'openapi-3.0',
    });

    const paths = result.document.paths as Record<string, any>;
    const responseSchema = paths['/with-custom'].get.responses['200'].content['application/json'].schema;
    expect(responseSchema.properties.metadata.type).toBe('object');
    expect(responseSchema.properties.metadata.additionalProperties).toBe(true);
  });

  it('falls back to {} for unknown non-zod converter failures', () => {
    const unknownSchema = {
      '~standard': {
        version: 1 as const,
        vendor: 'custom-lib',
        validate: async (value: unknown) => ({ value }),
        jsonSchema: {
          input: () => {
            throw new Error('unsupported type in custom lib');
          },
          output: () => {
            throw new Error('unsupported type in custom lib');
          },
        },
      },
    };

    const routes: RegisteredRouteDefinition[] = [
      {
        method: 'POST',
        path: '/unknown-fallback',
        options: {
          method: 'POST',
          path: '/unknown-fallback',
          expose: true,
          schema: {
            input: unknownSchema as any,
            output: {
              200: unknownSchema as any,
            },
          },
        },
      },
    ];

    const result = generateOpenAPIDocument(routes, {
      target: 'openapi-3.0',
    });

    const paths = result.document.paths as Record<string, any>;
    expect(paths['/unknown-fallback'].post.requestBody).toBeUndefined();
    expect(paths['/unknown-fallback'].post.responses['200'].content['application/json'].schema).toEqual({});
    expect(result.warnings.length).toBeGreaterThan(0);
  });

  it('maps nested date/custom fields inside arrays and objects during fallback', () => {
    const outputSchema = z.object({
      events: z.array(
        z.object({
          at: z.date(),
          payload: z.custom<unknown>(),
        })
      ),
    });

    const routes: RegisteredRouteDefinition[] = [
      {
        method: 'GET',
        path: '/nested-fallback',
        options: {
          method: 'GET',
          path: '/nested-fallback',
          expose: true,
          schema: {
            output: { 200: outputSchema as any },
          },
        },
      },
    ];

    const result = generateOpenAPIDocument(routes, {
      target: 'openapi-3.0',
    });

    const paths = result.document.paths as Record<string, any>;
    const schema = paths['/nested-fallback'].get.responses['200'].content['application/json'].schema;
    const eventItem = schema.properties.events.items;
    expect(eventItem.properties.at.type).toBe('string');
    expect(eventItem.properties.at.format).toBe('date-time');
    expect(eventItem.properties.payload.type).toBe('object');
    expect(eventItem.properties.payload.additionalProperties).toBe(true);
  });

  it('preserves required vs optional fields in fallback object schemas', () => {
    const outputSchema = z.object({
      id: z.string(),
      createdAt: z.date(),
      note: z.string().optional(),
    });

    const routes: RegisteredRouteDefinition[] = [
      {
        method: 'GET',
        path: '/required-optional',
        options: {
          method: 'GET',
          path: '/required-optional',
          expose: true,
          schema: {
            output: { 200: outputSchema as any },
          },
        },
      },
    ];

    const result = generateOpenAPIDocument(routes, {
      target: 'openapi-3.0',
    });

    const paths = result.document.paths as Record<string, any>;
    const schema = paths['/required-optional'].get.responses['200'].content['application/json'].schema;
    expect(schema.required).toEqual(expect.arrayContaining(['id', 'createdAt']));
    expect(schema.required).not.toContain('note');
  });

  it('falls back for input schema and still emits requestBody', () => {
    const inputSchema = z.object({
      body: z.object({
        createdAt: z.date(),
        metadata: z.custom<unknown>().optional(),
      }),
    });

    const routes: RegisteredRouteDefinition[] = [
      {
        method: 'POST',
        path: '/input-fallback',
        options: {
          method: 'POST',
          path: '/input-fallback',
          expose: true,
          schema: {
            input: inputSchema as any,
          },
        },
      },
    ];

    const result = generateOpenAPIDocument(routes, {
      target: 'openapi-3.0',
    });

    const paths = result.document.paths as Record<string, any>;
    const reqSchema = paths['/input-fallback'].post.requestBody.content['application/json'].schema;
    expect(reqSchema.properties.createdAt.type).toBe('string');
    expect(reqSchema.properties.createdAt.format).toBe('date-time');
    expect(reqSchema.properties.metadata.type).toBe('object');
    expect(reqSchema.properties.metadata.additionalProperties).toBe(true);
  });

  it('preserves shared DAG sibling sub-schemas during fallback introspection while breaking true cycles', async () => {
    const Id = z.string();
    const sharedDagSchema = z.object({
      userId: Id,
      orgId: Id,
      createdAt: z.date(),
    });

    interface CyclicNode {
      id: string;
      at: Date;
      next?: CyclicNode;
    }
    const Cyclic: z.ZodType<CyclicNode> = z.object({
      id: z.string(),
      at: z.date(),
      next: z.lazy(() => Cyclic).optional(),
    });

    const routes: RegisteredRouteDefinition[] = [
      {
        method: 'GET',
        path: '/dag-fallback',
        options: {
          method: 'GET',
          path: '/dag-fallback',
          expose: true,
          schema: { output: { 200: sharedDagSchema as any } },
        },
      },
      {
        method: 'GET',
        path: '/cyclic-fallback',
        options: {
          method: 'GET',
          path: '/cyclic-fallback',
          expose: true,
          schema: { output: { 200: Cyclic as any } },
        },
      },
    ];

    const result = generateOpenAPIDocument(routes, { target: 'openapi-3.0' });
    await assertValidOpenAPIDocument(result.document);
    assertOpenAPISemantics(result.document);

    const dagSchema = (result.document.paths as any)['/dag-fallback'].get.responses['200'].content['application/json']
      .schema;
    expect(dagSchema.properties.userId).toEqual({ type: 'string' });
    expect(dagSchema.properties.orgId).toEqual({ type: 'string' });
    expect(dagSchema.properties.createdAt).toEqual({ type: 'string', format: 'date-time' });

    const cyclicSchema = (result.document.paths as any)['/cyclic-fallback'].get.responses['200'].content[
      'application/json'
    ].schema;
    expect(cyclicSchema.properties.id).toEqual({ type: 'string' });
    expect(cyclicSchema.properties.at).toEqual({ type: 'string', format: 'date-time' });
    expect(cyclicSchema.properties.next).toEqual({});
  });

  it('introspects callable validator functions in fallback path', async () => {
    const callableSchema = Object.assign(() => ({}), {
      _def: {
        typeName: 'ZodObject',
        shape: {
          title: { _def: { typeName: 'ZodString' } },
        },
      },
      '~standard': {
        version: 1 as const,
        vendor: 'callable-test',
        validate: async (value: unknown) => ({ value }),
      },
    });

    const routes: RegisteredRouteDefinition[] = [
      {
        method: 'GET',
        path: '/callable-fallback',
        options: {
          method: 'GET',
          path: '/callable-fallback',
          expose: true,
          schema: { output: callableSchema as any },
        },
      },
    ];

    const result = generateOpenAPIDocument(routes, { target: 'openapi-3.0' });
    await assertValidOpenAPIDocument(result.document);
    const schema = (result.document.paths as any)['/callable-fallback'].get.responses['200'].content['application/json']
      .schema;
    expect(schema.type).toBe('object');
    expect(schema.properties.title).toEqual({ type: 'string' });
  });

  it('falls back to draft-07 then draft-2020-12 on openapi-3.0 conversion failure regardless of error wording', async () => {
    const draft07Only = {
      '~standard': {
        version: 1 as const,
        vendor: 'custom-draft07',
        validate: async (value: unknown) => ({ value }),
        jsonSchema: {
          input: ({ target }: { target: string }) => {
            if (target !== 'draft-07') throw new Error('boom: unknown format');
            return { type: 'object', properties: { query: { type: 'object', properties: { q: { const: 'ok' } } } } };
          },
          output: ({ target }: { target: string }) => {
            if (target !== 'draft-07') throw new Error('boom: unknown format');
            return { type: 'object', properties: { ok: { const: true } } };
          },
        },
      },
    };

    const draft2020Only = {
      '~standard': {
        version: 1 as const,
        vendor: 'custom-2020',
        validate: async (value: unknown) => ({ value }),
        jsonSchema: {
          input: ({ target }: { target: string }) => {
            if (target !== 'draft-2020-12') throw new Error('completely custom message');
            return { type: 'object', properties: { body: { type: 'array', prefixItems: [{ type: 'string' }] } } };
          },
          output: ({ target }: { target: string }) => {
            if (target !== 'draft-2020-12') throw new Error('completely custom message');
            return { type: 'object', properties: { maybe: { type: ['string', 'null'] } } };
          },
        },
      },
    };

    const routes: RegisteredRouteDefinition[] = [
      {
        method: 'GET',
        path: '/alt-draft07',
        options: {
          method: 'GET',
          path: '/alt-draft07',
          expose: true,
          schema: { input: draft07Only as any, output: { 200: draft07Only as any } },
        },
      },
      {
        method: 'POST',
        path: '/alt-2020',
        options: {
          method: 'POST',
          path: '/alt-2020',
          expose: true,
          schema: { input: draft2020Only as any, output: { 200: draft2020Only as any } },
        },
      },
    ];

    const result = generateOpenAPIDocument(routes, { target: 'openapi-3.0' });
    await assertValidOpenAPIDocument(result.document);
    assertOpenAPISemantics(result.document);

    const paths = result.document.paths as Record<string, any>;
    expect(paths['/alt-draft07'].get.parameters).toEqual([
      expect.objectContaining({ name: 'q', in: 'query', schema: { enum: ['ok'] } }),
    ]);
    expect(paths['/alt-draft07'].get.responses['200'].content['application/json'].schema.properties.ok).toEqual({
      enum: [true],
    });
    expect(paths['/alt-2020'].post.requestBody.content['application/json'].schema).toEqual({
      type: 'array',
      items: { type: 'string' },
      minItems: 1,
      maxItems: 1,
    });
    expect(paths['/alt-2020'].post.responses['200'].content['application/json'].schema.properties.maybe).toEqual({
      type: 'string',
      nullable: true,
    });
    expect(result.warnings.some((w) => w.includes('using draft-07 conversion output'))).toBe(true);
    expect(result.warnings.some((w) => w.includes('using draft-2020-12 conversion output'))).toBe(true);
  });
});
