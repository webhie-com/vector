# Schema Validation

Vector uses standards-based schema interfaces.

## Compatibility

- `schema.input` and `schema.output` must implement `StandardSchemaV1`
- Full OpenAPI conversion uses `StandardJSONSchemaV1` when exposed, with best-effort fallback schema introspection when absent
- No framework-specific adapters are required

Vector checks for the standard interface at runtime:

- `schema['~standard'].version === 1`
- `schema['~standard'].validate(...)`

For full OpenAPI conversion, it also checks for:

- `schema['~standard'].jsonSchema.input(...)`
- `schema['~standard'].jsonSchema.output(...)`

If JSON Schema converters are not present (or throw during conversion), runtime validation still runs normally and OpenAPI generation falls back to best-effort schema introspection for supported validator shapes (or omits the schema when it cannot be introspected).

Libraries like Zod, Valibot, and ArkType are usable when the version you use exposes these standard interfaces.

## Input Validation Behavior

If `schema.input` is defined:

- Validation runs before your route handler
- On failure, Vector returns `422 Unprocessable Entity`
- Set `validate: false` on the route to skip input validation (leaving `ctx.validatedInput` as `undefined`)
- On success, validator output is assigned to `ctx.validatedInput`
- Access normalized values from `ctx.validatedInput.body|params|query|cookies`
- Validation payload includes `params`, `query`, `headers`, `cookies`, and `body`

Only define the fields you want to validate.
You do not need to add placeholder `any` shapes for sections you are not validating.

## Raw Requests

If `rawRequest: true`:

- Body parsing is skipped
- Validation still runs by default when `schema.input` exists
- `validate: false` also skips validation in raw mode

Performance note:

- If your schema validates `body`, Vector must read the body to validate it.
- For streaming requests with validation enabled, Vector validates non-body fields first; if body validation is required, it re-validates with body included.
- For true stream passthrough, avoid body validation (or set `validate: false`).

## Output Schemas

`schema.output` is used for OpenAPI document and docs UI generation only — handler return values are not validated against `schema.output` at runtime.

`schema.output` can be:

- a status map, e.g. `{ 200: schemaA, 201: schemaB, '4XX': errorSchema, default: fallbackSchema }` (numeric/string codes, `'1XX'`–`'5XX'` ranges, or `'default'`)
- a shorthand schema (treated as default success output)

## Validation Error Shape

Input validation failures use this structure:

```json
{
  "error": true,
  "message": "Validation failed",
  "statusCode": 422,
  "source": "validation",
  "target": "input",
  "issues": [
    {
      "message": "Email is required",
      "path": ["body", "email"],
      "code": "required"
    }
  ],
  "timestamp": "2026-01-01T00:00:00.000Z"
}
```

Outside development, an issue has the message `"Invalid value"`, with its `path` and `code` kept, when its `path` is empty (the whole input) or starts with `headers` or `cookies`, or when its message contains a request header or cookie value of 8 or more characters (as sent, or JSON-escaped). A validator may print the failing value in its message (ArkType's root-level `.narrow()` prints the whole input, whatever path it reports), and headers and cookies carry credentials such as `Authorization` and HttpOnly session cookies. In development the validator's message is returned.

Messages may still echo `params`, `query` and `body` values: they are the client's own input.

## Example (Zod)

```ts
import { route } from "vector-framework";
import { z } from "zod";

const Input = z.object({
  params: z.object({ id: z.string() }),
  body: z.object({ name: z.string().min(1) }),
});

const UpdateUserSchema = { input: Input };

export const updateUser = route(
  { method: "PUT", path: "/users/:id", schema: UpdateUserSchema },
  async (ctx) => {
    return {
      id: ctx.validatedInput.params.id,
      name: ctx.validatedInput.body.name,
    };
  },
);
```

## AOT Compilation and Validators

When compiling a Vector app with Bun's Ahead-of-Time compiler (`bun compile` / `vector compile --aot`), any validation library that compiles schemas at runtime with `new Function()` or `eval()` falls back from AOT machine code to the JavaScript interpreter — and throws an `EvalError` if you also enable `--disallow-code-generation-from-strings`.

### Zod v4 (`z.config({ jitless: true })`)

Zod v4 uses JIT code generation via `new Function()` by default for object validation fast paths. In AOT binaries, disable runtime codegen once at startup before defining or running schemas so validation stays on the AOT-compiled path:

```ts
import { route } from "vector-framework/static";
import { z } from "zod";

z.config({ jitless: true });

const CreateItemSchema = {
  input: z.object({
    body: z.object({
      name: z.string().min(1),
      quantity: z.number().int().min(1),
    }),
  }),
};

export const createItem = route(
  { method: "POST", path: "/items", schema: CreateItemSchema },
  (ctx) => ({
    name: ctx.validatedInput.body.name,
    quantity: ctx.validatedInput.body.quantity,
  }),
);
```

### Non-Codegen Standard Schema Validators (Valibot)

Libraries such as [Valibot](https://valibot.dev/) perform schema validation without runtime `new Function()` codegen and implement `StandardSchemaV1` natively, so they work out of the box in Bun AOT executables (including with `--disallow-code-generation-from-strings`):

```ts
import * as v from "valibot";
import { route } from "vector-framework/static";

const CreateOrderSchema = {
  input: v.object({
    body: v.object({
      sku: v.pipe(v.string(), v.minLength(1)),
      count: v.pipe(v.number(), v.integer(), v.minValue(1)),
    }),
  }),
};

export const createOrder = route(
  { method: "POST", path: "/orders", schema: CreateOrderSchema },
  (ctx) => ({
    sku: ctx.validatedInput.body.sku,
    count: ctx.validatedInput.body.count,
  }),
);
```

See [Performance Notes — Bun AOT Compilation and Standalone Binaries](./performance.md#bun-aot-compilation-and-standalone-binaries) for `vector compile` options, `ctx.state` hygiene, and `--explain` diagnostics.
