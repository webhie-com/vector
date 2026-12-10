# CLI and Route Discovery

## CLI Commands

```bash
bun vector dev
bun vector start
bun vector generate
bun vector build
bun vector compile
bun vector checkpoint <command>
bun vector --help
```

## Command Behavior

`dev` and `start` both run the server from source routes/config:

- `start` sets `NODE_ENV=production`.
- `dev` enables file watching by default (`-w`/`--watch` defaults to `true`; use `--no-watch` to disable reloads). `start` never watches files, even with `-w`. It watches the project directory, the config file's directory and the routes directory the server runs with, also when the config computes `routesDir` at runtime or points it outside the project, and it recomputes these each time it starts the server, a failed start included, so a new top-level directory or a changed `routesDir` is picked up (`VECTOR_LOG_LEVEL=debug` logs each `Watching <path>`).
- With port `0` (`--port 0`, or `port: 0` in the config), `dev` keeps the port the OS picked the first time the server listened and reuses it each time it restarts the server, so every `Listening on <url>` line shows the same URL until `dev` exits. If another process takes that port while `dev` restarts the server, the restart fails with `Port <n> is already in use`, and the next file change tries the same port again; restart `dev` itself to get a new port. `dev` never moves to another port on its own, since a new URL would break the browser tabs, proxies and test harnesses pointed at the old one. A non-zero port is always used as given, also one a config edit sets while `dev` runs.
- `dev` without a `cors` entry in `vector.config.ts` injects dev CORS defaults (`origin: "*"` with `credentials: false`); `start` never injects CORS (responses carry no `Access-Control-*` headers).
- A config that fails to load stops `dev` and `start` instead of running on defaults: a config that throws at import (or has a syntax error) fails with `Failed to load config from <path>: <cause>`, a config that does not default-export an object fails with `Config file <path> must default-export a config object`, and a `--config` path that does not exist fails with `Config file not found: <path>`. `start` and `dev --no-watch` exit `1` without binding the port; `dev` with watching prints the error, serves nothing, and starts the server on the next file change that fixes it. With no `--config` and no `vector.config.ts`, both start on the built-in defaults and log one info line saying so. See [Config Loading Failures](./configuration.md#config-loading-failures).
- `dev` and `start` take no argument after the command, only options. An extra argument, such as the host in `vector start 0.0.0.0`, or one after `--`, exits `2` with `Unexpected argument: <arg>` and the usage on stderr, and starts no server. For an IP address or `localhost` the message adds `(use -H/--host to set the host)`, and for a number such as `8080`, `(use -p/--port to set the port)`. `--help` and `--version` still print and exit `0`.

Additional CLI subcommands:

- `generate` writes a deterministic static route manifest (`.vector/routes.generated.ts`) without importing route modules at generation time (run `bun vector generate --help` for options).
- `build` runs `generate` and compiles a standalone binary via `bun build --compile` (or `--no-compile` for a JS bundle; run `bun vector build --help` for options). It accepts the same `-c`/`--config`, `-r`/`--routes`, `-o`/`--outfile`, `--out` (alias `--routes-out`), `--entry`, `--entry-out`, `-e`/`--exclude` and `--vector-import` options as `compile`. Unknown flags (e.g. `--external sharp`) are forwarded directly to `bun build` with or without `--`; passing `--` guarantees everything after it is forwarded verbatim. For `generate`, `build` and `compile`, an option value follows the flag or an `=`, or is attached to a short flag (`-e secret.ts`, `-e=secret.ts`, `--exclude=secret.ts`, `-esecret.ts`). A missing or empty value exits `2`, and so does a separate value that starts with `-`, which needs the `=` form: `vector build --config --routes api` exits `2`. Like `vector start`, a binary built from the generated entrypoint prints `Listening on <url>` once it serves requests and shuts down gracefully on `SIGINT`/`SIGTERM` (see Graceful shutdown below). In the output of `build` and `compile`, your code and the packages bundled with it read `process.env.NODE_ENV` when the output runs, as Vector's own development-mode check does, also with a forwarded `--production`; Bun's bundler would otherwise replace it with the `NODE_ENV` the build ran with, or `"development"`. A forwarded `--define process.env.NODE_ENV='"production"'` (the shell quotes keep the inner double quotes), or an `--env` that inlines `NODE_ENV` (`--env inline`, or a prefix such as `'NODE_*'`) when the build has one, fixes it at build time.
- `compile` runs `generate` and compiles a standalone executable using Bun's AOT compiler (`bun compile` / `bun build --compile --aot`) when supported, or falls back to `bun build --compile` on stable Bun. Supports `-o`/`--outfile <path>`, `--out <path>`, `--entry-out <path>`, `--config <path>`, `--routes <dir>`, `--exclude <glob>`, `--aot`/`--no-aot`, `--record-order` (AOT order profiling via `--aot-record-order`), `--order <file>` (mapped to `--bytecode --format esm --bytecode-order <file>` on stable Bun; Bun 1.4.0 has no `--bytecode-order`, so there `--order` exits with an error), `--explain[=<val>]`, and extra forwarded Bun compile flags (with or without `--`; run `bun vector compile --help` for options). Passing `--aot` explicitly requires Bun AOT support and exits `1` with an error on Bun builds without it; `--no-aot` forces non-AOT `bun build --compile`. On stable Bun, a forwarded `--bytecode` also gets `--format esm`, as `--order` does: under `--bytecode` Bun builds CommonJS by default, and the generated entrypoint's top-level `await` needs ESM. A forwarded `--format` is passed on as given instead, so `--bytecode --format cjs` fails to build the generated entrypoint.
- `checkpoint` (**experimental**) manages frozen, header-routed route snapshots (`publish`, `list`, `activate`, deprecated `rollback`, `remove`). Every subcommand requires `--experimental` or `experimental: { checkpoints: true }` in `vector.config.ts` — see [Checkpoints](./checkpoints.md#cli-reference).
- `generate`, `build` and `compile` exit `1` with `Config file not found: <path>` when `--config` names a missing file. They read `routesDir` and `routeExcludePatterns` from the default-exported config object without running the config, and import it, as `start` does, whenever the source does not settle a value: a value computed at runtime, a config object the file uses anywhere besides exporting it (so it may be mutated, aliased or passed to a function), a computed or escaped key, a string escape other than the standard ones (`\n`, `\xHH`, `\uHHHH`, `\u{H+}` and the like, which are decoded), `eval`, CommonJS `this`, `arguments`, `require` or `module` other than `module.exports`, no default-exported object literal, a JSON config that is malformed, not an object, or has a value of the wrong type, or a config path that cannot be read. `-e`/`--exclude` patterns are added to the config's `routeExcludePatterns`, never used instead of them, so `--exclude`, with or without `--routes`, does not skip that import; `--routes` skips it when `routesDir` is the only value it was needed for. To build without importing the config, write `routesDir` as a string literal and `routeExcludePatterns` as an array of string literals in the exported object and don't reference the config object anywhere else; otherwise make the config load at build time (for example, give its environment variables defaults). A config that then fails to load fails the command with `Failed to load config from <path>: <cause>`, or `Config file <path> must default-export a config object`, and one whose `routesDir` is not a string, or whose `routeExcludePatterns` is set but is not an array of strings, fails it with `Config file <path>: routesDir must be a string` or `Config file <path>: routeExcludePatterns must be an array of strings`. The entry `generate --entry` writes imports the config again when it starts, and throws `Config file <path> must default-export a config object` if the config no longer default-exports an object.

### Flags

Every option accepted by `parseCliArgs` (`src/cli/option-resolution.ts`):

| Flag            | Short | Type    | Default               | Applies to | Notes                                                        |
| --------------- | ----- | ------- | --------------------- | ---------- | ------------------------------------------------------------ |
| `--port <port>` | `-p`  | string  | `3000`                | dev/start  | TCP port for `Bun.serve`                                     |
| `--host <host>` | `-H`  | string  | `localhost`           | dev/start  | Hostname/interface to bind                                   |
| `--routes <dir>`| `-r`  | string  | `./routes`            | dev/start  | Route discovery directory                                    |
| `--config <path>`| `-c` | string  | `./vector.config.ts`  | dev/start | Config file to load (only `<cwd>/vector.config.ts` is auto-discovered; other filenames/extensions like `.js` or `.json` require `--config`); a missing file fails startup |
| `--watch`       | `-w`  | boolean | `true`                | dev        | `--no-watch` disables the dev supervisor; `start` never watches |
| `--cors`        | —     | boolean | (none; see below)     | dev/start  | Reverses an earlier `--no-cors` in `dev` (which injects `origin: "*"` defaults only when config omits `cors`); no-op in `start` |
| `--no-cors`     | —     | boolean | —                     | dev/start  | Disables CORS, overriding any `cors` entry in the config file |
| `--help`        | `-h`  | boolean | `false`               | all        | Print usage and exit `0`                                     |
| `--version`     | `-v`  | boolean | `false`               | all        | Print the installed version and exit                         |

Note: `-h` means `--help` (breaking change from older releases where `-h` meant `--host`). Use `-H` for the host; passing `-h <value>` to `dev` or `start`, before or after the command, with the value separate or attached (`vector -h 0.0.0.0`, `vector start -h 0.0.0.0`, `vector start -h=0.0.0.0`, `vector start -h0.0.0.0`), exits with `2` and a hint. Short flags grouped after `-h`, as in `-hw`, are still flags. Only `-h` gives the hint: `--help` prints the usage and exits `0` whatever follows it (`vector --help 0.0.0.0 start`). `generate`, `build`, `compile` and `checkpoint` have no host option, so after the command they read `-h` as `--help` even with a value after it.

### Option Precedence

Resolution order is **CLI flag > config file > built-in default** (`src/cli/option-resolution.ts`). A flag counts as explicit when it appears on the command line in any form: `-p8080`, `-p 8080` and `--port=8080` all override a `port` set in `vector.config.ts`.

### Disabling CORS

Two methods work today:

- `vector dev --no-cors` or `vector start --no-cors`: an explicit CLI decision that wins over any `cors` entry in the config file; responses carry no `Access-Control-*` headers.
- `cors: false` in `vector.config.ts`: preserved by the config loader (`VectorConfig.cors` accepts `CorsOptions | false`). Note `--no-cors` still overrides a config `cors` object.

`vector start` without any `cors` config never injects CORS (passing `--cors` is a no-op in `start`); only `dev` applies the `origin: "*"` fallback when config omits `cors` (and passing `--cors` reverses an earlier `--no-cors`).

### Examples Import Note

Bundled `examples/routes/*.ts` import `'../../src/index'` (for example `examples/routes/health.ts`) so they run in-repo without publishing. When copying an example into your own app, replace `'../../src/index'` with `'vector-framework'`.

Graceful shutdown:

- `vector dev`, `vector start` and binaries built by `vector build` or `vector compile` listen for `SIGINT` and `SIGTERM`.
- On shutdown signal, Vector stops accepting requests, waits for the requests in flight, then runs config `shutdown` (if provided) and exits `128 + N`. Connections still open once half of `shutdownTimeoutMs` (default 10 s) has passed, such as an SSE stream, are closed first; a shutdown that has not finished within `shutdownTimeoutMs` exits `1`, and a second signal exits at once. Under `vector dev`, one Ctrl+C reaches both the watcher and the server process and counts as one signal; the watcher prints `[vector] Stopping... press Ctrl+C again to force` once it has begun stopping, and a Ctrl+C after that line exits at once. See the [Runtime Note](./configuration.md#runtime-note).

## Programmatic Startup

For `bun run index.ts` style entrypoints, use `startVector()`:

```ts
import { startVector } from "vector-framework";

const app = await startVector({
  configPath: "./vector.config.ts",
});

// Graceful exit example
process.on("SIGTERM", async () => {
  await app.shutdown();
  process.exit(0);
});
```

- `startVector()` uses the same config loader behavior as CLI, and rejects when the config fails to load (see [Config Loading Failures](./configuration.md#config-loading-failures)).
- It intentionally does not include file watching or hot reload.
- Use `app.stop()` for immediate synchronous stop (skips config `shutdown` and checkpoint gateway teardown; use `await app.shutdown()` for full cleanup).
- Handler precedence: `options.protectedHandler` > `options.config.auth` > config file `auth` (passing `protectedHandler: null` explicitly disables auth); `options.cacheHandler` > `options.config.cache` > config file `cache` (passing `cacheHandler: null` clears any configured cache handler and reverts to the built-in in-memory cache).
- `mutateConfig(config, { configSource })`: when disk config loading runs (`loadConfigFile: true`, or by default when neither inline `options.config` nor `loadConfigFile: false` is set, or when `configPath` is given), `configSource` is `'user'` if a config file existed on disk and `'default'` otherwise, and inline `options.config` merges *after* `mutateConfig`. When disk loading is skipped (inline `options.config` without `configPath`, `loadConfigFile: false`, or `vector-framework/static`), `configSource` is `'user'` iff inline `options.config` was provided and `mutateConfig` runs *after* `options.config`.
- `autoDiscover` defaults to `true` on `vector-framework` when no static `routes` are supplied (`false` when static `routes` are given without an explicit `autoDiscover`), and defaults to `false` on `vector-framework/static`.

Common options:

```bash
bun vector dev --port 4000
bun vector dev --host 0.0.0.0
bun vector dev --routes ./api
bun vector dev --config ./vector.config.ts
bun vector start --config ./vector.config.prod.ts --routes ./api
```

## Route Discovery

Vector auto-discovers route files from `routesDir` (default `./routes`), and auto-discovers only `<cwd>/vector.config.ts` when `--config` / `configPath` is omitted (other config filenames or extensions such as `vector.config.js` or `vector.config.json` are not auto-discovered and must be passed explicitly).

In addition to named or default `route()` / `routeGroup()` exports, a route file's default-export function is registered as `GET /<relative-file-path-without-extension>` with `expose: true`.

Built-in exclude patterns (always applied by runtime route discovery, `vector generate`/`build`/`compile`, and `vector checkpoint publish`):

- `*.test.ts`, `*.test.js`, `*.test.tsx`, `*.test.jsx`
- `*.spec.ts`, `*.spec.js`, `*.spec.tsx`, `*.spec.jsx`
- `*.tests.ts`, `*.tests.js`
- `**/__tests__`, `**/__tests__/**`
- `**/__mocks__` (excludes `__mocks__` directories and all files inside them)
- `**/helpers/**`
- `**/excluded/**`
- `*.interface.ts`, `*.type.ts`
- `*.d.ts`

Customize with `routeExcludePatterns` (or CLI `-e`/`--exclude`) — user patterns are **added to** the built-in excludes above and never replace them:

```ts
const config = {
  // string: route discovery root
  routesDir: "./routes",
  // string[]: additional glob patterns excluded from discovery (added to built-in excludes)
  routeExcludePatterns: [
    "*.mock.ts",
    "_*.ts",
  ],
};
```

## Project Layout Example

```txt
my-app/
├── vector.config.ts
├── routes/
│   ├── users.ts
│   ├── posts.ts
│   └── admin/stats.ts
└── package.json
```
