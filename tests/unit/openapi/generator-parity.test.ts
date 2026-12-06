import { describe, expect, it } from 'bun:test';
import type { RegisteredRouteDefinition } from '../../../src/core/router';
import { generateOpenAPIDocument } from '../../../src/openapi/generator';
import { buildRouteRegex } from '../../../src/utils/path';
import { assertOpenAPISemantics } from '../../helpers/openapi-assert';

describe('OpenAPI generator', () => {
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
      '/v1/users:batchGet',
      '/:a-:b',
      '/files/:name.:ext',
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
