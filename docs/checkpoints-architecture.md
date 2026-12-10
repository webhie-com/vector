# Checkpoints Architecture (experimental)

Contributor overview of `src/checkpoint/`. For user-facing setup, CLI usage, and configuration, see [Checkpoints](./checkpoints.md).

> **Experimental.** Checkpoints are gated behind `experimental: { checkpoints: true }` and are not covered by the [security policy](../SECURITY.md) until they graduate. `VectorRuntime.startServer()` (`src/core/vector-runtime.ts`) throws before the startup hook runs or the port is bound when a start would attach a gateway (an explicit `checkpointGateway` instance, or an enabled `checkpoint` block) without the flag, and logs one warning when a checkpoint gateway actually starts (no warning is logged when the flag is set without an active gateway). `cli.ts` refuses every subcommand without `--experimental` or the flag in `./vector.config.ts`.

## Components

| Module (`src/checkpoint/`) | Responsibility |
| --- | --- |
| `cli.ts` | `vector checkpoint` subcommands (`publish`, `list`, `activate`, deprecated `rollback`, `remove`), the `--experimental` opt-in gate, argument parsing, exit codes. |
| `manager.ts` | Storage layout under `storageDir`, atomic `.staging-*` publish (including publish-time asset logical-path collision rejection), `manifest.json` validation (`parseManifest`), `active.json`, pruning (`maxCheckpoints`), and mark-and-sweep asset GC (`gcAssets`). |
| `entrypoint-generator.ts` | Scans `routesDir`, collects declared `route()` records, and generates the child `entrypoint.ts` (inlining `child-runtime`, forwarding `VECTOR_CHECKPOINT_MAX_REQUEST_BODY_SIZE` to `Bun.serve`, `/_vector/health`, socket `chmod 0600`, READY handshake, and parent-death hooks). |
| `bundler.ts` | Compiles `entrypoint.ts` into minified ESM `checkpoint.js` (`compileMode: 'js'`) via `Bun.build` or a native standalone executable `checkpoint` (`compileMode: 'aot'`, mode `0755`) and computes its streaming SHA-256 hash/size. |
| `child-runtime.ts` | Runs inside each child: reads/erases `VECTOR_CHECKPOINT_SECRET`, parses `VECTOR_CHECKPOINT_MAX_REQUEST_BODY_SIZE`, enforces `x-vector-checkpoint-auth`, enforces exact-pattern live-route gating via `x-vector-checkpoint-route`, splits body-framed or header context, mirrors live router matching (`selectNativePaths` + JS fallback), parses body/params/query/cookies, and formats responses/errors. |
| `process-manager.ts` | Spawns children via `process.execPath` (`js`) or directly via `[bundlePath]` (`aot`, after verifying `platform`/`arch`), verifies bundle SHA-256 (64-entry LRU), triggers asset materialization, enforces `maxRunningChildren` via serialized slot reservation and LRU idle eviction (`CheckpointCapacityError` when none idle), tracks `running`/`pending`/`stopping`/`terminating`/`inFlight`/`pinned` state, escalates `invalidate()` via `SIGTERM` → grace period → `SIGKILL` while tracking until exit, notifies unexpected post-`READY` exits, enforces `idleTimeoutMs`, health-checks `/_vector/health`, and sweeps dead-PID sockets. |
| `ipc.ts` | Owns child stdout for the full process lifetime (`monitorCheckpointStdout`): validates the nonce `READY` handshake (10 s timeout, 1 MiB line guard) and forwards all other lines prefixed with `[checkpoint <version>] `. |
| `resolver.ts` | Extracts and validates the version header (`CheckpointInvalidVersionError` -> `400`, `CheckpointUnknownVersionError` -> `404`), performs single-flight cold spawns, tracks per-version exponential backoff (`1 s` to `60 s`) for both spawn failures and unexpected post-`READY` exits (skipping backoff on `CheckpointCapacityError`), computes `Retry-After` seconds, and builds cache-key override tokens. |
| `forwarder.ts` | Strips hop-by-hop and client control headers, attaches `x-vector-checkpoint-auth`, `x-vector-checkpoint-route`, and context (`readyProtocol >= 3`: body frame on non-`GET`/`HEAD`, header on `GET`/`HEAD` <= 12 KiB), forwards over Unix socket (`redirect: 'manual'`, `decompress: false`), and enforces `forwardTimeoutMs` on response headers only (notifying `onTimeout` before returning `504`). |
| `gateway.ts` | Request entrypoint wired into `src/core/request-pipeline.ts`: maps resolver errors to `400`/`404`/`503` (with `Retry-After`), acquires/releases `inFlight` slots across streaming response bodies, probes `/_vector/health` (deduplicated per `(version, pid)`) after a forward timeout to recycle hung children while leaving slow-but-healthy ones running, forwards parent `development` and `maxRequestBodySize`, and handles stale `(version, pid)` invalidation + single `GET`/`HEAD` retry on `ECONNREFUSED`/`ENOENT`. |
| `socket-path.ts` | Computes per-spawn socket paths (`<parentPid>-<8hex>`), enforces the 103-byte `AF_UNIX` limit with `0700` fallback roots (`VECTOR_CHECKPOINT_SOCKET_DIR` -> `$XDG_RUNTIME_DIR/vector` -> `<tmpdir>/vector-<uid>` -> `/tmp/vector-<uid>`), and refuses `win32`. |
| `version.ts` | Shared validator for version strings (`^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$`, no `..`, no reserved names) and safe manifest entrypoints. |
| `asset-store.ts` | Enforces embedded asset budgets (64 KB/file, 512 KB total) and delegates storage to `artifacts/store.ts`. |
| `artifacts/*` | Artifact pipeline: `store.ts` (content-addressed gzip blobs under `_assets/blobs/`), `packager.ts` (staged `_archives/<ver>.tar.gz`), `materializer.ts` (SHA-256 verification on first materialization; subsequent spawns re-verify `.assets.ready.json` fingerprint and materialized file sizes only, `0444` `_assets/cache/`, `.assets.lock/` with stale-lock reclamation, hard-link/symlink/copy into `<ver>/_materialized/`), `manifest.ts`, `compressor.ts`, `worker-decompressor.ts`, `atomic-json.ts`, `hasher.ts`, `types.ts`. |

