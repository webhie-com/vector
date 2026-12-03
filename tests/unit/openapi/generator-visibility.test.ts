import { describe, expect, it } from 'bun:test';
import type { RegisteredRouteDefinition } from '../../../src/core/router';
import { generateOpenAPIDocument } from '../../../src/openapi/generator';

describe('OpenAPI generator', () => {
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
});
