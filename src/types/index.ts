import type { Server } from 'bun';
import type { CheckpointCompileMode, CheckpointConfig } from '../checkpoint/types';
import type { StandardJSONSchemaV1, StandardSchemaV1, StandardTypedV1 } from './standard-schema';

// Default AuthUser type - users can override this with their own type
export interface DefaultAuthUser {
  id: string;
  email?: string;
  role?: string;
  permissions?: string[];
  [key: string]: any;
}

// Extensible type configuration interface
// Users can override any of these types without breaking changes
export interface VectorTypes {
  auth?: unknown; // Custom auth user type
  cache?: unknown; // Custom cache value type (future)
  metadata?: unknown; // Custom metadata type (future)
  /**
   * Custom type for the request-scoped `ctx.state` bag where middleware attaches
   * per-request data (defaults to `Record<string, unknown>`).
   */
  state?: unknown;
}

// Default types
export interface DefaultVectorTypes extends VectorTypes {
  auth: DefaultAuthUser;
  cache: any;
  metadata: Record<string, any>;
  state: Record<string, unknown>;
}

// Type helpers
export type GetAuthType<T extends VectorTypes> = T extends { auth?: infer V }
  ? 0 extends 1 & V
    ? DefaultAuthUser
    : unknown extends V
      ? DefaultAuthUser
      : [Exclude<V, undefined>] extends [never]
        ? DefaultAuthUser
        : Exclude<V, undefined>
  : DefaultAuthUser;

export type GetCacheType<T extends VectorTypes> = T extends { cache?: infer V }
  ? 0 extends 1 & V
    ? any
    : unknown extends V
      ? any
      : [Exclude<V, undefined>] extends [never]
        ? any
        : Exclude<V, undefined>
  : any;

export type GetMetadataType<T extends VectorTypes> = T extends { metadata?: infer V }
  ? 0 extends 1 & V
    ? Record<string, any>
    : unknown extends V
      ? Record<string, any>
      : [Exclude<V, undefined>] extends [never]
        ? Record<string, any>
        : Exclude<V, undefined>
  : Record<string, any>;

export type GetStateType<T extends VectorTypes> = T extends { state?: infer V }
  ? 0 extends 1 & V
    ? Record<string, unknown>
    : unknown extends V
      ? Record<string, unknown>
      : [Exclude<V, undefined>] extends [never]
        ? Record<string, unknown>
        : Exclude<V, undefined>
  : Record<string, unknown>;

// Legacy support - keep AuthUser for backward compatibility
export type AuthUser = DefaultAuthUser;

export type InferValidatedInputValue<TValidatedInput> = [TValidatedInput] extends [never]
  ? never
  : [TValidatedInput] extends [undefined]
    ? unknown
    : TValidatedInput;

export type BunRouteHandler = (req: Request) => Response | Promise<Response>;
export type BunMethodMap = Record<string, BunRouteHandler>;
export type BunRouteTable = Record<string, BunMethodMap | Response>;
export type BunNativeMethodMap = Record<string, BunRouteHandler | Response>;
export type BunNativeRouteTable = Record<string, BunNativeMethodMap | Response>;
/**
 * @deprecated Legacy tuple route format `[method, regex, handlers, path]`. Prefer
 * `route(options, handler)` definitions, which apply middleware, auth, validation, and `finally`.
 * Tuples without a non-empty `path` (4th element) are skipped with a warning at registration time.
 */
export type LegacyRouteEntry = [string, RegExp, [BunRouteHandler, ...BunRouteHandler[]], string?];

export type VectorRequest<TTypes extends VectorTypes = DefaultVectorTypes, TValidatedInput = undefined> = Request & {
  readonly __vectorTypesBrand__?: TTypes;
  readonly __validatedInputBrand__?: TValidatedInput;
};

export type VectorContextCacheFn = <T>(key: string, factory: () => Promise<T>, ttl: number) => Promise<T>;

