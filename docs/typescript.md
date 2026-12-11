# TypeScript Types

Vector supports typed auth/state/metadata/cache via `VectorTypes`.

## Define App Types

```ts
import type { VectorConfigSchema, VectorTypes } from "vector-framework";

interface MyUser {
  id: string;
  email: string;
  role: "admin" | "user";
}

interface AppTypes extends VectorTypes {
  auth: MyUser;
}

const config: VectorConfigSchema<AppTypes> = {
  // (context) => AppTypes["auth"] | boolean | null | undefined, or a Promise of one
  auth: async () => ({
    id: "u1",
    email: "admin@example.com",
    role: "admin",
  }),
};

export default config;
export type { AppTypes };
```

## Typed Routes

```ts
// @doc-skip: imports AppTypes from the user's own vector.config.ts (not in the published package)
import { route, APIError, AuthKind } from "vector-framework";
import type { AppTypes } from "../vector.config";

export const adminOnly = route<AppTypes>(
  { method: "GET", path: "/admin", auth: AuthKind.HttpBearer },
  async (ctx) => {
    const user = ctx.authUser;
    if (user === true || user?.role !== "admin") {
      throw APIError.forbidden("Admin access required");
    }

    return { user: user.email };
  },
);
```

`ctx.authUser` is typed `AppTypes["auth"] | true | undefined`. It is `true` when the auth handler returned `true`, for example from a boolean check such as `(ctx) => ctx.request.headers.get("x-api-key") === API_KEY`. Narrow it before reading user fields: `ctx.authUser === true` or `typeof ctx.authUser === "object"`. `cacheIdentity(authUser)` and the GraphQL resolver context type `authUser` the same way.

## Typed Utility Functions (Middleware-Safe)

If you pass request objects into shared helper functions (for example from `before` middleware), avoid hard-coding `DefaultVectorTypes`.

Use the same type you defined in your app config when you want app-specific typed data.

Use a generic helper instead:

```ts
import type { VectorRequest, VectorTypes } from "vector-framework";

export function sendNewRelicEvent<TTypes extends VectorTypes>(
  request: VectorRequest<TTypes>,
) {
  // read request fields safely across any app type
}
```

Then use it from typed config middleware:

```ts
// @doc-skip: imports sendNewRelicEvent from the user's own ./telemetry module (not in the published package)
import type { VectorConfigSchema, VectorTypes } from "vector-framework";
import { sendNewRelicEvent } from "./telemetry";

interface AppTypes extends VectorTypes {
  auth: { id: string; email: string };
}

const config: VectorConfigSchema<AppTypes> = {
  before: [
    // (context) => void | Response
    async (context) => {
      sendNewRelicEvent(context.request);
    },
  ],
};
```

If you want custom app fields to stay strongly typed (for example `authUser`, `state`, or `metadata` shapes), type the helper with `VectorContext<AppTypes>`:

```ts
// @doc-skip: imports AppTypes from the user's own vector.config.ts (not in the published package)
import type { VectorContext } from "vector-framework";
import type { AppTypes } from "../vector.config";

export function sendNewRelicEvent(context: VectorContext<AppTypes>) {
  // context.authUser is typed AppTypes["auth"] | true | undefined
  // context.state is typed from your AppTypes["state"]
  // context.metadata is typed from your AppTypes["metadata"]
}
```

Why this matters:

- `VectorContext<AppTypes>` and `VectorRequest<AppTypes>` are not assignable to `VectorContext<DefaultVectorTypes>` / `VectorRequest<DefaultVectorTypes>`.
- `authUser`, `state`, and `metadata` live on `VectorContext` (not `VectorRequest`), so helpers needing those fields should accept `VectorContext<AppTypes>`.
- Generic helpers (`<TTypes extends VectorTypes>`) work with both default and custom app types.

## Request-Scoped State (`context.state`)

`VectorContext` has a closed set of properties (no `[key: string]: any` index signature), so reading or assigning undeclared top-level properties such as `ctx.parmas` or `ctx.custom` is a compile-time type error. Use `context.state` to pass per-request values from `before` middleware to route handlers and `after` middleware (initialized to a fresh `{}` on every request). Type it via `VectorTypes["state"]` (defaults to `Record<string, unknown>`):

```ts
import { route, type VectorConfigSchema, type VectorTypes } from "vector-framework";

interface RequestState {
  requestId?: string;
  startedAt?: number;
}

interface StatefulAppTypes extends VectorTypes {
  state: RequestState;
}

export const statefulConfig: VectorConfigSchema<StatefulAppTypes> = {
  before: [
    (context) => {
      context.state.requestId = crypto.randomUUID();
      context.state.startedAt = Date.now();
    },
  ],
  after: [
    (response, context) => {
      if (context.state.requestId) {
        response.headers.set("x-request-id", context.state.requestId);
      }
      return response;
    },
  ],
};

export const status = route<StatefulAppTypes>(
  { method: "GET", path: "/status" },
  (ctx) => ({ requestId: ctx.state.requestId }),
);
```

## Schema-Inferred Input Types

`ctx.validatedInput` is the **sole schema-typed boundary**: when `schema.input` is provided, the validator's reconstructed output (coercions, defaults, transforms) is exposed there:

- `ctx.validatedInput.body`
- `ctx.validatedInput.params`
- `ctx.validatedInput.query`
- `ctx.validatedInput.cookies`
- `ctx.validatedInput` (full typed payload)

The four raw fields keep their exact runtime types and are **never** rewritten with validated values (VEC-64):

- `ctx.params` — `Record<string, string>` (raw path params)
- `ctx.query` — `Record<string, string | string[]>` (raw query strings; a `z.coerce.boolean()` param stays `'true'` here and is `true` only on `ctx.validatedInput.query`)
- `ctx.cookies` — `Record<string, string>` (raw header values)
- `ctx.content` — `unknown` (raw parsed body, e.g. `JSON.parse()` output)

This lets route handlers consume normalized values with strong typing on `validatedInput`, while `ctx.params`/`query`/`cookies`/`content` stay honest about what the runtime actually stores.
