# Configuration

Vector apps are configured with `vector.config.ts` using `VectorConfigSchema`.

## Config Schema

```ts
import type { AuthUser, ProtectedHandler, VectorContext, VectorTypes } from "vector-framework";

interface VectorConfigSchema {
  // Server
  port?: number | string; // integer 0-65535; strings are trimmed and strictly validated as digits only
  hostname?: string;
  // boolean: enable SO_REUSEPORT so multiple processes may bind the same
  // port. Default: false (opt in with `true`; without it a second server on
  // the same port fails with "Port N is already in use").
  reusePort?: boolean;
  // boolean: security-sensitive defaults switch (500/401 message redaction,
  // raw validation details, OpenAPI default). Default: true only when
  // NODE_ENV === "development" (unset or "test" NODE_ENV is production-safe).
  development?: boolean;
  routesDir?: string;
  routeExcludePatterns?: string[]; // an array appended to the built-in excludes; a single string fails startup
  // boolean: discover route files from `routesDir`. Default: true on `vector-framework`
  // when no static `routes` are supplied (false when static `routes` are supplied), and
  // false on `vector-framework/static`.
  autoDiscover?: boolean;
  // boolean: fail startup when a route file throws at import, listing every
  // failing file. Default: !development (true outside development).
  strictRouteLoading?: boolean;
  idleTimeout?: number; // whole seconds, 0-255 (Bun's range); other values fail startup
  // number (bytes): max request body size enforced by Bun.serve. Default: 10485760 (10 MB).
  // 0 or Infinity restores Bun's own default (128 MB); a negative or NaN value fails startup.
  maxRequestBodySize?: number;
  defaults?: {
    route?: {
      auth?:
        | boolean
        | "ApiKey"
        | "HttpBasic"
        | "HttpBearer"
        | "HttpDigest"
        | "OAuth2"
        | "OpenIdConnect"
        | "MutualTls";
      expose?: boolean;
      rawRequest?: boolean;
      validate?: boolean;
      rawResponse?: boolean;
    };
  };

  // CORS
  // `true` enables CORS with origin "*", credentials: false,
  // allowHeaders: "Content-Type, Authorization",
  // allowMethods: "GET, POST, PUT, PATCH, DELETE, OPTIONS",
  // exposeHeaders: "Authorization", and maxAge: 86400.
  // `false` disables CORS entirely (no Access-Control-* headers).
  // `credentials` defaults to `false`; combining `origin: "*"` with
  // `credentials: true` throws at startup (use an explicit origin list
  // or an origin predicate function instead).
  // For a disallowed request `Origin` under an array or predicate `origin`,
  // all `Access-Control-*` headers are omitted while `Vary: Origin` is kept.
  // For a single non-"*" string `origin`, normal responses statically stamp
  // `Access-Control-Allow-Origin: <configured>` (with `Vary: Origin`, an
  // RFC-valid fast path), while `OPTIONS` preflight compares strictly against
  // the request `Origin` and omits `Access-Control-*` headers on mismatch.
  cors?:
    | boolean
    | {
        origin?: string | string[] | ((origin: string) => boolean);
        credentials?: boolean; // default: false
        allowHeaders?: string | string[]; // default: "Content-Type, Authorization"
        allowMethods?: string | string[]; // default: "GET, POST, PUT, PATCH, DELETE, OPTIONS"
        exposeHeaders?: string | string[]; // default: "Authorization"
        maxAge?: number; // whole seconds, 0 to Number.MAX_SAFE_INTEGER (default 86400); other values fail startup
      };

  // OpenAPI
  // `openapi.enabled` defaults to the resolved `development` value
  // (true only when `development: true` or `NODE_ENV === "development"`).
  // `openapi: true` or `openapi: { enabled: true }` forces it on (with a
  // startup warning when `development` is not `true`).
  openapi?:
    | boolean
    | {
        enabled?: boolean;
        path?: string;
        target?: "openapi-3.0" | "draft-2020-12" | "draft-07";
        docs?:
          | boolean
          | {
              enabled?: boolean;
              path?: string;
              exposePaths?: string[];
            };
        info?: {
          title?: string;
          version?: string;
          description?: string;
        };
        auth?: {
          // Scheme used for `auth: true` routes when neither the route nor
          // `defaults.route.auth` specifies an AuthKind (default: "HttpBearer").
          defaultKind?:
            | "ApiKey"
            | "HttpBasic"
            | "HttpBearer"
            | "HttpDigest"
            | "OAuth2"
            | "OpenIdConnect"
            | "MutualTls";
          securitySchemeNames?: Partial<
            Record<
              | "ApiKey"
              | "HttpBasic"
              | "HttpBearer"
              | "HttpDigest"
              | "OAuth2"
              | "OpenIdConnect"
              | "MutualTls",
              string
            >
          >;
          securitySchemes?: Partial<
            Record<
              | "ApiKey"
              | "HttpBasic"
              | "HttpBearer"
              | "HttpDigest"
              | "OAuth2"
              | "OpenIdConnect"
              | "MutualTls",
              {
                type: string;
                [key: string]: unknown;
              }
            >
          >;
        };
      };

  startup?: () => Promise<void> | void; // Lifecycle (see Runtime Note)
  shutdown?: () => Promise<void> | void;
  shutdownTimeoutMs?: number; // default: 10000; an integer from 1 to 2147483647

  // Experimental features (may change or break in any release; outside SECURITY.md)
  experimental?: {
    checkpoints?: boolean; // default: false; required for `checkpoint` / `checkpointGateway`
  };

  // Checkpoints (experimental: requires `experimental: { checkpoints: true }`)
  checkpoint?: {
    enabled?: boolean; // default: true when checkpoint config is present
    storageDir?: string;
    maxCheckpoints?: number;
    versionHeader?: string; // default: x-vector-checkpoint-version
    idleTimeoutMs?: number; // default: 600000 (10 minutes)
    cacheKeyOverride?: boolean; // default: true
    forwardTimeoutMs?: number; // default: 30000; 0 disables
    maxRunningChildren?: number; // default: 4; <= 0 disables
    compileMode?: "js" | "aot"; // default: "js"
  };

  // Handlers
  auth?: ProtectedHandler; // (context, route) => AuthUser | boolean | null | undefined, or a Promise of one
  cache?: (
    key: string,
    factory: () => Promise<unknown>,
    ttl: number,
  ) => Promise<unknown>;
  cacheIdentity?: (
    authUser: AuthUser | true, // never called for a request without an authUser
  ) => string | null | undefined; // default: id ?? sub ?? userId

  // Built-in in-memory cache bounds (used when no custom `cache` handler is set;
  // custom handlers such as `createRedisCache()` do not apply these bounds)
  memoryCache?: {
    maxEntries?: number; // default: 1000; oldest entries evicted on insert (LRU)
    maxBytes?: number; // unset by default (no byte cap); evicts oldest when cached entry bytes exceed this
  };

  // Middleware
  before?: Array<
    (context: VectorContext) => Promise<void | Response> | void | Response
  >;
  after?: Array<
    (response: Response, context: VectorContext) => Promise<Response> | Response
  >;

  // Custom TypeScript types (`auth`, `state`, `metadata`, `cache`)
  types?: VectorTypes;
}
```

