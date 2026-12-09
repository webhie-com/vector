// Type-only assertions for the config, OpenAPI and auth types and the `vector-framework/types` exports:
// compiled by `tsc -p tsconfig.test.json` via `bun run typecheck`, never executed.
import { expectTypeOf } from 'expect-type';
import { route } from '../../src/http';
import type { RouteDefinition as RootRouteDefinition } from '../../src/index';
import type {
  AuthKind,
  CorsOptions,
  HttpAuthScheme,
  OpenAPIOptions,
  OpenApiSecuritySchemeType,
  RouteBooleanDefaults,
  RouteOptions,
  RouteRegistration,
  RouteDefinition as TypesRouteDefinition,
  VectorConfig,
  VectorConfigSchema,
  VectorTypes,
} from '../../src/types';

interface AppTypes extends VectorTypes {
  auth: { id: string; tenant: string };
}

// @behaviour TYPES-001
{
  const config: VectorConfigSchema<AppTypes> = { auth: () => ({ id: 'u1', tenant: 't1' }) };
  void config;
  // @ts-expect-error: an object the auth handler returns must be a whole AppTypes['auth'] (tenant is missing)
  const missingField: VectorConfigSchema<AppTypes> = { auth: async () => ({ id: 'u1' }) };
  // @ts-expect-error: a wrongly typed field is rejected too
  const wrongType: VectorConfigSchema<AppTypes> = { auth: () => ({ id: 1, tenant: 't1' }) };
  void missingField;
  void wrongType;
}

// @behaviour CFG-TYPES-001
{
  expectTypeOf<VectorConfigSchema['types']>().toEqualTypeOf<VectorTypes | undefined>();
  const config: VectorConfigSchema<AppTypes> = { types: {} as AppTypes };
  void config;
}

// @behaviour CFG-DEFAULTS-008
{
  expectTypeOf<keyof RouteBooleanDefaults>().toEqualTypeOf<
    'auth' | 'expose' | 'rawRequest' | 'validate' | 'rawResponse'
  >();
  // @ts-expect-error: `defaults.route` has no `openapi` key
  const config: VectorConfigSchema = { defaults: { route: { openapi: false } } };
  void config;
}

// @behaviour TYPES-010
{
  expectTypeOf<OpenAPIOptions['target']>().toEqualTypeOf<'openapi-3.0' | 'draft-2020-12' | 'draft-07' | undefined>();
  const targets: VectorConfigSchema[] = [
    { openapi: { target: 'openapi-3.0' } },
    { openapi: { target: 'draft-2020-12' } },
    { openapi: { target: 'draft-07' } },
  ];
  void targets;
  // @ts-expect-error: 'openapi-3.1' is not a supported target
  const unsupported: VectorConfigSchema = { openapi: { target: 'openapi-3.1' } };
  void unsupported;
}

// @behaviour TYPES-011
{
  expectTypeOf<RouteOptions['openapi']>().toEqualTypeOf<boolean | undefined>();
  route({ method: 'GET', path: '/hidden', openapi: false }, () => null);
  // @ts-expect-error: the route `openapi` option is boolean only, not an operation object
  route({ method: 'GET', path: '/tagged', openapi: { tags: ['users'] } }, () => null);
}

// @behaviour TYPES-014
{
  expectTypeOf<VectorConfig['cors']>().toEqualTypeOf<CorsOptions | false | undefined>();
  expectTypeOf<VectorConfigSchema['cors']>().toEqualTypeOf<CorsOptions | boolean | undefined>();
  // @ts-expect-error: the normalized VectorConfig never holds `cors: true`
  const normalized: VectorConfig = { cors: true };
  void normalized;
}

// @behaviour TYPES-015
{
  expectTypeOf<keyof typeof AuthKind>().toEqualTypeOf<
    'ApiKey' | 'HttpBasic' | 'HttpBearer' | 'HttpDigest' | 'OAuth2' | 'OpenIdConnect' | 'MutualTls'
  >();
  // Each member's value is its own name.
  expectTypeOf<`${AuthKind}`>().toEqualTypeOf<keyof typeof AuthKind>();
  expectTypeOf<`${AuthKind.HttpBearer}`>().toEqualTypeOf<'HttpBearer'>();
  expectTypeOf<`${AuthKind.MutualTls}`>().toEqualTypeOf<'MutualTls'>();
}

// @behaviour TYPES-016
{
  expectTypeOf<`${HttpAuthScheme}`>().toEqualTypeOf<'basic' | 'bearer' | 'digest'>();
  expectTypeOf<`${OpenApiSecuritySchemeType}`>().toEqualTypeOf<
    'apiKey' | 'http' | 'mutualTLS' | 'oauth2' | 'openIdConnect'
  >();
}

// @behaviour PKG-EXPORT-017
{
  // vector-framework/types: the deprecated { options, handler } alias of RouteRegistration.
  expectTypeOf<TypesRouteDefinition>().toEqualTypeOf<RouteRegistration>();
  expectTypeOf<keyof TypesRouteDefinition>().toEqualTypeOf<'options' | 'handler'>();
  // Package root: the { entry, options, handler } object route() returns, a different type.
  expectTypeOf<keyof RootRouteDefinition>().toEqualTypeOf<'entry' | 'options' | 'handler'>();
  expectTypeOf(route({ method: 'GET', path: '/x' }, () => null)).toExtend<RootRouteDefinition>();
  expectTypeOf<RootRouteDefinition>().not.toEqualTypeOf<TypesRouteDefinition>();
}
