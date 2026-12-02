# Routing and Request API

Use `route()` to define endpoints in route files.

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
interface RouteOptions {
  method: string;
  path: string;
  expose?: boolean;
  auth?: boolean | AuthKind;
  cache?: number | { ttl: number; key?: string | ((ctx) => string); shared?: boolean };
  rawRequest?: boolean;
  validate?: boolean;
  rawResponse?: boolean;
  responseContentType?: string;
  metadata?: unknown;
  schema?: {
    input?: StandardSchemaV1;
    output?:
      | Record<number | `${number}` | "default", StandardSchemaV1>
      | StandardSchemaV1;
  };
}
```

## Request Fields

Each handler receives a `VectorContext` object:

- `ctx.request`: native `Request`
- `ctx.params`: route params object (default `{}`)
- `ctx.query`: parsed query object from URL (default `{}`)
- `ctx.cookies`: parsed cookies object from `cookie` header (default `{}`)
- `ctx.content`: parsed request body (non-raw, non-GET/HEAD)
- `ctx.validatedInput`: validator output (`schema.input`)
- `ctx.authUser`: auth payload for `auth: true` routes
- `ctx.metadata`: route metadata from options (always present; defaults to `{}`)
- `ctx.<customField>`: your own per-request values set in middleware/hooks

## Raw Request and Raw Response

- `rawRequest: true` skips body parsing.
- `rawResponse: true` returns raw handler output (no JSON wrapping).
- `validate: false` disables `schema.input` validation for the route (raw and non-raw requests).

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

## Params, Query, Cookies

- `ctx.params`, `ctx.query`, and `ctx.cookies` are always available on context.
- When `schema.input` is enabled, prefer `ctx.validatedInput.params|query|cookies` for validated/coerced values.
- Use `ctx.params|query|cookies` for baseline access when no schema is defined.

## Caching

- `cache: 60` caches handler output for 60 seconds.
- `cache: { ttl: 60 }` is equivalent to `cache: 60`.
- Only `GET` and `HEAD` routes are cached by default. Other methods bypass the cache unless `cache.key` is a function (a one-time `[vector] cache ignored for ...` warning is logged at registration).

### Cache key composition

Keys are built as `JSON.stringify([...parts])`, so parts are encoded unambiguously:

- Default key (`cache: <ttl>` or `cache: { ttl }`): `method`, registered `routePath`, request `pathname`, normalized `search` (query params sorted), and user identity.
- String `key` (`cache: { ttl, key: 'k' }`) is a namespace: `method`, registered `routePath`, your `key`, sorted resolved params, and user identity (the query string is excluded). Two routes using the same `key: 'k'` never collide, and `/users/:id` with `key: 'user'` gets one entry per `id`.
- Function `key` (`cache: { ttl, key: (ctx) => JSON.stringify(ctx.content) }`): the returned value is prefixed with `method` and `routePath`, so it cannot collide across routes. Function keys are the only way to cache non-GET methods, and `ctx.content` is already parsed when the key is built.
- Validation failures are never cached: body parsing and `schema.input` validation run before the cache lookup.
- With `checkpoint.cacheKeyOverride: true`, `checkpoint=<version>` is appended to the parts of explicit string keys for version-tagged requests (never replacing the key).

### Identity and `shared`

- Identity defaults to `authUser.id ?? authUser.sub ?? authUser.userId`, stringified. Customize it with the `cacheIdentity(authUser)` config option (returning `null`/`undefined` means "no identity").
- Unauthenticated routes use `anonymous`.
- On `auth` routes with no derivable identity (and `shared` not `true`), the cache is bypassed per request and a warning is logged once per route.
- `cache: { ttl: 60, shared: true }` omits identity from the key so all users share one entry (explicit opt-in).

## Error Handling

Handlers may throw `APIError` responses, plain `Error`s, or `vector-framework/errors` classes. All thrown values are mapped to the standard error body (`{ "error": true, "message": ..., "statusCode": ..., "timestamp": ... }`).

- `VectorError` classes map to their documented status codes: `AuthenticationError` 401, `ValidationError` 400, `RouteNotFoundError` 404, `ServerError` 500, `ConfigurationError` 500 (no `statusCode` set). 4xx messages are always public; 5xx messages (including `ConfigurationError`) are redacted to `"Internal Server Error"` outside development. Cross-bundle instances are recognized via a `Symbol.for('vector-framework.error')` brand, so `instanceof` is not required.
- Any other thrown error yields `500`. Outside development the body message is `"Internal Server Error"` and the original error is always logged server-side (`console.error`); in development the original message is returned.
- Thrown `Response` objects are returned as-is.
- `schema.input` failures return `422` with normalized `issues` (`message`, `path`, `code`); per-issue `raw` validator output is included only in development. If the validator itself throws a non-issue value, the `500` message is `"Internal Server Error"` outside development (with the real error logged). A malformed schema object (not a Standard Schema) keeps the stable `"Invalid route schema configuration"` message.
- `expose: false` yields `403` and auth failures yield `401` (`"Unauthorized"` outside development, the inner message in development); neither runs `after` middleware.

Development mode is `development ?? (NODE_ENV === "development")` (see `docs/configuration.md`); an unset `NODE_ENV` is production-safe.

## Authentication

When `auth` is truthy (`true` or an `AuthKind` enum value), Vector invokes your configured auth handler before running the route.
If `defaults.route.auth` is an `AuthKind`, `auth: true` routes inherit that kind for OpenAPI security generation.
Startup fails fast with `Route GET /x has auth enabled but no auth handler is configured (vector.config.ts → auth)` when a registered `auth` route has no `auth` handler configured; routes added after startup fall back to a per-request `401`.

If auth fails, a `401` response is returned.
Auth-failure `401` responses are early short-circuit responses, so route `after` middleware does not run for them.
Outside development the body message is `"Unauthorized"`; the handler's own message is only exposed in development.

`AuthKind` also controls OpenAPI `securitySchemes` generation for the route.