## Runtime Note

`dev` and `start` both load your config file (`<cwd>/vector.config.ts` by default, or `--config <path>`).
`startVector()` also loads the same config file by default (or `configPath` override). Only `<cwd>/vector.config.ts` is auto-discovered; other filenames or extensions (such as `.js` or `.json`) must be passed explicitly via `--config` / `configPath`.

- `start` uses production mode (`NODE_ENV=production`).
- Function-based handlers and middleware (`auth`, `cache`, `before`, `after`, function `cors.origin`) are available in both modes.
- `startup` runs before route discovery (if enabled) and before the server begins listening.
- Lifecycle order is: load config -> set auth/cache handlers -> run `startup` -> discover routes (if enabled) -> listen.
- In `dev` with file watching, `startup` runs again on each restart triggered by code changes.
- `shutdown` runs when the process receives `SIGINT` or `SIGTERM`, after the server stops accepting new requests and the requests in flight finish, and before exit. `shutdownTimeoutMs` (default `10000`) bounds the whole shutdown: once half of it has passed, connections still open (such as an SSE stream) are closed so that `shutdown` can run, and if the shutdown has not finished when it runs out, `vector start`, `vector dev` and built binaries exit `1` with a forced-exit message. A shutdown that finishes in time exits `128 + N` (`130` for `SIGINT`, `143` for `SIGTERM`), a `shutdown` hook that throws exits `1`, and a second signal exits `128 + N` at once. `await app.shutdown()` drains the same way. Any value other than an integer from `1` to `2147483647` (`0` and fractions included) fails startup with `shutdownTimeoutMs must be an integer from 1 to 2147483647 (milliseconds); got <value>`, before `startup` runs. A signal that arrives while the app is starting (during `startup`, for example) waits for startup to finish and then shuts down the same way; under `vector start` and `vector dev`, the default bounds it until the config has loaded.

