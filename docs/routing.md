# Routing and Request API

Use `route()` to define HTTP endpoints in route files. For GraphQL endpoints, see [GraphQL](./graphql.md).

## Route Definition

```ts
import { route } from "vector-framework";
import { z } from "zod";

export const getUser = route(
  {
    method: "GET",
    path: "/users/:id",
    schema: {
      input: z.object({
        params: z.object({ id: z.string() }),
      }),
    },
  },
  async (ctx) => {
    return { id: ctx.validatedInput.params.id };
  },
);
```

## Route Options

```ts
import type { AuthKind, StandardSchemaV1, VectorContext } from "vector-framework";

interface RouteOptions {
  method: string;
  path: string;
  expose?: boolean;
  openapi?: boolean;
  deprecated?: boolean;
  auth?: boolean | AuthKind;
  cache?:
    | number
    | { ttl?: number; key?: string | ((ctx: VectorContext) => string | number); shared?: boolean }
    | null;
  rawRequest?: boolean;
  validate?: boolean;
  rawResponse?: boolean;
  responseContentType?: string;
  bodyLimit?: number;
  metadata?: unknown;
  schema?: {
    input?: StandardSchemaV1;
    output?:
      | Partial<
          Record<
            number | `${number}` | "1XX" | "2XX" | "3XX" | "4XX" | "5XX" | "default",
            StandardSchemaV1
          >
        >
      | StandardSchemaV1;
    tag?: string;
    summary?: string;
    description?: string;
    operationId?: string;
  };
}
```

- `expose: false`: route is hidden from OpenAPI/docs and returns `403 Forbidden` at runtime
- `openapi: false` (default `true`): route is omitted from `/openapi.json` and `/docs` but still served normally (see [OpenAPI and Docs UI](./openapi.md))
- `deprecated: true`: marks the operation `deprecated: true` in the OpenAPI document and `/docs` UI (you can also use the `depRoute()` shorthand)
- `cache: null`: explicitly disables caching for the route
- `schema.tag`, `schema.summary`, `schema.description`, `schema.operationId`: OpenAPI operation metadata (`operationId` must be unique across generated routes; with OpenAPI enabled, a duplicate fails server startup)
- `schema.output` map keys accept specific status codes (`200`, `"201"`), OpenAPI status ranges (`"1XX"`–`"5XX"`), or `"default"`

## Request Fields

Each handler receives a `VectorContext` object:

- `ctx.request`: native `Request`
- `ctx.params`: route params object (default `{}`). Values are **fully percent-decoded**, the same way on every route,
  including encoded separators: `/users/..%2F..%2Fetc` yields `ctx.params.id === "../../etc"`. Malformed escapes become `U+FFFD` (`%ZZ` → `"\uFFFD"`).
  Never join a raw `ctx.params` value into a filesystem path — validate the decoded value
  (reject `..`, absolute paths, or `NUL`) or canonicalize and verify it stays inside the intended directory first.
