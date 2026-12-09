import { describe, expect, it, test } from 'bun:test';
import { type as arktype } from 'arktype';
import { z } from 'zod';
import type { RegisteredRouteDefinition } from '../../../src/core/router';
import { generateOpenAPIDocument } from '../../../src/openapi/generator';
import { assertOpenAPISemantics, assertValidOpenAPIDocument } from '../../helpers/openapi-assert';

function schemaWithJson(input: Record<string, unknown>, output?: Record<string, unknown>) {
  return {
    '~standard': {
      version: 1 as const,
      vendor: 'test',
      validate: async (value: unknown) => ({ value }),
      jsonSchema: {
        input: () => input,
        output: () => output || input,
      },
    },
  };
}

describe('OpenAPI generator', () => {
  it('generates parameters/requestBody/responses from route schemas', () => {
    const inputSchema = schemaWithJson({
      type: 'object',
      required: ['body'],
      properties: {
        params: {
          type: 'object',
          required: ['id'],
          properties: {
            id: { type: 'string' },
          },
        },
        query: {
          type: 'object',
          properties: {
            search: { type: 'string' },
          },
        },
        body: {
          type: 'object',
          properties: {
            name: { type: 'string' },
          },
        },
      },
    });

    const outputSchema = schemaWithJson(
      { type: 'object' },
      {
        type: 'object',
        properties: {
          id: { type: 'string' },
        },
      }
    );

    const routes: RegisteredRouteDefinition[] = [
      {
        method: 'POST',
        path: '/users/:id',
        options: {
          method: 'POST',
          path: '/users/:id',
          expose: true,
          schema: {
            input: inputSchema as any,
            output: { 201: outputSchema as any },
          },
        },
      },
    ];

    const result = generateOpenAPIDocument(routes, {
      target: 'openapi-3.0',
      info: { title: 'Test API', version: '1.0.0' },
    });

    expect(result.warnings.length).toBe(0);
    const paths = result.document.paths as Record<string, any>;
    expect(paths['/users/{id}']).toBeDefined();
    expect(paths['/users/{id}'].post).toBeDefined();

    const operation = paths['/users/{id}'].post;
    expect(operation.parameters).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ name: 'id', in: 'path', required: true }),
        expect.objectContaining({ name: 'search', in: 'query' }),
      ])
    );
    expect(operation.requestBody).toBeDefined();
    expect(operation.responses['201']).toBeDefined();
    expect(operation.responses['201'].content['application/json'].schema).toEqual(
      expect.objectContaining({
        type: 'object',
      })
    );
  });

  it('keeps routes when schema conversion is unavailable', () => {
    const routes: RegisteredRouteDefinition[] = [
      {
        method: 'GET',
        path: '/health',
        options: {
          method: 'GET',
          path: '/health',
          expose: true,
          schema: {
            input: {
              '~standard': {
                version: 1 as const,
                vendor: 'test',
                validate: async (value: unknown) => ({ value }),
              },
            } as any,
          },
        },
      },
    ];

    const result = generateOpenAPIDocument(routes, {
      target: 'openapi-3.0',
    });

    const paths = result.document.paths as Record<string, any>;
    expect(paths['/health']).toBeDefined();
    expect(paths['/health'].get.responses['200']).toBeDefined();
  });

  it('includes routes with no schema definition', () => {
    const routes: RegisteredRouteDefinition[] = [
      {
        method: 'GET',
        path: '/public',
        options: {
          method: 'GET',
          path: '/public',
          expose: true,
        },
      },
    ];

    const result = generateOpenAPIDocument(routes, {
      target: 'openapi-3.0',
    });

    const paths = result.document.paths as Record<string, any>;
    expect(paths['/public']).toBeDefined();
    expect(paths['/public'].get.responses['200']).toBeDefined();
  });

  it('supports schema.output shorthand without status codes', () => {
    const outputSchema = schemaWithJson(
      { type: 'object' },
      {
        type: 'object',
        properties: {
          id: { type: 'string' },
        },
      }
    );

    const routes: RegisteredRouteDefinition[] = [
      {
        method: 'GET',
        path: '/short-output',
        options: {
          method: 'GET',
          path: '/short-output',
          expose: true,
          schema: {
            output: outputSchema as any,
          },
        },
      },
    ];

    const result = generateOpenAPIDocument(routes, {
      target: 'openapi-3.0',
    });

    const paths = result.document.paths as Record<string, any>;
    expect(paths['/short-output']).toBeDefined();
    expect(paths['/short-output'].get.responses['200']).toBeDefined();
    expect(paths['/short-output'].get.responses['200'].content['application/json'].schema).toEqual(
      expect.objectContaining({ type: 'object' })
    );
    expect(paths['/short-output'].get.tags).toEqual(['short-output']);
  });

  it('sets operation.deprecated when the route is marked deprecated', () => {
    const routes: RegisteredRouteDefinition[] = [
      {
        method: 'GET',
        path: '/legacy-endpoint',
        options: {
          method: 'GET',
          path: '/legacy-endpoint',
          expose: true,
          deprecated: true,
        },
      },
      {
        method: 'GET',
        path: '/active-endpoint',
        options: {
          method: 'GET',
          path: '/active-endpoint',
          expose: true,
        },
      },
    ];

    const result = generateOpenAPIDocument(routes, {
      target: 'openapi-3.0',
    });

    const paths = result.document.paths as Record<string, any>;
    expect(paths['/legacy-endpoint'].get.deprecated).toBe(true);
    expect(paths['/active-endpoint'].get.deprecated).toBeUndefined();
  });

  it('emits operation summary and description from route schema docs', () => {
    const routes: RegisteredRouteDefinition[] = [
      {
        method: 'GET',
        path: '/with-docs',
        options: {
          method: 'GET',
          path: '/with-docs',
          expose: true,
          schema: {
            summary: 'Get docs route',
            description: 'Returns the route used to verify OpenAPI operation docs text.',
          },
        },
      },
    ];

    const result = generateOpenAPIDocument(routes, {
      target: 'openapi-3.0',
    });

    const paths = result.document.paths as Record<string, any>;
    expect(paths['/with-docs'].get.summary).toBe('Get docs route');
    expect(paths['/with-docs'].get.description).toBe('Returns the route used to verify OpenAPI operation docs text.');
  });

  it('supports schema.descrition alias for operation description', () => {
    const routes: RegisteredRouteDefinition[] = [
      {
        method: 'GET',
        path: '/with-descrition',
        options: {
          method: 'GET',
          path: '/with-descrition',
          expose: true,
          schema: {
            descrition: 'Alias spelling should still populate operation description.',
          },
        },
      },
    ];

    const result = generateOpenAPIDocument(routes, {
      target: 'openapi-3.0',
    });

    const paths = result.document.paths as Record<string, any>;
    expect(paths['/with-descrition'].get.description).toBe(
      'Alias spelling should still populate operation description.'
    );
  });

  it('falls back operation docs from input schema title/description', () => {
    const inputSchema = schemaWithJson({
      type: 'object',
      title: 'Create Widget',
      description: 'Creates a widget from the request payload.',
      properties: {
        body: {
          type: 'object',
          properties: {
            name: { type: 'string' },
          },
        },
      },
    });

    const routes: RegisteredRouteDefinition[] = [
      {
        method: 'POST',
        path: '/widgets',
        options: {
          method: 'POST',
          path: '/widgets',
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
    expect(paths['/widgets'].post.summary).toBe('Create Widget');
    expect(paths['/widgets'].post.description).toBe('Creates a widget from the request payload.');
  });

  it('supports callable ArkType schema shorthand on schema.output', async () => {
    const outputSchema = arktype({
      id: 'string',
      status: '"active" | null',
    });

    const routes: RegisteredRouteDefinition[] = [
      {
        method: 'GET',
        path: '/ark-shorthand',
        options: {
          method: 'GET',
          path: '/ark-shorthand',
          expose: true,
          schema: {
            output: outputSchema as any,
          },
        },
      },
    ];

    const result = generateOpenAPIDocument(routes, { target: 'openapi-3.0' });
    await assertValidOpenAPIDocument(result.document);
    assertOpenAPISemantics(result.document);

    const responseSchema = (result.document.paths as any)['/ark-shorthand'].get.responses['200'].content[
      'application/json'
    ].schema;
    expect(responseSchema.type).toBe('object');
    expect(responseSchema.properties.id).toEqual({ type: 'string' });
    expect(responseSchema.properties.status).toEqual({ enum: ['active'], nullable: true });
  });

  it('resolves shared $ref and allOf parameter sections for params, query, headers, and cookies', async () => {
    const SharedParams = z.object({ id: z.string() }).meta({ id: 'SharedParams' });
    const SharedQuery = z.object({ page: z.number(), search: z.string().optional() }).meta({ id: 'SharedQuery' });
    const SharedHeaders = z.object({ 'x-tenant': z.string() }).meta({ id: 'SharedHeaders' });
    const SharedCookies = z.object({ session: z.string() }).meta({ id: 'SharedCookies' });

    const zodInput = z.object({
      params: SharedParams,
      query: SharedQuery.and(z.object({ sort: z.string() })),
      headers: SharedHeaders,
      cookies: SharedCookies,
    });

    const rawRefInput = schemaWithJson({
      type: 'object',
      required: ['query', 'headers'],
      properties: {
        query: {
          allOf: [{ $ref: '#/$defs/Paging' }, { $ref: '#/$defs/Filter' }],
        },
        headers: { $ref: '#/$defs/TraceHeaders' },
      },
      $defs: {
        Paging: {
          $id: 'Paging',
          type: 'object',
          required: ['limit'],
          properties: { limit: { type: 'integer' } },
        },
        Filter: {
          $id: 'Filter',
          type: 'object',
          properties: { tag: { type: 'string' } },
        },
        TraceHeaders: {
          $id: 'TraceHeaders',
          type: 'object',
          required: ['x-request-id'],
          properties: { 'x-request-id': { type: 'string' } },
        },
      },
    });

    const routes: RegisteredRouteDefinition[] = [
      {
        method: 'GET',
        path: '/items/:id',
        options: {
          method: 'GET',
          path: '/items/:id',
          expose: true,
          schema: { input: zodInput as any },
        },
      },
      {
        method: 'GET',
        path: '/raw-ref-params',
        options: {
          method: 'GET',
          path: '/raw-ref-params',
          expose: true,
          schema: { input: rawRefInput as any },
        },
      },
    ];

    const result30 = generateOpenAPIDocument(routes, { target: 'openapi-3.0' });
    await assertValidOpenAPIDocument(result30.document);
    assertOpenAPISemantics(result30.document);

    const itemParams = (result30.document.paths as any)['/items/{id}'].get.parameters;
    expect(itemParams).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ name: 'id', in: 'path', required: true }),
        expect.objectContaining({ name: 'page', in: 'query', required: true }),
        expect.objectContaining({ name: 'search', in: 'query', required: false }),
        expect.objectContaining({ name: 'sort', in: 'query', required: true }),
        expect.objectContaining({ name: 'x-tenant', in: 'header', required: true }),
        expect.objectContaining({ name: 'session', in: 'cookie', required: true }),
      ])
    );

    const rawParams = (result30.document.paths as any)['/raw-ref-params'].get.parameters;
    expect(rawParams).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ name: 'limit', in: 'query', required: true }),
        expect.objectContaining({ name: 'tag', in: 'query', required: false }),
        expect.objectContaining({ name: 'x-request-id', in: 'header', required: true }),
      ])
    );

    const result31 = generateOpenAPIDocument(routes, { target: 'draft-2020-12' });
    await assertValidOpenAPIDocument(result31.document);
    assertOpenAPISemantics(result31.document);
  });
});