export type VectorContext<TTypes extends VectorTypes = DefaultVectorTypes, TValidatedInput = undefined> = {
  request: VectorRequest<TTypes, TValidatedInput>;
  /** What the auth handler returned: the auth user, or `true` from a boolean check. Narrow it before reading fields. */
  authUser?: GetAuthType<TTypes> | true;
  metadata: GetMetadataType<TTypes>;
  /**
   * Request-scoped state bag: the place for middleware-attached data. Initialized to a
   * fresh `{}` for every request in `createContext`; `before` middleware writes here and
   * the handler (and `finally` middleware) read it. Type it via `VectorTypes['state']`.
   */
  state: GetStateType<TTypes>;
  /** Raw path params (`Record<string, string>`); schema-coerced values live on `validatedInput.params`. */
  params: Record<string, string>;
  /** Raw query values (`Record<string, string | string[]>`); schema-coerced values live on `validatedInput.query`. */
  query: Record<string, string | string[]>;
  /** Raw cookie values (`Record<string, string>`); schema-coerced values live on `validatedInput.cookies`. */
  cookies: Record<string, string>;
  /** Raw parsed body (unvalidated `JSON.parse()` output); the schema-typed body is `validatedInput.body`. */
  content?: unknown;
  /** Request-scoped cache helper backed by the router's `CacheManager` (omitted in checkpoint children). */
  readonly cache?: VectorContextCacheFn;
  /**
   * The client's IP address: the address of the connection the request arrived on (Bun's
   * `server.requestIP()`), read on first access. `null` when the server cannot tell, e.g. in a
   * checkpoint child. Forwarding headers such as `X-Forwarded-For` are never read; assign this
   * (for example from a header your trusted proxy sets) to override it for the rest of the request.
   */
  clientIp?: string | null;
  [key: string]: any;
} & ([TValidatedInput] extends [never]
  ? { validatedInput: never }
  : [TValidatedInput] extends [undefined]
    ? { validatedInput?: InferValidatedInputValue<TValidatedInput> }
    : { validatedInput: InferValidatedInputValue<TValidatedInput> });

export interface CacheOptions<TTypes extends VectorTypes = DefaultVectorTypes> {
  key?: string | ((context: VectorContext<TTypes>) => string | number);
  ttl?: number;
  shared?: boolean;
}

export type StandardRouteSchema = StandardSchemaV1<any, any>;
export type RouteSchemaStatusCode = number | `${number}` | '1XX' | '2XX' | '3XX' | '4XX' | '5XX' | 'default';
export type RouteSchemaOutputMap = Partial<Record<RouteSchemaStatusCode, StandardRouteSchema>>;

export interface RouteSchemaDefinition<
  TInput extends StandardRouteSchema | undefined = StandardRouteSchema | undefined,
  TOutput extends RouteSchemaOutputMap | StandardRouteSchema | undefined =
    | RouteSchemaOutputMap
    | StandardRouteSchema
    | undefined,
> {
  input?: TInput;
  output?: TOutput;
  tag?: string;
  summary?: string;
  description?: string;
  /**
   * @deprecated Use `description`. The misspelled alias is still read (until 2.0) when
   * `description` is absent, for backward compatibility with existing route files.
   */
  descrition?: string;
  /** Explicit OpenAPI `operationId`; must be unique across generated routes (duplicates throw at generation). */
  operationId?: string;
}

export enum OpenApiSecuritySchemeType {
  ApiKey = 'apiKey',
  Http = 'http',
  MutualTls = 'mutualTLS',
  OAuth2 = 'oauth2',
  OpenIdConnect = 'openIdConnect',
}

export enum HttpAuthScheme {
  Basic = 'basic',
  Bearer = 'bearer',
  Digest = 'digest',
}

export enum AuthKind {
  ApiKey = 'ApiKey',
  HttpBasic = 'HttpBasic',
  HttpBearer = 'HttpBearer',
  HttpDigest = 'HttpDigest',
  OAuth2 = 'OAuth2',
  OpenIdConnect = 'OpenIdConnect',
  MutualTls = 'MutualTls',
}

export type RouteAuthOption = boolean | AuthKind;

export interface OpenAPISecurityScheme {
  type: OpenApiSecuritySchemeType | ({} & string);
  description?: string;
  name?: string;
  in?: 'query' | 'header' | 'cookie';
  scheme?: string;
  bearerFormat?: string;
  flows?: Record<string, unknown>;
  openIdConnectUrl?: string;
  [key: string]: unknown;
}

export interface OpenAPIAuthOptions {
  securitySchemeNames?: Partial<Record<AuthKind, string>>;
  securitySchemes?: Partial<Record<AuthKind, OpenAPISecurityScheme>>;
  /** Scheme used for `auth: true` routes when neither route nor `defaults.route.auth` specify a kind (`HttpBearer` by default). */
  defaultKind?: AuthKind;
}

