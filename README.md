# vector

<img width="1640" height="664" alt="vector-bw-banner" src="https://github.com/user-attachments/assets/afeb8c6e-0729-4fea-9054-7972f8af9365" />

Blazing fast, secure, and developer-friendly API framework for Bun.

Vector is a Bun-first framework for building HTTP APIs with declarative route files, strong TypeScript inference, and zero runtime dependencies.

- **Zero Dependencies**: No runtime routing dependency
- **Bun Native**: TypeScript-first workflow with the Bun runtime
- **Type Safe**: Typed request/auth/context with schema-driven validation
- **Built In**: Middleware, auth hooks, caching, CORS, and OpenAPI generation
- **Optional GraphQL**: Code-first schemas, batching loaders, Federation v2 subgraphs, and a zero-CDN Query Explorer via [`vector-framework/graphql`](docs/graphql.md) (zero impact on REST bundles)
- **Experimental**: [Versioned checkpoints](docs/checkpoints.md), off unless you set `experimental: { checkpoints: true }`. They may change or break in any release and are not covered by the [security policy](SECURITY.md).

## Installation

```bash
bun add vector-framework
```

Requirements:

- Bun `>=1.4.0`
- `@types/bun` (`>=1.4.0`) is an optional peer dependency for TypeScript typings (required when compiling consumers with `moduleResolution: node16`/`nodenext`)

## Quick Start

### 1. Create `vector.config.ts`

```ts
import type { VectorConfigSchema } from "vector-framework";

const config: VectorConfigSchema = {
  // number | string: TCP port for Bun.serve (strings are trimmed and strictly validated as integers 0-65535)
  port: process.env.PORT ?? 3000,
  // string: host/interface to bind
  hostname: "localhost",
  // boolean: enables dev-oriented defaults (OpenAPI JSON on by default)
  development: process.env.NODE_ENV === "development",
  // string: route discovery directory
  routesDir: "./routes",
  // number (seconds): keep-alive timeout for idle connections
  idleTimeout: 60,
  defaults: {
    route: {
      // boolean: expose route publicly by default
      expose: true,
      // boolean | AuthKind: auth requirement default for routes
      auth: false,
      // boolean: enable schema.input validation by default
      validate: true,
      // boolean: return handler value as-is when true
      rawResponse: false,
    },
  },
};

export default config;
```

### 2. Create a route file

```ts
// routes/hello.ts
import { route } from "vector-framework";

export const hello = route(
  { method: "GET", path: "/hello", expose: true },
  async (ctx) => {
    return { message: "Hello world" };
  },
);
```

### 3. Run the server

```bash
bun vector dev
```

Your API will be available at `http://localhost:3000`.

## Production Start

```bash
bun vector start --config ./vector.config.ts --routes ./routes --port 8080 --host 0.0.0.0
```

Notes:

- `start` uses the same config and route options as `dev`.
- `start` sets `NODE_ENV=production`.
- File watching is only enabled for `dev`.

## Programmatic Start

```ts
import { startVector } from "vector-framework";

const app = await startVector({
  configPath: "./vector.config.ts",
});

console.log(`Listening on ${app.server.hostname}:${app.server.port}`);
```

Notes:

- `startVector()` does not enable file watching.
- `app.stop()` stops immediately (synchronous; skips the config `shutdown` hook and checkpoint gateway teardown — used for dev reload flows).
- `await app.shutdown()` performs graceful shutdown and runs config `shutdown` hook (requests in flight get half of `shutdownTimeoutMs`, then open connections are closed).

## Optional: Validation + OpenAPI

```bash
bun add zod
```

Vector is not tied to Zod. It supports any validation library that implements the
`StandardSchemaV1` interface (`~standard` v1).

Common compatible choices include:

- Zod (v4+)
- Valibot
- ArkType

For full OpenAPI schema conversion, your library should also implement
`StandardJSONSchemaV1` (`~standard.jsonSchema.input/output`). When those
converters are absent (or fail to convert a schema), runtime validation still
works and OpenAPI generation falls back to best-effort schema introspection
for supported validators (or omits the schema when it cannot be introspected).

```ts
import { route } from "vector-framework";
import { z } from "zod";

const CreateUserInput = z.object({
  body: z.object({
    email: z.string().email(),
    name: z.string().min(1),
  }),
});

const CreateUserSchema = { input: CreateUserInput };

export const createUser = route(
  { method: "POST", path: "/users", expose: true, schema: CreateUserSchema },
  async (ctx) => {
    return { created: true, email: ctx.validatedInput.body.email };
  },
);
```

Enable OpenAPI in `vector.config.ts`:

```ts
// @doc-skip: config property fragment, not a standalone module
openapi: {
  enabled: true,
  path: '/openapi.json',
  docs: false,
}
```

## Optional: GraphQL

Install the optional `graphql` peer dependency (`^16.9.0 || ^17.0.0`):

```bash
bun add graphql
```

Mount a code-first schema (or any `GraphQLSchema`) in your `routes/` directory with `vector-framework/graphql`:

```ts
// routes/graphql.ts
import { createSchema, graphql, query } from "vector-framework/graphql";
import { z } from "zod";

const schema = createSchema({
  query: {
    hello: query({
      schema: {
        input: z.object({ name: z.string().trim().min(1).optional() }),
        output: z.string(),
      },
      handler: ({ args }) => `Hello, ${args.name ?? "Vector"}!`,
    }),
  },
});

export const graphqlApi = graphql({ schema });
```

See the [GraphQL Guide](docs/graphql.md) for `object()`, `defineLoaders()`, Apollo Federation v2 subgraphs, the zero-CDN Query Explorer, security defaults, standalone `vector compile` binaries, and (experimental) checkpoints.

## Documentation

Start here for deeper guides:

- [Docs Index](docs/README.md)
- [Configuration](docs/configuration.md)
- [Routing and Request API](docs/routing.md)
- [GraphQL](docs/graphql.md)
- [TypeScript Types](docs/typescript.md)
- [Schema Validation](docs/schema-validation.md)
- [OpenAPI and Docs UI](docs/openapi.md)
- [CLI and Route Discovery](docs/cli-and-discovery.md)
- [Checkpoints](docs/checkpoints.md) (experimental)
- [Checkpoints Architecture](docs/checkpoints-architecture.md) (experimental)
- [Error Reference](docs/errors.md)
- [Migration Notes](docs/migration.md)
- [Performance Notes](docs/performance.md)

## Examples

- [examples/routes/health.ts](examples/routes/health.ts)
- [examples/routes/events.ts](examples/routes/events.ts)
- [examples/routes/commerce.ts](examples/routes/commerce.ts)
- [examples/routes/graphql.ts](examples/routes/graphql.ts) ([schema](examples/graphql/schema.ts), [loaders](examples/graphql/loaders.ts))
- [tests/e2e/support/test-routes.ts](tests/e2e/support/test-routes.ts) (broader endpoint patterns)
- [tests/e2e/support/test-zod-routes.ts](tests/e2e/support/test-zod-routes.ts) (Zod + I/O validation flows)

## Contributing

Contributions are welcome. Open an issue or pull request.

## License

MIT
