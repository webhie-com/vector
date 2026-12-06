import { describe, expect, it } from 'bun:test';
import type { RegisteredRouteDefinition } from '../../../src/core/router';
import { generateOpenAPIDocument } from '../../../src/openapi/generator';
import { AuthKind, OpenApiSecuritySchemeType } from '../../../src/types';
import { assertOpenAPISemantics, assertValidOpenAPIDocument } from '../../helpers/openapi-assert';

describe('OpenAPI generator', () => {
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

  it('omits AuthKind.MutualTls with a warning in openapi-3.0 while keeping it valid in OpenAPI 3.1.0', async () => {
    const routes: RegisteredRouteDefinition[] = [
      {
        method: 'GET',
        path: '/mtls-only',
        options: { method: 'GET', path: '/mtls-only', expose: true, auth: AuthKind.MutualTls },
      },
      {
        method: 'GET',
        path: '/bearer-ok',
        options: { method: 'GET', path: '/bearer-ok', expose: true, auth: AuthKind.HttpBearer },
      },
    ];

    const res30 = generateOpenAPIDocument(routes, { target: 'openapi-3.0' });
    await assertValidOpenAPIDocument(res30.document);
    assertOpenAPISemantics(res30.document);

    expect(res30.warnings.some((w) => w.includes('/mtls-only') && w.includes('mutualTLS'))).toBe(true);
    expect((res30.document.paths as any)['/mtls-only'].get.security).toBeUndefined();
    expect((res30.document.paths as any)['/bearer-ok'].get.security).toEqual([{ bearerAuth: [] }]);
    expect((res30.document.components as any).securitySchemes.mutualTlsAuth).toBeUndefined();
    expect((res30.document.components as any).securitySchemes.bearerAuth).toBeDefined();

    // Only mTLS route under openapi-3.0 should not emit components.securitySchemes at all.
    const onlyMtls30 = generateOpenAPIDocument([routes[0]!], { target: 'openapi-3.0' });
    await assertValidOpenAPIDocument(onlyMtls30.document);
    expect(onlyMtls30.document.components).toBeUndefined();

    // Under draft-2020-12 (OpenAPI 3.1.0), mutualTLS is fully supported without warning.
    const res31 = generateOpenAPIDocument(routes, { target: 'draft-2020-12' });
    await assertValidOpenAPIDocument(res31.document);
    assertOpenAPISemantics(res31.document);

    expect(res31.warnings).toEqual([]);
    expect((res31.document.paths as any)['/mtls-only'].get.security).toEqual([{ mutualTlsAuth: [] }]);
    expect((res31.document.components as any).securitySchemes.mutualTlsAuth).toEqual({
      type: OpenApiSecuritySchemeType.MutualTls,
    });
  });
});
