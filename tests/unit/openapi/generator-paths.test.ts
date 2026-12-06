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

  it('keeps mid-segment colons literal and anchors :name to segment start or dot (matching buildRouteRegex)', async () => {
    const routes: RegisteredRouteDefinition[] = [
      {
        method: 'POST',
        path: '/v1/users:batchGet',
        options: { method: 'POST', path: '/v1/users:batchGet', expose: true },
      },
      {
        method: 'GET',
        path: '/:a-:b',
        options: { method: 'GET', path: '/:a-:b', expose: true },
      },
    ];

    const result = generateOpenAPIDocument(routes, { target: 'openapi-3.0' });
    await assertValidOpenAPIDocument(result.document);
    assertOpenAPISemantics(result.document);

    const paths = result.document.paths as Record<string, any>;
    expect(paths['/v1/users:batchGet']).toBeDefined();
    expect(paths['/v1/users{batchGet}']).toBeUndefined();
    expect(paths['/v1/users:batchGet'].post.parameters).toBeUndefined();

    expect(paths['/{a}-:b']).toBeDefined();
    expect(paths['/{a}-:b'].get.parameters).toEqual([
      expect.objectContaining({ name: 'a', in: 'path', required: true }),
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
});
