# Checkpoints (experimental)

> **Experimental.** Checkpoints are off unless you opt in with `experimental: { checkpoints: true }` in your Vector config. They may change or break in any release, have known open defects, and are **not covered by the [security policy](../SECURITY.md)** until they graduate. Do not rely on them in production.
>
> Without the opt-in, a `checkpoint` config block (unless `enabled: false`) or an explicit `checkpointGateway` instance makes startup fail with an error naming the flag: `startVector()` rejects, and `vector start` and `vector dev --no-watch` exit `1` (`vector dev` in watch mode prints the error and waits for a file change, like any other startup error). With the opt-in, the server logs one warning at startup when a checkpoint gateway actually starts (no warning is logged when no gateway starts, such as with no `checkpoint` block, `checkpoint: { enabled: false }`, or `checkpointGateway: null`). `vector checkpoint <command>` needs `--experimental` or the same config flag.

Checkpoints let a Vector server run **frozen, versioned snapshots of your route handlers** side by side with your live routes. Each published version is bundled at publish time and executed on demand inside an isolated Bun child process over a Unix domain socket.

## Concept

When you run `vector checkpoint publish`, Vector compiles your route modules into a self-contained ESM bundle (`checkpoint.js`, default `compileMode: "js"`) or an opt-in native standalone executable (`checkpoint` with `--aot` / `compileMode: "aot"`) and stores it under `storageDir`. At runtime, your live Vector process remains the single entry point and gateway:

