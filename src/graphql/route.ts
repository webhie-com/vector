import type { GraphQLError, GraphQLFormattedError, GraphQLSchema } from 'graphql';
import { ConfigurationError } from '../errors';
import {
  type AuthKind,
  type DefaultVectorTypes,
  type GetAuthType,
  type GetMetadataType,
  ROUTE_GROUP_KIND,
  type RouteAuthOption,
  type RouteGroupDefinition,
  type RouteOptions,
  type RouteSchemaDefinition,
  type StandardJSONSchemaCapable,
  type StandardRouteSchema,
  type StaticRouteDefinitionLike,
  type VectorContext,
  type VectorTypes,
} from '../types';
import type { LoaderDefinitionSetLike } from './context';
import { resolveDevFlag } from './env';
import {
  buildExplorerAssetRoutePath,
  hasQuerySearchParam,
  prefersHtmlAccept,
  serveGraphQLExplorerAsset,
  serveGraphQLExplorerHtml,
} from './explorer';
import { createGraphQLHandler } from './handler';
import type { LoaderDefinitionSet, LoaderDefinitions } from './loaders';
import { requireGraphqlPeer } from './require-peer';
import type { GraphQLFormatErrorFn, GraphQLHandlerOptions } from './types';

const DEFAULT_GRAPHQL_PATH = '/graphql';
const DEFAULT_OPENAPI_TAG = 'GraphQL';
const DEFAULT_EXPLORER_TITLE = 'GraphQL Explorer';

/**
 * Cross-bundle symbol attaching normalized Explorer configuration onto a
 * `GraphQLRouteGroup` so the Explorer integration (VEC-54) can inspect it
 * without polluting enumerable `RouteGroupDefinition` properties.
 */
export const GRAPHQL_EXPLORER_CONFIG_SYMBOL = Symbol.for('vector-framework.graphql.explorer-config');

export interface GraphQLExplorerOptions {
  enabled?: boolean | 'development';
  title?: string;
  path?: string;
  auth?: RouteAuthOption;
  headers?: Record<string, string>;
}

export interface GraphQLExplorerConfig {
  readonly enabled: boolean | 'development';
  readonly endpointPath: string;
  readonly path: string;
  readonly samePathAsEndpoint: boolean;
  readonly title: string;
  readonly auth: RouteAuthOption | undefined;
  readonly headers: Readonly<Record<string, string>> | undefined;
}

export interface GraphQLSchemaInfo {
  /** OpenAPI tag grouping the GraphQL operations (defaults to `'GraphQL'`). */
  tag?: string;
  /** Optional OpenAPI operation summary override. */
  summary?: string;
  /** Optional OpenAPI operation description override. */
  description?: string;
}

/**
 * Request context seen by `graphql()` callbacks (`context`, `formatError`, `handler`).
 * When `auth` is statically enabled (`true` or an `AuthKind`), `ctx.authUser` is
 * narrowed to be non-undefined because Vector's auth stage runs before the route handler
 * (it is still `true` when the auth handler returned `true`).
 */
export type GraphQLRouteContext<
  TTypes extends VectorTypes = DefaultVectorTypes,
  TAuth extends RouteAuthOption | undefined = undefined,
> = [TAuth] extends [never]
  ? VectorContext<TTypes>
  : [TAuth] extends [true | AuthKind]
    ? AuthenticatedVectorContext<TTypes>
    : VectorContext<TTypes>;

/**
 * `VectorContext` with a required `authUser`. `authUser` is dropped by key remapping, not
 * intersected, because `VectorContext & { authUser: User | true }` crosses `true` with `User`.
 */
type AuthenticatedVectorContext<TTypes extends VectorTypes> = {
  [K in keyof VectorContext<TTypes> as K extends 'authUser' ? never : K]: VectorContext<TTypes>[K];
} & { authUser: GetAuthType<TTypes> | true };

export type GraphQLCustomRequestHandler<
  TTypes extends VectorTypes = DefaultVectorTypes,
  TAuth extends RouteAuthOption | undefined = undefined,