export type InferStandardSchemaInput<TSchema extends StandardRouteSchema> = StandardSchemaV1.InferInput<TSchema>;
export type InferStandardSchemaOutput<TSchema extends StandardRouteSchema> = StandardSchemaV1.InferOutput<TSchema>;
export type StandardJSONSchemaCapable = StandardJSONSchemaV1<any, any>;

export type InferRouteInputFromSchemaDefinition<TSchemaDef extends RouteSchemaDefinition | undefined> =
  TSchemaDef extends { input: infer TInputSchema }
    ? TInputSchema extends StandardRouteSchema
      ? InferStandardSchemaOutput<TInputSchema>
      : undefined
    : undefined;

export interface RouteOptions<TTypes extends VectorTypes = DefaultVectorTypes> {
  method: string;
  path: string;
  auth?: RouteAuthOption;
  expose?: boolean; // defaults to true
  openapi?: boolean; // set `false` to omit from the OpenAPI document and docs UI; still served
  deprecated?: boolean; // OpenAPI operation.deprecated flag
  cache?: CacheOptions<TTypes> | number | null; // `null` explicitly disables caching for the route
  rawRequest?: boolean;
  validate?: boolean; // defaults to validating schema.input unless false
  rawResponse?: boolean;
  responseContentType?: string;
  bodyLimit?: number; // max request body bytes for this route; exceeded → 413 before parsing
  metadata?: GetMetadataType<TTypes>;
  schema?: RouteSchemaDefinition;
}

export interface RouteBooleanDefaults {
  auth?: RouteAuthOption;
  expose?: boolean;
  rawRequest?: boolean;
  validate?: boolean;
  rawResponse?: boolean;
}

export interface VectorDefaults {
  route?: RouteBooleanDefaults;
}

/**
 * A route definition object returned by `route()` / `depRoute()`, accepted by
 * static route registration regardless of its inferred schema input type.
 */
export interface StaticRouteDefinitionLike<TTypes extends VectorTypes = DefaultVectorTypes> {
  entry: { method: string; path: string };
  options: RouteOptions<TTypes>;
  handler: (context: VectorContext<TTypes, never>) => Promise<unknown> | unknown;
}

/**
 * Cross-bundle structural brand identifying a `RouteGroupDefinition`.
 * Checked by string equality (never `instanceof` or a module-local `Symbol`) so
 * separate bundles such as `vector-framework/graphql` and checkpoint child
 * runtimes recognize route groups reliably.
 */
export const ROUTE_GROUP_KIND = 'vector:route-group' as const;

/**
 * A multi-route group export (for example, GET + POST on the same path) returned
 * by `routeGroup(...)` and expanded by `RouteScanner`, `registerStaticRoutes`,
 * `Vector.discoverRoutes`, and the checkpoint child runtime.
 */
export interface RouteGroupDefinition<TTypes extends VectorTypes = DefaultVectorTypes> {
  readonly kind: typeof ROUTE_GROUP_KIND;
  readonly routes: readonly StaticRouteDefinitionLike<TTypes>[];
}

/**
 * Cross-bundle type guard for `RouteGroupDefinition`. Duck-typed on the string
 * `kind === ROUTE_GROUP_KIND` and `Array.isArray(candidate.routes)`.
 */
export function isRouteGroup<TTypes extends VectorTypes = DefaultVectorTypes>(
  value: unknown
): value is RouteGroupDefinition<TTypes> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    return false;
  }
  const candidate = value as Record<string, unknown>;
  return candidate.kind === ROUTE_GROUP_KIND && Array.isArray(candidate.routes);
}

/**
 * Groups multiple `route()` definitions into a single exportable unit. Copies and
 * freezes the input array so external mutation cannot corrupt the group.
 */
export function routeGroup<TTypes extends VectorTypes = DefaultVectorTypes>(
  routes: readonly StaticRouteDefinitionLike<TTypes>[]
): RouteGroupDefinition<TTypes> {
  return Object.freeze({
    kind: ROUTE_GROUP_KIND,
    routes: Object.freeze([...routes]),
  });
}

/**
 * Generated or explicit route module descriptor pairing a default-export route
 * path (`/{routePath}`) with the statically imported module namespace.
 */
export interface StaticRouteModuleDescriptor {
  readonly defaultPath: string;
  readonly module: Record<string, unknown>;
}

