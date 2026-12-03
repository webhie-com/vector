# TypeScript Types

Vector supports typed auth/context/metadata via `VectorTypes`.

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
  // (context) => Promise<AppTypes["auth"]> | AppTypes["auth"]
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
    if (ctx.authUser?.role !== "admin") {
      throw APIError.forbidden("Admin access required");
    }

    return { user: ctx.authUser.email };
  },
);
```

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

If you want custom app fields to stay strongly typed (for example `authUser` shape), type the helper with your own `AppTypes`:

```ts
// @doc-skip: imports AppTypes from the user's own vector.config.ts (not in the published package)
import type { VectorRequest } from "vector-framework";
import type { AppTypes } from "../vector.config";

export function sendNewRelicEvent(request: VectorRequest<AppTypes>) {
  // request.authUser is typed from your AppTypes.auth
}
```

Why this matters:

- `VectorRequest<AppTypes>` is not assignable to `VectorRequest<DefaultVectorTypes>`.
- If you want your custom typed data, use `AppTypes` in your function signature.
- Generic helpers (`<TTypes extends VectorTypes>`) work with both default and custom app types.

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