### Config Loading Failures

Config loading fails closed. When Vector is given a config file (`--config` or `configPath`) or finds `vector.config.ts`, it loads the config object that file default-exports or does not start at all. It never falls back to the defaults instead, because that would silently drop `auth`, `defaults.route.auth`, middleware, CORS and the lifecycle hooks.

- A config file that exists but fails to import (a syntax error, or code that throws at import time) fails startup with `Failed to load config from <path>: <cause>`.
- A config file that does not default-export an object (for example `export default 42`, or only named exports such as `export const config = { ... }`) fails startup with `Config file <path> must default-export a config object`. A default-exported Promise gets the same error with a hint to await it at the top level (`export default await ...`).
- A `--config <path>` or `configPath` that names a missing file fails startup with `Config file not found: <path>`.
- In each case `startVector()` rejects, and `vector start` and `vector dev --no-watch` print the error and exit `1` without binding the port. `vector dev` with watching prints the error, serves nothing, and starts the server on the next file change that fixes it.
- `vector generate`, `vector build` and `vector compile` import a config whose default export they cannot read statically (including a malformed JSON config or one that is not an object), so they fail with the same error; `--exclude`, with or without `--routes`, adds to the config's `routeExcludePatterns`, so it does not skip that import. The entry `vector generate --entry` writes checks the default export again when it starts: if the config no longer default-exports an object it throws `Config file <path> must default-export a config object`, where `<path>` is relative to the project, and serves nothing.
- When Vector looks for the default `vector.config.ts` (no `--config` or `configPath`) and the working directory has none, it starts with the built-in defaults and logs one info line: `No config file found at <path>; using defaults`.

### Several Apps in One Process

Each `startVector()` call, from `vector-framework` or `vector-framework/static`, starts an app of its own: its routes, middleware, lifecycle hooks, auth and cache handlers, in-memory cache and once-per-route warnings belong to it alone. Apps can run side by side in one process (each on its own port) or one after another, and `shutdown()` stops only the app it is called on. A `cache` handler given to several apps (one Redis client, say) is shared like any other object, so their routes share entries whenever they build the same cache key.

Some state is process-wide on purpose:

- The warning that `createResponse()` added `Secure` to a `SameSite=None` cookie is logged once per process, because `createResponse()` is a plain function that also runs outside any app.
- `VECTOR_LOG_LEVEL` is read from the environment, so it applies to every app in the process.
- Discovered route files are modules, imported once per process: apps that discover the same file share its module-level state, and an app started after the file changed still runs the version imported first. To serve edited route files, start a new process, as `vector dev` does on each change.