/** A statically imported module namespace (`import * as mod from './route'`). */
export type StaticRouteModuleNamespace = Record<string, unknown>;

/** Any route input accepted by `startVector({ routes })` and `VectorConfig.routes`. */
export type StaticRouteInput<TTypes extends VectorTypes = DefaultVectorTypes> =
  | StaticRouteDefinitionLike<TTypes>
  | RouteGroupDefinition<TTypes>
  | LegacyRouteEntry
  | StaticRouteModuleDescriptor
  | StaticRouteModuleNamespace;

// Legacy config interface - will be deprecated
export interface VectorConfig<TTypes extends VectorTypes = DefaultVectorTypes> {
  port?: number | string;
  hostname?: string;
  reusePort?: boolean;
  development?: boolean;
  cors?: CorsOptions | false;
  before?: BeforeMiddlewareHandler<TTypes>[];
  finally?: AfterMiddlewareHandler<TTypes>[];
  routesDir?: string;
  routeExcludePatterns?: string[];
  routes?: readonly StaticRouteInput<TTypes>[];
  autoDiscover?: boolean;
  // Fail startup when a route file throws at import; default: !resolveDevelopmentMode(development)
  strictRouteLoading?: boolean;
  idleTimeout?: number;
  maxRequestBodySize?: number; // bytes; framework default 10 MB, 0/Infinity → Bun's default
  defaults?: VectorDefaults;
  cacheIdentity?: (authUser: GetAuthType<TTypes> | true) => string | null | undefined;
  memoryCache?: MemoryCacheOptions;
  openapi?: OpenAPIOptions | boolean;
  startup?: StartupHandler;
  shutdown?: ShutdownHandler;
  /** See `VectorConfigSchema.shutdownTimeoutMs`. */
  shutdownTimeoutMs?: number;
  checkpoint?: CheckpointConfig;
  experimental?: ExperimentalOptions;
}

/**
 * Opt-in switches for experimental features. Experimental features may change or break in any
 * release and are not covered by the security policy until they graduate.
 */
export interface ExperimentalOptions {
  /** Allow checkpoints: the `checkpoint` config block, `checkpointGateway`, and `vector checkpoint`. Default: `false`. */
  checkpoints?: boolean;
}

export interface StartVectorContext {
  configSource: 'user' | 'default';
}

/** Bounds for the built-in in-memory cache (`maxEntries` default 1000; `maxBytes` counts envelope bodies). */
export interface MemoryCacheOptions {
  maxEntries?: number;
  maxBytes?: number;
}

/**
 * Config accepted by `startVector({ config })`: either the normalized internal
 * `VectorConfig` shape (`finally`, normalized `cors`) or the user-facing
 * `VectorConfigSchema` shape (`after`, `cors: boolean`, `auth`, `cache`, string `port`).
 */
export type StartVectorConfigInput<TTypes extends VectorTypes = DefaultVectorTypes> =
  | Partial<VectorConfig<TTypes>>
  | VectorConfigSchema<TTypes>
  | (Partial<VectorConfig<TTypes>> & Partial<VectorConfigSchema<TTypes>>);

/**
 * Minimal structural contract between Vector's runtime/router and an opt-in
 * checkpoint gateway (e.g. returned by `createCheckpointGateway()` from
 * `vector-framework/checkpoint`).
 */
export interface CheckpointGatewayLike {
  getRequestedVersion(request: Request): string | null;
  getCacheKeyOverrideValue?(request: Request): string | null;
  handle(request: Request, contextPayload?: Record<string, unknown>, matchedRoute?: string): Promise<Response | null>;
  /** Optional hook receiving the host app's explicit `development` flag before `start()`. */
  setDevelopmentMode?(development?: boolean): void;
  /** Optional hook receiving the host server's resolved `maxRequestBodySize` in bytes before `start()`. */
  setMaxRequestBodySize?(maxRequestBodySize?: number): void;
  /** Optional startup hook (e.g. pre-spawning and pinning the active checkpoint). */
  start?(): Promise<void> | void;
  /** Optional teardown hook invoked on server restart and `app.shutdown()`. */
  stop?(): Promise<void> | void;
}

/**
 * Managed checkpoint gateway returned by `createCheckpointGateway()` from
 * `vector-framework/checkpoint`.
 */
export interface ManagedCheckpointGateway extends CheckpointGatewayLike {
  getCacheKeyOverrideValue(request: Request): string | null;
  start(): Promise<void>;
  stop(): Promise<void>;
}