## Request Flow

```mermaid
sequenceDiagram
    participant C as Client
    participant P as Parent Pipeline
    participant G as CheckpointGateway
    participant R as CheckpointResolver
    participant PM as ProcessManager
    participant F as CheckpointForwarder
    participant Ch as Child Process

    C->>P: HTTP request + x-vector-checkpoint-version
    P->>P: Match live route, expose, before, auth, validate, cache
    P->>G: handle(request, contextPayload, matchedRoute)
    G->>R: resolve(request)
    alt Invalid or unknown version
        R-->>G: Throw Invalid (400) or Unknown (404)
        G-->>P: JSON 400 / 404
    else Cold version
        R->>PM: spawn(manifest, storageDir)
        PM->>PM: Verify bundle SHA-256 and materialize assets
        PM->>Ch: Bun.spawn (stdin pipe, nonce, secret, socket)
        Ch-->>PM: stdout {"type":"ready","nonce":"..."}
        PM-->>R: SpawnedCheckpoint
    end
    R-->>G: target (socketPath, pid, secret, contextProtocol)
    G->>PM: acquire(version, pid)
    G->>F: forward(request, socketPath, contextPayload, opts)
    F->>Ch: HTTP over AF_UNIX + x-vector-checkpoint-auth + x-vector-checkpoint-route + context
    Ch->>Ch: Verify secret, match exact route, strip control headers, run handler
    Ch-->>F: Response stream
    F-->>G: Mutable Response
    G-->>P: Tracked Response (releases slot on body drain)
    P->>P: after middleware + CORS
    P-->>C: Final HTTP response
```

Header-less requests return `null` from `CheckpointGateway.handle()` and fall through to the live handler. On server startup (`Vector.enableCheckpointGateway`), `active.json` is pre-spawned and pinned (`processManager.pin`) so `idleTimeoutMs` skips it, without affecting default routing.

## IPC Handshake, Auth Secret, and Parent-Death Cleanup

- **`readyProtocol` levels:** `1` = bare `READY` + header context; `2` = JSON nonce `READY`; `3` = body-framed context on non-`GET`/`HEAD` (omits `content`/`state`); `4` (current) = per-spawn context authentication.
- **Nonce `READY` handshake:** `ProcessManager` passes a fresh UUID in `VECTOR_CHECKPOINT_READY_NONCE`. After `Bun.serve({ unix })` binds and `chmod`s the socket to `0600`, the child writes `{"type":"ready","nonce":"<uuid>"}\n` to stdout. `monitorCheckpointStdout` resolves readiness only on a matching nonce (or `{"type":"error","message":"..."}` to fail fast) and keeps draining stdout until exit.
- **`x-vector-checkpoint-auth` secret:** `ProcessManager` generates a 32-byte random hex secret (`VECTOR_CHECKPOINT_SECRET`) per spawn. The generated entrypoint calls `readCheckpointSecret()` once at startup — after static ESM route imports evaluate and before binding the socket or serving requests — and deletes it from `process.env`, so request handlers cannot read it from `process.env` (module-scope code at import time runs before removal and can observe it). `Forwarder` strips client-supplied `x-vector-checkpoint-auth`, `-context`, `-context-frame`, and `-route` headers and sets the parent secret and matched live route; `child-runtime` verifies every request (including `/_vector/health`) via SHA-256 + `timingSafeEqual` (`403` on mismatch), dispatches strictly to `x-vector-checkpoint-route` when present, and strips all control headers before handler execution.
- **Parent-death cleanup:** Children handle graceful `SIGTERM` (`server.stop()` + `process.exit(0)`), watch `Bun.stdin` EOF (the parent spawns with `stdin: 'pipe'`, which closes immediately if the parent is `SIGKILL`ed), and poll `process.ppid` every 1 s as an orphan-reparenting fallback.

## Where Tests Live

- **Unit tests:** `tests/unit/checkpoint/` — `asset-store`, `child-runtime`, `compressor`, `config-hooks-lifecycle`, `config-hooks-validation`, `context-payload`, `gateway-protocol`, `ipc`, `manifest-paths`, `packager`, `resolver-cache-key`, `socket-path`.
- **Integration tests:** `tests/integration/checkpoint/` — `cache`, `context-and-auth`, `experimental-opt-in`, `graphql`, `head`, `lifecycle-and-faults`, `node-env`, `parent-death`, `routing-and-config`, `storage-and-sockets`, `streaming-and-timeouts`.
- **Contract tests:** `tests/contract/checkpoint-publish-contract.test.ts` — packs `vector-framework` into a tarball, installs it into a temp consumer, runs `node_modules/.bin/vector checkpoint publish`, and verifies the published child over a Unix socket.