> = (req: Request, ctx: GraphQLRouteContext<TTypes, TAuth>) => Response | Promise<Response>;

export interface GraphQLRouteGroup<TTypes extends VectorTypes = DefaultVectorTypes>
  extends RouteGroupDefinition<TTypes> {}

export interface GraphQLRouteOptions<
  TTypes extends VectorTypes = DefaultVectorTypes,
  TExtra = Record<string, unknown>,
  TAuth extends RouteAuthOption | undefined = RouteAuthOption | undefined,
  TLoaders extends LoaderDefinitions = LoaderDefinitions,
> extends Omit<GraphQLHandlerOptions<TExtra, TTypes>, 'schema' | 'context' | 'loaders' | 'formatError'> {
  /** HTTP path for the GraphQL endpoint (defaults to `'/graphql'`). */
  path?: string;
  /** Executable `GraphQLSchema` (mutually exclusive with `handler`). */
  schema?: GraphQLSchema;
  /** Escape-hatch raw HTTP handler (e.g. GraphQL Yoga); mutually exclusive with `schema`. */
  handler?: GraphQLCustomRequestHandler<TTypes, TAuth>;
  /** Per-request resolver context factory. Receives narrowed `ctx.authUser` when `auth` is enabled. */
  context?: (ctx: GraphQLRouteContext<TTypes, TAuth>) => TExtra | Promise<TExtra>;
  /** Reusable per-request batching loaders created via `defineLoaders()`. */
  loaders?: LoaderDefinitionSet<TLoaders> | LoaderDefinitionSetLike;
  /** Optional error formatter receiving `VectorContext` (with narrowed `authUser` when `auth` is enabled). */
  formatError?: (error: GraphQLError, ctx: GraphQLRouteContext<TTypes, TAuth>) => GraphQLFormattedError;
  /** Route authentication requirement mirrored onto every route in the group. */
  auth?: TAuth;
  /** Controls route exposure (`false` returns 403 and hides from OpenAPI). */
  expose?: boolean;
  /** Marks the GraphQL operations as deprecated in OpenAPI. */
  deprecated?: boolean;
  /** Route metadata forwarded onto every route in the group. */
  metadata?: GetMetadataType<TTypes>;
  /** GraphQL Explorer configuration (defaults to `'development'`). */
  explorer?: boolean | 'development' | GraphQLExplorerOptions;
  /** Controls OpenAPI documentation (`false` omits from `/openapi.json`; object overrides tag/summary/description). */
  openapi?: RouteOptions['openapi'] | GraphQLSchemaInfo;
  /** Optional OpenAPI metadata overrides (`tag`, `summary`, `description`). */
  schemaInfo?: GraphQLSchemaInfo;
  /** Route-level HTTP caching is unsupported for GraphQL; use `defineLoaders()` or `ctx.vector.cache`. */
  cache?: never;
}

function createStaticStandardSchema(jsonSchema: Record<string, unknown>): StandardRouteSchema {
  const schema: StandardRouteSchema & StandardJSONSchemaCapable = {
    '~standard': {
      version: 1,
      vendor: 'vector-graphql',
      validate: (value: unknown) => ({ value }),
      jsonSchema: {
        input: () => structuredClone(jsonSchema),
        output: () => structuredClone(jsonSchema),
      },
    },
  };
  return schema;
}

const GRAPHQL_GET_INPUT_SCHEMA: StandardRouteSchema = createStaticStandardSchema({
  type: 'object',
  properties: {
    query: {
      type: 'object',
      properties: {
        query: {
          type: 'string',
          description: 'GraphQL query document string.',
        },
        variables: {
          type: 'string',
          description: 'JSON-encoded object of GraphQL variable values.',
        },
        operationName: {
          type: 'string',
          description: 'Name of the GraphQL operation to execute.',
        },
        extensions: {
          type: 'string',
          description: 'JSON-encoded object of GraphQL protocol extensions.',
        },
      },
      required: ['query'],
    },
  },
  required: ['query'],
});

