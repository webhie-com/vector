# Changelog

## Unreleased

### BREAKING (security)

- Error responses no longer leak internal details, `vector-framework/errors` classes map to real status codes, and development-only surfaces now default to off. Development mode is resolved as `development ?? (NODE_ENV === "development")`, so deployments that forget `NODE_ENV=production` (including programmatic `startVector()`) are treated as production.
  - Handler and validator failures return `500` with `message: "Internal Server Error"` outside development (the original error is always logged server-side via `console.error`); `401` auth failures return `message: "Unauthorized"`; `422` bodies omit per-issue `raw` validator output. In development the original messages and `raw` issues are returned as before.
  - Thrown `VectorError` classes (`AuthenticationError` 401, `ValidationError` 400, `RouteNotFoundError` 404, `ServerError` 500, `ConfigurationError` 500) now map to the standard `APIError` body (`{ error: true, message, statusCode, timestamp }`) instead of a generic `500`; cross-bundle instances are detected via a `Symbol.for('vector-framework.error')` brand. `handleError()` is deprecated (same mapping, kept exported).
  - `/openapi.json` is no longer published when `development` is unset and `NODE_ENV` is not `development`; `openapi: true` / `openapi: { enabled: true }` still force it on (with a startup warning when `development` is not `true`).
  - Startup now throws (`Route GET /x has auth enabled but no auth handler is configured (vector.config.ts → auth)`) when a registered `auth` route has no `auth` handler; the missing-handler `401` message now references the `auth` config option (there is no `vector.protected()` API).
  - **Migration:** to opt back into the old verbose behavior, set `development: true` (or `NODE_ENV=development`) in the environment/config, and `openapi: true` to keep `/openapi.json` public in production-like deployments.

- CORS no longer reflects arbitrary request origins with credentials. `credentials` now defaults to `false` everywhere (previously `true`), and combining `origin: "*"` with `credentials: true` throws at startup with a descriptive error instead of silently echoing back any `Origin` header.
  - `cors: true` in `vector.config.ts` now expands to `{ origin: "*", credentials: false }`.
  - `cors: false` is now honored as an explicit opt-out (it is preserved by the config loader instead of being treated as "unset").
  - `vector start` no longer injects CORS when the config does not set `cors`; responses carry no `Access-Control-*` headers. `vector dev` still injects `origin: "*"` but never with `credentials: true`.
  - Origin reflection (`Access-Control-Allow-Origin: <request origin>` + `Access-Control-Allow-Credentials: true` + `Vary: Origin`) remains available only with an explicit `origin` list or an origin predicate function.
  - **Migration:** if you relied on the old credentialed wildcard behavior, set `credentials: true` together with an explicit `origin` list (or predicate), e.g. `cors: { origin: ["https://app.example.com"], credentials: true }`.

### Security fix (behavior change expected in next minor)

- Request bodies are now parsed safely and completely, and cookie serialization is validated (shared `src/utils/request-input.ts` used by both the router and `http.ts`):
  - Malformed JSON bodies (`{bad` + `application/json`) now return `400` with `message: "Malformed JSON body"` before validation/handler instead of silently setting `ctx.content = null`. An empty JSON body yields `ctx.content === undefined` (not `400`).
  - JSON detection is case-insensitive and honors structured suffixes: `Application/JSON; charset=utf-8` and `application/vnd.api+json` / `application/problem+json` / `application/merge-patch+json` parse as objects. `text/*` and missing content types still parse as text; any other type (`application/octet-stream`, `image/*`, …) is no longer forced through `.text()` — the stream stays unread and `ctx.content` is `undefined`, so the handler can read `ctx.request` itself (binary data is preserved byte-for-byte).
  - Chunked / `duplex: 'half'` requests with `schema.input` no longer skip body reading when validation without body succeeds: "validate without body" is kept only as an early reject (explicit non-body issues → `422` without reading the body); in every other case (including success) the body is read and the schema is validated again, so `body: z.object({...}).optional()` receives `validatedInput.body` and `ctx.content`.
  - `?constructor=a&toString=b&__proto__=c` and cookies named `constructor`/`__proto__` no longer corrupt `ctx.query` / `ctx.cookies` prototypes: keys accumulate in a `Map` and become own data properties (`Object.fromEntries`), so `Object.getPrototypeOf(ctx.query) === Object.prototype` (repeated query keys still yield arrays; cookies keep last-duplicate-wins).
  - `Set-Cookie` object cookies are validated against RFC 6265: invalid names (token grammar), values containing CTLs/whitespace/`"`/`,`/`;`/`\`, or `;`/CTLs in `domain`/`path` now throw `TypeError` (e.g. `Invalid cookie value for "a"`) instead of letting `value = 'x; Domain=.evil.com'` inject attributes. `sameSite: 'None'` without `secure` automatically adds `Secure` and logs a one-time warning. Raw string cookies remain pass-through.
- `Bun.serve` now enforces a framework-default `maxRequestBodySize` of **10 MB** (previously Bun's 128 MB default). Configure it via `maxRequestBodySize` in `vector.config.ts` (`0` or `Infinity` restores Bun's default). Oversized requests (both `Content-Length` and chunked) are rejected with `413` before the handler runs. Routes can set a tighter `bodyLimit: <bytes>`: `Content-Length > bodyLimit` yields `413` before reading, and chunked bodies are counted while reading and aborted with `413` once over.
- `application/x-www-form-urlencoded` bodies with repeated fields (`a=1&a=2`) now yield arrays (`{ a: ['1', '2'] }`) instead of last-value-wins via `Object.fromEntries(formData)`.

Note: routes that relied on malformed JSON yielding `ctx.content = null`, unknown/binary content types being coerced to text, or streaming requests with an optional `body` schema silently skipping body reads now observe the corrected behavior.

- Route cache keys are now isolated per user identity, route template, resolved params, and HTTP method. Previously `cache` keys could be shared across users (`anonymous` fallback for `{ sub }` / `{ userId }` auth payloads), across path params, and across routes using the same explicit `key`, which could serve one client's response to another.
  - Default keys (`cache: <ttl>` / `cache: { ttl }`) now compose `method`, registered `routePath`, `pathname`, normalized `search`, and identity (`authUser.id ?? authUser.sub ?? authUser.userId`, or the value returned by the new `cacheIdentity` config option).
  - Explicit string `cache.key` is now a namespace (`method` + `routePath` + `key` + sorted params + identity) instead of a verbatim key; `cache.shared: true` opts back into cross-user sharing.
  - `auth` routes without a derivable identity now bypass the cache (with a one-time warning per route) instead of sharing an `anonymous` entry.
- Non-GET/HEAD routes no longer share a cached response across different request bodies: `cache` on other methods is ignored (one-time registration warning) unless `cache.key` is a function; function keys are prefixed with `method` + `routePath`.
- `checkpoint.cacheKeyOverride` now appends `checkpoint=<version>` to the cache key parts instead of replacing explicit route cache keys, so routes with the same `key` no longer collide on version-tagged requests.

Note: cache hit rates will change after this fix (keys gained parts), and POST/PUT/PATCH/DELETE caching stops unless `cache.key` is a function.
