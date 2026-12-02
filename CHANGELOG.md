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

- Route cache keys are now isolated per user identity, route template, resolved params, and HTTP method. Previously `cache` keys could be shared across users (`anonymous` fallback for `{ sub }` / `{ userId }` auth payloads), across path params, and across routes using the same explicit `key`, which could serve one client's response to another.
  - Default keys (`cache: <ttl>` / `cache: { ttl }`) now compose `method`, registered `routePath`, `pathname`, normalized `search`, and identity (`authUser.id ?? authUser.sub ?? authUser.userId`, or the value returned by the new `cacheIdentity` config option).
  - Explicit string `cache.key` is now a namespace (`method` + `routePath` + `key` + sorted params + identity) instead of a verbatim key; `cache.shared: true` opts back into cross-user sharing.
  - `auth` routes without a derivable identity now bypass the cache (with a one-time warning per route) instead of sharing an `anonymous` entry.
- Non-GET/HEAD routes no longer share a cached response across different request bodies: `cache` on other methods is ignored (one-time registration warning) unless `cache.key` is a function; function keys are prefixed with `method` + `routePath`.
- `checkpoint.cacheKeyOverride` now appends `checkpoint=<version>` to the cache key parts instead of replacing explicit route cache keys, so routes with the same `key` no longer collide on version-tagged requests.
- Checkpoint version strings are now validated everywhere: `vector checkpoint publish|rollback|remove` and `CheckpointManager` (`publish`, `readManifest`, `setActive`, `remove`) reject any value not matching `^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$` (and without `..`) with a usage error / thrown `Invalid checkpoint version`, closing a code-injection (`'${version}'` template interpolation) and path-traversal (`--version ../escaped` writing or recursively `rm -rf`-ing outside the storage dir) hole. The runtime resolver validates `x-vector-checkpoint-version` before any filesystem access (invalid header → `400 Invalid checkpoint version`), requires `manifest.version === requested` (case-sensitive), and keys processes/single-flight/backoff by the validated version; generated entrypoints now emit every interpolated value via `JSON.stringify`, and `parseManifest` throws on invalid `version`, unsafe `entrypoint` (must be a bare file name), or a non-hex `bundleHash` instead of fabricating `'unknown'`/`''` defaults.
- Checkpoint bundles are now verified against the manifest before a child process starts: `checkpoint.js` is stream-hashed (`sha256`) and compared with `bundleHash`/`bundleSize` (cached per `(path, size, mtimeMs)`); a mismatch throws `Checkpoint bundle hash mismatch for <version>` and no process is spawned. This detects corruption and partial writes on disk — it is not a defense against an attacker who can rewrite `manifest.json` (manifest signing remains out of scope).

Note: cache hit rates will change after this fix (keys gained parts), and POST/PUT/PATCH/DELETE caching stops unless `cache.key` is a function.