const GRAPHQL_POST_INPUT_SCHEMA: StandardRouteSchema = createStaticStandardSchema({
  type: 'object',
  properties: {
    body: {
      type: 'object',
      properties: {
        query: {
          type: 'string',
          description: 'GraphQL document string.',
        },
        variables: {
          type: 'object',
          additionalProperties: true,
          description: 'Optional map of GraphQL variable values.',
        },
        operationName: {
          type: 'string',
          description: 'Name of the GraphQL operation to execute.',
        },
        extensions: {
          type: 'object',
          additionalProperties: true,
          description: 'Optional map of GraphQL protocol extensions.',
        },
      },
      required: ['query'],
    },
  },
  required: ['body'],
});

const GRAPHQL_RESPONSE_SCHEMA: StandardRouteSchema = createStaticStandardSchema({
  type: 'object',
  properties: {
    data: {
      type: ['object', 'null'],
      additionalProperties: true,
      description: 'GraphQL execution result data.',
    },
    errors: {
      type: 'array',
      description: 'GraphQL errors raised during parsing, validation, or execution.',
      items: {
        type: 'object',
        properties: {
          message: { type: 'string' },
          locations: {
            type: 'array',
            items: {
              type: 'object',
              properties: {
                line: { type: 'integer' },
                column: { type: 'integer' },
              },
              required: ['line', 'column'],
            },
          },
          path: {
            type: 'array',
            items: {
              oneOf: [{ type: 'string' }, { type: 'integer' }],
            },
          },
          extensions: {
            type: 'object',
            additionalProperties: true,
          },
        },
        required: ['message'],
      },
    },
    extensions: {
      type: 'object',
      additionalProperties: true,
      description: 'Optional response extensions.',
    },
  },
});

const GRAPHQL_OUTPUT_MAP = Object.freeze({
  '200': GRAPHQL_RESPONSE_SCHEMA,
});

function normalizePath(path: string): string {
  const collapsed = path.replace(/\/+/g, '/');
  if (collapsed === '/') {
    return '/';
  }
  const stripped = collapsed.replace(/\/+$/, '');
  return stripped.length === 0 ? '/' : stripped;
}

function hasDisallowedPathChar(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f || code === 0x5c) {
      return true;
    }
  }
  return /\s/.test(value);
}

function validateAndNormalizePath(rawPath: unknown, optionName: string): string {
  if (typeof rawPath !== 'string' || rawPath.length === 0) {
    throw new ConfigurationError(`graphql() option "${optionName}" must be a non-empty string starting with "/".`);
  }
  if (!rawPath.startsWith('/')) {
    throw new ConfigurationError(
      `graphql() option "${optionName}" must start with "/" (received ${JSON.stringify(rawPath)}).`
    );
  }
  if (rawPath.includes('?') || rawPath.includes('#')) {
    throw new ConfigurationError(
      `graphql() option "${optionName}" must not contain "?" or "#" characters (received ${JSON.stringify(rawPath)}).`
    );
  }
  if (hasDisallowedPathChar(rawPath)) {
    throw new ConfigurationError(
      `graphql() option "${optionName}" must not contain backslashes, whitespace, or control characters (received ${JSON.stringify(rawPath)}).`
    );
  }
  return normalizePath(rawPath);
}

function isSameAuthOption(left: RouteAuthOption | undefined, right: RouteAuthOption | undefined): boolean {
  return left === right;
}

function suggestExplorerPath(endpointPath: string): string {
  return endpointPath === '/' ? '/explorer' : `${endpointPath}/explorer`;
}