describe('discriminator mappings in converter output (VEC-124)', () => {
  // VEC-124: `$defs` / `definitions` are lifted into `components.schemas` and both `$ref`s and
  // `discriminator.mapping` values naming them are rewritten to `#/components/schemas/<name>`.
  // One case per `$defs` key and target, validating every emitted document with @seriousme/openapi-schema-validator.
  for (const [defsKey, target] of [
    ['$defs', 'draft-2020-12'],
    ['$defs', 'openapi-3.0'],
    ['definitions', 'draft-2020-12'],
    ['definitions', 'draft-07'],
    ['definitions', 'openapi-3.0'],
  ] as const) {
    // Not in the spec: the docs don't describe lifting `$defs` into components, but a mapping left pointing at them dangles.
    test(`mapping values follow the schemas they name into components (${defsKey}, ${target}) (VEC-124)`, async () => {
      const pets = schemaWithJson({
        oneOf: [{ $ref: `#/${defsKey}/Cat` }, { $ref: `#/${defsKey}/Dog` }],
        discriminator: { propertyName: 'kind', mapping: { cat: `#/${defsKey}/Cat`, dog: `#/${defsKey}/Dog` } },
        [defsKey]: {
          Cat: { type: 'object', properties: { kind: { type: 'string', enum: ['cat'] } }, required: ['kind'] },
          Dog: { type: 'object', properties: { kind: { type: 'string', enum: ['dog'] } }, required: ['kind'] },
        },
      });
      const route = {
        method: 'GET',
        path: '/pets',
        options: { method: 'GET', path: '/pets', expose: true, schema: { output: { 200: pets } } },
      } as RegisteredRouteDefinition;
      const { document, warnings } = generateOpenAPIDocument([route], { target });
      await assertValidOpenAPIDocument(document);
      assertOpenAPISemantics(document);
      expect(warnings).toEqual([]);
      const schema = (document.paths as any)['/pets'].get.responses['200'].content['application/json'].schema;
      // The branches were lifted; the mapping must name the exact same component schemas.
      const branches = schema.oneOf.map((branch: any) => branch.$ref);
      expect(branches).toHaveLength(2);
      for (const ref of branches) expect(ref).toStartWith('#/components/schemas/');
      expect(Object.values(schema.discriminator.mapping)).toEqual(branches);
    });
  }
});
