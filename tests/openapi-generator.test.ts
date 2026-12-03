import { describe, expect, it } from 'bun:test';
import { z } from 'zod';
import type { RegisteredRouteDefinition } from '../src/core/router';
import { generateOpenAPIDocument } from '../src/openapi/generator';
import { AuthKind, OpenApiSecuritySchemeType } from '../src/types';
import { buildRouteRegex } from '../src/utils/path';
import { assertOpenAPISemantics, assertValidOpenAPIDocument } from './helpers/openapi-assert';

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

  it('uses explicit schema.tag when provided', () => {
    const routes: RegisteredRouteDefinition[] = [
      {
        method: 'GET',
        path: '/admin/users',
        options: {
          method: 'GET',
          path: '/admin/users',
          expose: true,
          schema: {
            tag: 'administration',
          },
        },
      },
    ];

    const result = generateOpenAPIDocument(routes, {
      target: 'openapi-3.0',
    });

    const paths = result.document.paths as Record<string, any>;
    expect(paths['/admin/users'].get.tags).toEqual(['administration']);
  });

  it('omits content for no-body response statuses', () => {
    const outputSchema = schemaWithJson(
      { type: 'object' },
      {
        type: 'object',
        properties: {
          ok: { type: 'boolean' },
        },
      }
    );

    const routes: RegisteredRouteDefinition[] = [
      {
        method: 'DELETE',
        path: '/users/:id',
        options: {
          method: 'DELETE',
          path: '/users/:id',
          expose: true,
          schema: {
            output: {
              200: outputSchema as any,
              204: outputSchema as any,
              205: outputSchema as any,
              304: outputSchema as any,
            },
          },
        },
      },
    ];

    const result = generateOpenAPIDocument(routes, {
      target: 'openapi-3.0',
    });

    const responses = (result.document.paths as Record<string, any>)['/users/{id}'].delete.responses;
    expect(responses['200'].content['application/json'].schema).toEqual(expect.objectContaining({ type: 'object' }));
    expect(responses['204'].description).toBe('No Content');
    expect(responses['204'].content).toBeUndefined();
    expect(responses['205'].description).toBe('Reset Content');
    expect(responses['205'].content).toBeUndefined();
    expect(responses['304'].description).toBe('Not Modified');
    expect(responses['304'].content).toBeUndefined();
  });

  it('uses status-specific response descriptions for non-200 statuses', () => {
    const outputSchema = schemaWithJson(
      { type: 'object' },
      {
        type: 'object',
        properties: {
          ok: { type: 'boolean' },
        },
      }
    );

    const routes: RegisteredRouteDefinition[] = [
      {
        method: 'POST',
        path: '/response-descriptions',
        options: {
          method: 'POST',
          path: '/response-descriptions',
          expose: true,
          schema: {
            output: {
              201: outputSchema as any,
              404: outputSchema as any,
              503: outputSchema as any,
            },
          },
        },
      },
    ];

    const result = generateOpenAPIDocument(routes, {
      target: 'openapi-3.0',
    });

    const paths = result.document.paths as Record<string, any>;
    const responses = paths['/response-descriptions'].post.responses;
    expect(responses['201'].description).toBe('Created');
    expect(responses['404'].description).toBe('Not Found');
    expect(responses['503'].description).toBe('Service Unavailable');
  });

  it('emits openapi 3.0.3 for openapi-3.0 target and 3.1.0 for JSON Schema draft targets', () => {
    const routes: RegisteredRouteDefinition[] = [
      {
        method: 'GET',
        path: '/ping',
        options: { method: 'GET', path: '/ping', expose: true },
      },
    ];

    const result30 = generateOpenAPIDocument(routes, { target: 'openapi-3.0' });
    expect(result30.document.openapi).toBe('3.0.3');

    const result2020 = generateOpenAPIDocument(routes, { target: 'draft-2020-12' });
    expect(result2020.document.openapi).toBe('3.1.0');

    const result07 = generateOpenAPIDocument(routes, { target: 'draft-07' });
    expect(result07.document.openapi).toBe('3.1.0');
  });

  it('normalizes greedy and wildcard paths to OpenAPI templates', () => {
    const routes: RegisteredRouteDefinition[] = [
      {
        method: 'GET',
        path: '/files/:path+',
        options: {
          method: 'GET',
          path: '/files/:path+',
          expose: true,
        },
      },
      {
        method: 'GET',
        path: '/api/*/users',
        options: {
          method: 'GET',
          path: '/api/*/users',
          expose: true,
        },
      },
      {
        method: 'GET',
        path: '/assets/*/*',
        options: {
          method: 'GET',
          path: '/assets/*/*',
          expose: true,
        },
      },
    ];

    const result = generateOpenAPIDocument(routes, {
      target: 'openapi-3.0',
    });

    const paths = result.document.paths as Record<string, any>;
    expect(paths['/files/{path}']).toBeDefined();
    expect(paths['/api/{wildcard}/users']).toBeDefined();
    expect(paths['/assets/{wildcard}/{wildcard2}']).toBeDefined();

    expect(paths['/files/{path}'].get.parameters).toEqual(
      expect.arrayContaining([expect.objectContaining({ name: 'path', in: 'path', required: true })])
    );
    expect(paths['/api/{wildcard}/users'].get.parameters).toEqual(
      expect.arrayContaining([expect.objectContaining({ name: 'wildcard', in: 'path', required: true })])
    );
    expect(paths['/assets/{wildcard}/{wildcard2}'].get.parameters).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ name: 'wildcard', in: 'path', required: true }),
        expect.objectContaining({ name: 'wildcard2', in: 'path', required: true }),
      ])
    );
  });

  it('emits security schemes and operation security from route auth settings', () => {
    const routes: RegisteredRouteDefinition[] = [
      {
        method: 'GET',
        path: '/bearer-default',
        options: {
          method: 'GET',
          path: '/bearer-default',
          expose: true,
          auth: true,
        },
      },
      {
        method: 'GET',
        path: '/api-key-auth',
        options: {
          method: 'GET',
          path: '/api-key-auth',
          expose: true,
          auth: AuthKind.ApiKey,
        },
      },
      {
        method: 'GET',
        path: '/public',
        options: {
          method: 'GET',
          path: '/public',
          expose: true,
          auth: false,
        },
      },
    ];

    const result = generateOpenAPIDocument(routes, {
      target: 'openapi-3.0',
    });

    const paths = result.document.paths as Record<string, any>;
    const components = result.document.components as Record<string, any>;

    expect(paths['/bearer-default'].get.security).toEqual([{ bearerAuth: [] }]);
    expect(paths['/api-key-auth'].get.security).toEqual([{ apiKeyAuth: [] }]);
    expect(paths['/public'].get.security).toBeUndefined();

    expect(components.securitySchemes.bearerAuth).toEqual(
      expect.objectContaining({
        type: OpenApiSecuritySchemeType.Http,
        scheme: 'bearer',
        bearerFormat: 'JWT',
      })
    );
    expect(components.securitySchemes.apiKeyAuth).toEqual(
      expect.objectContaining({
        type: OpenApiSecuritySchemeType.ApiKey,
        name: 'X-API-Key',
        in: 'header',
      })
    );
  });

  it('supports custom security scheme names and overrides', () => {
    const routes: RegisteredRouteDefinition[] = [
      {
        method: 'GET',
        path: '/jwt-auth',
        options: {
          method: 'GET',
          path: '/jwt-auth',
          expose: true,
          auth: AuthKind.HttpBearer,
        },
      },
    ];

    const result = generateOpenAPIDocument(routes, {
      target: 'openapi-3.0',
      auth: {
        securitySchemeNames: {
          [AuthKind.HttpBearer]: 'jwtAuth',
        },
        securitySchemes: {
          [AuthKind.HttpBearer]: {
            type: OpenApiSecuritySchemeType.Http,
            scheme: 'bearer',
            bearerFormat: 'AccessToken',
            description: 'Custom bearer auth',
          },
        },
      },
    });

    const paths = result.document.paths as Record<string, any>;
    const components = result.document.components as Record<string, any>;

    expect(paths['/jwt-auth'].get.security).toEqual([{ jwtAuth: [] }]);
    expect(components.securitySchemes.jwtAuth).toEqual(
      expect.objectContaining({
        type: OpenApiSecuritySchemeType.Http,
        scheme: 'bearer',
        bearerFormat: 'AccessToken',
        description: 'Custom bearer auth',
      })
    );
  });

  it('omits routes with openapi: false from the document', () => {
    const routes: RegisteredRouteDefinition[] = [
      {
        method: 'GET',
        path: '/internal',
        options: {
          method: 'GET',
          path: '/internal',
          expose: true,
          openapi: false,
        },
      },
    ];

    const result = generateOpenAPIDocument(routes, {
      target: 'openapi-3.0',
    });

    const paths = result.document.paths as Record<string, any>;
    expect(paths['/internal']).toBeUndefined();
  });

  it('includes routes with openapi: true or no openapi option', () => {
    const routes: RegisteredRouteDefinition[] = [
      {
        method: 'GET',
        path: '/explicit-openapi',
        options: {
          method: 'GET',
          path: '/explicit-openapi',
          expose: true,
          openapi: true,
        },
      },
      {
        method: 'GET',
        path: '/unset-openapi',
        options: {
          method: 'GET',
          path: '/unset-openapi',
          expose: true,
        },
      },
    ];

    const result = generateOpenAPIDocument(routes, {
      target: 'openapi-3.0',
    });

    const paths = result.document.paths as Record<string, any>;
    expect(paths['/explicit-openapi'].get).toBeDefined();
    expect(paths['/unset-openapi'].get).toBeDefined();
  });

  it('still omits routes with expose: false regardless of openapi option', () => {
    const routes: RegisteredRouteDefinition[] = [
      {
        method: 'GET',
        path: '/hidden',
        options: { method: 'GET', path: '/hidden', expose: false },
      },
      {
        method: 'GET',
        path: '/hidden-explicit-openapi',
        options: { method: 'GET', path: '/hidden-explicit-openapi', expose: false, openapi: true },
      },
    ];

    const result = generateOpenAPIDocument(routes, {
      target: 'openapi-3.0',
    });

    const paths = result.document.paths as Record<string, any>;
    expect(paths['/hidden']).toBeUndefined();
    expect(paths['/hidden-explicit-openapi']).toBeUndefined();
  });

  it('splits union roots into parameters without requestBody on GET', async () => {
    const input = z.union([
      z.object({ query: z.object({ q: z.string() }) }),
      z.object({ headers: z.object({ 'x-trace': z.string() }) }),
    ]);

    const routes: RegisteredRouteDefinition[] = [
      {
        method: 'GET',
        path: '/union-input',
        options: { method: 'GET', path: '/union-input', expose: true, schema: { input: input as any } },
      },
    ];

    const result = generateOpenAPIDocument(routes, { target: 'openapi-3.0' });
    await assertValidOpenAPIDocument(result.document);
    assertOpenAPISemantics(result.document);

    const operation = (result.document.paths as Record<string, any>)['/union-input'].get;
    expect(operation.requestBody).toBeUndefined();
    expect(operation.parameters).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ name: 'q', in: 'query' }),
        expect.objectContaining({ name: 'x-trace', in: 'header' }),
      ])
    );
  });

  it('merges allOf (.and()) roots into a single parameter split without requestBody on GET', async () => {
    const input = z
      .object({ query: z.object({ q: z.string() }) })
      .and(z.object({ headers: z.object({ 'x-a': z.string() }) }));

    const routes: RegisteredRouteDefinition[] = [
      {
        method: 'GET',
        path: '/and-input',
        options: { method: 'GET', path: '/and-input', expose: true, schema: { input: input as any } },
      },
    ];

    const result = generateOpenAPIDocument(routes, { target: 'openapi-3.0' });
    await assertValidOpenAPIDocument(result.document);
    assertOpenAPISemantics(result.document);
    expect(result.warnings.length).toBe(0);

    const operation = (result.document.paths as Record<string, any>)['/and-input'].get;
    expect(operation.requestBody).toBeUndefined();
    expect(operation.parameters).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ name: 'q', in: 'query', required: true }),
        expect.objectContaining({ name: 'x-a', in: 'header', required: true }),
      ])
    );
  });

  it('resolves root $ref through the component registry and splits it on GET', async () => {
    const input = schemaWithJson({
      $schema: 'https://json-schema.org/draft/2020-12/schema',
      $ref: '#/$defs/Input',
      $defs: {
        Input: {
          type: 'object',
          required: ['query'],
          properties: {
            query: { type: 'object', required: ['q'], properties: { q: { type: 'string' } } },
          },
        },
      },
    });

    const routes: RegisteredRouteDefinition[] = [
      {
        method: 'GET',
        path: '/ref-input',
        options: { method: 'GET', path: '/ref-input', expose: true, schema: { input: input as any } },
      },
    ];

    const result = generateOpenAPIDocument(routes, { target: 'draft-2020-12' });
    await assertValidOpenAPIDocument(result.document);
    assertOpenAPISemantics(result.document);
    expect(result.warnings.length).toBe(0);

    const operation = (result.document.paths as Record<string, any>)['/ref-input'].get;
    expect(operation.requestBody).toBeUndefined();
    expect(operation.parameters).toEqual([expect.objectContaining({ name: 'q', in: 'query', required: true })]);
  });

  it('converts dotted path params to distinct template placeholders', () => {
    const input = schemaWithJson({
      type: 'object',
      required: ['params'],
      properties: {
        params: {
          type: 'object',
          required: ['name', 'ext'],
          properties: { name: { type: 'string' }, ext: { type: 'string' } },
        },
      },
    });

    const routes: RegisteredRouteDefinition[] = [
      {
        method: 'GET',
        path: '/files/:name.:ext',
        options: { method: 'GET', path: '/files/:name.:ext', expose: true, schema: { input: input as any } },
      },
    ];

    const result = generateOpenAPIDocument(routes, { target: 'openapi-3.0' });
    assertOpenAPISemantics(result.document);

    const paths = result.document.paths as Record<string, any>;
    expect(paths['/files/{name}.{ext}']).toBeDefined();

    const pathParams = paths['/files/{name}.{ext}'].get.parameters.filter((p: any) => p.in === 'path');
    expect(pathParams).toHaveLength(2);
    expect(pathParams.map((p: any) => p.name)).toEqual(['name', 'ext']);
  });

  it('converts mid-segment colon params (:a-:b) to two placeholders', () => {
    const routes: RegisteredRouteDefinition[] = [
      {
        method: 'GET',
        path: '/:a-:b',
        options: { method: 'GET', path: '/:a-:b', expose: true },
      },
    ];

    const result = generateOpenAPIDocument(routes, { target: 'openapi-3.0' });
    assertOpenAPISemantics(result.document);

    const paths = result.document.paths as Record<string, any>;
    expect(paths['/{a}-{b}']).toBeDefined();
    expect(paths['/{a}-{b}'].get.parameters).toEqual([
      expect.objectContaining({ name: 'a', in: 'path', required: true }),
      expect.objectContaining({ name: 'b', in: 'path', required: true }),
    ]);
  });

  it('flags greedy :path+ params with x-vector-greedy and a may-contain-slash description', () => {
    const routes: RegisteredRouteDefinition[] = [
      {
        method: 'GET',
        path: '/assets/:path+',
        options: { method: 'GET', path: '/assets/:path+', expose: true },
      },
    ];

    const result = generateOpenAPIDocument(routes, { target: 'openapi-3.0' });
    assertOpenAPISemantics(result.document);

    const operation = (result.document.paths as Record<string, any>)['/assets/{path}'].get;
    expect(operation.parameters).toEqual([
      expect.objectContaining({
        name: 'path',
        in: 'path',
        required: true,
        'x-vector-greedy': true,
        description: 'Greedy path parameter; may contain "/".',
      }),
    ]);
  });

  it('flags wildcard * params as greedy and notes they may be empty', () => {
    const routes: RegisteredRouteDefinition[] = [
      {
        method: 'GET',
        path: '/x/*',
        options: { method: 'GET', path: '/x/*', expose: true },
      },
    ];

    const result = generateOpenAPIDocument(routes, { target: 'openapi-3.0' });
    assertOpenAPISemantics(result.document);

    const operation = (result.document.paths as Record<string, any>)['/x/{wildcard}'].get;
    expect(operation.parameters).toEqual([
      expect.objectContaining({
        name: 'wildcard',
        in: 'path',
        required: true,
        'x-vector-greedy': true,
        description: 'Wildcard path segment; may be empty and may contain "/".',
      }),
    ]);
  });

  it('drops params not declared in the template with a warning naming route and param', () => {
    const input = schemaWithJson({
      type: 'object',
      required: ['params'],
      properties: {
        params: { type: 'object', required: ['userId'], properties: { userId: { type: 'string' } } },
      },
    });

    const routes: RegisteredRouteDefinition[] = [
      {
        method: 'GET',
        path: '/mismatch/:id',
        options: { method: 'GET', path: '/mismatch/:id', expose: true, schema: { input: input as any } },
      },
    ];

    const result = generateOpenAPIDocument(routes, { target: 'openapi-3.0' });
    assertOpenAPISemantics(result.document);

    expect(result.warnings.some((w) => w.includes('/mismatch/:id') && w.includes('userId'))).toBe(true);

    const operation = (result.document.paths as Record<string, any>)['/mismatch/{id}'].get;
    const pathParams = operation.parameters.filter((p: any) => p.in === 'path');
    expect(pathParams).toEqual([expect.objectContaining({ name: 'id', required: true })]);
  });

  it('suffixes colliding operationIds deterministically in registration order', () => {
    const routes: RegisteredRouteDefinition[] = [
      { method: 'GET', path: '/a-b', options: { method: 'GET', path: '/a-b', expose: true } },
      { method: 'GET', path: '/a_b', options: { method: 'GET', path: '/a_b', expose: true } },
    ];

    const result = generateOpenAPIDocument(routes, { target: 'openapi-3.0' });
    assertOpenAPISemantics(result.document);

    const paths = result.document.paths as Record<string, any>;
    expect(paths['/a-b'].get.operationId).toBe('get__a_b');
    expect(paths['/a_b'].get.operationId).toBe('get__a_b_2');
  });

  it('honors schema.operationId overrides', () => {
    const routes: RegisteredRouteDefinition[] = [
      {
        method: 'GET',
        path: '/users',
        options: { method: 'GET', path: '/users', expose: true, schema: { operationId: 'listUsers' } },
      },
    ];

    const result = generateOpenAPIDocument(routes, { target: 'openapi-3.0' });
    assertOpenAPISemantics(result.document);

    expect((result.document.paths as Record<string, any>)['/users'].get.operationId).toBe('listUsers');
  });

  it('throws naming both routes when schema.operationId is duplicated', () => {
    const routes: RegisteredRouteDefinition[] = [
      {
        method: 'GET',
        path: '/users',
        options: { method: 'GET', path: '/users', expose: true, schema: { operationId: 'listUsers' } },
      },
      {
        method: 'GET',
        path: '/admins',
        options: { method: 'GET', path: '/admins', expose: true, schema: { operationId: 'listUsers' } },
      },
    ];

    expect(() => generateOpenAPIDocument(routes, { target: 'openapi-3.0' })).toThrow(
      /Duplicate schema\.operationId "listUsers".*GET \/users.*GET \/admins/s
    );
  });

  it('describes default responses as "Default response" and range keys via range branches', () => {
    const outputSchema = schemaWithJson(
      { type: 'object' },
      { type: 'object', properties: { ok: { type: 'boolean' } } }
    );

    const routes: RegisteredRouteDefinition[] = [
      {
        method: 'POST',
        path: '/status-labels',
        options: {
          method: 'POST',
          path: '/status-labels',
          expose: true,
          schema: { output: { '2XX': outputSchema as any, '4XX': outputSchema as any, default: outputSchema as any } },
        },
      },
    ];

    const result = generateOpenAPIDocument(routes, { target: 'openapi-3.0' });
    assertOpenAPISemantics(result.document);

    const responses = (result.document.paths as Record<string, any>)['/status-labels'].post.responses;
    expect(responses['default'].description).toBe('Default response');
    expect(responses['2XX'].description).toBe('Successful Response');
    expect(responses['4XX'].description).toBe('Client Error');
  });

  it('emits jsonSchemaDialect for the draft-07 target', () => {
    const routes: RegisteredRouteDefinition[] = [
      { method: 'GET', path: '/ping', options: { method: 'GET', path: '/ping', expose: true } },
    ];

    const result = generateOpenAPIDocument(routes, { target: 'draft-07' });
    assertOpenAPISemantics(result.document);

    expect(result.document.openapi).toBe('3.1.0');
    expect(result.document.jsonSchemaDialect).toBe('http://json-schema.org/draft-07/schema#');

    const other = generateOpenAPIDocument(routes, { target: 'draft-2020-12' });
    expect(other.document.jsonSchemaDialect).toBeUndefined();
  });

  it('uses openapi.auth.defaultKind for auth: true routes', () => {
    const routes: RegisteredRouteDefinition[] = [
      { method: 'GET', path: '/guarded', options: { method: 'GET', path: '/guarded', expose: true, auth: true } },
    ];

    const result = generateOpenAPIDocument(routes, {
      target: 'openapi-3.0',
      auth: { defaultKind: AuthKind.ApiKey },
    });
    assertOpenAPISemantics(result.document);

    const paths = result.document.paths as Record<string, any>;
    expect(paths['/guarded'].get.security).toEqual([{ apiKeyAuth: [] }]);
    expect((result.document.components as Record<string, any>).securitySchemes.apiKeyAuth).toBeDefined();
  });

  it('warns when OAuth2/OpenIdConnect schemes use placeholder URLs', () => {
    const routes: RegisteredRouteDefinition[] = [
      {
        method: 'GET',
        path: '/oauth',
        options: { method: 'GET', path: '/oauth', expose: true, auth: AuthKind.OAuth2 },
      },
      {
        method: 'GET',
        path: '/oidc',
        options: { method: 'GET', path: '/oidc', expose: true, auth: AuthKind.OpenIdConnect },
      },
    ];

    const result = generateOpenAPIDocument(routes, { target: 'openapi-3.0' });
    assertOpenAPISemantics(result.document);

    expect(result.warnings.some((w) => w.includes('oauth2Auth') && w.includes('placeholder'))).toBe(true);
    expect(result.warnings.some((w) => w.includes('openIdConnectAuth') && w.includes('placeholder'))).toBe(true);

    const overridden = generateOpenAPIDocument(routes, {
      target: 'openapi-3.0',
      auth: {
        securitySchemes: {
          [AuthKind.OAuth2]: {
            type: OpenApiSecuritySchemeType.OAuth2,
            flows: {
              authorizationCode: {
                authorizationUrl: 'https://idp.example.com/authorize',
                tokenUrl: 'https://idp.example.com/token',
                scopes: {},
              },
            },
          },
          [AuthKind.OpenIdConnect]: {
            type: OpenApiSecuritySchemeType.OpenIdConnect,
            openIdConnectUrl: 'https://idp.example.com/.well-known/openid-configuration',
          },
        },
      },
    });

    expect(overridden.warnings.some((w) => w.includes('placeholder'))).toBe(false);
  });

  it('warns when route auth is a truthy non-boolean/non-AuthKind value', () => {
    const routes: RegisteredRouteDefinition[] = [
      {
        method: 'GET',
        path: '/weird-auth',
        options: { method: 'GET', path: '/weird-auth', expose: true, auth: 'yes' as any },
      },
    ];

    const result = generateOpenAPIDocument(routes, { target: 'openapi-3.0' });
    assertOpenAPISemantics(result.document);

    expect(result.warnings.some((w) => w.includes('/weird-auth') && w.includes('unexpected route auth value'))).toBe(
      true
    );
    expect((result.document.paths as Record<string, any>)['/weird-auth'].get.security).toEqual([{ bearerAuth: [] }]);
  });

  it('template placeholders match buildRouteRegex named groups for every router fixture path', () => {
    // Every distinct path used by route fixtures in tests/router.test.ts.
    const fixturePaths = [
      '/api/*/users',
      '/api/v1/users',
      '/api/:version/users',
      '/cors-array',
      '/cors-auth-fail',
      '/cors-before-block',
      '/cors-explicit',
      '/cors-explicit-cred',
      '/cors-hidden',
      '/cors-mutated-origin',
      '/cors-options',
      '/cors-parity',
      '/cors-true',
      '/data',
      '/default-kind-explicit-true',
      '/default-protected',
      '/default-protected-kind',
      '/explicit',
      '/files/*',
      '/files/specific',
      '/h',
      '/head-fallback',
      '/hidden-default',
      '/internal',
      '/known',
      '/mixed',
      '/mixed-2',
      '/native/:id',
      '/options-check',
      '/orgs/:orgId/users/:userId',
      '/public',
      '/raw-default',
      '/raw-override',
      '/raw-response-default',
      '/raw-response-override',
      '/stable/:id',
      '/test',
      '/users',
      '/users/:id',
      '/users/profile',
      '/validate-raw-default-override',
      '/validate-raw-default-skip',
      '/visible-override',
    ];

    for (const path of fixturePaths) {
      const routes: RegisteredRouteDefinition[] = [
        { method: 'GET', path, options: { method: 'GET', path, expose: true } },
      ];

      const result = generateOpenAPIDocument(routes, { target: 'openapi-3.0' });
      assertOpenAPISemantics(result.document);

      const templatePath = Object.keys(result.document.paths as Record<string, unknown>)[0];
      expect(templatePath).toBeDefined();
      const placeholders = [...templatePath!.matchAll(/\{(\w+)\}/g)].map((m) => m[1]!);
      const namedGroups = [...buildRouteRegex(path).source.matchAll(/\(\?<(\w+)>/g)].map((m) => m[1]!);
      const wildcardCount = (path.match(/(^|\/)\*/g) || []).length;

      expect(placeholders.filter((name) => !/^wildcard\d*$/.test(name))).toEqual(namedGroups);
      expect(placeholders.filter((name) => /^wildcard\d*$/.test(name))).toHaveLength(wildcardCount);
    }
  });
});