function resolveExplorerConfig(
  explorer: boolean | 'development' | GraphQLExplorerOptions | undefined,
  normalizedEndpointPath: string,
  routeAuth: RouteAuthOption | undefined
): GraphQLExplorerConfig {
  if (explorer === undefined || explorer === true || explorer === false || explorer === 'development') {
    return Object.freeze({
      enabled: explorer ?? 'development',
      endpointPath: normalizedEndpointPath,
      path: normalizedEndpointPath,
      samePathAsEndpoint: true,
      title: DEFAULT_EXPLORER_TITLE,
      auth: routeAuth,
      headers: undefined,
    });
  }

  if (typeof explorer !== 'object' || explorer === null || Array.isArray(explorer)) {
    throw new ConfigurationError(
      'graphql() option "explorer" must be a boolean, "development", or an explorer options object.'
    );
  }

  if (
    explorer.enabled !== undefined &&
    explorer.enabled !== true &&
    explorer.enabled !== false &&
    explorer.enabled !== 'development'
  ) {
    throw new ConfigurationError(
      `graphql() option "explorer.enabled" must be a boolean or "development" (received ${typeof explorer.enabled === 'string' ? JSON.stringify(explorer.enabled) : String(explorer.enabled)}).`
    );
  }

  let resolvedPath = normalizedEndpointPath;
  let samePathAsEndpoint = true;

  if (explorer.path !== undefined) {
    const normalizedExplorerPath = validateAndNormalizePath(explorer.path, 'explorer.path');
    if (normalizedExplorerPath === normalizedEndpointPath) {
      throw new ConfigurationError(
        `graphql() option "explorer.path" (${JSON.stringify(explorer.path)}) resolves to the same path as the GraphQL endpoint (${JSON.stringify(normalizedEndpointPath)}). Omit "explorer.path" to serve the Explorer on the endpoint path, or choose a distinct path such as "${suggestExplorerPath(normalizedEndpointPath)}".`
      );
    }
    resolvedPath = normalizedExplorerPath;
    samePathAsEndpoint = false;
  }

  if (explorer.auth !== undefined && !isSameAuthOption(explorer.auth, routeAuth) && explorer.path === undefined) {
    throw new ConfigurationError(
      `graphql() option "explorer.auth" differs from the GraphQL route "auth" option without a distinct "explorer.path". Set a distinct explorer path (for example: explorer: { path: "${suggestExplorerPath(normalizedEndpointPath)}", auth: ${JSON.stringify(explorer.auth)} }) to avoid overriding GET ${normalizedEndpointPath}.`
    );
  }

  let frozenHeaders: Readonly<Record<string, string>> | undefined;
  if (explorer.headers !== undefined) {
    if (typeof explorer.headers !== 'object' || explorer.headers === null || Array.isArray(explorer.headers)) {
      throw new ConfigurationError(
        'graphql() option "explorer.headers" must be a plain object mapping header names to string values.'
      );
    }
    const cleanHeaders: Record<string, string> = {};
    for (const [key, value] of Object.entries(explorer.headers)) {
      if (typeof value !== 'string') {
        throw new ConfigurationError(`graphql() option "explorer.headers[${JSON.stringify(key)}]" must be a string.`);
      }
      cleanHeaders[key] = value;
    }
    frozenHeaders = Object.freeze(cleanHeaders);
  }

  return Object.freeze({
    enabled: explorer.enabled ?? 'development',
    endpointPath: normalizedEndpointPath,
    path: resolvedPath,
    samePathAsEndpoint,
    title:
      typeof explorer.title === 'string' && explorer.title.trim().length > 0
        ? explorer.title.trim()
        : DEFAULT_EXPLORER_TITLE,
    auth: explorer.auth !== undefined ? explorer.auth : routeAuth,
    headers: frozenHeaders,
  });
}

