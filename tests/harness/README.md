# Test harness

Shared helpers for integration and e2e tests that exercise Vector over real HTTP. They follow the
test authoring rules in VEC-110: public API only, a real `Bun.serve` for every HTTP behaviour, no
fixed sleeps, and no shared ports or directories.

Integration tests (and the harness's own tests) import Vector only through its public entry points:
the sources of the package's `exports` (`src/index.ts` for `vector-framework`, `src/static.ts`,
`src/types/index.ts`, `src/errors/index.ts`, `src/cache/redis.ts`, `src/graphql/index.ts`,
`src/checkpoint/index.ts`), and never mock or spy on Vector's modules. `bun run
check:integration-imports` (`scripts/check-integration-imports.ts`) enforces it in CI, following
imports through `tests/` helpers too.

```ts
import { authenticate, routerMatrix, startApp, users } from '../harness'; // adjust the relative path
```

| Helper | Use it for |
| --- | --- |
| `startApp({ routes, config, entry })` | A Vector app on a real server, in-process |
| `routerMatrix(base)` | Running one test across Bun's native router and Vector's JS router |
| `onFreePort(use)` | A test that must know its port before the server binds it (a numeric `port`, a config file) |
| `users`, `user(id)`, `authenticate` | Distinct authenticated identities |
| `acceptNeverReply()`, `refuseConnections()`, `closeMidResponse()` | Misbehaving Redis servers or upstreams |
| `fakeRedis()`, `tcpProxy(target)` | A working Redis, and taking it (or a live one) down and back up |
| `startCli(command, { files, args, ephemeral, env, waitForReady })` | The built `vector` CLI serving a temp project (e2e only) |
| `vectorProject({ files, link })` | A temp project to run `vector generate`, `build`, `--help` and the like to completion in (e2e only) |
| `buildBinary({ files, args })`, `startBinary(path, { args, cwd, env })` | A binary built by `vector build`, run like `startCli` (e2e only) |
| `tempDir(prefix)` | A temp directory removed after the test, even one that times out (any layer) |

The harness's own tests are in this directory (`bun run test` runs them) and in
`tests/e2e/harness-cli.e2e.test.ts`.

## `startApp`

```ts
import { route } from '../../src/index';
import { startApp } from '../harness';

test('GET /hello', async () => {
  await using app = await startApp({
    routes: [route({ method: 'GET', path: '/hello', expose: true }, () => ({ hello: 'world' }))],
  });

  const res = await app.fetch('/hello');
  expect(await res.json()).toEqual({ hello: 'world' });
});
```

`startApp` calls the public `startVector()` and returns `{ url, fetch, stop, logs, dir }`:

- **Real server.** It listens on `127.0.0.1` and an ephemeral port (`port: 0`). `port` and
  `hostname` in `config` are always overridden, and no `vector.config.ts` is read from disk.
- **Fresh runtime per app.** It uses `startVector` from `vector-framework/static` (`src/static.ts`),
  which builds a new runtime on every call. The root entry's `startVector()` reuses one runtime for
  the whole process, so its memory cache and once-per-route warnings would carry over from one
  test's app to the next: a `cache: 60` route registered by a second app is answered with the first
  app's cached body (VEC-128). Both entries serve HTTP through the same runtime class. Behaviour
  that only the root entry has is exercised with `entry: 'root'` (route discovery from
  `config.routesDir`; `config` is passed, so no `vector.config.ts` is read) or through `startCli`.
  Start root apps one at a time, use route paths no other root app used, and don't rely on caching
  or once-per-route warnings across them.
- **Parallel-safe.** Apps never share a port or a directory, in one process (several apps at
  once is fine) or across processes (`bun test --parallel`).
- **`stop()` always finishes.** It force-closes open connections first, so an unread streaming
  response cannot hang shutdown. Then it runs `app.shutdown()` (and your `shutdown` hook) and
  removes `dir`. It is idempotent. `await using` calls it even when the test throws; without
  `await using`, call `await app.stop()` in a `finally` block. If the test times out, neither
  runs, and the [safety net](#safety-net) stops the app instead.
- **`fetch(path, init)`** sends `url + path` with `path` as written (percent-encoding and trailing
  slashes are kept). `fetch` still normalizes `..` segments; use a raw socket for those.
- **`logs`** holds the console output captured while the app ran (`{ level, text }`), with Vector
  logging at debug level (`VECTOR_LOG_LEVEL=debug`). Nothing reaches the terminal meanwhile.
  Capture covers the whole process, so apps running at the same time see each other's lines. The
  harness wraps the console methods once, and the wrappers pass output straight through while no
  app runs, so there is nothing to restore. A console spy installed before `startApp` sees nothing
  while the app runs, because the harness wraps it. A spy installed after `startApp` sits in front
  of the wrapper: by default it calls through, so `logs` still get the lines, but a mock
  implementation that doesn't call through hides them from `logs`. Assert on `logs` rather than on
  console spies.
- **`dir`** is a fresh temp directory that belongs to this app, for files the test or its handlers
  use at request time. `stop()` removes it.

## `routerMatrix`

Vector registers routes that Bun can match itself (plain segments and whole-segment `:params`) with
`Bun.serve({ routes })`. Everything else falls through to Vector's JS router. A bug can live on
just one of the two paths, so run HTTP behaviour across both:

```ts
import { createResponse, route } from '../../src/index';
import { routerMatrix, startApp } from '../harness';