- **Frozen at publish time (runs in the checkpoint child):** `route()` handlers, `graphql()` route groups (see [GraphQL Standalone Binaries and Checkpoints](./graphql.md#standalone-binaries-and-checkpoints)), their static route options (`rawRequest`, `rawResponse`, `bodyLimit`, `responseContentType`, fallback `metadata`), their imported route code, and any published `--embed` / `--sidecar` assets.
- **Live in the parent server:** `vector.config.ts`, `before` and `after` middleware, `auth`, `cache`, `cors`, `expose` checks, `schema.input` validation, `maxRequestBodySize`, and the live route table.

### When to Use Checkpoints

- **Header-pinned API versions:** keep older handler behavior available for clients sending an explicit version header while evolving your live routes.
- **Canary or cohort verification:** compare a frozen handler build against live code behind the same auth, middleware, and config.
- **Reproducible handler snapshots:** pin an exact bundled build (verified by SHA-256 before spawn) without maintaining duplicate route folders in your repository.

> **Platform and runtime requirements:** Checkpoints require POSIX Unix domain sockets (Windows is explicitly unsupported). The full `vector-framework` runtime (`vector start`, `vector dev`, or `startVector()` from `vector-framework`) includes the checkpoint gateway. The compiled static runtime (`vector-framework/static`) does not bundle it by default, but accepts one passed explicitly through `checkpointGateway`: `createCheckpointGateway` from `vector-framework/checkpoint`, either as an instance or as a factory alongside a `checkpoint` block. The experimental opt-in applies on both runtimes.

## Quick Start

### 1. Opt in and enable checkpoints in `vector.config.ts`

```ts
import type { VectorConfigSchema } from "vector-framework";

const config: VectorConfigSchema = {
  port: 3000,
  hostname: "localhost",
  routesDir: "./routes",
  // Required: checkpoints are experimental.
  experimental: { checkpoints: true },
  checkpoint: {
    enabled: true,
    storageDir: "./.vector/checkpoints",
  },
};

export default config;
```

### 2. Publish a checkpoint

```bash
bun vector checkpoint publish --version 1.0.0 --routes ./routes
```

This bundles the routes discovered under `./routes` into `.vector/checkpoints/1.0.0/checkpoint.js` and writes `.vector/checkpoints/1.0.0/manifest.json`. The CLI reads `experimental.checkpoints` from `./vector.config.ts`; without it, pass `--experimental`.

### 3. Start the server and send a version-tagged request

```bash
bun vector start
```

Requests without the version header run your live route handlers. Requests that send `x-vector-checkpoint-version` are forwarded to that checkpoint's child process:

```bash
# Handled by your current live routes
curl http://localhost:3000/hello

# Handled by frozen checkpoint 1.0.0 (spawned on first request)
curl -H "x-vector-checkpoint-version: 1.0.0" http://localhost:3000/hello
```

## Configuration Reference

The `checkpoint` block lives in `vector.config.ts` (see [Configuration](./configuration.md) for the full `VectorConfigSchema`). It only takes effect next to `experimental: { checkpoints: true }`; without that flag an enabled `checkpoint` block fails startup.

| Key | Type | Default | Description |
| --- | --- | --- | --- |
| `enabled` | `boolean` | `true` (when `checkpoint` is present) | Enables the checkpoint gateway on startup. Set to `false` to keep the config block without starting the gateway. |
| `storageDir` | `string` | `".vector/checkpoints"` | Root directory for stored checkpoints, archives, and assets (resolved relative to `process.cwd()`). |
| `maxCheckpoints` | `number` | `10` | Maximum number of versions kept after `publish`. Older versions (by `createdAt` descending) are pruned, excluding the active version and any version with a live child PID. Set `<= 0` to disable pruning. |
| `versionHeader` | `string` | `"x-vector-checkpoint-version"` | Request header name (lowercased/trimmed) used to select a checkpoint version. When omitted, `"x-vector-checkpoint"` is also accepted as a fallback alias. When explicitly configured, only the configured header is checked. |
| `idleTimeoutMs` | `number` | `600000` (10 min) | Milliseconds of inactivity before an unpinned child is stopped (`SIGTERM`, then `SIGKILL` after 5 s). Deferred while requests or streams are in flight; set `<= 0` to disable idle shutdown. |
| `forwardTimeoutMs` | `number` | `30000` (30 s) | Milliseconds to wait for response **headers** from the child before returning JSON `504` (`Checkpoint timed out`). Cleared once headers arrive so SSE and streaming responses flow indefinitely. Set `0` to disable. On timeout, the gateway probes `/_vector/health` (deduplicated per child) and invalidates the child only if the probe fails. |
| `maxRunningChildren` | `number` | `4` | Maximum number of checkpoint child processes running concurrently. When spawning a new version would exceed this cap, the least-recently-used idle (unpinned, no in-flight requests) child is stopped first; if none is idle, the request returns `503`. Set `<= 0` to disable. |
| `cacheKeyOverride` | `boolean` | `true` | Adds the checkpoint version to explicit string route cache keys (`cache: { ttl, key: "..." }`) on version-tagged requests, so versions and requests without the header never share an entry. `false` shares the entry (details below). |
| `compileMode` | `"js" \| "aot"` | `"js"` | Default compilation mode for `vector checkpoint publish` (and `CheckpointManager.publish()`). `"js"` emits minified ESM `checkpoint.js`; `"aot"` compiles a native standalone executable (`checkpoint`) pinned to the build host's `platform` and `arch`. |

### Full checkpoint config example

```ts
import type { VectorConfigSchema } from "vector-framework";

const config: VectorConfigSchema = {
  port: process.env.PORT ?? 3000,
  hostname: "0.0.0.0",
  routesDir: "./routes",
  experimental: { checkpoints: true },
  checkpoint: {
    enabled: true,
    storageDir: "./.vector/checkpoints",
    maxCheckpoints: 10,
    versionHeader: "x-vector-checkpoint-version",
    idleTimeoutMs: 600_000,
    forwardTimeoutMs: 30_000,
    maxRunningChildren: 4,
    cacheKeyOverride: true,
    compileMode: "js",
  },
};

export default config;
```

### `cacheKeyOverride` Semantics

Route cache isolation interacts with checkpoints differently depending on how `cache` is declared on a route:

- **Default keys (`cache: 60` or `cache: { ttl: 60 }`) and function keys (`cache: { ttl: 60, key: (ctx) => ... }`):** Vector **always** appends `:checkpoint=<version>` to the cache key on version-tagged requests, regardless of `cacheKeyOverride`.
- **Explicit string keys (`cache: { ttl: 60, key: "catalog" }`):**
  - With `cacheKeyOverride: false` (explicit opt-in), the checkpoint version is **not** included in the explicit string key parts, so all versions and requests without the version header share that cache entry. Whichever request misses first fills it, so any client that sends a valid version header can decide what header-less requests are served until the entry expires. Only use it for routes that return the same response in every version.
  - With `cacheKeyOverride: true` (default), Vector appends `"checkpoint=<version>"` to the cache key parts array for version-tagged requests. It **never replaces** the explicit key, so different routes using the same string key and different checkpoint versions cannot collide, and a version-tagged request never fills the entry that requests without the header read.

## CLI Reference

Every subcommand loads `vector.config.ts` from the current working directory (or the path given via `-c` / `--config <path>`) the same way `vector start` does, and requires `--experimental` (anywhere after `checkpoint`) or `experimental: { checkpoints: true }` in the loaded config; otherwise it exits `1` without touching storage. Config loading fails closed: a config that fails to load (`Failed to load config from <path>: <cause>`), does not default-export an object, or an explicit `--config` path that does not exist (`Config file not found: <path>`) exits `1` (even with `--experimental`) instead of falling back to defaults or printing the opt-in error. `-h` / `--help` (top level or on any subcommand) works without loading config or opting in.

### Config Loading and Option Precedence

Settings resolve in **CLI flag > config (`vector.config.ts` / `--config <path>`) > built-in default** order, so CLI commands target the same storage directory, routes, and compile mode as `vector start`:

| Setting | CLI flag | Config key | Built-in default | Applies to |
| --- | --- | --- | --- | --- |
| Storage directory | `-s, --storage <dir>` | `checkpoint.storageDir` | `.vector/checkpoints` | `publish`, `list`, `activate`, `rollback`, `remove` |
| Routes directory | `-r, --routes <dir>` | `routesDir` | `./routes` | `publish` |
| Compile mode | `--aot` (`"aot"`) / `--no-aot` (`"js"`) | `checkpoint.compileMode` | `"js"` | `publish` |
| Max checkpoints | _(config only)_ | `checkpoint.maxCheckpoints` | `10` | `publish` |
| Route exclude patterns | _(config only)_ | `routeExcludePatterns` | built-in excludes only | `publish` |

Relative `storageDir` and `routesDir` paths are resolved relative to `process.cwd()`, matching `vector start`. `-c` / `--config <path>` is accepted in any form (`-c <path>`, `-c=<path>`, `--config <path>`, `--config=<path>`) either before or after the subcommand.

Running `bun vector checkpoint --help` (or `bun vector checkpoint`) prints:

```text
Usage: vector checkpoint <command>

Checkpoints are experimental: pass --experimental or set `experimental: { checkpoints: true }`
in vector.config.ts. They may change or break in any release and are not covered by SECURITY.md.

Commands:
  publish   --version <ver> [--routes <dir>] [--storage <dir>] [--config <path>] [--embed <path>] [--sidecar <path>] [--aot] [--force]
                                              Build and store a checkpoint
  list                                          List all stored checkpoints
  activate  <version>                           Set the active checkpoint (pre-started and kept warm on next server start)
  rollback  <version>                           Deprecated alias for activate
  remove    <version>                           Delete a checkpoint

Options:
  -v, --version   Semver version string (e.g. 1.2.0)
  -c, --config    Path to config file (default: vector.config.ts)
  -r, --routes    Routes directory (default: config routesDir, or ./routes)
  -s, --storage   Checkpoint storage dir (default: config checkpoint.storageDir, or .vector/checkpoints)
      --aot       Compile checkpoint as a native standalone binary (compileMode: "aot"; use --no-aot for "js")
      --force     Replace an existing version (dir + archive) instead of failing
      --embed     Embed an asset file (repeatable)
      --sidecar   Publish an asset as a sidecar blob (repeatable)
      --experimental  Opt in to checkpoints for this command
  -h, --help      Show this help and exit
```

### Subcommands

#### `publish`

```bash
bun vector checkpoint publish --version <ver> [--routes <dir>] [--storage <dir>] [--config <path>] [--embed <path>] [--sidecar <path>] [--aot | --no-aot] [--force]
```

Discovers `route()` exports under `--routes` (or `routesDir` from config, default `./routes`, applying `routeExcludePatterns` from config), generates an entrypoint, bundles it with `Bun.build` into `checkpoint.js` (or compiles a native standalone executable `checkpoint` when `--aot` or `checkpoint.compileMode: "aot"` is active), collects declared assets, stages `_archives/<version>.tar.gz`, writes `manifest.json` (`readyProtocol: 4`), atomically swaps the version directory into place, and prunes versions beyond `maxCheckpoints` (from `checkpoint.maxCheckpoints`, default `10`).

In both modes, your route code and the packages bundled with it read `process.env.NODE_ENV` when the checkpoint child runs, as in `vector build` output: they see the `NODE_ENV` the child inherits from your server, not the one `publish` ran with. Bun's bundler would otherwise replace it with the publishing process's `NODE_ENV`, or `"development"` when that is unset.

- `-v, --version <ver>` (required): Version identifier matching the [version-format rules](#version-format-rules).
- `-c, --config <path>` (default: `vector.config.ts`): Path to the Vector config file.
- `-r, --routes <dir>` (default: config `routesDir`, or `./routes`): Route discovery directory. Default-export function routes are skipped; only `route()` definitions are registered in checkpoint bundles.
- `-s, --storage <dir>` (default: config `checkpoint.storageDir`, or `.vector/checkpoints`): Checkpoint storage directory.
- `--aot` / `--no-aot` (default: config `checkpoint.compileMode`, or `"js"`): `--aot` sets `compileMode: "aot"`, compiling the checkpoint into a native standalone binary (`checkpoint`, chmod `0755`, using Bun AOT when supported or `bun build --compile --minify` on stable Bun) and recording `platform` and `arch` in `manifest.json`. `--no-aot` forces `compileMode: "js"`, overriding `checkpoint.compileMode: "aot"` from config. At spawn time, `CheckpointProcessManager` verifies `platform`/`arch` match the host and verifies the binary's SHA-256 identically to `checkpoint.js`.
- `--force` (default: `false`): Atomically replaces an existing version directory and archive instead of failing. Still refuses if a live child process is currently running for that version.
- `--embed <path>` (repeatable): Publishes a small asset file with budget checks (**64 KB** per file, **512 KB** total across all embedded assets in the checkpoint).
- `--sidecar <path>` (repeatable): Publishes an asset file as a sidecar blob (not subject to the 64 KB / 512 KB embedded budgets).
- `-h, --help`: Show checkpoint usage and exit `0`.

#### `list`

```bash
bun vector checkpoint list [--storage <dir>] [--config <path>]
```

Lists all stored checkpoints sorted by `createdAt` descending (newest first), showing version, UTC creation timestamp (`YYYY-MM-DD HH:MM:SS`, or `unknown` if invalid), first 12 characters of `bundleHash`, bundle size, and `● active` for the version referenced by `active.json`. Prints `No checkpoints found.` when empty.

- `-s, --storage <dir>` (default: config `checkpoint.storageDir`, or `.vector/checkpoints`)
- `-c, --config <path>` (default: `vector.config.ts`)
- `-h, --help`

#### `activate <version>`

```bash
bun vector checkpoint activate <version> [--storage <dir>] [--config <path>]
```

Verifies that `<version>` and its `manifest.json` exist and atomically writes `<storageDir>/active.json`. On the **next server start**, Vector pre-starts `<version>` and pins it so `idleTimeoutMs` does not stop it. Requests are still routed to checkpoints **by header only** (see [Active Version Semantics](#active-version-semantics)).

- `-s, --storage <dir>` (default: config `checkpoint.storageDir`, or `.vector/checkpoints`)
- `-c, --config <path>` (default: `vector.config.ts`)
- `-h, --help`

#### `rollback <version>` (deprecated)

```bash
bun vector checkpoint rollback <version> [--storage <dir>] [--config <path>]
```

Deprecated alias for `activate <version>`. Prints `"rollback" is deprecated; use "activate"` and performs the exact same `active.json` update (it does **not** switch header-less default traffic).

- `-s, --storage <dir>` (default: config `checkpoint.storageDir`, or `.vector/checkpoints`)
- `-c, --config <path>` (default: `vector.config.ts`)
- `-h, --help`

#### `remove <version>`

```bash
bun vector checkpoint remove <version> [--storage <dir>] [--config <path>]
```

Deletes `<storageDir>/<version>/` and `<storageDir>/_archives/<version>.tar[.gz]`, then runs mark-and-sweep asset garbage collection. Refuses to remove the currently active version (activate another version first) or any version with a live running child PID.

- `-s, --storage <dir>` (default: config `checkpoint.storageDir`, or `.vector/checkpoints`)
- `-c, --config <path>` (default: `vector.config.ts`)
- `-h, --help`

### Version-Format Rules

Every CLI command, `CheckpointManager` API, manifest parser, and runtime request header enforces the same rules:

- **Length and characters:** 1 to 64 characters from `[A-Za-z0-9._-]`, starting with an ASCII letter or digit (`^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$`).
- **No parent traversal:** must not contain `..`.
- **Reserved names forbidden (case-insensitive):** `active.json`, `_assets`, `_archives`.

Although the help text shows semver (`1.2.0`) as the convention, any identifier satisfying these rules (such as `1.2.0`, `v1`, `2026.04.1-rc.1`) is valid. Invalid strings such as `../1.0.0`, `.1.0.0`, `1..0`, `v1/beta`, `active.json`, or strings over 64 characters are rejected.

### CLI Examples

```bash
# Publish a version with embedded and sidecar assets
bun vector checkpoint publish \
  --version 1.2.0 \
  --routes ./routes \
  --embed ./config/defaults.json \
  --sidecar ./data/lookup.bin

# Publish a compiled native checkpoint binary (compileMode: "aot")
bun vector checkpoint publish --version 1.2.0 --routes ./routes --aot

# Re-publish an existing stopped version in place
bun vector checkpoint publish --version 1.2.0 --force

# List checkpoints in a custom storage directory
bun vector checkpoint list --storage ./var/checkpoints

# Publish and list using a custom config file
bun vector checkpoint publish --config ./config/prod.config.ts --version 1.2.0
bun vector checkpoint list --config ./config/prod.config.ts

# Pre-warm 1.2.0 on the next server start
bun vector checkpoint activate 1.2.0

# Remove an older inactive version
bun vector checkpoint remove 1.1.0
```

### Exit Codes

| Exit code | Meaning |
| --- | --- |
| `0` | Command completed successfully, or `-h` / `--help` was passed (at top level or on any subcommand). |
| `1` | Checkpoints not opted in (no `--experimental` and no `experimental.checkpoints` in the loaded config), a config file that fails to load / does not default-export an object / missing explicit `--config`, missing subcommand (`vector checkpoint` with no args), unknown subcommand, missing required `--version` / `<version>`, invalid version format, or runtime/storage failure (duplicate version without `--force`, nonexistent version, active or running version cannot be removed, bundle failure, asset budget exceeded). |
| `2` | CLI option parsing error (unknown flag such as `--bogus`, or a value flag like `--version` or `--config` given without a value or with an empty value). Prints `Error: ...` and usage to stderr without a stack trace. |

## Request Routing

The checkpoint gateway runs inside the parent request pipeline after `expose`, `before` middleware, `auth`, body parsing/validation, and the route cache lookup.

| Incoming request | Gateway behavior | HTTP response |
| --- | --- | --- |
| No version header (or blank/whitespace) | Returns `null`; live route handler executes. | Live handler response |
| Invalid version header (fails format rules) | Rejected before any filesystem access. | `400` JSON (`Invalid checkpoint version`) |
| Unknown version (missing `manifest.json` or `manifest.version !== requested`, case-sensitive) | Rejected without spawning. | `404` JSON (`Unknown checkpoint version "<ver>"`) |
| Known version, child healthy (or spawned on demand) | Forwarded over the child's Unix socket; `after` middleware and CORS run on the returned response. | Child response |
| Known version unavailable (spawn failure, in backoff, or unreachable non-idempotent request / failed retry) | Returns unavailable error. | `503` JSON (`Requested checkpoint version "<ver>" is unavailable`) with `retry-after: 1` |

When `versionHeader` is not explicitly configured in `vector.config.ts`, the resolver checks `x-vector-checkpoint-version` first and falls back to `x-vector-checkpoint`. If you configure a custom `versionHeader`, only that header is inspected.

Concurrent cold requests for the same version share a single in-flight spawn (single-flight resolution).

### Live-Route Gating

The checkpoint gateway is only consulted after a request matches a route in the **current live route table**. If a route existed in checkpoint `1.0.0` but has since been deleted from your live routes, the live router returns `404` before consulting the gateway—even when the client sends `x-vector-checkpoint-version: 1.0.0`.

When a request does match a live route, the parent forwards the matched route's exact method and pattern (e.g. `GET /users/:id`) in `x-vector-checkpoint-route`, stripping any client-supplied copy first. The checkpoint child dispatches **only** to its route with that exact method and pattern, extracting parameters from the forwarded URL using that route's matcher, and returns JSON `404` with no fallback to raw-path matching when the checkpoint has no matching route. Consequently, a removed old-only literal route (such as `GET /users/admin`) cannot be reached through a broader live pattern (`GET /users/:id` or `GET /*`): a request to `/users/admin` runs the checkpoint's `GET /users/:id` handler (or returns `404` if the checkpoint has no `GET /users/:id`). The same exact-pattern rule applies to `HEAD` requests matched by a live `GET` route.

> **Rebuild requirement:** Checkpoint bundles published before exact-pattern gating was introduced ignore `x-vector-checkpoint-route` and continue dispatching by raw pathname. Re-publish existing versions with `vector checkpoint publish --version <ver> --force` (after stopping the server) to enforce exact-pattern live-route gating on them.

### Active Version Semantics

"Active" (set via `vector checkpoint activate <version>` or its deprecated alias `rollback <version>`) means **pre-started and kept warm**:

1. On the next server start, Vector reads `<storageDir>/active.json`, immediately spawns that version's child process, and **pins** it so `idleTimeoutMs` will not shut it down.
2. Pins survive child crashes: if the active child exits unexpectedly, the respawned child remains pinned.
3. The active version is protected from `vector checkpoint remove` and from automatic `maxCheckpoints` pruning.
4. **Active does not route header-less traffic.** Any request without a version header is always served by your live routes. There is no header-less zero-downtime rollback; switching `active.json` only changes which version is pre-warmed on the next server start, while header-tagged traffic targets whichever version the header names immediately.

## Storage Layout, Pruning, and Assets

All checkpoint artifacts live under `storageDir` (default `.vector/checkpoints`):

```text
.vector/checkpoints/
├── active.json                       # { "version": "1.2.0", "activatedAt": "..." }
├── 1.2.0/                            # Immutable directory per published version
│   ├── checkpoint.js                 # Minified ESM bundle (or native `checkpoint` binary with `--aot`)
│   ├── manifest.json                 # Format, compileMode, platform/arch (AOT), routes, assets, SHA-256 hashes, readyProtocol: 4
│   ├── run-<pid>-<8hex>.sock         # Per-spawn Unix socket (when full path <= 103 bytes)
│   ├── _materialized/                # Materialized assets (exposed via VECTOR_CHECKPOINT_ASSETS_DIR)
│   ├── .assets.ready.json            # Asset fingerprint readiness marker
│   └── .assets.lock/                 # Transient cross-process materialization lock
├── _archives/
│   └── 1.2.0.tar.gz                  # Packaged archive of <version>/ (excluding manifest.json)
└── _assets/
    ├── blobs/                        # Content-addressed gzip-compressed blobs (<blobHash>.gz)
    └── cache/                        # Read-only (0444) decompressed cache (<contentHash><ext>)
```

### Atomic Publish and Integrity Verification

- **Atomic publish:** `publish` builds into `.staging-<nonce>/` at the same directory depth as `<version>/` (keeping relative route imports intact), writes a temporary archive under `_archives/`, writes `manifest.json` atomically, swaps `.staging-<nonce>/` into `<version>/` (moving any previous directory to `.trash-<nonce>/` under `--force`), and commits the archive. Failures roll back without leaving half-written versions.
- **Pre-spawn integrity check:** before starting a child, `CheckpointProcessManager` verifies the manifest's entrypoint (`checkpoint.js` or native `checkpoint`) size and streaming SHA-256 against `manifest.bundleSize` and `manifest.bundleHash` (cached in a 64-entry LRU keyed by `(path, size, mtimeMs)`). For `compileMode: "aot"` manifests, it also verifies `manifest.platform` and `manifest.arch` match the host before spawning. This detects accidental corruption or partial writes on disk; it is not a defense against an attacker who can also modify `manifest.json`.

### Pruning and Asset Garbage Collection

- **Pruning (`maxCheckpoints`):** after each `publish`, versions beyond the newest `maxCheckpoints` (default `10`, ordered by `createdAt` descending) are deleted along with their `_archives/<version>.tar[.gz]` files. The active version and any version with a live child PID are skipped.
- **Assets (`--embed` / `--sidecar`):** both types are stored as content-addressed gzip blobs under `_assets/blobs/`. During `publish`, if two asset inputs normalize to the same `logicalPath` (for example `../shared/a.json` and `shared/a.json`, or `./a.json` and `a.json`), publish fails naming both conflicting paths. On the first materialization of a version (or whenever the readiness check fails), the materializer verifies blob and content SHA-256 digests, populates the read-only (`0444`) decompressed cache under `_assets/cache/`, hard-links (falling back to symlink, then copy) files into `<version>/_materialized/`, and writes `.assets.ready.json` with the asset fingerprint. On subsequent spawns, if `.assets.ready.json` matches the manifest fingerprint, materialized assets are re-verified by marker and file size only — not re-hashed with SHA-256. Inside a spawned child, `process.env.VECTOR_CHECKPOINT_ASSETS_DIR` points to `<version>/_materialized`.
- **Asset GC:** `remove` and `pruneOld` run mark-and-sweep GC over `_assets/blobs/` and `_assets/cache/`, preserving everything referenced by remaining manifests and any in-flight `.staging-*` manifests, and deleting unreferenced files only when their `mtime` is older than **1 hour** (reusing an existing blob touches its `mtime`).

## Unix Domain Sockets

Each spawned child listens on a unique per-spawn socket name (`spawnId = <parentPid>-<8 hex>`), so two parent processes sharing a `storageDir` never collide and a respawned child never races with an older `stop()` unlinking its socket.

### Path Resolution and `AF_UNIX` Limits

Unix domain socket paths are capped at 104 bytes on macOS and 108 bytes on Linux (including the NUL terminator). Vector enforces a conservative **103-byte** UTF-8 ceiling:

1. **Primary path:** `<storageDir>/<version>/run-<spawnId>.sock` if `<= 103` bytes.
2. **Short-path fallback:** if the primary path exceeds 103 bytes, Vector switches to `vector-<16-hex-digest>-<spawnId>.sock` (digest of `(storageDir, version)`) in the first candidate directory where the full path fits within 103 bytes:
   1. `$VECTOR_CHECKPOINT_SOCKET_DIR` (explicit override, if set)
   2. `$XDG_RUNTIME_DIR/vector` (when `XDG_RUNTIME_DIR` is an absolute path)
   3. `<os.tmpdir()>/vector-<uid>` (or `<os.tmpdir()>/vector` when `process.getuid` is unavailable)
   4. `/tmp/vector-<uid>` (POSIX fallback when `os.tmpdir()` is not `/tmp`, e.g., macOS `/var/folders/.../T` with long PIDs)
3. If no candidate fits within 103 bytes, Vector throws an error instructing you to set `VECTOR_CHECKPOINT_SOCKET_DIR` to a shorter path.

### Permissions, Cleanup, and Platform Support

- **Directory hardening (`0700`):** every fallback root is verified with `lstatSync` to be a real directory (symlinks and regular files are rejected before `chmodSync`), owned by the current UID, and enforced as mode `0700`.
- **Socket hardening (`0600`):** after `Bun.serve` binds the socket, the child `chmod`s the socket file to `0600`.
- **Stale socket sweeping:** on startup and before spawning, `CheckpointProcessManager` removes `run-<pid>-*.sock` and `vector-*-<pid>-*.sock` files whose `<pid>` no longer exists (`ESRCH`), only inside real, user-owned directories.
- **Windows:** `resolveCheckpointSocketPath` immediately throws `Checkpoints are not supported on Windows yet` on `win32`.

## Limitations and Troubleshooting

### Forwarded Context Fields

| Field on `ctx` | Available in child? | How it is populated |
| --- | --- | --- |
| `ctx.authUser` | Yes | Forwarded from the parent `auth` hook (`metadata`, `authUser`, `validatedInput` travel as a JSON body frame on non-`GET`/`HEAD`, or in `x-vector-checkpoint-context` on `GET`/`HEAD`). |
| `ctx.metadata` | Yes | Forwarded from the parent route (falls back to the child route's `options.metadata`, then `{}`). |
| `ctx.validatedInput` | Yes | Forwarded from the parent `schema.input` validator. |
| `ctx.params` | Yes | Parsed fresh in the child from route matching (supports Bun native routes and JS fallback patterns such as `:path+`, `:id.:ext`, `*`, trailing slashes). |
| `ctx.query` | Yes | Parsed fresh in the child from the forwarded request URL. |
| `ctx.cookies` | Yes | Parsed fresh in the child from the forwarded `Cookie` header. |
| `ctx.content` | Yes | Parsed fresh in the child from the forwarded request body (same `parseBody`, `rawRequest`, `bodyLimit`, and `responseContentType` rules as the live router; skipped on `GET`/`HEAD`). |
| `ctx.state` | **No** (fresh `{}`) | **Not forwarded** to current bundles (`readyProtocol >= 3`). Parent `before` middleware mutations to `ctx.state` stay in the parent and remain available to `after` middleware, while the child starts with an empty `{}`. |
| `ctx.cache` | **No** (`undefined`) | `CacheManager` runs in the parent gateway only; handlers and GraphQL resolvers (`ctx.vector.cache`) should fall back to invoking the factory directly when absent. |

Notes on context serialization:

- The parent's resolved `development` flag is forwarded once at child spawn via `VECTOR_CHECKPOINT_DEVELOPMENT` (`'true'` / `'false'`, or stripped when unset) so development-gated behavior such as GraphQL `introspection`, `explorer`, and `maskErrors` matches the parent gateway (see [GraphQL Standalone Binaries and Checkpoints](./graphql.md#standalone-binaries-and-checkpoints)).
- The parent's resolved `maxRequestBodySize` is forwarded at child spawn via `VECTOR_CHECKPOINT_MAX_REQUEST_BODY_SIZE` and passed to the child's `Bun.serve({ maxRequestBodySize })` (with 1 MiB headroom for the prepended context frame, including when the parent opts into Bun's 128 MiB default via `0` or `Infinity`), so bodies larger than Bun's 128 MiB default are accepted by the child whenever the parent's `maxRequestBodySize` allows them.

- `metadata`, `authUser`, and `validatedInput` must be JSON-serializable. `BigInt` values or circular references cause the forwarder to return JSON `500` (`Failed to serialize checkpoint context`) without forwarding.
- On `GET` and `HEAD` (and all requests to legacy `readyProtocol < 3` bundles), the encoded `x-vector-checkpoint-context` header is capped at **12 KiB** to stay under Bun's ~16 KiB header limit; larger payloads return JSON `413` (`Checkpoint context too large`).

### Context Authentication (`x-vector-checkpoint-auth`)

Each child spawn receives a random 256-bit hex secret in `VECTOR_CHECKPOINT_SECRET`. The child entrypoint reads it once at startup — after static ESM route module imports finish evaluating and before the server binds or handles requests — and deletes it from `process.env`. Request handlers cannot read `VECTOR_CHECKPOINT_SECRET` from `process.env`, but module-scope code in route files (or their imports) runs before deletion and can observe it at import time.

- The parent strips any client-supplied `x-vector-checkpoint-auth`, `x-vector-checkpoint-context`, `x-vector-checkpoint-context-frame`, and `x-vector-checkpoint-route` headers before forwarding, then attaches the real per-spawn secret in `x-vector-checkpoint-auth` and the matched live route in `x-vector-checkpoint-route`.
- Current bundles (`readyProtocol: 4`) verify `x-vector-checkpoint-auth` on **every** request (including `/_vector/health`) using SHA-256 + `crypto.timingSafeEqual`, returning `403 Forbidden` on mismatch, and strip all four control headers before handlers inspect `ctx.request.headers`.
- Legacy bundles published before `readyProtocol: 4` cannot verify the secret; the parent logs a one-time warning when spawning one. Re-publish them with `vector checkpoint publish --version <ver> --force` (after stopping the server) to upgrade.

### Redirects, Compression, SSE, and Streaming

- **Redirects:** the forwarder sets `redirect: 'manual'`, so `3xx` responses and `Location` headers pass through directly to the client without the parent following them.
- **Compressed responses:** the forwarder sets `decompress: false`, preserving `content-encoding` and `content-length` untouched.
- **`HEAD`:** a version-tagged `HEAD` is answered by the checkpoint's `GET` route with its status and headers and no body, as on the live router: `Content-Length` is the length of the body the `GET` sends, compressed or not, and a streamed body, which is not read to measure it, gets none.
- **SSE and streaming:** `forwardTimeoutMs` is cleared as soon as response headers arrive, so streaming bodies can remain open indefinitely. `CheckpointGateway` also tracks in-flight response bodies until they finish, error, or cancel, preventing `idleTimeoutMs` from terminating a child mid-stream. Client disconnects abort `request.signal`, which propagates to `ctx.request.signal` inside the child. Do not combine route `cache` with SSE/streaming endpoints (cached responses are buffered).

### Crash, Respawn, and Backoff Behavior

- **Unexpected child exit (OOM, `SIGKILL`, post-`READY` crash):** the parent removes the dead child from its running map, evicts its bundle integrity cache entry, unlinks its socket, logs an error, and records per-version exponential crash backoff (`1 s` to `60 s`, the same schedule as spawn failures). Requests during the backoff window receive `503` with a `Retry-After` header without respawning; the first request after the backoff expires respawns the version automatically (preserving its active pin if set). Intentional stops (`stop()`, `stopAll()`, `invalidate()`, `idleTimeoutMs` stop, and `maxRunningChildren` LRU eviction) do **not** trigger crash backoff.
- **Hung-child recycling after forward timeout:** when a request exceeds `forwardTimeoutMs`, the parent returns `504` (`Checkpoint timed out`) and probes `/_vector/health` on that child (deduplicating concurrent probes for the same child). If the health probe fails or times out, the child is invalidated and terminated (`SIGTERM`, escalating to `SIGKILL` after 5 s while tracked until exit) so the next request spawns a fresh child. If the health probe succeeds (a single slow request on a healthy child), the child is kept running.
- **Dead socket during forward (`ECONNREFUSED` / `ENOENT`, or `FailedToOpenSocket` on Bun 1.4.0):** the gateway invalidates only the dead `(version, pid)` (removing it from active routing immediately while terminating it via `SIGTERM` → 5 s grace → `SIGKILL` and tracking it until exit) so concurrent requests never kill a newly respawned healthy child. For `GET` and `HEAD`, the gateway respawns and retries once automatically. For non-idempotent methods (`POST`, `PUT`, `PATCH`, `DELETE`), it does **not** retry and returns `503` with `retry-after: 1`. On Bun 1.4.0, a parent that has run out of file descriptors (`EMFILE`) also gets `FailedToOpenSocket`, so the gateway may restart a healthy child.
- **Running-child cap (`maxRunningChildren`, default `4`):** when spawning a new version would exceed `maxRunningChildren`, the parent stops the least-recently-used idle child (unpinned, zero in-flight requests) first. If no running child is idle, the request is rejected with `503` without evicting any active or pinned child and without recording crash backoff.
- **Repeated spawn failures:** if a version fails to start (e.g., 10 s `READY` timeout, crash during boot, or bundle hash mismatch), `CheckpointResolver` applies per-version exponential backoff starting at `1 s` and capped at `60 s`, returning `503` with `Retry-After` while backing off.
- **Child logs:** child stdout lines (other than IPC handshake frames) are forwarded to parent stdout prefixed with `[checkpoint <version>] `; stderr is inherited directly.

### Common Issues

| Symptom | Cause | Fix |
| --- | --- | --- |
| `Checkpoints are experimental and disabled by default; opt in with experimental: { checkpoints: true } ...` at startup or from `vector checkpoint` | Checkpoints are used without the experimental opt-in. | Add `experimental: { checkpoints: true }` to the config (or pass `--experimental` to `vector checkpoint`), or remove the `checkpoint` block / `checkpointGateway` option. |
| `404` on a route that exists in an old checkpoint | Live-route gating: the route is no longer in the live route table. If a broader live pattern matched instead, that exact pattern does not exist in the checkpoint. | Keep a live route entry with the matching method and pattern for paths that must still forward to older checkpoints. |
| `400 Invalid checkpoint version` | Header value failed version-format validation (`..`, leading punctuation, `> 64` chars, reserved name). | Send a valid `[A-Za-z0-9][A-Za-z0-9._-]{0,63}` version identifier. |
| `413 Checkpoint context too large` | `metadata` + `authUser` + `validatedInput` exceeded 12 KiB on a `GET`/`HEAD` request (or legacy bundle). | Keep `authUser` and route `metadata` compact; re-publish legacy bundles. |
| `500 Failed to serialize checkpoint context` | `BigInt` or circular reference in `metadata`, `authUser`, or `validatedInput`. | Return plain JSON-serializable objects from `auth` and route `metadata`. |
| `504 Checkpoint timed out` | Child did not return response headers within `forwardTimeoutMs`. | Raise `checkpoint.forwardTimeoutMs` (or set `0`), or flush headers earlier for long streams. |
| `Unable to resolve a checkpoint socket path within 103 bytes` | Long `storageDir` and temp root paths exceed `AF_UNIX` limit. | Set `VECTOR_CHECKPOINT_SOCKET_DIR` to a short owned directory (e.g. `/tmp/v`). |
| `Checkpoints are not supported on Windows yet` | Running on `win32`. | Run checkpoints on Linux or macOS, or disable `checkpoint` on Windows. |
| `Cannot spawn AOT checkpoint "<ver>": built for ...` | An AOT checkpoint (`compileMode: "aot"`) was built on a different OS/architecture (or lacks `platform`/`arch` metadata). | Rebuild the checkpoint on the target host platform/arch, or publish with `compileMode: "js"`. |
| `Checkpoint gateway is not available in 'vector-framework/static'` | An enabled `checkpoint` block was passed to `startVector` from `vector-framework/static` with `experimental: { checkpoints: true }` and without a `checkpointGateway` (the experimental opt-in check runs first, so without it startup fails with the opt-in error instead). | Pass `checkpointGateway: createCheckpointGateway` from `vector-framework/checkpoint`, or import `startVector` from `vector-framework` (or use `vector start`). |

For contributor details on child IPC, socket lifecycle, and module boundaries, see [Checkpoints Architecture](./checkpoints-architecture.md).
