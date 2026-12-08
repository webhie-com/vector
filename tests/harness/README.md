# Test harness

Shared helpers for integration and e2e tests that exercise Vector over real HTTP. They follow the
test authoring rules in VEC-110: public API only, a real `Bun.serve` for every HTTP behaviour, no
fixed sleeps, and no shared ports or directories.

```ts
import { authenticate, routerMatrix, startApp, users } from '../harness'; // adjust the relative path
```

| Helper | Use it for |
| --- | --- |
| `startApp({ routes, config })` | A Vector app on a real server, in-process |
| `routerMatrix(base)` | Running one test across Bun's native router and Vector's JS router |
| `users`, `user(id)`, `authenticate` | Distinct authenticated identities |
| `acceptNeverReply()`, `refuseConnections()`, `closeMidResponse()` | Misbehaving Redis servers or upstreams |
| `startCli(command, { files })` | The built `vector` CLI in a temp project (e2e only) |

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
  app's cached body. Both entries serve HTTP through the same runtime class. Behaviour that only
  the root entry has (route discovery from disk, config files, the checkpoint gateway) is exercised
  through `startCli`.
- **Parallel-safe.** Apps never share a port or a directory, in one process (several apps at
  once is fine) or across processes (`bun test --parallel`).
- **`stop()` always finishes.** It force-closes open connections first, so an unread streaming
  response cannot hang shutdown. Then it runs `app.shutdown()` (and your `shutdown` hook) and
  removes `dir`. It is idempotent. `await using` calls it even when the test throws; without
  `await using`, call `await app.stop()` in a `finally` block.
- **`fetch(path, init)`** sends `url + path` with `path` as written (percent-encoding and trailing
  slashes are kept). `fetch` still normalizes `..` segments; use a raw socket for those.
- **`logs`** holds the console output captured while the app ran (`{ level, text }`), with Vector
  logging at debug level. Nothing reaches the terminal meanwhile. Capture covers the whole
  process, so apps running at the same time see each other's lines.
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
| `js :param+` | `/items/:id+` | `GET /items/42` | JS |
| `js wildcard` | `/items/*` | `GET /items/42` | JS |

`router-matrix.test.ts` proves the Router column for every variant. The proof uses what a handler
can observe, not spies: Bun gives a request it matched through `Bun.serve({ routes })` its
`params` and `cookies` fields, while a request that falls through to the JS router arrives as the
plain `Request` that `fetch` received. `servedBy(ctx.request)` reads that signal, and you can use it
in your own tests. The wildcard variant puts the value in the `*` segment, and `ctx.params.id` is
not set there.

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
`port`, `connections` (connections accepted so far) and `stop()`. They also work with `await using`.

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

## `startCli` (e2e only)

`startCli` runs the built CLI (`dist/cli.js`, the package's `vector` bin), so it only works after
`bun run build`. Use it from `tests/e2e/`. It writes `files` into a fresh temp project, starts
`vector <command> --host 127.0.0.1 --port 0` there, and resolves when the CLI prints its
`Listening on <url>` line. If the CLI exits first, it rejects with the CLI's output. Project files
can `import { route } from 'vector-framework'`, which resolves to this repo's built package.

```ts
import { startCli } from '../harness';

await using app = await startCli('dev', {
  files: { 'routes/hello.ts': "export default async () => Response.json({ v: 1 });\n" },
});
await fetch(`${app.url}/hello`);

await writeFile(join(app.dir, 'routes', 'hello.ts'), "export default async () => Response.json({ v: 2 });\n");
await app.waitForOutput(/(Listening on[\s\S]*){2}/); // the reload's readiness line
await fetch(`${app.url}/hello`); // `url` follows the latest line: dev rebinds port 0 on every reload

const exitCode = await app.stop(); // SIGTERM (SIGKILL after 10 s); 143 after a graceful exit
```

## Known bugs as `test.failing`

A confirmed bug that is not fixed yet gets a `test.failing` repro that names its ticket and fails
on `main` for the stated reason. Pair it with a passing control that differs only in the condition
the bug depends on. `test.failing` passes on any error, so the control is what shows the failure
comes from the bug and not from broken setup. The ticket that fixes the bug changes
`test.failing` to `test`. Bun then reports a `test.failing` that starts passing as a failure, so a
fix can't land without that change.

Current repros: `tests/integration/audit/vec-88-cache-keys.test.ts` (CORE-1, CACHE-1, GAP-2) and
`tests/integration/audit/vec-91-falsy-auth.test.ts` (CORE-2).
