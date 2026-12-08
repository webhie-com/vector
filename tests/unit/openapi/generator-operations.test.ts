import { describe, expect, it } from 'bun:test';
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

  // @behaviour OAS-064
  it('trims a declared operationId, treats a blank one as unset, and suffixes a generated id that repeats a declared one', () => {
    const get = (path: string, operationId?: string): RegisteredRouteDefinition => ({
      method: 'GET',
      path,
      options: { method: 'GET', path, expose: true, schema: { operationId } },
    });
    const alone = generateOpenAPIDocument([get('/users')], { target: 'openapi-3.0' });
    const usersId = (alone.document.paths as Record<string, any>)['/users'].get.operationId as string;

    const result = generateOpenAPIDocument(
      [get('/people', '  listPeople\t'), get('/pets', usersId), get('/users', '   ')],
      {
        target: 'openapi-3.0',
      }
    );
    const paths = result.document.paths as Record<string, any>;
    expect(paths['/people'].get.operationId).toBe('listPeople');
    expect(paths['/pets'].get.operationId).toBe(usersId);
    expect(paths['/users'].get.operationId).toBe(`${usersId}_2`);
  });

  // @behaviour OAS-064
  it('throws naming both routes and how each id was issued when a declared operationId repeats a generated one', () => {
    const users: RegisteredRouteDefinition = {
      method: 'GET',
      path: '/users',
      options: { method: 'GET', path: '/users', expose: true },
    };
    const usersId = (generateOpenAPIDocument([users], { target: 'openapi-3.0' }).document.paths as Record<string, any>)[
      '/users'
    ].get.operationId as string;
    const admins: RegisteredRouteDefinition = {
      method: 'GET',
      path: '/admins',
      options: { method: 'GET', path: '/admins', expose: true, schema: { operationId: ` ${usersId} ` } },
    };

    expect(() => generateOpenAPIDocument([users, admins], { target: 'openapi-3.0' })).toThrow(
      `Duplicate schema.operationId "${usersId}": GET /users (generated) and GET /admins (declared)`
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
});
