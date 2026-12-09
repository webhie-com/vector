import { describe, expect, it } from 'bun:test';
import * as v from 'valibot';
import { z } from 'zod';
import { z as z3 } from 'zod/v3';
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

  // @behaviour OAS-034
  it.each([
    'openapi-3.0',
    'draft-2020-12',
    'draft-07',
  ] as const)('%s: introspects zod 3 .nullable() as inner type plus null and preserves requiredness (VEC-146)', async (target) => {
    const is30 = target === 'openapi-3.0';
    const z3Body = z3.object({
      str: z3.string().nullable(),
      num: z3.number().int().nullable(),
      bool: z3.boolean().nullable(),
      lit: z3.literal('active').nullable(),
      enm: z3.enum(['a', 'b']).nullable(),
      arr: z3.array(z3.string()).nullable(),
      obj: z3.object({ x: z3.string() }).nullable(),
      uni: z3.union([z3.string(), z3.number()]).nullable(),
      disc: z3
        .discriminatedUnion('t', [z3.object({ t: z3.literal('x') }), z3.object({ t: z3.literal('y') })])
        .nullable(),
      inter: z3.intersection(z3.object({ a: z3.string() }), z3.object({ b: z3.number() })).nullable(),
      nullOpt: z3.string().nullable().optional(),
      optNull: z3.string().optional().nullable(),
      dfltNull: z3.string().nullable().default(null),
      dfltInner: z3.string().default('x').nullable(),
      catchInner: z3.string().catch('x').nullable(),
      dblNull: z3.string().nullable().nullable(),
      nullOfNull: z3.null().nullable(),
      bareNull: z3.null(),
      anyNull: z3.any().nullable(),
      unknownNull: z3.unknown().nullable(),
      readonlyOpt: z3.string().optional().readonly(),
      brandedOpt: z3.string().optional().brand<'Id'>(),
      effectsOpt: z3
        .string()
        .optional()
        .transform((val) => val),
      arrOfOpt: z3.array(z3.string().optional()),
    });

    const z4ParityBody = z.object({
      str: z.string().nullable(),
      bool: z.boolean().nullable(),
      lit: z.literal('active').nullable(),
      enm: z.enum(['a', 'b']).nullable(),
      arr: z.array(z.string()).nullable(),
      uni: z.union([z.string(), z.number()]).nullable(),
      nullOpt: z.string().nullable().optional(),
      optNull: z.string().optional().nullable(),
      dblNull: z.string().nullable().nullable(),
      anyNull: z.any().nullable(),
      unknownNull: z.unknown().nullable(),
    });

    const routes: RegisteredRouteDefinition[] = [
      {
        method: 'POST',
        path: '/z3',
        options: {
          method: 'POST',
          path: '/z3',
          expose: true,
          schema: {
            input: z3.object({
              query: z3.object({ q: z3.string().nullable(), opt: z3.string().optional().nullable() }),
              body: z3Body,
            }),
            output: {
              200: z3.string().nullable(),
              201: z3.null(),
            },
          },
        },
      },
      {
        method: 'POST',
        path: '/z4',
        options: {
          method: 'POST',
          path: '/z4',
          expose: true,
          schema: {
            input: z.object({ body: z4ParityBody }),
            output: { 200: z.string().nullable() },
          },
        },
      },
    ];

    const result = generateOpenAPIDocument(routes, { target });
    await assertValidOpenAPIDocument(result.document);
    assertOpenAPISemantics(result.document);
    expect(result.warnings).toEqual([]);

    const paths = result.document.paths as Record<string, any>;
    const z3Schema = paths['/z3'].post.requestBody.content['application/json'].schema;
    const z4Schema = paths['/z4'].post.requestBody.content['application/json'].schema;

    for (const key of [
      'str',
      'bool',
      'lit',
      'enm',
      'arr',
      'uni',
      'nullOpt',
      'optNull',
      'dblNull',
      'anyNull',
      'unknownNull',
    ]) {
      expect(z3Schema.properties[key]).toEqual(z4Schema.properties[key]);
    }
    expect(paths['/z3'].post.responses['200'].content['application/json'].schema).toEqual(
      paths['/z4'].post.responses['200'].content['application/json'].schema
    );
    expect(paths['/z3'].post.responses['201'].content['application/json'].schema).toEqual(
      is30 ? { nullable: true } : { type: 'null' }
    );
    expect(z3Schema.properties.bareNull).toEqual(is30 ? { nullable: true } : { type: 'null' });
    expect(z3Schema.properties.nullOfNull).toEqual(
      is30 ? { nullable: true } : { anyOf: [{ type: 'null' }, { type: 'null' }] }
    );
    expect(z3Schema.properties.num).toEqual(
      is30 ? { type: 'number', nullable: true } : { anyOf: [{ type: 'number' }, { type: 'null' }] }
    );
    expect(z3Schema.properties.obj).toEqual(
      is30
        ? {
            type: 'object',
            properties: { x: { type: 'string' } },
            additionalProperties: true,
            required: ['x'],
            nullable: true,
          }
        : {
            anyOf: [
              { type: 'object', properties: { x: { type: 'string' } }, additionalProperties: true, required: ['x'] },
              { type: 'null' },
            ],
          }
    );
    expect(z3Schema.properties.disc).toMatchObject(
      is30 ? { nullable: true, anyOf: expect.any(Array) } : { anyOf: [{ anyOf: expect.any(Array) }, { type: 'null' }] }
    );
    expect(z3Schema.properties.inter).toMatchObject(
      is30 ? { nullable: true, allOf: expect.any(Array) } : { anyOf: [{ allOf: expect.any(Array) }, { type: 'null' }] }
    );

    expect(z3Schema.required).toEqual(
      expect.arrayContaining([
        'str',
        'num',
        'bool',
        'lit',
        'enm',
        'arr',
        'obj',
        'uni',
        'disc',
        'inter',
        'dblNull',
        'nullOfNull',
        'bareNull',
        'anyNull',
        'unknownNull',
        'arrOfOpt',
      ])
    );
    for (const optKey of [
      'nullOpt',
      'optNull',
      'dfltNull',
      'dfltInner',
      'catchInner',
      'readonlyOpt',
      'brandedOpt',
      'effectsOpt',
    ]) {
      expect(z3Schema.required).not.toContain(optKey);
    }

    expect(paths['/z3'].post.parameters).toEqual([
      {
        name: 'q',
        in: 'query',
        required: true,
        schema: is30 ? { type: 'string', nullable: true } : { anyOf: [{ type: 'string' }, { type: 'null' }] },
      },
      {
        name: 'opt',
        in: 'query',
        required: false,
        schema: is30 ? { type: 'string', nullable: true } : { anyOf: [{ type: 'string' }, { type: 'null' }] },
      },
    ]);
  });

  // @behaviour OAS-034
  it('does not confuse nonoptional or non_nullable wrapper kinds with optional or nullable during fallback', async () => {
    const z4Fallback = z.object({
      when: z.date(),
      req: z.string().optional().nonoptional(),
    });
    const valibotSchema = v.object({
      nonOpt: v.nonOptional(v.optional(v.string())),
      nonNull: v.nonNullable(v.string()),
    });

    const routes: RegisteredRouteDefinition[] = [
      {
        method: 'GET',
        path: '/z4-nonopt',
        options: { method: 'GET', path: '/z4-nonopt', expose: true, schema: { output: { 200: z4Fallback as any } } },
      },
      {
        method: 'GET',
        path: '/valibot-non',
        options: {
          method: 'GET',
          path: '/valibot-non',
          expose: true,
          schema: { output: { 200: valibotSchema as any } },
        },
      },
    ];

    const result = generateOpenAPIDocument(routes, { target: 'draft-2020-12' });
    await assertValidOpenAPIDocument(result.document);
    assertOpenAPISemantics(result.document);

    const paths = result.document.paths as Record<string, any>;
    const z4Out = paths['/z4-nonopt'].get.responses['200'].content['application/json'].schema;
    expect(z4Out.required).toEqual(expect.arrayContaining(['when', 'req']));
    expect(z4Out.properties.req).toEqual({ type: 'string' });

    const vOut = paths['/valibot-non'].get.responses['200'].content['application/json'].schema;
    expect(vOut.required).toEqual(expect.arrayContaining(['nonOpt', 'nonNull']));
    expect(vOut.properties.nonOpt).toEqual({ type: 'string' });
    expect(vOut.properties.nonNull).toEqual({ type: 'string' });
  });
});