- `ctx.clientIp`: IP address of the connection the request arrived on (Bun's `server.requestIP()`), read on first access; `null` when the server cannot tell (for example in a checkpoint child). `X-Forwarded-For` and other forwarding headers are never read, so behind a proxy this is the proxy's address. Assign it (for example in a `before` middleware, from a header your trusted proxy sets) to override it for the rest of the request
- `ctx.query`: parsed query object from URL (default `{}`)
- `ctx.cookies`: parsed cookies object from `cookie` header (default `{}`)
- `ctx.content`: parsed request body (non-raw, non-GET/HEAD)
- `ctx.validatedInput`: validator output (`schema.input`)
- `ctx.authUser`: auth payload for `auth: true` routes: what the auth handler returned, typed as your auth user or `true` (see [Authentication](#authentication))
- `ctx.state`: request-scoped state bag (always present; initialized to a fresh `{}` per request; recommended place for `before`/`after` middleware to store per-request values, typed via `VectorTypes["state"]`)
- `ctx.metadata`: static route metadata from route options (cloned per request; defaults to `{}`)

`VectorContext` has no `[key: string]: any` index signature, so arbitrary top-level properties (such as `ctx.customField`) are a TypeScript error — store per-request middleware values on `ctx.state` instead. At runtime the context instance is not sealed, so untyped JavaScript or cast middleware that sets custom top-level properties still reaches the handler (though custom top-level fields are never forwarded to checkpoints).

## Raw Request and Raw Response

- `rawRequest: true` skips body parsing.
- `rawResponse: true` returns raw handler output (no JSON wrapping).
- Plain (non-`Response`) values returned from a handler are JSON-serialized with HTTP `200` for every method (use `createResponse(201, ...)` or return a `Response` for other status codes).
- `validate: false` disables `schema.input` validation for the route (raw and non-raw requests), leaving `ctx.validatedInput` as `undefined`.

## Custom Response Headers and Cookies

Use `createResponse()` when you need to attach headers, cookies, or custom status text:

```ts
import { createResponse, route } from "vector-framework";

export const signIn = route(
  { method: "POST", path: "/sign-in", expose: true },
  async () => {
    return createResponse(
      200,
      { ok: true },
      {
        headers: {
          "x-request-id": "req-123",
        },
        cookies: [
          {
            name: "session",
            value: "token-value",
            path: "/",
            httpOnly: true,
            secure: true,
            sameSite: "Lax",
            maxAge: 60 * 60 * 24,
          },
        ],
      },
    );
  },
);
```

`createResponse` options support:

- `contentType`
- `headers`
- `cookies` (array of cookie strings or cookie objects)
- `statusText`

Cookie objects are validated so user-controlled data cannot inject attributes into the
`Set-Cookie` header:

- `name` must match the RFC 6265 token grammar, otherwise a `TypeError` is thrown.
- `value` may only contain cookie-octet characters; CTLs, whitespace, `"`, `,`, `;`, and `\` throw `TypeError: Invalid cookie value for "name"` (so `value: 'x; Domain=.evil.com'` is rejected, not shipped).
- `domain` / `path` reject `;` and control characters with a `TypeError`.
- `maxAge` must be a whole number of seconds from `-Number.MAX_SAFE_INTEGER` to `Number.MAX_SAFE_INTEGER` and is sent in plain decimal (`0` or a negative value expires the cookie at once); a fraction, `NaN`, `Infinity` or a larger value throws `TypeError: Invalid cookie maxAge for "name"`. Leave `maxAge` unset for a session cookie.
- `sameSite: 'None'` without `secure: true` automatically adds `Secure` (browsers reject `SameSite=None` otherwise) and logs a one-time warning.
- Raw string cookies (`cookies: ['legacy=1; Path=/']`) are passed through verbatim without validation — you own the header syntax there.

## Params, Query, Cookies

- `ctx.params`, `ctx.query`, and `ctx.cookies` are always available on context.
- When `schema.input` is enabled, prefer `ctx.validatedInput.params|query|cookies` for validated/coerced values.
- Use `ctx.params|query|cookies` for baseline access when no schema is defined.
- `ctx.query`: repeated keys (`?a=1&a=2`) accumulate into arrays. Every key becomes an own
  data property, so `?constructor=a&toString=b&__proto__=c` yields exactly those three own
  string properties and `Object.getPrototypeOf(ctx.query) === Object.prototype`.
- `ctx.cookies`: parsed from the `cookie` header without decoding; the first duplicate of the
  same name wins (RFC 6265 §5.4, matching Bun's native `CookieMap`). Like query, names such as
  `__proto__` or `constructor` become plain own properties and never touch the prototype chain.

### Path matching

- Static segments are matched **literally**: regex metacharacters (`.`, `+`, `(`, `)`, `?`,
  `$`, `[`, `]`, `|`, `{`, `}`) carry no special meaning, so `/a+b` serves `/a+b` (not `/aab`)
  and `/v1/(legacy)` never serves `/v1/legacy`.
- `:name` captures a single segment; `.:ext` keeps its literal dot (`/files/:name.:ext`
  matches `/files/report.pdf` with `name=report`, `ext=pdf`); `:name+` captures greedily
  across segments; `*` matches zero or more trailing segments; a trailing slash is always
  accepted.
- `*` puts what it matched after its `/` into `ctx.params.wildcard`, percent-decoded like
  every param: `/files/*` gives `wildcard === "a/b"` for `/files/a/b` and `""` for `/files/`,
  and leaves it unset for `/files`, where `*` matched nothing. A second `*` fills `wildcard2`,
  and so on; these are the same names the OpenAPI document uses (`/files/{wildcard}`), so
  they are reserved: registering `*` together with a `:wildcard` or `:wildcardN` param throws.
- When multiple routes match a path, Vector picks the most specific one: exact static paths beat parameterized paths; per segment, static segments outrank static-prefix dot-params (`foo.:ext`), which outrank partial-param segments (`:name.json`), which outrank pure `:param` / `:param+` segments, and `*` wildcards carry a penalty; longer paths score higher, and equal scores break ties by UTF-16 code-point order of the route path (independent of the runtime locale).

## Method Mismatch and OPTIONS

- A path that matches a route but not its method returns `405` with the standard `APIError`
  JSON body (`statusCode: 405`, `message: "Method Not Allowed"`) and a sorted `Allow` header listing the registered methods plus the implicit `HEAD`
  (when `GET` exists) and `OPTIONS` — e.g. `Allow: GET, HEAD, OPTIONS` on a GET-only route.
  Routes with `expose: false` are omitted from `Allow` headers (returning `404` when no exposed methods match a path, while direct requests to the unexposed method still return `403`).
  Unknown paths still return `404`.
- `OPTIONS` to a known path without an explicit `OPTIONS` handler returns `204` with the same
  `Allow` header (the `GET` handler is never invoked); unknown paths return `404`.
- With CORS enabled, a request is treated as a preflight (answered `204` with CORS headers,
  bypassing routes) only when it is `OPTIONS` and carries **both** `Origin` and
  `Access-Control-Request-Method`; other `OPTIONS` requests follow the router rules above.
- `HEAD` to a path with a `GET` route you define is answered by that route, with the `GET` status
  and headers and no body. `Content-Length` is the length of the `GET` body, except that a streamed
  body is not read to measure it, so its `HEAD` response has none. `after` middleware gets the
  `GET` response, body included. The built-in OpenAPI and docs endpoints, `graphql()` endpoints,
  the GraphQL Explorer page and assets, and routes served from a checkpoint also answer `HEAD` with
  the `GET` status, headers and `Content-Length` and no body; when the `GET` would be gzipped for the
  request's `Accept-Encoding`, `Content-Length` is the gzipped length.

## Request Body Parsing

`ctx.content` (non-`rawRequest`, non-GET/HEAD routes) is parsed by media type. The type is
lowercased and `;` parameters are stripped before matching:

| `content-type`                       | `ctx.content`                                                        |
| ------------------------------------ | -------------------------------------------------------------------- |
| `application/json`, `*/*+json`       | Parsed object; empty body → `undefined`; malformed JSON → `400`       |
| `application/x-www-form-urlencoded`  | Object; repeated fields (`a=1&a=2`) accumulate into arrays           |
| `multipart/form-data`                | Native `FormData`                                                     |
| `text/*` or missing `content-type`   | Raw `text()` string                                                   |
| Anything else (e.g. `application/octet-stream`, `image/*`) | **Not read** — `ctx.content` stays `undefined` and the handler reads `ctx.request` itself (binary safe) |

- Malformed JSON returns `400` with `message: "Malformed JSON body"` before validation and the handler run.
- `+json` structured suffixes (`application/vnd.api+json`, `application/problem+json`, `application/merge-patch+json`) are parsed as JSON, and casing/parameters are ignored (`Application/JSON; charset=utf-8`).
- Streaming (`transfer-encoding: chunked` / `duplex: 'half'`) requests with `schema.input` validate once **without** the body as an early reject: if every issue has an explicit non-body path (e.g. `query.token`), the request is rejected with `422` **without reading the body** (the stream stays available). In all other cases (including early success, so an `body: z.object({...}).optional()` schema cannot silently skip the body) the body is read and the schema is validated again with it.

### Body size limits

- Server-wide: `maxRequestBodySize` in `vector.config.ts` caps request bodies (framework default **10 MB**; `0` or `Infinity` restores Bun's 128 MB default). Oversized requests are rejected by `Bun.serve` with `413` before any route runs.
- Per-route: on a route that takes a body (any method but `GET` and `HEAD`), `bodyLimit: <bytes>` rejects a request whose `Content-Length` exceeds the limit with `413` **before** the body is read, and the handler never runs. A chunked body is counted as it is read, and reading it fails with `413` as soon as the count crosses the limit. When Vector reads the body before the handler (to parse it, or to validate it against `schema.input` on a `rawRequest: true` route), the handler never runs. When the handler reads the body itself (a `rawRequest: true` route without `schema.input` or with `validate: false`, or a media type Vector leaves unread such as `application/octet-stream`), the handler runs first so the body can stream without being buffered: its read rejects with the `413` response (sent as-is unless the handler catches it), whatever the handler did before the read has already happened, and a handler that never reads the body answers as usual. To reject before the handler on a raw route, add `schema.input`, or read the body before any side effects.
- `bodyLimit` must be a finite number of bytes, at least `0` (`0` accepts only an empty body). Adding a route with any other value (negative, `NaN`, `Infinity`, or not a number) throws a `ConfigurationError` naming the route (`Invalid bodyLimit for route POST /upload: -1. ...`), so startup fails. A route file found by discovery that does this fails to load like a route file that throws: startup fails unless `strictRouteLoading` is `false`, and then that route is not served, nor are the routes after it in the same `routeGroup()`. Leave `bodyLimit` unset for no per-route limit.
- GraphQL routes also enforce a tighter `limits.bodyBytes` cap (default **1 MB**; see [GraphQL Request Body Limits](./graphql.md#request-body-limits-vs-server-max-body-size)).

## Caching

- `cache: 60` caches handler output for 60 seconds.
- `cache: { ttl: 60 }` is equivalent to `cache: 60`.
- `cache: null` explicitly disables caching for the route.
- Only `GET` and `HEAD` routes are cached by default. Other methods bypass the cache unless `cache.key` is a function (a one-time `[vector] cache ignored for ...` warning is logged at registration).
- GraphQL endpoints reject route-level `cache`; use `defineLoaders()` or `ctx.vector.cache(key, factory, ttl)` inside resolvers instead (see [GraphQL Loaders and Caching](./graphql.md#loaders-and-caching)).

### What is (and is not) stored

The cache stores a serializable envelope (`{ v: 1, status, statusText, headers, body, bodyEncoding }`) — never a `Response` and never the raw handler value — so JSON-serializing handlers (e.g. Redis) round-trip safely and every hit rebuilds a **new** `Response` (mutating one response's headers never leaks into the next).

A response is stored **only** when all of these hold:

- Status is `2xx` (no `3xx`/`4xx`/`5xx`, including gateway `503`s and `422` validation failures — body parsing and `schema.input` validation run before the cache lookup and their failures are returned directly, never cached).
- The response carries no `Set-Cookie` header (so session cookies are never served to another client; such routes run the handler on every request).
- `cache-control` contains neither `no-store` nor `private`, and `Vary` is absent or names only `Accept-Encoding` (case-insensitive) on an uncompressed response (`Content-Encoding` absent or `identity`). Cache keys never include request headers, so a response with `Vary: *`, a `Vary` naming any other header (`Accept-Language`, `Cookie`, `Authorization`, ...), or a negotiated compressed response (`Vary: Accept-Encoding` with a non-identity `Content-Encoding` such as `gzip`, `br`, or `zstd`) is returned to its caller but not stored, and the next request runs the handler again. Likewise, a cold-cache `HEAD` miss whose response has an empty body (`null`, `""`, or empty bytes) on a non-null-body status (such as `200`) is not stored under the shared `GET` cache key. A `Vary` added after the cache is not checked: CORS adds `Vary: Origin` after it, and to cache per language you can key the route on the header with a function `key` and set `Vary: Accept-Language` in `after` middleware.

Thrown errors (`APIError`, `Error`) reject the factory, so nothing is stored and concurrent waiters all see the rejection. Handlers that return `500`s re-run on every request.

A thrown `Response` (such as an `APIError`) is read into an envelope too, so each waiter gets its own copy with the same status, headers and body. Two kinds are never copied: one the cache would not store if it were returned (`Set-Cookie`, `cache-control: private` or `no-store`, or a `Vary` naming more than `Accept-Encoding`), so one client's response never reaches another, and one whose body is over 64 KiB. For those, the request that ran the handler gets the response as thrown, streaming, and each waiter runs the handler again for its own request, as for a returned response that sets a cookie. To tell, Vector reads a thrown body until it ends or passes 64 KiB before it answers any of the coalesced requests, the one that ran the handler included. A body that stalls before then holds all of them, and later requests for the key, as a stalled cached `2xx` body does, so don't throw streaming responses from cached routes; a thrown stream that errors before 64 KiB gives every request the JSON `500`.

Note: cached routes are **fully buffered** (the body is read into the envelope). SSE and streaming responses (`text/event-stream`, chunked live output) must NOT use `cache` — use routes without `cache` for streaming.

### Custom cache handlers

`cache: (key, factory, ttl) => ...` in `vector.config.ts` receives the opaque `CachedResponseEnvelope` from `await factory()` — a plain JSON-serializable object (`body` is `utf8` for textual content types, `base64` for binary). `JSON.stringify`/`JSON.parse` round-trips are safe. Handlers MUST let factory errors propagate (never `try/catch` and store the failure): the built-in path rejects the in-flight promise and stores nothing when the factory throws (including the internal `UncacheableResult` signal for non-cacheable responses).

### Built-in memory cache bounds

Without a custom handler, entries live in an in-memory LRU bounded by `memoryCache.maxEntries` (default **1000**; oldest entries are evicted on insert, hits refresh recency) and the optional `memoryCache.maxBytes` (**unset by default**, so there is no byte ceiling until you configure it; counted from envelope body + header bytes, or serialized payload size). Values are `structuredClone`d on store and read, so mutating a value returned by `ctx.cache` never affects the next read (non-cloneable values, e.g. functions, are passed by reference with a one-time warning). `memoryCache` bounds apply only to the built-in in-memory store — custom handlers such as `createRedisCache()` have no client-side entry count cap (bound Redis capacity via Redis's `maxmemory` and eviction policy).

### Cache key composition

Keys are built as `JSON.stringify([...parts])`, so parts are encoded unambiguously:

- Default key (`cache: <ttl>` or `cache: { ttl }`): `method`, registered `routePath`, request `pathname`, normalized `search` (query params sorted), and user identity.
- String `key` (`cache: { ttl, key: 'k' }`) is a namespace: `method`, registered `routePath`, your `key`, sorted resolved params, and user identity (the query string is excluded). Two routes using the same `key: 'k'` never collide, `/users/:id` with `key: 'user'` gets one entry per `id`, and `/files/*` gets one entry per `ctx.params.wildcard`.
- Function `key` (`cache: { ttl, key: (ctx) => JSON.stringify(ctx.content) }`): `method`, registered `routePath`, the returned value, and user identity, so it cannot collide across routes or users. Function keys are the only way to cache non-GET methods, and `ctx.content` is already parsed when the key is built. The function must synchronously return a non-empty string or a finite number; any other result (e.g. `undefined`, an object or a Promise) skips the cache for that request (nothing is read or stored) and logs a `[vector] cache bypassed for <METHOD> <path>` warning once per route.
- Validation failures are never cached: body parsing and `schema.input` validation run before the cache lookup.
- With checkpoints enabled, `checkpoint=<version>` is appended to the parts of explicit string keys for version-tagged requests (never replacing the key), so a version-tagged request never fills the entry that requests without the header read. Setting `checkpoint.cacheKeyOverride: false` turns this off; see [`cacheKeyOverride` Semantics](./checkpoints.md#cachekeyoverride-semantics).

### Identity and `shared`

- Identity defaults to `authUser.id ?? authUser.sub ?? authUser.userId`. Customize it with the `cacheIdentity(authUser)` config option. An identity must be a non-empty string, a finite number or a bigint; anything else (`null`, `undefined`, `''`, an object, a boolean, `NaN`) means "no identity". Identities are compared as strings (`1`, `'1'` and `1n` are one identity), and keys hold them as `user:<identity>`.
- A request without `ctx.authUser` (`null` or `undefined`, as on a route without `auth` where no middleware sets it) uses `anonymous` without calling `cacheIdentity`, so all such requests share one entry. Identities are prefixed with `user:`, so no user can share that entry, not even one whose id is `"anonymous"`.
- A request whose `ctx.authUser` is anything other than `null`/`undefined` but yields no identity (and `shared` not `true`) bypasses the cache on any route, and a `[vector] cache bypassed for <METHOD> <path>` warning is logged once per route. That covers `auth` routes and routes where `before` middleware sets `authUser` (e.g. optional auth): return an `id`, `sub` or `userId`, or configure `cacheIdentity`. Such a request is never served another user's entry or the anonymous one.
- Every key kind (default, string and function) includes the identity, so users with different identities never share an entry; `cache: { ttl: 60, shared: true }` omits identity from the key so all users share one entry (explicit opt-in).

## Error Handling

Handlers may throw `APIError` responses, plain `Error`s, or `vector-framework/errors` classes. All thrown values are mapped to the standard error body (`{ "error": true, "message": ..., "statusCode": ..., "timestamp": ... }`).

- `VectorError` classes map to their documented status codes: `AuthenticationError` 401, `ValidationError` 400, `RouteNotFoundError` 404, `ServerError` 500, `ConfigurationError` 500 (no `statusCode` set). 4xx messages are always public; 5xx messages (including `ConfigurationError`) are redacted to `"Internal Server Error"` outside development. Cross-bundle instances are recognized via a `Symbol.for('vector-framework.error')` brand, so `instanceof` is not required.
- Any other thrown error yields `500`. Outside development the body message is `"Internal Server Error"` and the original error is always logged server-side (`console.error`); in development the original message is returned.
- Thrown `Response` objects are returned as-is. This includes 5xx `APIError.*` responses, which are never redacted outside development (throw `ServerError` or a plain `Error` for automatic production 5xx redaction).
- `schema.input` failures return `422` with normalized `issues` (`message`, `path`, `code`); per-issue `raw` validator output is included only in development. If the validator itself throws a non-issue value, the `500` message is `"Internal Server Error"` outside development (with the real error logged). A malformed `schema.input` (not a Standard Schema) returns HTTP `500` per request in all modes with the stable `"Invalid route schema configuration"` message.
- `expose: false` yields `403` and auth failures yield `401` (`"Unauthorized"` outside development, the inner message in development); `after` middleware runs for both (`context.authUser` is unset on them).

Development mode is `development ?? (NODE_ENV === "development")` (see [Configuration](./configuration.md)); an unset `NODE_ENV` is production-safe. For GraphQL resolver error mapping and masking, see [GraphQL Error Mapping](./graphql.md#error-mapping-and-production-security-checklist).

## Authentication

When `auth` is truthy (`true` or an `AuthKind` enum value), Vector invokes your configured auth handler before running the route, as `auth(context, route)`: `route` is `{ kind, method, path }` of the matched route (`kind` is its `AuthKind`, also one inherited from `defaults.route.auth`, or `undefined` for plain `auth: true`; `method` and `path` are the registered method and path pattern), so one handler can check an API key on `ApiKey` routes and a bearer token on `HttpBearer` routes.
If `defaults.route.auth` is an `AuthKind`, `auth: true` routes inherit that kind for OpenAPI security generation.
Startup fails fast with `Route GET /x has auth enabled but no auth handler is configured (vector.config.ts → auth)` when a registered `auth` route has no `auth` handler configured.

If auth fails, a `401` response is returned.
Auth-failure `401` responses run route `after` middleware (with `context.authUser` unset).
Outside development the body message is `"Unauthorized"`; the handler's own message is only exposed in development.

The auth handler's return value decides the outcome by its truthiness:

- A truthy value (a user object, a non-empty string, a non-zero number, or `true`) authenticates the request and becomes `context.authUser`.
- A falsy value (`false`, `0`, `-0`, `0n`, `''`, `NaN`, `null` or `undefined`) fails authentication with `401`, and the route handler does not run. A check such as `(ctx) => ctx.request.headers.get("x-api-key") === API_KEY` therefore denies requests without the right key.
- Throwing (or rejecting) fails authentication with `401` too. A thrown `Response` (such as `APIError.forbidden(...)`) is returned as-is, and thrown `vector-framework/errors` classes keep their status codes (see [Error Handling](#error-handling)).

In TypeScript the handler may return the auth user (`VectorTypes["auth"]`), a boolean, `null` or `undefined`, directly or as a promise. Other truthy values authenticate at runtime but are type errors unless your `auth` type includes them. `ctx.authUser` is therefore typed as your auth user or `true`, so narrow away `true` before reading user fields (see [TypeScript Types](./typescript.md#typed-routes)).

`AuthKind` also controls OpenAPI `securitySchemes` generation for the route.
