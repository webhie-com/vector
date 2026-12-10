# Performance Notes

Vector performance comes from a small runtime model:

- Bun runtime and native APIs
- Zero runtime routing dependencies
- Bun's native router: routes whose paths Bun can match the same way (plain segments and
  whole-segment `:params`) are registered with `Bun.serve({ routes })`, so those requests skip
  JavaScript routing. Everything else (wildcards, `:param+`, missing methods, trailing slashes)
  falls through to the pre-compiled JS matchers, with the same priority order
- Built-in cache hooks to avoid duplicate expensive work

Benchmarks in this repository include load, soak, and benchmark scripts under `bench/`.

Run examples:

```bash
bun run bench:load
bun run bench:soak
bun run bench
bun run bench:io-schema
```

`bench:io-schema` is a concurrency sweep with mixed validated API traffic and
Promise-based simulated I/O, useful for estimating max RPS under typical app patterns.

## Distributed caching with Bun.redis

For multi-instance deployments, the built-in LRU can be replaced with the optional
`vector-framework/cache/redis` adapter (see `docs/configuration.md`): a `CacheHandler` on Bun's
native `Bun.redis` / `RedisClient` (zero npm dependencies, no connection at import time, tree-shakes
when unused). It stores serializable response envelopes with a native `EX`/`PX` TTL, deduplicates
concurrent misses per key (singleflight), and fails open to `factory()` on Redis outages so cache
availability never blocks the request path:

- `commandTimeoutMs` (default `250`): each Redis command is capped at this. A slower command counts
  as a failure: the request is served by `factory()` and the timeout error goes to `onError`. A
  cache miss can send two commands (`GET`, then `SET`), and each has its own cap.
- `retryAfterMs` (default `1000`): any Redis error opens a circuit, whether a timeout, a lost
  connection, or an error reply such as `WRONGTYPE` or `OOM`. While it is open, Redis is skipped
  entirely: lookups go straight to `factory()` and their writes are dropped. After `retryAfterMs`, a
  single command probes Redis. Success closes the circuit; failure reopens it for twice as long,
  capped at 30 seconds. A `retryAfterMs` above 30 seconds is used for every wait and never doubles.
- Before each probe, a client the adapter created from `url`/`options` is closed and replaced, so
  caching resumes once Redis is back, without restarting the process. With none of `client`, `url`
  or `options`, the adapter starts on `Bun.redis` and moves to its own `new RedisClient()` (same
  `REDIS_URL` defaults), leaving `Bun.redis` open for the rest of the app. A `client` you pass in is
  never closed or replaced; it only gets the timeout and the circuit.
- Both options must be numbers greater than 0 and at most 2 147 483 647 (the largest timer delay).
  Anything else, such as `0`, `NaN` or `Infinity`, makes `createRedisCache()` throw a `RangeError`.
- **No entry count cap:** the adapter imposes no client-side entry count or byte limit and ignores
  `memoryCache` (`memoryCache` applies only to the built-in in-memory LRU, where `maxBytes` is also
  unset by default). Entries expire only by their `EX`/`PX` TTL, so configure Redis's own
  `maxmemory` and eviction policy (for example `allkeys-lru`) to cap Redis memory usage.

```ts
import { createRedisCache } from 'vector-framework/cache/redis';

const config = {
  cache: createRedisCache({
    url: process.env.REDIS_URL,
    keyPrefix: 'vector:',
    commandTimeoutMs: 250, // the default
    retryAfterMs: 1000, // the default
    onError: (error) => console.warn('[redis cache]', error),
  }),
};
```

Performance depends on route logic, auth/cache integrations, and infrastructure.
Use benchmark numbers as directional rather than absolute.