test.each(routerMatrix('/items'))('$name: serves its own id', async (variant) => {
  await using app = await startApp({
    // Register as GET even for the HEAD variant: HEAD is answered by the GET route.
    routes: [route({ method: 'GET', path: variant.route, expose: true }, (ctx) =>
      createResponse(200, { id: ctx.params.id }, { headers: { 'x-id': String(ctx.params.id) } }))],
  });

  const res = await app.fetch(variant.path('42'), { method: variant.method });
  expect(res.headers.get('x-id')).toBe('42'); // a header, so the HEAD variant can check it too
});
```

| Variant | Route | Request for `path('42')` | Router |
| --- | --- | --- | --- |
| `native :param` | `/items/:id` | `GET /items/42` | native |
| `native HEAD` | `/items/:id` | `HEAD /items/42` | native |
| `native percent-encoded` | `/items/:id` | `GET /items/%34%32` | native |
| `js trailing slash` | `/items/:id` | `GET /items/42/` | JS |
| `js HEAD` | `/items/:id` | `HEAD /items/42/` | JS |
| `js percent-encoded` | `/items/:id` | `GET /items/%34%32/` | JS |
| `js :param+` | `/items/:id+` | `GET /items/42` | JS |
| `js wildcard` | `/items/*` | `GET /items/42` | JS |

`router-matrix.test.ts` proves the Router column for every variant, for a route registered on its
own. Other routes can change it: add `/items/*` next to `/items/:id` and requests for `/items/42`
go to the JS router too. When a test registers more than one route, check the router per request
with `servedBy` (below) instead of trusting the label. The proof uses what a handler can observe,
not spies: Bun gives a request it matched through `Bun.serve({ routes })` its `params` and
`cookies` fields, while a request that falls through to the JS router arrives as the plain
`Request` that `fetch` received. `servedBy(ctx.request)` reads that signal. To check it in a test,
echo it from the handler in a header and assert it per request, as
`tests/integration/audit/vec-88-cache-keys.test.ts` does. The wildcard variant puts the value in
the `*` segment, so it arrives as `ctx.params.wildcard`, and `ctx.params.id` is not set there.

## `users`

```ts
import { authenticate, startApp, user, users } from '../harness';

await using app = await startApp({ routes, config: { auth: authenticate } });
await app.fetch('/me', { headers: users.alice.headers }); // authUser = { id: 'alice' }
await app.fetch('/me', { headers: users.bob.headers });   // authUser = { id: 'bob' }
await app.fetch('/me', { headers: user('carol').headers });
await app.fetch('/me');                                   // 401: authenticate throws
```

## Network fault doubles

Each double binds `127.0.0.1` on an ephemeral port and exposes `address` (`127.0.0.1:<port>`),
`connections` (connections accepted so far) and `stop()`. They also work with `await using`.

```ts
import { createRedisCache } from '../../src/cache/redis'; // vector-framework/cache/redis
import { acceptNeverReply, closeMidResponse, refuseConnections } from '../harness';

await using hung = acceptNeverReply(); // accepts, reads, never writes or closes
await using refused = refuseConnections(); // nothing listens: connections fail with ECONNREFUSED
await using cut = closeMidResponse(); // answers with headers promising 1 KiB, sends less, closes
await using cutRedis = closeMidResponse('$100\r\nonly part'); // any bytes, e.g. a truncated RESP reply

const cache = createRedisCache({ url: `redis://${hung.address}` });
const upstream = `http://${cut.address}/`;
```

For an outage that ends, put `tcpProxy(target)` in front of a Redis. `fakeRedis()` is an in-memory
Redis that answers `HELLO`, `GET` and `SET`, enough for a real `RedisClient` to cache through; its
`store` shows what was written. The proxy also has `down()` and `up()`. `down()` closes every
proxied connection and closes new ones as soon as they open, which is what a client sees when Redis
stops. `up()` proxies again. `tcpProxy` is async because it waits for its listener. The live Redis
tests use it in front of `REDIS_URL`.

```ts
await using redis = fakeRedis();
await using link = await tcpProxy(redis.address); // or the live Redis's host:port
const cache = createRedisCache({ url: `redis://${link.address}` });

link.down(); // Redis "stops"
link.up(); // and starts again
```

## `startCli` (e2e only)

`startCli` runs the built CLI (`dist/cli.js`, the package's `vector` bin), so it only works after
`bun run build`. Use it from `tests/e2e/`. It writes `files` into a fresh temp project, starts
`vector <command> --host 127.0.0.1 --port 0` there, and resolves when the CLI prints its
`Listening on <url>` line. If the CLI exits first, or prints no such line within 45 s, it rejects
with the CLI's output. `nextReady()` waits the same way for the next such line, e.g. after a
`vector dev` reload. Project files can `import { route } from 'vector-framework'`, which resolves
to this repo's built package.

- **`args`** are appended after `--host 127.0.0.1 --port 0`; a repeated option wins, so
  `['--port', '4123']` replaces the ephemeral port. Use it for `--config`, `--no-watch` and the like.
- **`ephemeral: false`** leaves out `--host 127.0.0.1 --port 0`, for tests of where the CLI listens
  by default or by config. Give the host and port another way (config, `args`), or the CLI binds
  port 3000.
- **`command: null`** runs `vector` with only `args`, for a CLI started with no command.
- **`env`** sets variables for the CLI on top of the test process's `process.env`. Without it the
  CLI inherits the environment `bun test` was started with (`Bun.spawn` ignores later changes to
  `process.env`). Set `VECTOR_LOG_LEVEL` explicitly when a test asserts on Vector's log lines: the
  `bun test` preload sets it to `silent` in `process.env`.
- **`waitForReady: false`** resolves as soon as the CLI is spawned, for a CLI that should not become
  ready yet (say, `vector dev` with a broken config). Follow it with `output` and `nextReady()`;
  `url` is `''` until the first readiness line.
- **`output`** is everything the CLI has printed so far, stdout and stderr in arrival order, with
  ANSI codes stripped.
- **`waitFor(pattern)`** resolves with the matching text once `output` contains `pattern` (a string
  or a RegExp; anything printed so far counts). It rejects if the CLI exits first or nothing
  matches within 45 s. Use it to wait for a line a hook or a route prints instead of sleeping.
- **`pid`** is the CLI's process id, which is also its process group id: `process.kill(pid, signal)`
  signals the CLI alone (like `kill <pid>`), `process.kill(-pid, signal)` signals it together with
  a `vector dev` child (like Ctrl+C in a terminal).
- **`exited`** resolves with the exit code once the CLI exits on its own, after its output has been
  read, without sending it anything. Pair it with a signal you sent through `pid`.

A CLI that exits without becoming ready (with the default `waitForReady`) rejects with its exit
code and output, so a startup failure is asserted on the rejection:

```ts
await expect(startCli('start', { args: ['--config', './missing.ts'] })).rejects.toThrow(
  /exited \(1\)[\s\S]*Config file not found/,
);
```

Each CLI runs in its own process group. `stop()` sends `SIGTERM` and then kills whatever is left
of the group, including a `vector dev` child, so nothing outlives the test. If the test runner
itself gets `SIGINT`, `SIGTERM` or `SIGHUP`, every live CLI group is killed before it exits. A
`SIGKILL` to the runner can't be intercepted.

```ts
import { startCli } from '../harness';

await using app = await startCli('dev', {
  files: { 'routes/hello.ts': "export default async () => Response.json({ v: 1 });\n" },
});
await fetch(`${app.url}/hello`);

const reloaded = app.nextReady(); // the next readiness line after this call
await writeFile(join(app.dir, 'routes', 'hello.ts'), "export default async () => Response.json({ v: 2 });\n");
const url = await reloaded; // dev rebinds port 0 on every reload; `app.url` follows the latest line
await fetch(`${url}/hello`);

const exitCode = await app.stop(); // SIGTERM, then SIGKILL to the group; 143 after a graceful exit
```

To test signal handling, send the signal yourself and wait on what the process prints:

```ts
await using app = await startCli('dev', { files });
process.kill(-app.pid, 'SIGINT'); // Ctrl+C: the supervisor and the child both get it
await app.waitFor('[test] shutdown hook started');
expect(await app.exited).toBe(130);
```

`buildBinary({ files, args })` runs the built CLI's `vector build --outfile <project>/server` in a
temp project set up as for `startCli`, and rejects with the build output if the build fails. The build runs in its own process group, like a
CLI, so one still running when the test runner exits (after a timed-out `beforeAll`, say) is killed
along with its `bun build` child. The binary listens where the project's `vector.config.ts` says,
so give it `port: 0` and `hostname: '127.0.0.1'`. `startBinary(path, { env })` runs it in a fresh,
empty directory and resolves on its `Listening on <url>` line, returning the same handle as
`startCli`; `args` are passed to it, and `cwd` runs it in that directory instead (which `stop()`
leaves in place). A build takes seconds, so build once in `beforeAll`, remove it in `afterAll`
(`remove()`), and vary behaviour per test through `env`, which the binary's config can read when it
starts:

```ts
let binary: BuiltBinary;
beforeAll(async () => {
  binary = await buildBinary({ files });
});
afterAll(() => binary?.remove());

test('...', async () => {
  await using app = await startBinary(binary.path, { env: { SHUTDOWN_HOOK: 'hang' } });
});
```

`vectorProject({ files, link })` is for commands that run to completion: `--help`, `generate`,
`build`, a usage error. It writes the files into a temp project (its `dir` has symlinks resolved,
so it matches paths the CLI prints on macOS), with each package named in `link` (say
`['graphql']`) symlinked from this repo's `node_modules`. Its `vector(args)` runs the
built CLI there and resolves with `{ code, stdout, stderr, output }` once it exits (`output` is
stdout then stderr with ANSI codes stripped). Each run has its own process group, killed after
90 s or if the test runner is interrupted. `remove()` (or `await using`) kills any run still going
and deletes the project; the safety net does the same after a test that times out. One project can
serve many runs that don't change it, so share one in `beforeAll` where you can:

```ts
await using project = await vectorProject({ files: { 'routes/hello.ts': hello } });
const result = await project.vector(['generate', '--entry']);
expect(result.code).toBe(0);
await using app = await startBinary(process.execPath, {
  args: ['.vector/entry.generated.ts'],
  cwd: project.dir,
});
```

## `tempDir`

`tempDir(prefix)` makes a temp directory (`path` is its real path) for files a test keeps outside a
project, such as a routes directory several CLIs share, or the routes and config files a unit test
writes. Remove it with `await using`; the safety net removes it after a test that times out. It
lives in `tests/helpers/tmp.ts` (re-exported here), so unit tests can import it without loading the
rest of the harness:

```ts
import { tempDir } from '../../helpers/tmp';

test('generates the manifest', async () => {
  await using tmp = await tempDir('vec-route-gen-');
  await writeFile(join(tmp.path, 'vector.config.ts'), 'export default {};\n');
});
```

Name the prefix `vec-<something>-`. CI counts the `vec-*` entries in the temp directory before and
after the test steps and fails when a run leaves new ones behind. A directory shared by a whole
file comes from `withTempDir(prefix)` (same module), which removes it in `afterAll`.

## Safety net

Bun abandons a test that times out: its `await using` and `finally` blocks never run. The
`bun test` preload (`tests/setup.ts`) therefore runs a hook after every test that stops whatever the
test started and left running, whether apps, CLI processes or fault doubles. That releases console
capture and `VECTOR_LOG_LEVEL` too. The preload finds the hook on `globalThis`, so it never imports
the harness. The fixtures in `tests/fixtures/harness/*-timeout.fixture.ts` prove this for apps and
for `vector dev`.

Only things started during a test (including its `beforeEach`) are covered. Something started in
`beforeAll` belongs to the file, so stop it in `afterAll`. The hook assumes a file's tests run one
at a time, which is the default, so don't use the harness inside `test.concurrent`.

## Known bugs as `test.failing`

A confirmed bug that is not fixed yet gets a `test.failing` repro that names its ticket and fails
on `main` for the stated reason. Pair it with a passing control that differs only in the condition
the bug depends on. Make the repro also show that the feature still works where the bug doesn't
reach. For example, the cache repros check that a repeated request is a cache hit (the handler does
not run again), so switching caching off can't make them pass. `test.failing` passes on any error,
so the control is what shows the failure comes from the bug and not from broken setup. A
precondition the repro depends on, such as which router serves the route, belongs in a plain test
too, so that drift fails visibly instead of counting as the expected failure. The ticket that
fixes the bug changes `test.failing` to `test`. Bun then reports a `test.failing` that starts
passing as a failure, so a fix can't land without that change.

`grep -rn 'test.failing' tests/integration` lists the open repros, each next to a comment naming its
ticket. The VEC-88 repros (`tests/integration/audit/vec-88-cache-keys.test.ts`: CORE-1, CACHE-1,
GAP-2) and the VEC-91 repro (`tests/integration/audit/vec-91-falsy-auth.test.ts`: CORE-2) are fixed,
and their tests are plain `test`s now.
