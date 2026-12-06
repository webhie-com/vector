import { describe, expect, it } from 'bun:test';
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

  it('uses route.options.responseContentType (stripped of parameters) for response content media types', async () => {
    const textSchema = schemaWithJson(
      { type: 'string' },
      { type: 'string', title: 'Plain Greeting', description: 'Returns greeting text.' }
    );
    const problemSchema = schemaWithJson(
      { type: 'object' },
      { type: 'object', properties: { detail: { type: 'string' } } }
    );

    const routes: RegisteredRouteDefinition[] = [
      {
        method: 'GET',
        path: '/text-shorthand',
        options: {
          method: 'GET',
          path: '/text-shorthand',
          expose: true,
          responseContentType: 'text/plain; charset=utf-8',
          schema: {
            output: textSchema as any,
          },
        },
      },
      {
        method: 'GET',
        path: '/problem-status',
        options: {
          method: 'GET',
          path: '/problem-status',
          expose: true,
          responseContentType: 'application/problem+json; charset=utf-8',
          schema: {
            output: {
              200: problemSchema as any,
            },
          },
        },
      },
    ];

    const result = generateOpenAPIDocument(routes, { target: 'openapi-3.0' });
    await assertValidOpenAPIDocument(result.document);
    assertOpenAPISemantics(result.document);

    const paths = result.document.paths as Record<string, any>;
    const textOp = paths['/text-shorthand'].get;
    expect(textOp.responses['200'].content['text/plain'].schema.type).toBe('string');
    expect(textOp.responses['200'].content['application/json']).toBeUndefined();
    expect(textOp.summary).toBe('Plain Greeting');
    expect(textOp.description).toBe('Returns greeting text.');

    const problemOp = paths['/problem-status'].get;
    expect(problemOp.responses['200'].content['application/problem+json'].schema.type).toBe('object');
    expect(problemOp.responses['200'].content['application/json']).toBeUndefined();
  });
});
