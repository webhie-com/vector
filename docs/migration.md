# Migration Notes

## Schema and Validation

- Existing routes without `schema` continue to work.
- `schema` is optional, and both `schema.input` and `schema.output` are optional.
- `schema.input` failures return `422` with normalized issue payload.
- Validation runs when `schema.input` exists unless `validate: false`.

## Route Defaults

Use `defaults.route` in `vector.config.ts` to set global route booleans:

- `auth`
- `expose`
- `rawRequest`
- `validate`
- `rawResponse`

Route-level options always override defaults.

## OpenAPI and Docs Paths

- OpenAPI JSON path is reserved when OpenAPI is enabled.
- Docs UI path is reserved only when docs UI is enabled; it must differ from the OpenAPI JSON path, or startup throws. So must `<docs.path>/openapi.json` (the docs page's filtered document) when `docs.exposePaths` is set: with `docs.path: '/'` and `exposePaths`, change `openapi.path` from `/openapi.json`.

## Strict `VectorContext` Shape (No Index Signature)

- `VectorContext` and `VectorRequestContext` no longer declare a `[key: string]: any` index signature. Reading or assigning arbitrary top-level properties on `ctx` (for example `ctx.requestId = ...` or typos like `ctx.parmas`) is now a TypeScript compile error.
- Move middleware-attached per-request data to `ctx.state` (initialized to `{}` on every request, typed via `VectorTypes["state"]`, and defaulting to `Record<string, unknown>`). See [Request-Scoped State](./typescript.md#request-scoped-state-contextstate).
- `DefaultAuthUser` keeps its `[key: string]: any` index signature for custom auth payload fields.

```ts
import { route, type VectorConfigSchema, type VectorTypes } from "vector-framework";

interface AppTypes extends VectorTypes {
  state: { requestId?: string };
}

export const config: VectorConfigSchema<AppTypes> = {
  before: [
    (ctx) => {
      // Previously: (ctx as any).requestId = crypto.randomUUID();
      ctx.state.requestId = crypto.randomUUID();
    },
  ],
};

export const ping = route<AppTypes>(
  { method: "GET", path: "/ping" },
  (ctx) => ({ requestId: ctx.state.requestId }),
);
```

## Runtime

Vector is Bun-first. Ensure your deployment/runtime environment supports Bun.
