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

## Bun AOT Compilation and Standalone Binaries

Vector supports Bun's Ahead-of-Time (AOT) compiler (`bun compile` / `bun build --compile --aot`) as well as standard standalone builds (`bun build --compile`), with zero extra consumer configuration.

### Static Production Builds (`vector build` and `vector compile`)

Runtime directory scanning (`RouteScanner`) and disk config loading (`ConfigLoader`) rely on dynamic `import()` calls that cannot be statically resolved into a standalone executable. Use the CLI to generate a static route manifest (`.vector/routes.generated.ts`) and compile against `vector-framework/static`:

```bash
# Generate static route manifest and compile (auto-detects Bun AOT support,
# falls back to `bun build --compile` on stable Bun):
bun vector compile --outfile dist/server

# Require Bun AOT explicitly (fails if the active Bun binary lacks AOT):
bun vector compile --aot --outfile dist/server

# Force non-AOT standalone executable on an AOT-capable Bun binary:
bun vector compile --no-aot --outfile dist/server

# Equivalent `vector build` invocation (with optional Bun AOT/hardening flags):
bun vector build --aot --trim --outfile dist/server
```

For profile-guided code/data layout in production binaries, record an execution order profile against representative traffic and feed it back into the final build:

```bash
# 1. Build an order-recording binary (passes `--aot-record-order` to Bun):
bun vector compile --aot --record-order --outfile dist/server-record

# 2. Run the binary against representative traffic to write the order file:
BUN_AOT_ORDER_OUT=./aot.order ./dist/server-record

# 3. Rebuild using the recorded order (passes `--aot-order` on AOT Bun, or
#    `--bytecode --format esm --bytecode-order` on stable Bun 1.4.1+):
bun vector compile --order ./aot.order --outfile dist/server
```

See [CLI and Route Discovery](./cli-and-discovery.md#command-behavior) for full flag documentation.

### Automatic `"aot"` Package Exports

Every public subpath in `vector-framework` (`vector-framework`, `vector-framework/static`, `vector-framework/errors`, `vector-framework/types`, `vector-framework/cache/redis`, `vector-framework/graphql`, `vector-framework/checkpoint`) publishes a typed `.aot.ts` entry under the `"aot"` export condition alongside its standard ESM/CJS JavaScript bundles:

- Standard `bun run` and `bun build --compile` resolve the `"import"` / `"require"` / `"default"` JavaScript entrypoints.
- `bun compile`, `bun check --aot`, and `bun build --compile --aot` automatically resolve the `"aot"` TypeScript entrypoints so Bun's AOT compiler retains full framework types.
- `vector-framework/static` omits `ConfigLoader`, `RouteScanner`, and checkpoint child-process code, keeps OpenAPI `/docs` assets embedded directly in the bundle, and tree-shakes cleanly with `--trim`.

### AOT-Safe Handler Patterns

Bun's AOT compiler emits direct machine-code property loads when object shapes stay closed and types match runtime values. Follow these rules in your routes and middleware:

1. **Store per-request data on typed `ctx.state` — never attach ad-hoc properties to `ctx`.**
   `VectorContext` is a closed object shape; declare your state interface via `VectorTypes["state"]` and populate it in `before` middleware:

```ts
import { route, startVector, type VectorConfigSchema, type VectorTypes } from "vector-framework/static";

interface RequestState {
  requestId?: string;
  startedAt?: number;
}

interface AppTypes extends VectorTypes {
  state: RequestState;
}

const health = route<AppTypes>({ method: "GET", path: "/health" }, (ctx) => ({
  status: "ok",
  requestId: ctx.state.requestId ?? "",
}));

export const aotConfig: VectorConfigSchema<AppTypes> = {
  hostname: "127.0.0.1",
  port: 3000,
  before: [
    (ctx) => {
      ctx.state.requestId = ctx.request.headers.get("x-request-id") ?? crypto.randomUUID();
      ctx.state.startedAt = Date.now();
    },
  ],
  after: [
    (response, ctx) => {
      if (ctx.state.requestId) {
        response.headers.set("x-request-id", ctx.state.requestId);
      }
      return response;
    },
  ],
};

export async function bootAotServer() {
  return await startVector<AppTypes>({
    config: aotConfig,
    routes: [health],
  });
}
```

2. **Read validated and coerced inputs from `ctx.validatedInput`.**
   Do not mutate `ctx.params`, `ctx.query`, `ctx.cookies`, or cast raw `ctx.content` with `as`. Vector keeps raw request fields true to their runtime types and puts schema-validated output on `ctx.validatedInput` (see [Schema Validation](./schema-validation.md#aot-compilation-and-validators)).
3. **Do not monkey-patch built-in prototypes.**
   Avoid mutating `Object.prototype`, `Array.prototype`, `Response.prototype`, or global constructors. Bun AOT freezes built-ins and depends on pristine prototypes for fast-path optimizations.
4. **Configure validators for AOT.**
   Validators that generate functions via `new Function()` at runtime fall back to the interpreter in AOT binaries. For Zod v4, call `z.config({ jitless: true })` at startup, or use a non-codegen Standard Schema library such as Valibot (see [AOT Compilation and Validators](./schema-validation.md#aot-compilation-and-validators)).

### Diagnosing Slow Paths, Guards, and Type Mismatches

Use Bun's AOT diagnostic flags during development and CI to inspect type guards and slow paths:

```bash
# Type-check with AOT rules and list runtime type guards:
bun check --aot --explain=guards ./entry.ts

# Machine-readable slow-path causes (NDJSON):
bun check --aot --explain=json ./entry.ts

# Compile with ranked slow-path explanations or JSON guard details:
bun compile --explain ./entry.ts --outfile dist/server
bun compile --explain=guards-json ./entry.ts --outfile dist/server

# Or forward --explain through the Vector CLI:
bun vector compile --aot --explain=guards --outfile dist/server
```

On Bun builds that expose `--aot-log-type-mismatches`, compile with `--aot-log-type-mismatches` and exercise your endpoints against test traffic to surface any runtime `[aot] type-mismatch` events (rebuild without the flag for production measurements).

In this repository, `bun run check:aot` packs `vector-framework`, installs it into an isolated fixture app, verifies `"aot"` export resolution, checks `--explain=guards` and `--explain=json` baselines, boots the compiled standalone binary, and exercises all routes with zero Vector framework type mismatches.