function nonEmptyTrimmed(value: string | undefined): string | undefined {
  if (typeof value !== 'string') {
    return undefined;
  }
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function resolveOpenAPIMetadata(
  openapi: RouteOptions['openapi'] | GraphQLSchemaInfo | undefined,
  schemaInfo: GraphQLSchemaInfo | undefined
): {
  disabled: boolean;
  tag: string;
  summary: string | undefined;
  description: string | undefined;
} {
  if (openapi === false) {
    return {
      disabled: true,
      tag: DEFAULT_OPENAPI_TAG,
      summary: undefined,
      description: undefined,
    };
  }

  const openapiOverrides =
    openapi !== undefined && typeof openapi === 'object' && openapi !== null ? openapi : undefined;

  return {
    disabled: false,
    tag: nonEmptyTrimmed(schemaInfo?.tag) ?? nonEmptyTrimmed(openapiOverrides?.tag) ?? DEFAULT_OPENAPI_TAG,
    summary: nonEmptyTrimmed(schemaInfo?.summary) ?? nonEmptyTrimmed(openapiOverrides?.summary),
    description: nonEmptyTrimmed(schemaInfo?.description) ?? nonEmptyTrimmed(openapiOverrides?.description),
  };
}

function buildRouteDefinition<TTypes extends VectorTypes>(
  options: RouteOptions<TTypes>,
  handler: StaticRouteDefinitionLike<TTypes>['handler']
): StaticRouteDefinitionLike<TTypes> {
  const method = options.method.toUpperCase();
  const frozenOptions = Object.freeze({ ...options, method });
  return Object.freeze({
    entry: Object.freeze({
      method,
      path: frozenOptions.path,
    }),
    options: frozenOptions,
    handler,
  });
}

const EXPLORER_NOT_FOUND_HEADERS: Readonly<Record<string, string>> = Object.freeze({
  'content-type': 'text/plain; charset=utf-8',
  'cache-control': 'no-store',
  'x-content-type-options': 'nosniff',
  'referrer-policy': 'no-referrer',
});

/**
 * Mounts GraphQL Explorer routes (VEC-54): optional distinct-path HTML route
 * and an endpoint-scoped content-hashed asset route (`<endpoint>/_explorer/:hash/:file`).
 * Returns an empty list when Explorer is statically disabled (`explorer: false`).
 */
function buildExplorerMountRoutes<TTypes extends VectorTypes>(
  explorerConfig: GraphQLExplorerConfig,
  expose: boolean | undefined
): readonly StaticRouteDefinitionLike<TTypes>[] {
  if (explorerConfig.enabled === false) {
    return [];
  }

  const routes: StaticRouteDefinitionLike<TTypes>[] = [];

  if (!explorerConfig.samePathAsEndpoint) {
    const explorerPageHandler = ((ctx: VectorContext<TTypes, never>): Response | Promise<Response> => {
      const req = ctx.request as unknown as Request;
      if (!resolveDevFlag(explorerConfig.enabled, ctx)) {
        const isHead = req.method.toUpperCase() === 'HEAD';
        return new Response(isHead ? null : 'Not Found', {
          status: 404,
          headers: EXPLORER_NOT_FOUND_HEADERS,
        });
      }
      return serveGraphQLExplorerHtml(explorerConfig, req);
    }) as StaticRouteDefinitionLike<TTypes>['handler'];

    routes.push(
      buildRouteDefinition<TTypes>(
        {
          method: 'GET',
          path: explorerConfig.path,
          ...(explorerConfig.auth !== undefined ? { auth: explorerConfig.auth } : {}),
          ...(expose !== undefined ? { expose } : {}),
          openapi: false,
          rawRequest: true,
          rawResponse: true,
          validate: false,
        },
        explorerPageHandler
      )
    );
  }

  const assetRoutePath = buildExplorerAssetRoutePath(explorerConfig.endpointPath);
  const assetHandler = ((ctx: VectorContext<TTypes, never>): Response | Promise<Response> =>
    serveGraphQLExplorerAsset(
      explorerConfig,
      ctx as unknown as { readonly request: Request; readonly params?: Readonly<Record<string, string>> }
    )) as StaticRouteDefinitionLike<TTypes>['handler'];

  routes.push(
    buildRouteDefinition<TTypes>(
      {
        method: 'GET',
        path: assetRoutePath,
        auth: false,
        ...(expose !== undefined ? { expose } : {}),
        openapi: false,
        rawRequest: true,
        rawResponse: true,
        validate: false,
      },
      assetHandler
    )
  );

  return routes;
}

/**
 * Creates a frozen multi-method `RouteGroupDefinition` (`GET` + `POST`) mounting
 * a GraphQL endpoint on Vector's router with OpenAPI schema envelopes, VEC-65
 * fast-path eligibility, and `defaults.route` immunity.
 */
export function graphql<
  TTypes extends VectorTypes = DefaultVectorTypes,
  TExtra = Record<string, unknown>,
  TLoaders extends LoaderDefinitions = LoaderDefinitions,
>(
  options: GraphQLRouteOptions<TTypes, TExtra, true | AuthKind, TLoaders> & { auth: true | AuthKind }
): GraphQLRouteGroup<TTypes>;
export function graphql<
  TTypes extends VectorTypes = DefaultVectorTypes,
  TExtra = Record<string, unknown>,
  TLoaders extends LoaderDefinitions = LoaderDefinitions,
>(options: GraphQLRouteOptions<TTypes, TExtra, RouteAuthOption | undefined, TLoaders>): GraphQLRouteGroup<TTypes>;
export function graphql<
  TTypes extends VectorTypes = DefaultVectorTypes,
  TExtra = Record<string, unknown>,
  TLoaders extends LoaderDefinitions = LoaderDefinitions,
>(
  options:
    | (GraphQLRouteOptions<TTypes, TExtra, true | AuthKind, TLoaders> & { auth: true | AuthKind })
    | GraphQLRouteOptions<TTypes, TExtra, RouteAuthOption | undefined, TLoaders>
): GraphQLRouteGroup<TTypes> {
  if (!options || typeof options !== 'object') {
    throw new ConfigurationError('graphql() requires an options object.');
  }

  if ('cache' in options && options.cache !== undefined) {
    throw new ConfigurationError(
      'graphql() does not support route-level "cache". Use defineLoaders() for per-request batching or ctx.vector.cache inside resolvers instead.'
    );
  }

  const hasSchema = options.schema !== undefined;
  const hasHandler = options.handler !== undefined;
  if (!hasSchema && !hasHandler) {
    throw new ConfigurationError('graphql() requires either "schema" or "handler".');
  }
  if (hasSchema && hasHandler) {
    throw new ConfigurationError('graphql() accepts either "schema" or "handler", not both.');
  }
  if (hasHandler && typeof options.handler !== 'function') {
    throw new ConfigurationError('graphql() option "handler" must be a function.');
  }

  const normalizedPath = validateAndNormalizePath(
    options.path === undefined ? DEFAULT_GRAPHQL_PATH : options.path,
    'path'
  );
  const explorerConfig = resolveExplorerConfig(options.explorer, normalizedPath, options.auth);
  const allowGet = options.allowGet !== false;

  let sharedHandler: StaticRouteDefinitionLike<TTypes>['handler'];

  if (hasSchema && options.schema !== undefined) {
    const gql = options.graphql ?? requireGraphqlPeer();
    if (!gql.isSchema(options.schema)) {
      throw new ConfigurationError('graphql() option "schema" must be a valid GraphQLSchema instance.');
    }
    try {
      gql.assertValidSchema(options.schema);
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      throw new ConfigurationError(`Invalid GraphQL schema: ${detail}`);
    }

    const graphqlHandler = createGraphQLHandler<TExtra, TTypes>({
      schema: options.schema,
      context: options.context as GraphQLHandlerOptions<TExtra, TTypes>['context'],
      loaders: options.loaders as GraphQLHandlerOptions<TExtra, TTypes>['loaders'],
      documentCache: options.documentCache,
      errorCache: options.errorCache,
      documentCacheMaxQueryBytes: options.documentCacheMaxQueryBytes,
      compiledExecution: options.compiledExecution,
      allowGet,
      limits: options.limits,
      validationRules: options.validationRules,
      rootValue: options.rootValue,
      graphql: gql,
      formatError: options.formatError as GraphQLFormatErrorFn<TTypes> | undefined,
      maskErrors: options.maskErrors,
      introspection: options.introspection,
      preValidate: options.preValidate,
    });

    sharedHandler = graphqlHandler as StaticRouteDefinitionLike<TTypes>['handler'];
  } else {
    const customHandler = options.handler as GraphQLCustomRequestHandler<TTypes, RouteAuthOption | undefined>;
    sharedHandler = ((ctx: VectorContext<TTypes, never>): Response | Promise<Response> => {
      if (!allowGet) {
        const method = ctx.request.method.toUpperCase();
        if (method === 'GET' || method === 'HEAD') {
          return new Response(
            method === 'HEAD' ? null : JSON.stringify({ errors: [{ message: 'GET requests are not allowed' }] }),
            {
              status: 405,
              headers: {
                'content-type': 'application/json; charset=utf-8',
                'x-content-type-options': 'nosniff',
                vary: 'Accept',
                allow: 'POST',
              },
            }
          );
        }
      }
      return customHandler(ctx.request as unknown as Request, ctx as unknown as VectorContext<TTypes>);
    }) as StaticRouteDefinitionLike<TTypes>['handler'];
  }

  if (explorerConfig.enabled !== false && explorerConfig.samePathAsEndpoint) {
    const baseHandler = sharedHandler;
    sharedHandler = ((ctx: VectorContext<TTypes, never>): unknown => {
      const req = ctx.request as unknown as Request;
      const method = req.method;
      if (
        (method === 'GET' || method === 'HEAD') &&
        !hasQuerySearchParam(req.url) &&
        prefersHtmlAccept(req.headers.get('accept')) &&
        resolveDevFlag(explorerConfig.enabled, ctx)
      ) {
        return serveGraphQLExplorerHtml(explorerConfig, req);
      }
      return baseHandler(ctx);
    }) as StaticRouteDefinitionLike<TTypes>['handler'];
  }

  const openapiMeta = resolveOpenAPIMetadata(options.openapi, options.schemaInfo);

  const sharedRouteFlags: Partial<RouteOptions<TTypes>> = {
    rawRequest: true,
    rawResponse: true,
    validate: false,
    ...(options.auth !== undefined ? { auth: options.auth } : {}),
    ...(options.expose !== undefined ? { expose: options.expose } : {}),
    ...(options.deprecated !== undefined ? { deprecated: options.deprecated } : {}),
    ...(options.metadata !== undefined ? { metadata: options.metadata } : {}),
  };

  const getSchema: RouteSchemaDefinition = Object.freeze({
    input: GRAPHQL_GET_INPUT_SCHEMA,
    output: GRAPHQL_OUTPUT_MAP,
    tag: openapiMeta.tag,
    summary: openapiMeta.summary ?? 'Execute GraphQL query',
    description: openapiMeta.description ?? 'Executes a read-only GraphQL query operation using URL query parameters.',
  });

  const postSchema: RouteSchemaDefinition = Object.freeze({
    input: GRAPHQL_POST_INPUT_SCHEMA,
    output: GRAPHQL_OUTPUT_MAP,
    tag: openapiMeta.tag,
    summary: openapiMeta.summary ?? 'Execute GraphQL operation',
    description: openapiMeta.description ?? 'Executes a GraphQL query or mutation using a JSON request body.',
  });

  const getRoute = buildRouteDefinition<TTypes>(
    {
      ...sharedRouteFlags,
      method: 'GET',
      path: normalizedPath,
      ...(openapiMeta.disabled || !allowGet ? { openapi: false } : {}),
      schema: getSchema,
    },
    sharedHandler
  );

  const postRoute = buildRouteDefinition<TTypes>(
    {
      ...sharedRouteFlags,
      method: 'POST',
      path: normalizedPath,
      ...(openapiMeta.disabled ? { openapi: false } : {}),
      schema: postSchema,
    },
    sharedHandler
  );

  const explorerRoutes = buildExplorerMountRoutes<TTypes>(explorerConfig, options.expose);
  const routes: readonly StaticRouteDefinitionLike<TTypes>[] = Object.freeze([getRoute, postRoute, ...explorerRoutes]);

  const group: GraphQLRouteGroup<TTypes> = {
    kind: ROUTE_GROUP_KIND,
    routes,
  };

  Object.defineProperty(group, GRAPHQL_EXPLORER_CONFIG_SYMBOL, {
    value: explorerConfig,
    enumerable: false,
    writable: false,
    configurable: false,
  });

  return Object.freeze(group);
}