/**
 * Factory creating a `CheckpointGatewayLike` from the resolved `VectorConfig.checkpoint`
 * configuration (e.g. `createCheckpointGateway` from `vector-framework/checkpoint`).
 */
export type CheckpointGatewayFactory = (
  config?: CheckpointConfig
) => CheckpointGatewayLike | Promise<CheckpointGatewayLike>;

/** Value accepted by `StartVectorOptions.checkpointGateway`. */
export type CheckpointGatewayOption = CheckpointGatewayLike | CheckpointGatewayFactory | null;

export interface StartVectorOptions<TTypes extends VectorTypes = DefaultVectorTypes> {
  configPath?: string;
  /**
   * Explicitly control loading `vector.config.ts` from disk.
   * Defaults to `false` when `config` is passed without `configPath`, and `true` otherwise.
   */
  loadConfigFile?: boolean;
  config?: StartVectorConfigInput<TTypes>;
  /** Statically imported routes/modules; disables filesystem `autoDiscover` unless `autoDiscover: true` is set. */
  routes?: readonly StaticRouteInput<TTypes>[];
  autoDiscover?: boolean;
  protectedHandler?: ProtectedHandler<TTypes> | null;
  cacheHandler?: CacheHandler | null;
  /**
   * Opt-in checkpoint gateway instance (from `createCheckpointGateway(config)`) or
   * factory (e.g. `createCheckpointGateway` from `vector-framework/checkpoint`).
   * Checkpoints are experimental: a gateway that would start requires
   * `config.experimental.checkpoints === true`, otherwise startup rejects.
   *
   * - Passing an instance attaches and starts it unless `config.checkpoint?.enabled === false`.
   * - Passing a factory invokes it with `config.checkpoint` whenever checkpoints are enabled in config.
   * - Passing `null` explicitly disables checkpoint gateway registration.
   */
  checkpointGateway?: CheckpointGatewayOption;
  mutateConfig?: (
    config: VectorConfig<TTypes>,
    context: StartVectorContext
  ) => VectorConfig<TTypes> | Promise<VectorConfig<TTypes>>;
}

export interface StartedVectorApp<TTypes extends VectorTypes = DefaultVectorTypes> {
  server: Server<any>;
  config: VectorConfig<TTypes>;
  stop: () => void;
  shutdown: () => Promise<void>;
}

// New config-driven schema - flat structure
export interface VectorConfigSchema<TTypes extends VectorTypes = DefaultVectorTypes> {
  // Server configuration
  port?: number | string;
  hostname?: string;
  reusePort?: boolean;
  development?: boolean;
  routesDir?: string;
  routeExcludePatterns?: string[];
  routes?: readonly StaticRouteInput<TTypes>[];
  autoDiscover?: boolean;
  // Fail startup when a route file throws at import; default: !resolveDevelopmentMode(development)
  strictRouteLoading?: boolean;
  idleTimeout?: number;
  maxRequestBodySize?: number; // bytes; framework default 10 MB, 0/Infinity → Bun's default
  defaults?: VectorDefaults;
  cacheIdentity?: (authUser: GetAuthType<TTypes> | true) => string | null | undefined;
  memoryCache?: MemoryCacheOptions;

  // Middleware functions
  before?: BeforeMiddlewareHandler<TTypes>[];
  after?: AfterMiddlewareHandler<TTypes>[];

  // Handler functions
  auth?: ProtectedHandler<TTypes>;
  cache?: CacheHandler;

  // CORS configuration
  cors?: CorsOptions | boolean;

  // OpenAPI/docs configuration
  openapi?: OpenAPIOptions | boolean;

  // Startup lifecycle
  startup?: StartupHandler;
  shutdown?: ShutdownHandler;
  /**
   * Milliseconds a graceful shutdown may take (default `10000`). Requests in flight and open streams
   * get half of it, then the connections still open are closed and `shutdown` runs. `vector start`,
   * `vector dev` and built binaries exit `1` when a signal-initiated shutdown has not finished in
   * time. Must be an integer from `1` to `2147483647`, or startup fails.
   */
  shutdownTimeoutMs?: number;

  // Checkpoints (experimental: also requires `experimental: { checkpoints: true }`)
  checkpoint?: CheckpointConfig;

  // Experimental feature opt-ins
  experimental?: ExperimentalOptions;