Framework asset caches (the GraphQL Explorer bundle, the OpenAPI docs assets, the loaded `graphql` package) are also process-wide, but nothing an app does changes them. A route definition object given to several apps shares its internal state too (a `graphql()` route's document cache, say), as a shared `cache` handler does.

## Security Defaults

Development mode is resolved as `development ?? (NODE_ENV === "development")` — fail-safe: an unset `NODE_ENV` (including programmatic `startVector()` without config) is treated as production.

Outside development:

- Handler and validator failures return `500` with `message: "Internal Server Error"`; the real error is always logged server-side (`console.error`).
- Auth failures return `401` with `message: "Unauthorized"` (the inner message is only exposed in development).
- `422` validation bodies omit per-issue `raw` details.
- `422` issues about the whole input, `headers` or `cookies`, and issues whose message contains a header or cookie value of 8 or more characters, have the message `"Invalid value"`, since a validator may print the failing value, credentials included (see [Validation Error Shape](./schema-validation.md#validation-error-shape)).
- `/openapi.json` is not published unless `openapi: true` or `openapi: { enabled: true }` forces it on (a startup warning notes the public surface when `development` is not `true`).
- GraphQL endpoints from `vector-framework/graphql` default `introspection`, `explorer`, and `maskErrors` to `'development'` (off/masked outside development; see [GraphQL Security](./graphql.md#error-mapping-and-production-security-checklist)).

In development (`development: true` or `NODE_ENV=development`) the original messages and `raw` issues are returned. `vector dev` passes `development: true`; `vector start` sets `NODE_ENV=production`.

Thrown `vector-framework/errors` classes (`AuthenticationError` 401, `ValidationError` 400, `RouteNotFoundError` 404, `ServerError` 500, `ConfigurationError` 500) map to the standard `APIError` body; 4xx messages stay public, 5xx messages follow the redaction rule above.

An `auth` route (`auth: true` or an `AuthKind`) without a configured `auth` handler throws at startup (`Route GET /x has auth enabled but no auth handler is configured (vector.config.ts → auth)`) instead of answering every request with `401`.

## Route Defaults

`defaults.route` applies only when a route does not explicitly set the same option.

Example precedence:

- `defaults.route.auth = true`
- route has `auth: false`
- effective value is `false` (route override wins)

GraphQL route groups created with `graphql()` explicitly set `rawRequest: true`, `rawResponse: true`, and `validate: false`, so `defaults.route` never breaks GraphQL HTTP transport (see [GraphQL Options Reference](./graphql.md#options-reference)).

## Request/Context Notes

- Route handlers, `before`, `after`, and `auth` all receive `context` (not a mutable request object).
- Use `context.request` for the native `Request`.
- Use `context.params`, `context.query`, and `context.cookies` for baseline route/query/cookie access. Repeated query keys become arrays, cookies keep the last duplicate, and prototype-named keys (`__proto__`, `constructor`, `toString`) are plain own properties.
- Use `context.content`, `context.validatedInput`, `context.authUser`, `context.state`, and `context.metadata` for framework values (`state` and `metadata` always exist and default to `{}`), and `context.clientIp` for the IP address of the connection (`null` when unknown; `X-Forwarded-For` and other forwarding headers are never read).
- Body parsing by media type: `application/json` and `*/*+json` parse as JSON (empty body → `content: undefined`, malformed → `400 "Malformed JSON body"`), urlencoded repeats become arrays, `multipart/form-data` stays a `FormData`, `text/*` or missing content types become text, and any other type (e.g. `application/octet-stream`) is left **unread** (`content: undefined`; read `context.request` in the handler) so binary data is never corrupted.
- `maxRequestBodySize` (default 10 MB) rejects oversized requests with `413` before any handler runs; per-route `bodyLimit` adds a tighter cap (`Content-Length` is checked up front, chunked bodies while reading; it must be a finite number of bytes, at least `0`, or the route fails to register, see [Body size limits](./routing.md#body-size-limits)). GraphQL routes additionally apply `limits.bodyBytes` (default 1 MB; see [GraphQL Request Body Limits](./graphql.md#request-body-limits-vs-server-max-body-size)).
- Do not mutate `context.request`; store per-request middleware values in `context.state` (for example, `context.state.startTime`), and reserve `context.metadata` for static route metadata declared in route options.
- Do not add custom top-level fields on `context`: `VectorContext` has no index signature (use `context.state` for per-request values), and current checkpoint bundles (`readyProtocol >= 3`) forward `metadata`, `validatedInput`, and `authUser`, re-parse `params`/`query`/`cookies`/`content` in the child, and keep `state` in the parent (see [Checkpoints](./checkpoints.md#forwarded-context-fields)).

## Hook Execution Semantics

- Per-request order is: `expose` check -> `before` -> `auth` (when enabled) -> body parsing & `schema.input` validation -> cache lookup -> checkpoint/handler -> `after` -> CORS.
- `after` runs for every matched-route response: handler/checkpoint results, validation failures, thrown errors/responses, `before` returning `Response` (short-circuit), auth failures (`401`), `expose: false` route rejections (`403`), and `404` for unmatched routes.
- Multiple `after` middlewares run in array order, each receiving the previous one's returned `Response` (if one throws or returns a non-`Response`, Vector logs/warns and keeps the current `Response`).
- On `401`/`403`/`before` short-circuits and `404`s the context is reduced: `context.authUser` is unset (`undefined`), and `404` contexts carry no route `metadata`/`params`/`query`/`cookies` — `after` handlers must tolerate that.
- With CORS enabled, CORS headers are applied after `after` on all of these responses.
- `after` does NOT run for CORS preflight (`OPTIONS` when CORS is enabled): the preflight is a protocol response with no route context (documented decision).
- Built-in OpenAPI/docs endpoints (`openapi.path`, `docs.path`, `<docs.path>/openapi.json`, and `/_vector/openapi/*` assets) are answered before `before` middleware, `auth` (including `defaults.route.auth`), and global `after` (`finally`) middleware; only CORS applies to them (see [OpenAPI Endpoints](./openapi.md#endpoints)).
- Observability tip: `after` now sees denied/short-circuit and `404` requests, so security headers, request logging, and metrics can be centralized there (instrument `before`/`auth` only if you need per-stage detail).

## Redis Cache Adapter

For multi-instance deployments, the optional `vector-framework/cache/redis` subpath exports
`createRedisCache()` — a `CacheHandler` built on Bun's native `Bun.redis` / `RedisClient` with
zero npm dependencies. It stores the serializable `CachedResponseEnvelope` as JSON with an
`EX`/`PX` TTL derived from the route's `ttl`, coalesces concurrent misses for the same key into
one `factory()` call, and fails open: any Redis error invokes `factory()` and serves the fresh
response (reported via `onError`) instead of crashing the request. Nothing is stored when the
factory throws `UncacheableResult` (non-2xx, `Set-Cookie`, `no-store`/`private`).

Redis outages are bounded and recover on their own:

- `commandTimeoutMs` (default `250`) caps each Redis command. A slower command counts as a
  failure.
- Any Redis error (a timeout, a lost connection, or a reply such as `WRONGTYPE`) skips Redis
  entirely for `retryAfterMs` (default `1000`). Then a single command probes it, and each failed
  probe doubles the wait, capped at 30 seconds.
- Before each probe, a client the adapter created is closed and replaced, so caching resumes on
  its own once Redis is back. A supplied `client` is never closed or replaced.
- Both options must be greater than 0 and at most 2 147 483 647 ms, or `createRedisCache()` throws
  a `RangeError`.
- **No client-side entry count or byte cap:** `createRedisCache()` imposes no entry count limit and
  does not apply `memoryCache.maxEntries` / `memoryCache.maxBytes` (which only bound the built-in
  in-memory LRU, where `maxBytes` is also unset by default). Redis keys expire by their `EX`/`PX`
  TTL only, so configure Redis's own `maxmemory` and eviction policy to bound Redis memory.

See [Distributed caching](./performance.md#distributed-caching-with-bunredis) for the details.

```ts
import type { VectorConfigSchema } from 'vector-framework';
import { createRedisCache } from 'vector-framework/cache/redis';

const config: VectorConfigSchema = {
  // Reuse an existing client (e.g. Bun.redis)...
  cache: createRedisCache({ client: Bun.redis, keyPrefix: 'vector:', onError: (error) => console.warn(error) }),

  // ...or let the adapter lazily create one from a URL/options (no connection at import time):
  // cache: createRedisCache({ url: 'redis://127.0.0.1:6379' }),

  // Outage handling (defaults shown): per-command timeout, then how long Redis is skipped.
  // cache: createRedisCache({ url: 'redis://127.0.0.1:6379', commandTimeoutMs: 250, retryAfterMs: 1000 }),
};
```

The module performs no Redis work at import time, so apps that never import the subpath never
load it.

## Example Configuration

```ts
import type { VectorConfigSchema } from "vector-framework";

// App-provided placeholders (declare so the snippet type-checks in docs:check).
declare const redis: {
  get(key: string): Promise<string | null>;
  setex(key: string, ttl: number, value: string): Promise<unknown>;
};
declare function loadOramaDatastore(): Promise<void>;
declare function closeOramaDatastore(): Promise<void>;

const config: VectorConfigSchema = {
  // number | string: TCP port for Bun.serve (strings are trimmed and strictly validated as integers 0-65535)
  port: process.env.PORT ?? 3000,
  // string: host/interface to bind
  hostname: "0.0.0.0",
  // boolean: toggles development-mode defaults
  // (default: process.env.NODE_ENV === "development")
  development: process.env.NODE_ENV === "development",
  // string: directory scanned for route files
  routesDir: "./routes",
  // string[]: glob patterns skipped by route discovery (always an array; added to built-in excludes)
  routeExcludePatterns: ["*.test.ts", "*.spec.ts", "**/__tests__/**"],
  // number (whole seconds, 0-255): keep-alive timeout for idle connections
  idleTimeout: 60,
  // number (bytes): request body cap enforced by Bun.serve
  // (default: 10485760 = 10 MB; 0 or Infinity → Bun's 128 MB default; negative or NaN fails startup)
  maxRequestBodySize: 10 * 1024 * 1024,
  // boolean: enables SO_REUSEPORT when supported (default: false;
  // without it a second server on the same port throws
  // "Port N is already in use")
  reusePort: true,
  // boolean: fail startup when a route file throws at import
  // (default: true outside development; false logs and continues)
  strictRouteLoading: true,

  defaults: {
    route: {
      // boolean: route is externally reachable unless overridden
      expose: true,
      // boolean | AuthKind: auth required by default unless overridden
      auth: false,
      // boolean: validate schema.input by default
      validate: true,
      // boolean: skip body parsing when true
      rawRequest: false,
      // boolean: return handler output as-is when true
      rawResponse: false,
    },
  },

  cors: {
    // string | string[] | (origin) => boolean
    // `cors: true` is shorthand for origin "*" with credentials: false,
    // allowHeaders: "Content-Type, Authorization",
    // allowMethods: "GET, POST, PUT, PATCH, DELETE, OPTIONS",
    // exposeHeaders: "Authorization", and maxAge: 86400.
    origin: ["https://app.example.com"],
    // boolean: include Access-Control-Allow-Credentials (default: false)
    // `origin: "*"` + `credentials: true` throws at startup; list explicit
    // origins (or use a predicate) when credentials are required.
    credentials: true,
    // string | string[]
    allowHeaders: ["Content-Type", "Authorization"],
    // string | string[]
    allowMethods: ["GET", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"],
    // string | string[]
    exposeHeaders: ["x-request-id"],
    // number (whole seconds, 0 to Number.MAX_SAFE_INTEGER; other values fail startup)
    maxAge: 86400,
  },

  openapi: {
    // boolean: turn OpenAPI generation on/off
    // (default: resolved development value)
    enabled: process.env.NODE_ENV === "development",
    // string: OpenAPI JSON endpoint
    path: "/openapi.json",
    // string: output dialect
    target: "openapi-3.0",
    docs: {
      // boolean: built-in docs UI
      enabled: true,
      // string: docs UI endpoint, not equal to openapi.path (its filtered document is <path>/openapi.json, which may equal openapi.path only without exposePaths)
      path: "/docs",
      // string[]: optional path filters for docs UI only
      exposePaths: ["/health", "/users*"],
    },
    info: {
      // string: OpenAPI info.title
      title: "My API",
      // string: OpenAPI info.version
      version: "1.0.0",
      // string: OpenAPI info.description
      description: "Internal API",
    },
    auth: {
      // Optional: OpenAPI auth customization only (does not enforce runtime auth).
      // Optional: rename the key used in components.securitySchemes.
      // This is only a label/reference name (like a variable name), not the auth behavior itself.
      // Most projects can keep defaults and omit this.
      securitySchemeNames: {
        HttpBearer: "BearerAuth",
      },
      // Optional: define what the OpenAPI scheme actually is for each AuthKind.
      // Use this when defaults are not enough (common for OAuth2/OpenID URLs or custom bearer format).
      // The object replaces the kind's default scheme entirely: nothing of the default is kept.
      securitySchemes: {
        HttpBearer: {
          // OpenAPI security scheme type
          type: "http",
          // HTTP auth scheme
          scheme: "bearer",
          // Optional hint shown in docs/clients
          bearerFormat: "JWT",
          // Optional docs text for users
          description: "Paste an access token in the Authorization header.",
        },
      },
    },
  },

  // Experimental opt-ins. Checkpoints fail startup without `checkpoints: true`.
  experimental: {
    checkpoints: true,
  },

  checkpoint: {
    // boolean: enable checkpoint gateway (experimental; see `experimental.checkpoints`)
    enabled: true,
    // string: root directory for checkpoint artifacts
    storageDir: "./.vector/checkpoints",
    // number: prune older versions above this count
    maxCheckpoints: 10,
    // string: request header used to select checkpoint version
    versionHeader: "x-vector-checkpoint-version",
    // number (ms): stop idle checkpoint child processes after timeout
    idleTimeoutMs: 600000,
    // boolean: append checkpoint version to explicit route cache keys for version-tagged requests
    cacheKeyOverride: true,
    // number (ms): 504 when a checkpoint child does not return response headers in time
    // (streams keep flowing after headers arrive; 0 disables)
    forwardTimeoutMs: 30000,
    // number: maximum concurrent checkpoint child processes (evicts LRU idle child; 503 if none idle)
    maxRunningChildren: 4,
    // "js" | "aot": bundle checkpoints as minified ESM ("js", default) or native binaries ("aot")
    compileMode: "js",
  },

  // Checkpoint children published with `readyProtocol: 4` (current `vector checkpoint
  // publish`) verify a per-spawn secret on EVERY request — `/_vector/health` included —
  // via the parent-set `x-vector-checkpoint-auth` header (403 otherwise; client-supplied
  // `x-vector-checkpoint-context`, `-context-frame`, and `-auth` headers are always
  // stripped by the parent, and a child socket is `0600`). Versions published BEFORE
  // this change (`readyProtocol < 4`) cannot check the secret and are still trusted on
  // the local socket: re-publish them after upgrading. The parent logs a one-time
  // warning when spawning such a version.

  // () => Promise<void> | void
  // Runs once before route discovery and before the server starts listening.
  startup: async () => {
    await loadOramaDatastore();
  },
  // () => Promise<void> | void
  // Runs during graceful shutdown (SIGINT/SIGTERM) before process exit.
  shutdown: async () => {
    await closeOramaDatastore();
  },

  // (context) => AuthUser | boolean | null | undefined, or a Promise of one
  // Runtime auth resolver for protected routes; return the user (or `true`) for context.authUser (throw or return a falsy value to answer 401).
  auth: async (context) => {
    const authHeader = context.request.headers.get("Authorization") ?? "";
    const token = authHeader.startsWith("Bearer ")
      ? authHeader.slice("Bearer ".length)
      : "";

    if (!token) {
      throw new Error("Unauthorized");
    }

    // Example only: replace this with real token/session verification.
    // For example, verify a JWT and load the user from your database or auth provider.
    if (token !== "dev-token") {
      throw new Error("Unauthorized");
    }
    return { id: "user-1", email: "user@example.com" };
  },

  // (key, factory, ttlSeconds) => Promise<unknown>
  // Global cache adapter used by route-level caching; call factory() on cache miss.
  // The factory resolves to an opaque JSON-serializable envelope (CachedResponseEnvelope),
  // never a Response, so JSON.stringify/JSON.parse round-trips are safe. Factory errors
  // (validation, thrown handler errors, non-cacheable `UncacheableResult`) MUST propagate —
  // never catch them and store their value.
  cache: async (key, factory, ttl) => {
    const cached = await redis.get(key);
    if (cached) return JSON.parse(cached);

    const value = await factory();
    await redis.setex(key, ttl, JSON.stringify(value));
    return value;
  },

  // Array of middleware run before route handlers.
  before: [
    // (context) => void | Response
    // Return a Response to short-circuit the request.
    async (context) => {
      context.state.startTime = Date.now();
    },
  ],
  // Array of middleware run after handlers; receives handler response.
  after: [
    // (response, context) => Response
    // Must return the Response to be sent to the client.
    async (response, context) => {
      const start =
        typeof context.state.startTime === "number"
          ? context.state.startTime
          : Date.now();
      response.headers.set("x-response-time", `${Date.now() - start}ms`);
      return response;
    },
  ],
};

export default config;
```
