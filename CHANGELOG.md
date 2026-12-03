# Changelog

All notable changes to `vector-framework` are documented in this file.
The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/); entries accumulate under `## Unreleased` from merged tickets and are cut into version headings by maintainers at release time — do not invent version headings. See [CONTRIBUTING.md](CONTRIBUTING.md#adding-a-changelog-entry) for how to add an entry.

## Unreleased

### Added

<!-- No new features recorded in this cycle yet. Add your bullet here. -->

### Changed

_Behavior change: middleware sees more responses._

- `finally` (`after`) middleware now runs for **every** matched-route response: `before` short-circuits (`before` returning `Response`), auth failures (`401`), `expose: false` rejections (`403`), and `404` for unmatched routes (previously only handler results and thrown errors/responses). With CORS enabled, CORS headers are still applied **after** `finally` on all of these. `context.authUser` is unset on `401`/`403` short-circuits, and `404` contexts carry no route `metadata`/`params`/`query`/`cookies` — `finally` handlers must tolerate that. `finally` intentionally does NOT run for CORS preflight (`OPTIONS`) responses.
- Legacy `addRoute` tuple handlers that return a falsy value for an exact registered path now run exactly once and end in `404` (previously the same handler ran a second time inside the matcher loop, possibly with a consumed body).
- `addRoute`, `bulkAddRoutes`, `getRoutes`, and `LegacyRouteEntry` are deprecated (kept for backward compatibility); `discoverRoutes` logs a one-time warning when a route file exports a legacy tuple.

### Fixed

_Behavior change expected in next minor._

- Route paths are now regex-escaped (`src/utils/path.ts` `buildRouteRegex` tokenizes by `/` and escapes static segments): `/a+b` matches `/a+b` but no longer `/aab`, `/v1/(legacy)` no longer serves `/v1/legacy`, and `.` no longer matches any character. `:name`, `.:ext`, `:name+`, `*`, and trailing-slash semantics are unchanged.
- A path that matches a route but not its method now returns `405` with a sorted `Allow` header (registered methods plus implicit `HEAD` when `GET` exists, and `OPTIONS` always) instead of `404`; unknown paths still return `404`. `OPTIONS` to a known path without an explicit `OPTIONS` handler now returns `204` + `Allow` (previously `404`), and with CORS enabled a request is answered as a preflight only when `OPTIONS` carries both `Origin` and `Access-Control-Request-Method` (bare `OPTIONS` to an unknown path is `404` again). `finally` middleware and CORS headers apply to both.
- `reusePort` now defaults to `false` (`Bun.serve` receives `reusePort: config.reusePort === true` in `VectorServer.start()` and `startVector()`, previously `!== false`). Without an explicit `reusePort: true`, a second server binding the same port fails fast with `Port N is already in use` instead of the kernel load-balancing old and new code.
- Route files that throw at import no longer deploy silently: `RouteScanner.scan()` collects `{ path, error }` into `scanner.errors`, and startup throws one error listing every failing file when `strictRouteLoading` is enabled (new `VectorConfig`/`vector.config.ts` option, default `!development`). In development each failure is logged and the server starts with the routes that loaded.
- Route caching now stores a serializable response envelope (`{ v: 1, status, statusText, headers, body, bodyEncoding }` — `base64` for binary bodies) instead of the raw factory value or a `Response`:
  - Custom cache handlers (e.g. the documented Redis `JSON.stringify`/`JSON.parse` example) round-trip correctly: a `201 { created: true }` + `x-a: 1` hit returns `201`, the header, and the same body (`JSON.stringify(new Response(...)) === '{}'` no longer yields an empty `200`), and binary bodies (`[0, 255, 1, 2]`) survive byte-for-byte.
  - Every cache hit rebuilds a **new** `Response`, and the built-in memory store `structuredClone`s plain values on store AND read (`response.clone()` special case removed), so mutating a returned object no longer mutates the cached entry (`{ list: [1] }` stays `[1]` after `v.list.push(2)`).
  - The in-memory store is now a bounded LRU: new `memoryCache: { maxEntries?: number; maxBytes?: number }` config (default `maxEntries: 1000`, evicting oldest on insert; hits refresh recency) caps cardinality when random query values (`?r=<n>`) or checkpoint version headers produce thousands of distinct keys, and cache handlers MUST let factory errors propagate (they are never stored).
  - Cached routes are fully buffered: SSE/streaming responses must not use `cache`.

### Security

_BREAKING (security)._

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

_Security fix (behavior change expected in next minor)._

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
- The route cache now stores **only successful, cookie-free, non-private responses** (`2xx` + no `Set-Cookie` + `cache-control` without `no-store`/`private`), closing two shared-cache holes:
  - `422` validation failures (e.g. `?page=abc` on a route with an explicit string `cache.key`, which ignores the query) and `4xx`/`5xx`/thrown-`APIError` results are returned directly and never poison the shared key for the full TTL — a later valid request returns `200` and a failing handler re-runs on every request.
  - Responses that set cookies (`Set-Cookie`, e.g. `sid=session-1`) run the handler on every request and each client receives its own cookie instead of a previous user's session (session fixation); checkpoint gateway `503`s (version unavailable or socket error) are likewise never stored, so the next request within the TTL returns the cached `200` once the version is available.
- Checkpoint version strings are now validated everywhere: `vector checkpoint publish|rollback|remove` and `CheckpointManager` (`publish`, `readManifest`, `setActive`, `remove`) reject any value not matching `^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$` (and without `..`) with a usage error / thrown `Invalid checkpoint version`, closing a code-injection (`'${version}'` template interpolation) and path-traversal (`--version ../escaped` writing or recursively `rm -rf`-ing outside the storage dir) hole. The runtime resolver validates `x-vector-checkpoint-version` before any filesystem access (invalid header → `400 Invalid checkpoint version`), requires `manifest.version === requested` (case-sensitive), and keys processes/single-flight/backoff by the validated version; generated entrypoints now emit every interpolated value via `JSON.stringify`, and `parseManifest` throws on invalid `version`, unsafe `entrypoint` (must be a bare file name), or a non-hex `bundleHash` instead of fabricating `'unknown'`/`''` defaults.
- Checkpoint bundles are now verified against the manifest before a child process starts: `checkpoint.js` is stream-hashed (`sha256`) and compared with `bundleHash`/`bundleSize` (cached per `(path, size, mtimeMs)`); a mismatch throws `Checkpoint bundle hash mismatch for <version>` and no process is spawned. This detects corruption and partial writes on disk — it is not a defense against an attacker who can rewrite `manifest.json` (manifest signing remains out of scope).

Note: cache hit rates will change after this fix (keys gained parts), and POST/PUT/PATCH/DELETE caching stops unless `cache.key` is a function.