  // Custom types for TypeScript
  types?: VectorTypes;
}

export interface CorsOptions {
  origin?: string | string[] | ((origin: string) => boolean);
  credentials?: boolean;
  allowHeaders?: string | string[];
  allowMethods?: string | string[];
  exposeHeaders?: string | string[];
  maxAge?: number;
}

export interface OpenAPIDocsOptions {
  enabled?: boolean;
  path?: string;
  exposePaths?: string[];
}

export interface OpenAPIInfoOptions {
  title?: string;
  version?: string;
  description?: string;
}

export interface OpenAPIOptions {
  enabled?: boolean;
  path?: string;
  target?: 'openapi-3.0' | 'draft-2020-12' | 'draft-07';
  docs?: boolean | OpenAPIDocsOptions;
  info?: OpenAPIInfoOptions;
  auth?: OpenAPIAuthOptions;
}

export type BeforeMiddlewareHandler<TTypes extends VectorTypes = DefaultVectorTypes> = (
  context: VectorContext<TTypes>
) => Promise<void | Response> | void | Response;

export type AfterMiddlewareHandler<TTypes extends VectorTypes = DefaultVectorTypes> = (
  response: Response,
  context: VectorContext<TTypes>
) => Promise<Response> | Response;
export type MiddlewareHandler = BeforeMiddlewareHandler | AfterMiddlewareHandler;

export type StartupHandler = () => Promise<void> | void;
export type ShutdownHandler = () => Promise<void> | void;

export type RouteHandler<TTypes extends VectorTypes = DefaultVectorTypes, TValidatedInput = undefined> = (
  context: VectorContext<TTypes, TValidatedInput>
) => Promise<unknown> | unknown;

/** What the matched route requires, passed to the auth handler as its second argument. */
export interface AuthRouteInfo {
  /** The route's `AuthKind` (also one promoted from `defaults.route.auth`); `undefined` for plain `auth: true`. */
  readonly kind: AuthKind | undefined;
  /** The route's registered method, upper-case (`GET` for a `HEAD` request a `GET` route answers). */
  readonly method: string;
  /** The route's registered path pattern (`/users/:id`), not the request path. */
  readonly path: string;
}

/**
 * The `auth` handler. Returning the auth user or `true` authenticates the request, and the value
 * becomes `ctx.authUser`. Returning a falsy value (`false`, `null`, `undefined`) or throwing answers
 * `401`; a thrown `Response` is returned as-is, and a thrown `vector-framework/errors` class keeps its status.
 */
export type ProtectedHandler<TTypes extends VectorTypes = DefaultVectorTypes> = (
  context: VectorContext<TTypes>,
  /** Always passed by Vector; optional so existing one-argument calls keep compiling. */
  route?: AuthRouteInfo
) => Promise<GetAuthType<TTypes> | boolean | null | undefined> | GetAuthType<TTypes> | boolean | null | undefined;

export type CacheHandler = (key: string, factory: () => Promise<any>, ttl: number) => Promise<any>;

/**
 * A `{ options, handler }` route registration object, e.g. the shape accepted by
 * `vector-framework/types` consumers. The `{ entry, options, handler }` object returned
 * by `route()` is the separate `RouteDefinition` exported from the package root.
 */
export interface RouteRegistration<TTypes extends VectorTypes = DefaultVectorTypes, TValidatedInput = undefined> {
  options: RouteOptions<TTypes>;
  handler: RouteHandler<TTypes, TValidatedInput>;
}

/**
 * @deprecated Renamed to `RouteRegistration`. This `{ options; handler }` alias is kept
 * for backward compatibility and will be removed in 2.0. Note the package-root
 * `RouteDefinition` (from `src/http.ts`) is the `{ entry; options; handler }` object
 * `route()` returns.
 */
export type RouteDefinition<
  TTypes extends VectorTypes = DefaultVectorTypes,
  TValidatedInput = undefined,
> = RouteRegistration<TTypes, TValidatedInput>;

export interface GeneratedRoute<TTypes extends VectorTypes = DefaultVectorTypes> {
  name: string;
  path: string;
  method: string;
  options: RouteOptions<TTypes>;
  /** Imported module namespace, captured once by RouteScanner.scan() so consumers do not re-import the file. */
  module?: Record<string, unknown>;
}

export type { CheckpointCompileMode, CheckpointConfig, StandardJSONSchemaV1, StandardSchemaV1, StandardTypedV1 };
