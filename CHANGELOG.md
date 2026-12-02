# Changelog

## Unreleased

### Security fix (behavior change expected in next minor)

- Route cache keys are now isolated per user identity, route template, resolved params, and HTTP method. Previously `cache` keys could be shared across users (`anonymous` fallback for `{ sub }` / `{ userId }` auth payloads), across path params, and across routes using the same explicit `key`, which could serve one client's response to another.
  - Default keys (`cache: <ttl>` / `cache: { ttl }`) now compose `method`, registered `routePath`, `pathname`, normalized `search`, and identity (`authUser.id ?? authUser.sub ?? authUser.userId`, or the value returned by the new `cacheIdentity` config option).
  - Explicit string `cache.key` is now a namespace (`method` + `routePath` + `key` + sorted params + identity) instead of a verbatim key; `cache.shared: true` opts back into cross-user sharing.
  - `auth` routes without a derivable identity now bypass the cache (with a one-time warning per route) instead of sharing an `anonymous` entry.
- Non-GET/HEAD routes no longer share a cached response across different request bodies: `cache` on other methods is ignored (one-time registration warning) unless `cache.key` is a function; function keys are prefixed with `method` + `routePath`.
- `checkpoint.cacheKeyOverride` now appends `checkpoint=<version>` to the cache key parts instead of replacing explicit route cache keys, so routes with the same `key` no longer collide on version-tagged requests.

Note: cache hit rates will change after this fix (keys gained parts), and POST/PUT/PATCH/DELETE caching stops unless `cache.key` is a function.
