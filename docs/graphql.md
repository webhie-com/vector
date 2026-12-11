# GraphQL

Vector provides optional, first-party GraphQL support via the `vector-framework/graphql` subpath, including code-first schemas built on Standard JSON Schema, request-scoped batching loaders, native Apollo Federation v2 subgraphs, pre-validation query limits, an AOT-safe precompiled executor, and a zero-CDN Query Explorer.

## Install and Compatibility

Install `vector-framework` alongside the optional `graphql` peer dependency (plus your preferred Standard Schema validator such as Zod v4, ArkType v2, or Valibot for code-first schemas):

```bash
bun add vector-framework graphql
# Optional: add a Standard Schema validator for code-first schemas (Zod v4, ArkType v2, or Valibot)
bun add zod
```

Compatibility and bundle invariants:

- **Runtime:** Bun `>= 1.4.0` (`engines.bun`).
- **Optional peer:** `graphql` `^16.9.0 || ^17.0.0`.
- **Zero extra runtime dependencies:** `vector-framework` ships with `"dependencies": {}`.
- **Zero impact on non-GraphQL bundles:** `vector-framework` and `vector-framework/static` never import `vector-framework/graphql` or `graphql`. Importing `vector-framework/graphql` without `graphql` installed fails eagerly with a `ConfigurationError`.

## Quick Start

Define request-scoped loaders with `defineLoaders()`, build a code-first schema with `createSchema()`, and mount it in your `routesDir` with `graphql()`:

```ts
// routes/graphql.ts
import {
  createSchema,
  type DefaultGraphQLSchemaContext,
  defineLoaders,
  gqlId,
  graphql,
  listOf,
  type Loaders,
  mutation,
  nullable,
  object,
  query,
} from 'vector-framework/graphql';
import { z } from 'zod';

interface UserRecord {
  id: string;
  name: string;
  passwordHash: string;
}

interface PostRecord {
  id: string;
  title: string;
  authorId: string;
}

const users: UserRecord[] = [
  { id: 'u1', name: 'Ada Lovelace', passwordHash: 'scrypt$hidden-ada' },
  { id: 'u2', name: 'Grace Hopper', passwordHash: 'scrypt$hidden-grace' },
];

const posts: PostRecord[] = [
  { id: 'p1', title: 'Analytical Engines', authorId: 'u1' },
  { id: 'p2', title: 'Compilers & Loaders', authorId: 'u2' },
];

const loaders = defineLoaders({
  userById: async (ids: readonly string[]) =>
    ids.map((id) => users.find((user) => user.id === id) ?? null),
});

type AppContext = DefaultGraphQLSchemaContext<Loaders<typeof loaders.defs>>;

const UserSchema = z.object({
  id: gqlId(z.string()),
  name: z.string(),
  passwordHash: z.string(),
});

const PostSchema = z.object({
  id: gqlId(z.string()),
  title: z.string(),
  authorId: z.string(),
});

const User = object<typeof UserSchema, AppContext>({
  name: 'User',
  schema: UserSchema,
  fields: {
    passwordHash: { expose: false },
  },
});

const Post = object<typeof PostSchema, AppContext>({
  name: 'Post',
  schema: PostSchema,
  fields: {
    authorId: { expose: false },
    author: {
      schema: { output: User },
      handler: async ({ parent, ctx }) => {
        const user = await ctx.loaders.userById.load(parent.authorId);
        if (!user) {
          throw new Error(`Author "${parent.authorId}" not found`);
        }
        return user;
      },
    },
  },
});

const schema = createSchema<Loaders<typeof loaders.defs>, AppContext>({
  loaders,
  objects: [User, Post],
  query: {
    posts: query({
      schema: { output: listOf(Post) },
      handler: () => posts,
    }),
    post: query({
      schema: {
        input: z.object({ id: gqlId(z.string()) }),
        output: nullable(Post),
      },
      handler: ({ args }) => posts.find((item) => item.id === args.id) ?? null,
    }),
  },
  mutation: {
    createPost: mutation({
      schema: {
        input: z.object({
          title: z.string().trim().min(3).max(120),
          authorId: gqlId(z.string()),
        }),
        output: Post,
      },
      handler: ({ args }) => {
        const created: PostRecord = {
          id: `p${posts.length + 1}`,
          title: args.title,
          authorId: args.authorId,
        };
        posts.push(created);
        return created;
      },
    }),
  },
});

export const graphqlApi = graphql({ schema });
```

Start the dev server (`bun vector dev`) and send GraphQL `POST` or read-only `GET` requests:

```bash
# Minimal health / typename check over POST
curl -s -X POST http://localhost:3000/graphql -H 'content-type: application/json' -d '{"query":"{ __typename }"}'

# Relational query (batches Post.author lookups through defineLoaders)
curl -s -X POST http://localhost:3000/graphql \
  -H 'content-type: application/json' \
  -H 'accept: application/graphql-response+json' \
  -d '{"query":"{ posts { id title author { id name } } }"}'

# Read-only query over GET
curl -s 'http://localhost:3000/graphql?query=%7B__typename%7D'
```

In development mode, visiting `http://localhost:3000/graphql` in a browser opens Vector's built-in zero-CDN Query Explorer.

See the runnable repository example across [`examples/graphql/loaders.ts`](../examples/graphql/loaders.ts), [`examples/graphql/schema.ts`](../examples/graphql/schema.ts), and [`examples/routes/graphql.ts`](../examples/routes/graphql.ts).

## Options Reference

`graphql(options)` returns a frozen `RouteGroupDefinition` (`GET` + `POST`, plus optional Explorer routes) discovered automatically by `routesDir`, `vector generate`, `vector build`, `vector compile`, and `vector checkpoint publish`.

Every generated route explicitly sets `rawRequest: true`, `rawResponse: true`, and `validate: false` so `defaults.route` in `vector.config.ts` never breaks GraphQL request parsing or responses.

| Option | Type | Default | Description |
| --- | --- | --- | --- |
| `path` | `string` | `'/graphql'` | Endpoint HTTP path (must start with `/`; collapses repeated slashes and strips trailing slashes except `/`; rejects `?`, `#`, `\`, whitespace, and control characters by throwing `ConfigurationError`). |
| `schema` | `GraphQLSchema` | — | Validated executable schema (from `createSchema()` or `graphql-js`). Mutually exclusive with `handler`. Passing both or neither throws `ConfigurationError`. |
| `handler` | `(req, ctx) => Response \| Promise<Response>` | — | Raw HTTP escape hatch (for example, GraphQL Yoga). Mutually exclusive with `schema`. Passing both or neither throws `ConfigurationError`. |
| `context` | `(ctx) => TExtra \| Promise<TExtra>` | — | Per-request resolver context factory. When `auth` is statically enabled (`true` or `AuthKind`), `ctx.authUser` is narrowed to non-undefined (your auth user or `true`). Sync factories add zero extra Promise hops. Framework keys (`vector`, `request`, `authUser`) always take precedence; an own non-undefined `loaders` key overrides auto-wired loaders. A thrown `APIError` or `VectorError` with a 4xx/5xx status sets the response status (`APIError.unauthorized()` → `401`, `APIError.forbidden()` → `403`); any other thrown value is `500`. |
| `loaders` | `LoaderDefinitionSet` | Schema loaders | Per-request batching loaders created via `defineLoaders()`. Overrides loaders attached by `createSchema({ loaders })`. |
| `auth` | `boolean \| AuthKind` | Inherited from `defaults.route.auth` | Route-level authentication requirement mirrored onto `GET` and `POST`. Explorer asset routes always use `auth: false`. |
| `expose` | `boolean` | Inherited from `defaults.route.expose` | `false` returns `403 Forbidden` and hides the endpoint from OpenAPI. |
| `deprecated` | `boolean` | `false` | Marks the GraphQL operations as `deprecated: true` in `/openapi.json` and `/docs`. |
| `metadata` | `GetMetadataType<TTypes>` | `{}` | Static route metadata forwarded onto the `GET` and `POST` routes in the group. |
| `compiledExecution` | `boolean` | `true` | Uses Vector's AOT-safe precompiled operation plan executor. Set `false` to fall back to `graphql-js` `execute()`. |
| `allowGet` | `boolean` | `true` | Allows GraphQL-over-HTTP `GET` (and `HEAD`) read-only queries. Set `false` to return `405` (`Allow: POST`) and omit `GET` from OpenAPI. |
| `explorer` | `boolean \| 'development' \| GraphQLExplorerOptions` | `'development'` | Configures Vector's zero-CDN Query Explorer (`{ enabled?, title?, path?, auth?, headers? }`). `false` omits all Explorer routes. `headers` values are embedded into the served Explorer HTML, which is public when `auth: false` (never put secrets there). |
| `introspection` | `boolean \| 'development'` | `'development'` | Enables `__schema` / `__type` and `"Did you mean"` suggestions in development; disabled outside development unless set to `true`. |
| `maskErrors` | `boolean \| 'development'` | `'development'` | Masks unexpected 5xx and foreign resolver errors to `"Unexpected error."` outside development, along with graphql-js errors that would show a resolver value or foreign error text (see [Error Mapping](#error-mapping-and-production-security-checklist)). Always strips stack traces. |
| `limits` | `GraphQLLimits` | See table below | Pre-validation AST/token limits, query cost limit, request body byte cap, and optional execution timeout. |
| `documentCache` | `number` | `1000` | LRU cache size for parsed & validated GraphQL documents (and their compiled execution plans). Its memory is capped too: each cached document weighs its tokens, plus the compile steps of its plans (about one per selection and possible type), plus one per 8 characters of its text, and the cache keeps at most 1000 per document it can hold, dropping its least recently used documents past that. This keeps it under about 0.4 GB at the default size, whatever its documents; ordinary documents weigh tens to hundreds, so 1000 of them still fit. On graphql 16.9, which has no `tokenCount`, each character counts as a token, so the cache holds fewer large documents. The bound covers `documentCache` only: `errorCache` is bounded by its number of entries. |
| `errorCache` | `number` | `128` | LRU cache size for parse/validation errors on repeated invalid documents. |
| `documentCacheMaxQueryBytes` | `number` | `32_768` (32 KiB) | Queries larger than this byte length bypass `documentCache` and `errorCache` to prevent cache-memory bloat. |
| `formatError` | `(error, ctx) => GraphQLFormattedError` | — | Post-mapping error formatter receiving the sanitized `GraphQLError` and `VectorContext` (with narrowed `authUser` when `auth` is enabled). |
| `validationRules` | `readonly ValidationRule[]` | `[]` | Additional `graphql-js` validation rules appended after built-in validation rules. |
| `preValidate` | `(doc, schema) => readonly GraphQLError[] \| null \| undefined \| void` | — | Hook invoked after standard validation on cache misses; returning errors rejects execution. |
| `rootValue` | `unknown` | `undefined` | Optional GraphQL `rootValue` passed during execution. |
| `openapi` | `boolean \| GraphQLSchemaInfo` | `true` | `false` omits `/graphql` from `/openapi.json` and `/docs`. An object `{ tag?, summary?, description? }` overrides OpenAPI metadata (default tag `'GraphQL'`). |
| `schemaInfo` | `GraphQLSchemaInfo` | — | Optional OpenAPI metadata overrides (`{ tag?, summary?, description? }`). Takes precedence over object `openapi` overrides when both are provided. |
| `graphql` | `GraphQLPeerModule` | Auto-resolved peer | Optional explicit `graphql` module injection for testing or custom peer wiring. |
| `cache` | `never` | Disallowed | Throws `ConfigurationError` if supplied. See [Why Route-Level Cache Is Rejected](#why-route-level-cache-is-rejected). |

### Query Limits

| Limit | Type | Default | Error Code / Behavior |
| --- | --- | --- | --- |
| `depth` | `number \| false` | `12` | `DEPTH_LIMIT_EXCEEDED` (`__schema` / `__type` subtrees are excluded from general depth counting so dev introspection still works, while cyclic introspection transitions — `fields`, `inputFields`, `interfaces`, `possibleTypes` — are capped at 2 nested levels). |
| `tokens` | `number \| false` | `5000` | Enforced during `parse` via `maxTokens`; rejects oversized queries before AST allocation. |
| `aliases` | `number \| false` | `30` | `ALIAS_LIMIT_EXCEEDED`; prevents alias-amplification attacks. |
| `directives` | `number \| false` | `50` | `DIRECTIVE_LIMIT_EXCEEDED`; maximum directives allowed on a single field or other executable AST node (operation, variable definition, inline fragment, fragment spread, or fragment definition). |
| `selections` | `number \| false` | `1000` | `SELECTION_LIMIT_EXCEEDED`; caps total expanded field selections across fragment spreads. |
| `bodyBytes` | `number` | `1_000_000` (1 MB) | Must be a positive finite number (cannot be set to `false`; invalid values throw `ConfigurationError` synchronously in `graphql()`, `createGraphQLHandler()`, and `resolveGraphQLLimits()`); caps POST body bytes and GET URL query bytes (`413`). |
| `executionMs` | `number \| false` | `false` (off) | Aborts slow executions with `extensions.code = 'TIMEOUT'` (`504` for `application/graphql-response+json`, `200` for `application/json`). With or without it, a client that disconnects mid-execution aborts it with `extensions.code = 'CLIENT_CLOSED'` (`499`, or `200` for `application/json`), which is not logged as a timeout; a timeout that fired first stays `TIMEOUT`. The timer can only fire while execution waits on a promise, so it cannot interrupt synchronous resolver work or bound the CPU and memory that work uses; `maxCost` limits that before execution. |
| `maxCost` | `number \| false` | `10000` | `COST_LIMIT_EXCEEDED`; rejects an operation whose estimated cost (see [Query Cost](#query-cost)) is above the limit, after validation and before any resolver or `context` factory runs. |
| `defaultListSize` | `number` | `10` | List size assumed for a list field when the request gives it no `first`, `last` or `limit` argument (see [Query Cost](#query-cost)). Must be a finite number of at least `1`. |

Passing `false` or `0` disables any optional limit (`depth`, `tokens`, `aliases`, `directives`, `selections`, `maxCost`, `executionMs`).

### Query Cost

Depth, alias and selection limits count the selections in a query, not the size of its response: `{ a { a { a { a { a { a { a { a { id } } } } } } } } }`, where `a` returns a list, passes all of them and can return 100 million objects. After validation, Vector estimates the cost of the selected operation and rejects it when the cost is above `limits.maxCost` (default `10000`), with `extensions.code = 'COST_LIMIT_EXCEEDED'` and the status of a validation error (`400` for `application/graphql-response+json`, `200` for `application/json`). No resolver and no `context` factory runs for a rejected request.

- **Cost:** each field costs `1`, multiplied by the list sizes of all the list fields it is nested in. With the default list size, `{ users { name posts { title } } }` costs `1` (`users`) + `10` (`name`) + `10` (`posts`) + `100` (`title`) = `121`. Each item of a list counts at least `1`, so a list of scalars, or a list whose items select only `__typename`, still costs its size: `{ tags }` costs `1` + `10` = `11`. A list of lists (`[[T]]`) also multiplies by the field's `listSize`, otherwise `defaultListSize`, for each inner list. Only fields whose type is a list multiply: for a connection type whose list sits below the field that takes `first` (Relay `edges`), set `listSize` on the list field.
- **List size:** the largest `first`, `last` or `limit` argument of the field that is a number of at least `0` (rounded up), whether it is a literal, a variable or a default value; otherwise the field's `listSize`, otherwise `limits.defaultListSize` (default `10`). A negative or missing value falls back the same way. Federation's `_entities(representations:)` is sized by the length of the supplied `representations` list (literal or variable, clamped to `federation.maxRepresentations`, with `listSize: maxRepresentations` as fallback). No other argument is read: a list sized by `take`, `count`, `pageSize` or a list of IDs is costed at its `listSize` or `defaultListSize` whatever the request asks for, so its resolver should clamp the number of items it returns.
- **Upper bound:** fragments count where they are spread, so a field or fragment selected twice counts twice, and fragments on different members of a union or interface are added together. `@include` and `@skip` are ignored: a field counts whether or not it is included. Each named fragment is costed once per request, so the check stays linear in the size of the document even for fragments spread many times.
- **Introspection:** `__typename` and non-cyclic `__schema` / `__type` subtrees (including standard `getIntrospectionQuery()` and Explorer queries, with `ofType` wrapping free) cost nothing, so introspection queries from development tools keep working; cyclic introspection (nesting `fields`, `inputFields`, `interfaces`, or `possibleTypes` at depth 2+) is costed like regular list traversals, and a list whose items select only `__typename` still counts `1` per item. Keep `introspection` off in production (the default).
- **Per-field overrides:** `cost` replaces a field's own cost of `1` (its children still count), and `listSize` replaces `defaultListSize` for that field. Set them on `query()`, `mutation()` and `object()` field definitions, or as `extensions: { cost, listSize }` on a `graphql-js` field config. A field selected on an interface uses the largest `cost` and `listSize` among the interface's field and the same field on each implementation. Both must be non-negative finite numbers; any other value throws a `ConfigurationError` when the endpoint is created. A field's `listSize` of `0` makes that list, and everything selected under it, free when the request gives no `first`, `last` or `limit`: a deliberate choice for a list known to be empty or bounded elsewhere (`defaultListSize`, by contrast, must be at least `1`).
- **Caching:** the cost of a cached document is computed once per operation, and again on each request only when a `first`, `last` or `limit` argument comes from a variable.

```ts
import { createSchema, graphql, listOf, object, query } from 'vector-framework/graphql';
import { z } from 'zod';

const Item = object({
  name: 'Item',
  schema: z.object({ id: z.string() }),
  fields: {
    // Each Item has at most 5 related items.
    related: { schema: { output: z.array(z.object({ id: z.string() })) }, listSize: 5, handler: () => [] },
  },
});

const schema = createSchema({
  objects: [Item],
  query: {
    // `items(limit: 50)` multiplies by 50; without `limit`, by `defaultListSize`.
    items: query({
      schema: { input: z.object({ limit: z.number().int().min(0).max(100).optional() }), output: listOf(Item) },
      handler: ({ args }) => Array.from({ length: args.limit ?? 10 }, (_, i) => ({ id: String(i) })),
    }),
    // An expensive field that is not a list.
    report: query({ schema: { output: z.string() }, cost: 50, handler: () => 'ok' }),
  },
});

export const costLimitedApi = graphql({ schema, limits: { maxCost: 5000, defaultListSize: 20 } });
```

The limit is on by default. Every list counts per item, lists of scalars such as `roles` or `tags` included, so legitimate queries of an existing endpoint can cost more than `10000`. Set `listSize` on the fields whose lists are known to be short, raise `maxCost`, or set `maxCost: false` to turn the limit off.

### Why Route-Level Cache Is Rejected

`graphql()` explicitly rejects `cache` at registration time with a `ConfigurationError`. A single GraphQL endpoint serves heterogeneous queries, mutations, variables, auth contexts, and mixed public/private fields over `POST`, where coarse HTTP response caching can easily serve one user's private fields to another or stale mutation responses.

Instead, use:

- **`defineLoaders()`** for per-request batching and deduplication across resolvers.
- **`ctx.vector.cache(key, factory, ttl)`** for explicit, scoped cross-request field caching inside resolvers.

### Request Body Limits vs Server Max Body Size

Two layered body-size limits protect your GraphQL endpoint:

1. **Transport layer (`vector.config.ts` -> `maxRequestBodySize`, default 10 MB):** enforced by `Bun.serve` before any route handler executes (`413`).
2. **GraphQL layer (`graphql({ limits: { bodyBytes } })`, default 1 MB):** enforced by Vector's GraphQL handler for both `POST` JSON bodies and `GET` query strings (`413`).

If you legitimately need GraphQL request payloads larger than 10 MB, increase **both** `maxRequestBodySize` in `vector.config.ts` and `limits.bodyBytes` in `graphql()`.

## Code-First Schemas

`createSchema()` compiles `object()` (`ObjectDef`), `query()`, and `mutation()` definitions backed by Standard JSON Schema (`~standard.jsonSchema`) into a validated `GraphQLSchema`.

### Objects, Relational Fields, and Hiding Sensitive Fields

- Define named GraphQL types with `object({ name, schema, fields })` (producing an `ObjectDef`).
- Hide database or secret fields from GraphQL SDL and introspection using `{ expose: false }` — they remain strongly typed on `parent` inside sibling field resolvers!
- Use `listOf()`, `nullable()`, and lazy thunks `() => Post` for circular relationships (`User <-> Post`).
- **Structural fingerprint matching:** if a field or query returns `z.array(PostSchema)` (or `PostSchema` directly), `createSchema()` matches it by reference or normalized JSON Schema structural fingerprint to the registered `Post` `ObjectDef`, preserving computed/relational fields like `Post.author` and keeping `{ expose: false }` fields hidden.

```ts
import {
  createSchema,
  gqlId,
  listOf,
  nullable,
  object,
  query,
} from 'vector-framework/graphql';
import { z } from 'zod';

const UserSchema = z.object({
  id: gqlId(z.string()),
  name: z.string(),
  passwordHash: z.string(),
});

const PostSchema = z.object({
  id: gqlId(z.string()),
  title: z.string(),
  authorId: z.string(),
});

const users = [{ id: 'u1', name: 'Ada', passwordHash: 'scrypt$secret' }];
const posts = [{ id: 'p1', title: 'Hello GraphQL', authorId: 'u1' }];

const Post = object({
  name: 'Post',
  schema: PostSchema,
  fields: {
    // Hidden from GraphQL SDL, still typed as `parent.authorId: string`
    authorId: { expose: false },
    author: {
      // Lazy thunk resolves circular User <-> Post references cleanly
      schema: { output: () => User },
      handler: ({ parent }) => {
        const found = users.find((u) => u.id === parent.authorId);
        if (!found) throw new Error('Author not found');
        return found;
      },
    },
  },
});

const User = object({
  name: 'User',
  schema: UserSchema,
  fields: {
    passwordHash: { expose: false },
    hasPassword: {
      schema: { output: z.boolean() },
      handler: ({ parent }) => parent.passwordHash.length > 0,
    },
    posts: {
      // Structural fingerprint matching maps z.array(PostSchema) to `[Post!]!`
      // and retains `Post.author` while hiding `Post.authorId`!
      schema: { output: z.array(PostSchema) },
      handler: ({ parent }) => posts.filter((p) => p.authorId === parent.id),
    },
  },
});

export const schema = createSchema({
  objects: [User, Post],
  query: {
    users: query({
      schema: { output: listOf(User) },
      handler: () => users,
    }),
    user: query({
      schema: {
        input: z.object({ id: gqlId(z.string()) }),
        output: nullable(User),
      },
      handler: ({ args }) => users.find((u) => u.id === args.id) ?? null,
    }),
  },
});
```

### Custom Scalars, `gqlId()`, `fieldTypes`, `argTypes`, Valibot, and `jsonScalar`

- **`gqlId(schema)` / `gqlScalar(schema, 'DateTime')`:** annotates any schema with a GraphQL scalar name while preserving its exact TypeScript type. Works across **Zod v4** (via `.meta({ graphqlType })` in both optional/nullable wrapper orders) and **ArkType v2** (via `.configure({ graphqlType })`).
- **Registering custom scalars:** pass `scalars: [DateTimeScalar]` (array) or `scalars: { DateTime: DateTimeScalar }` (record whose keys match `scalar.name`). When a scalar named `DateTime` is registered, JSON Schema `format: "date-time"` (such as `z.iso.datetime()`) automatically maps to `DateTime`; otherwise it maps to `String`.
- **Integers and explicit scalar overrides:** GraphQL `Int` is 32-bit, so a JSON Schema `integer` maps to `Int` only when its declared bounds (`minimum`/`exclusiveMinimum` and `maximum`/`exclusiveMaximum`) or `const` lie within -2147483648..2147483647, as with `z.int32()` or `z.number().int().min(0).max(1000)`. Any other integer maps to `Float` (exact up to ±2^53), including an unbounded `z.number().int()` (it allows ±2^53, e.g. `Date.now()`), a bound on one side only, and `z.literal(3000000000)`. In development (`NODE_ENV=development`; `createSchema()` runs before the app config is read), `createSchema()` logs a warning naming each such field through Vector's logger, so `VECTOR_LOG_LEVEL` applies; outside development it logs nothing. Vector does not validate resolver output, so a `Float` field serializes a non-integer such as `1.5` that `Int` used to reject. To pick a type yourself, use `gqlScalar(schema, 'Int')`, or `fieldTypes` on `object()` and `argTypes` on `query()`, `mutation()`, or `object().fields`: they bind fields or arguments to built-in or registered scalars without changing the underlying schema (a forced `Int` still rejects values outside 32 bits at request time).
- **Valibot note:** Valibot schemas do not implement `~standard.jsonSchema` natively. Wrap Valibot schemas with `toStandardJsonSchema()` from `@valibot/to-json-schema`. Because `@valibot/to-json-schema` does not read Vector's symbol metadata from nested properties inside `v.object({ ... })`, use `fieldTypes` / `argTypes` for nested `ID` or custom scalar properties in Valibot object schemas (top-level `gqlId()` / `gqlScalar()` works directly).
- **`jsonScalar: true` opt-in:** open records (`z.record(...)`) and unconstrained schemas (`z.unknown()`, `z.any()`) are rejected fail-fast by default because GraphQL requires concrete types. Pass `jsonScalar: true` to `createSchema()` to opt into the built-in `JSON` scalar (or supply your own `JSON` scalar in `scalars`).

```ts
import { type } from 'arktype';
import { GraphQLScalarType, Kind } from 'graphql';
import { createSchema, gqlId, gqlScalar, object, query } from 'vector-framework/graphql';
import { z } from 'zod';

const DateTimeScalar = new GraphQLScalarType({
  name: 'DateTime',
  serialize: (val) => String(val),
  parseValue: (val) => String(val),
  parseLiteral: (ast) => (ast.kind === Kind.STRING ? ast.value : null),
});

const AuditEventSchema = z.object({
  id: gqlId(z.string()),
  occurredAt: z.iso.datetime(), // Auto-maps to DateTime when DateTimeScalar is registered
  actorId: z.string(),
  payload: z.record(z.string(), z.unknown()), // Requires `jsonScalar: true`
});

const ArkProfileSchema = type({
  id: gqlId(type('string')),
  updatedAt: gqlScalar(type('string'), 'DateTime'),
});

const AuditEvent = object({
  name: 'AuditEvent',
  schema: AuditEventSchema,
  fieldTypes: { actorId: 'ID' },
});

const ArkProfile = object({
  name: 'ArkProfile',
  schema: ArkProfileSchema,
});

export const scalarSchema = createSchema({
  scalars: [DateTimeScalar],
  jsonScalar: true,
  objects: [AuditEvent, ArkProfile],
  query: {
    event: query({
      schema: {
        input: z.object({ id: z.string(), since: z.string().optional() }),
        output: AuditEvent,
      },
      argTypes: { id: 'ID', since: 'DateTime' },
      handler: ({ args }) => ({
        id: args.id,
        occurredAt: args.since ?? new Date().toISOString(),
        actorId: 'u1',
        payload: { source: 'web' },
      }),
    }),
    profile: query({
      output: ArkProfile,
      handler: () => ({ id: 'u1', updatedAt: new Date().toISOString() }),
    }),
  },
});
```

### Field-Level Auth and Exposure

- Setting `auth: true` on a `query()`, `mutation()`, or `object().fields` entry checks `ctx.authUser` **strictly before `withArgs` runs**. Unauthenticated callers (a missing or falsy `ctx.authUser`, such as `null` or `false`) immediately receive a `GraphQLError` with `extensions: { code: 'UNAUTHENTICATED', http: { status: 401 } }` without invoking input validation or async `.refine()` callbacks.
- `ctx.authUser` is populated either by route-level `graphql({ auth: true })` (using Vector's `auth` hook in `vector.config.ts`) or, for mixed public/private GraphQL endpoints, by a `before` middleware that inspects optional credentials and assigns `ctx.authUser`.
- Setting `expose: false` on a `query()`, `mutation()`, or object field omits it completely from the compiled schema and introspection.
- In a federated subgraph (`federation: true`), operation-level `auth: true` on individual `query()`/`mutation()` definitions does **not** gate the Federation root fields `_entities` or `_service`. Protect subgraphs with route-level `graphql({ auth: true })`, field-level `auth: true` on sensitive entity fields, and/or explicit checks inside `resolveReference`.

```ts
import { createSchema, gqlId, mutation, object, query } from 'vector-framework/graphql';
import { z } from 'zod';

const Account = object({
  name: 'Account',
  schema: z.object({ id: gqlId(z.string()), email: z.string(), secretNote: z.string() }),
  fields: {
    secretNote: { expose: false },
    email: { auth: true }, // Checked before resolving Account.email
  },
});

export const authSchema = createSchema({
  objects: [Account],
  query: {
    account: query({
      output: Account,
      handler: () => ({ id: 'a1', email: 'ada@example.com', secretNote: 'internal' }),
    }),
  },
  mutation: {
    updateBio: mutation({
      auth: true, // Runs strictly BEFORE Zod validation / async .refine()
      schema: {
        input: z.object({ bio: z.string().trim().min(1).max(200) }),
        output: z.boolean(),
      },
      handler: () => true,
    }),
  },
});
```

### Raw `GraphQLSchema` Escape Hatch

If you already build a `GraphQLSchema` with `graphql-js`, Pothos, or GraphQL Tools, pass it directly to `graphql({ schema })` — all of Vector's HTTP transport, limits, compiled execution, loaders, error masking, and Explorer features work identically:

```ts
import { GraphQLObjectType, GraphQLSchema, GraphQLString } from 'graphql';
import { graphql } from 'vector-framework/graphql';

const rawSchema = new GraphQLSchema({
  query: new GraphQLObjectType({
    name: 'Query',
    fields: {
      ping: {
        type: GraphQLString,
        resolve: () => 'pong',
      },
    },
  }),
});

export const rawGraphqlApi = graphql({ schema: rawSchema });
```

## Apollo Federation v2 and External Fields

Vector includes native, opt-in Apollo Federation v2 subgraph support in `createSchema()` with zero extra packages.

Enable it with `federation: true` (defaults to `{ version: '2.7', maxRepresentations: 100 }`) or pass an explicit config `{ version: '2.0' | '2.3' | '2.7', maxRepresentations?: number }`. `createSchema()` throws a `ConfigurationError` when the schema uses a directive or argument the pinned version does not define: `@composeDirective` needs `2.1` (so `2.3`), `@interfaceObject` `2.3`, and `@override(label:)` `2.7`:

- **Entity keys:** `keys: 'id'`, `keys: ['id', { fields: 'sku', resolvable: false }]`. Entities with only `resolvable: false` keys emit `@key(..., resolvable: false)` and are excluded from the `_Entity` union. Any other entity must define `resolveReference` unless it is an `external: true` stub; otherwise `createSchema()` throws a `ConfigurationError` naming the type. A key or shared field backed by `z.number().int()` maps to `Float` (see [Integers](#custom-scalars-gqlid-fieldtypes-argtypes-valibot-and-jsonscalar)); if another subgraph declares it as `Int`, composition fails, so use `z.int32()` or `gqlScalar(schema, 'Int')` to keep it `Int`.
- **External entity stubs:** set `external: true` and `externalFields: ['id', 'tier']` (with optional `fieldTypes` when omitting `schema`) to extend entities owned by another subgraph.
- **Field & object directives:** `requires` (`@requires`), `provides` (`@provides`), `shareable` (`@shareable`), `override` (`@override`, string or `{ from, label }`), `inaccessible` (`@inaccessible` — hides a field from the composed supergraph schema for router/composition use, but does **not** hide it from direct subgraph queries or `_entities`; use `{ expose: false }` to remove a field from the subgraph schema entirely, or `{ auth: true }` to gate it), and `tags` (`@tag`). Schema-level directives such as `@composeDirective` can be attached via `schemaDirectives`.
- **Concurrent batched `resolveReference`:** `_entities` validates all representations upfront (enforcing `maxRepresentations`, default `100`, rejecting excess batches with `BAD_USER_INPUT`) and dispatches every `resolveReference` call synchronously in a single tick so `ctx.loaders` batches all entity lookups into one microtask batch. Entity types are tracked via a `WeakMap` so frozen or cached objects are never mutated.
- **Directive-preserving SDL:** `printSchemaWithDirectives(schema)` prints valid GraphQL SDL including custom and Federation directives (also powering `_service { sdl }`).

```ts
import {
  createSchema,
  type DefaultGraphQLSchemaContext,
  defineLoaders,
  gqlId,
  graphql,
  listOf,
  type Loaders,
  object,
  printSchemaWithDirectives,
} from 'vector-framework/graphql';
import { z } from 'zod';

interface ProductRecord {
  id: string;
  sku: string;
  weight: number;
  price: number;
  internalMargin: number;
  warehouseCode: string;
}

const catalog: ProductRecord[] = [
  { id: 'prod_1', sku: 'SKU-1', weight: 2.5, price: 29.99, internalMargin: 6.2, warehouseCode: 'WH-WEST-1' },
];

const loaders = defineLoaders({
  productById: async (ids: readonly string[]) =>
    ids.map((id) => catalog.find((item) => item.id === id) ?? null),
});

type SubgraphContext = DefaultGraphQLSchemaContext<Loaders<typeof loaders.defs>>;

const ProductSchema = z.object({
  id: gqlId(z.string()),
  sku: z.string(),
  weight: z.number(),
  price: z.number(),
  internalMargin: z.number(),
  warehouseCode: z.string(),
});

const Product = object<typeof ProductSchema, SubgraphContext>({
  name: 'Product',
  schema: ProductSchema,
  keys: ['id', { fields: 'sku', resolvable: false }],
  shareable: true,
  tags: ['catalog'],
  externalFields: ['weight'],
  fields: {
    price: {
      shareable: true,
      override: { from: 'legacy-pricing', label: 'percent(50)' },
    },
    // Omitted from the subgraph schema (and `_entities`) completely; still typed on `parent`.
    internalMargin: { expose: false },
    // Emits `@inaccessible`: hidden from the composed supergraph schema, but still queryable
    // directly on this subgraph and via `_entities` (do not use for sensitive secrets).
    warehouseCode: { inaccessible: true },
    shippingEstimate: {
      requires: 'weight',
      schema: { output: z.number() },
      handler: ({ parent }) => parent.weight * 1.5,
    },
  },
  resolveReference: ({ ref, ctx }) => ctx.loaders.productById.load(String(ref.id)),
});

// External entity stub extending User owned by an Accounts subgraph
const UserStub = object<undefined, SubgraphContext>({
  name: 'User',
  external: true,
  keys: 'id',
  externalFields: ['id', 'tier'],
  fieldTypes: { id: 'ID', tier: 'String' },
  fields: {
    recommendedProducts: {
      provides: 'sku',
      schema: { output: listOf(Product) },
      handler: () => catalog,
    },
  },
});

export const subgraphSchema = createSchema<Loaders<typeof loaders.defs>, SubgraphContext>({
  federation: { version: '2.7', maxRepresentations: 100 },
  loaders,
  objects: [Product, UserStub],
});

export const subgraphSdl = printSchemaWithDirectives(subgraphSchema);
export const subgraphApi = graphql({ schema: subgraphSchema, auth: true });
```

### `@apollo/subgraph` Interop

You can also mount a schema built with `@apollo/subgraph`'s `buildSubgraphSchema(...)` via the raw `GraphQLSchema` escape hatch:

```ts
import type { GraphQLSchema } from 'graphql';
import { parse } from 'graphql';
import { graphql } from 'vector-framework/graphql';

// Replace with: import { buildSubgraphSchema } from '@apollo/subgraph';
declare function buildSubgraphSchema(modules: Array<{
  typeDefs: ReturnType<typeof parse>;
  resolvers?: Record<string, unknown>;
}>): GraphQLSchema;

const schema = buildSubgraphSchema([{
  typeDefs: parse(`
    extend schema @link(url: "https://specs.apollo.dev/federation/v2.7", import: ["@key"])
    type Product @key(fields: "id") { id: ID! name: String! }
    type Query { product(id: ID!): Product }
  `),
  resolvers: {
    Product: {
      __resolveReference: (ref: { id: string }) => ({ id: ref.id, name: 'Widget' }),
    },
  },
}]);

export const apolloSubgraphApi = graphql({ schema, auth: true });
```

> **Security warning — protect federated subgraphs with router-to-subgraph authentication:** Never expose a federated subgraph endpoint directly to the public internet. Even when GraphQL introspection is disabled, `_service { sdl }` returns your subgraph SDL and `_entities` resolves entities directly by key representations, and **operation-level `auth: true` on `query()`/`mutation()` does not gate `_entities` or `_service`**. Always restrict subgraphs to internal networking / mTLS and protect them with route-level authentication (`graphql({ schema, auth: true })` verifying a shared router credential or signed JWT in `vector.config.ts`), field-level `auth: true` on sensitive entity fields, and/or explicit checks inside `resolveReference`. Likewise, `@inaccessible` only omits a field from the composed supergraph schema — it does **not** prevent direct subgraph or `_entities` access; use `{ expose: false }` to exclude a field from the subgraph schema altogether.

## Sync-First Argument Validation

Every `createSchema()` field with `schema.input` automatically wraps its resolver with `withArgs()`. You can also use `withArgs(inputSchema, resolver)` directly in raw `GraphQLSchema` resolvers with Zod v4, Valibot, or ArkType v2:

- **Sync fast path:** when `inputSchema['~standard'].validate(args)` returns synchronously and your resolver is synchronous, `withArgs` executes with **zero extra Promise allocation**.
- **Async validation:** schemas with async checks (Zod `.refine(async ...)`, Valibot `pipeAsync`) are awaited transparently before invoking the resolver.
- **Normalized `BAD_USER_INPUT` errors:** validation failures throw a `GraphQLError` with `extensions.code = 'BAD_USER_INPUT'` and normalized `extensions.issues` (`{ message, path, code }`). Per-issue `raw` validator details are included **only in development mode**.
- **Unexpected throws stay masked:** if a `.refine()` callback throws a non-validation error (for example, a database failure), `withArgs` re-throws it unchanged so `toGraphQLError()` logs it server-side and masks it to `"Unexpected error."` in production.

```ts
import { GraphQLObjectType, GraphQLSchema, GraphQLString } from 'graphql';
import { withArgs } from 'vector-framework/graphql';
import { z } from 'zod';

const GreetArgs = z.object({
  name: z
    .string()
    .trim()
    .min(1)
    .refine(async (val) => val.toLowerCase() !== 'blocked', 'Name is reserved'),
});

export const validatedSchema = new GraphQLSchema({
  query: new GraphQLObjectType({
    name: 'Query',
    fields: {
      greet: {
        type: GraphQLString,
        args: { name: { type: GraphQLString } },
        resolve: withArgs(GreetArgs, (_parent, args) => `Hello, ${args.name}!`),
      },
    },
  }),
});
```

## Loaders and Caching

### Request-Scoped Batching with `defineLoaders()`

`defineLoaders()` creates a reusable, zero-dependency loader definition set. On every request, Vector calls `loaders.create()` to build isolated per-request loader instances with `queueMicrotask` batching and per-request promise deduplication:

- Auto-wire loaders via `createSchema({ loaders })`, or pass/override them per endpoint via `graphql({ schema, loaders })`.
- Each loader exposes `load(key)` and `loadMany(keys)`.
- If a batch function throws or rejects, its pending keys are evicted from the per-request cache so retries within the same request are not stuck on a stale rejection.
- Loads of the same key are merged, so a batch function's `keys` are distinct. It must resolve to an array with one entry per distinct key, in key order: entry `i` is the value for `keys[i]`. An entry of `null` or `undefined` resolves that key's `load()` to `null`, and an `Error` instance rejects only that key's `load()` and evicts that key.
- If the array has more or fewer entries than there are keys, no entry can be matched to its key, so every `load()` in the batch rejects with an `Error` naming the loader and both lengths, and the keys are evicted. With `maskErrors` on, a resolver that awaits one of these loads reports `"Unexpected error."` (`INTERNAL_SERVER_ERROR`).

A query such as `SELECT id, name FROM users WHERE id IN (...)` returns no row for an unknown id and rows in any order, so map the rows back to key order:

```ts
import { defineLoaders, type Loaders } from 'vector-framework/graphql';

interface User {
  id: string;
  name: string;
}

declare function selectUsersWhereIdIn(ids: readonly string[]): Promise<User[]>;

export const appLoaders = defineLoaders({
  userById: async (ids: readonly string[]) => {
    const rows = await selectUsersWhereIdIn(ids);
    const byId = new Map(rows.map((row) => [row.id, row]));
    return ids.map((id) => byId.get(id) ?? null);
  },
});

export type AppLoaders = Loaders<typeof appLoaders.defs>;
```

### Cross-Request Caching with `ctx.cache` (`ctx.vector.cache`)

Vector attaches `ctx.cache(key, factory, ttl)` onto `VectorContext` (backed by Vector's `CacheManager`, including custom adapters like `createRedisCache()` from `vector-framework/cache/redis` and `structuredClone` isolation). Inside GraphQL resolvers, `VectorContext` is exposed at `ctx.vector`, so call `ctx.vector.cache(key, factory, ttl)`:

```ts
import { createSchema, query } from 'vector-framework/graphql';
import { z } from 'zod';

declare function loadTenantMetrics(tenantId: string, userId: string): Promise<{ activeCount: number }>;

const MetricsOutput = z.object({ activeCount: z.int32() });

export const cachedSchema = createSchema({
  query: {
    metrics: query({
      auth: true,
      schema: {
        input: z.object({ tenantId: z.string().min(1) }),
        output: MetricsOutput,
      },
      handler: async ({ args, ctx }) => {
        const userId = String((ctx.authUser as { id?: string } | undefined)?.id ?? 'unknown');
        // Always include tenant + user ID in keys for private data!
        const cacheKey = `tenant:${args.tenantId}:user:${userId}:metrics`;
        const factory = () => loadTenantMetrics(args.tenantId, userId);

        // Guard ctx.vector.cache: it is undefined inside checkpoint child processes.
        return ctx.vector.cache ? ctx.vector.cache(cacheKey, factory, 60) : factory();
      },
    }),
  },
});
```

> **Security warning — always scope `ctx.cache` / `ctx.vector.cache` keys by tenant and user:** `ctx.cache(key, factory, ttl)` encodes keys as `JSON.stringify(['ctx', key])` (plus `:checkpoint=<version>` on version-tagged requests in the parent) and does **not** automatically append `authUser`. For any private, personalized, or tenant-scoped data, you **must** include the tenant ID and/or authenticated user ID in `key` to avoid leaking one user's cached result to another.

> **Checkpoint-child note:** Inside a spawned [checkpoint](./checkpoints.md) child process, `CacheManager` stays in the parent gateway, so `ctx.cache` (`ctx.vector.cache`) is `undefined`. Always fall back to calling `factory()` directly when `ctx.vector.cache` is absent.

## Error Mapping and Production Security Checklist

### Error Mapping (`toGraphQLError`)

Resolver errors are normalized automatically by `toGraphQLError()` before optional `formatError` runs (see also [Error Reference](./errors.md)):

| Thrown Value | Mapped `extensions.code` | Message in Production (`maskErrors` on) | Notes |
| --- | --- | --- | --- |
| `APIError.*` (`Response`) | `400 -> BAD_REQUEST`, `401 -> UNAUTHENTICATED`, `403 -> FORBIDDEN`, `404 -> NOT_FOUND`, `409 -> CONFLICT`, `422 -> BAD_USER_INPUT`, `429 -> RATE_LIMITED`, other `4xx -> BAD_REQUEST`, `5xx -> INTERNAL_SERVER_ERROR` | 4xx message preserved; 5xx masked to `"Unexpected error."` | Includes `extensions.http.status`. |
| `VectorError` (`vector-framework/errors`, checked via `isVectorError`) | `error.code` (or `INTERNAL_SERVER_ERROR`) | 4xx message preserved; 5xx (including `ConfigurationError`, `ServerError`) masked to `"Unexpected error."` | Recognized cross-bundle via `Symbol.for('vector-framework.error')`; preserves `field` when set. |
| Pure `GraphQLError` (no foreign `originalError`) | Preserved from `error.extensions` | Preserved, except when the field's type rejects a resolver's value and the message embeds it (a built-in scalar or enum that cannot serialize it, as in `String cannot represent value: { passwordHash: ... }`; an `isTypeOf` that rejects it; a `resolveType` that returns no type name, or one the schema lacks, for it): `"Internal server error"` with code `INTERNAL_SERVER_ERROR`, keeping `path` (original logged via `console.error`) | `extensions.stack` and `extensions.exception.stacktrace` are **always** stripped, even when `maskErrors: false`. |
| Generic `Error`, `ENOENT`, `PostgresError`, non-Error throws | `INTERNAL_SERVER_ERROR` | Masked to `"Unexpected error."` (original logged via `console.error`) | Prevents leaking filesystem paths, SQL queries, or driver internals. When such a throw (anything but a `GraphQLError`) rejects a variable or argument, for example in a custom scalar's `parseValue`/`parseLiteral`, graphql-js embeds its text in the error and copies its `extensions`; with masking on the error becomes `Variable "$name" got invalid value.` or `Argument "name" has invalid value.` with no `extensions` (status unchanged, original logged via `console.error`). A resolver's thrown value that throws when read (a revoked Proxy, a Proxy whose traps throw, an `Error` whose `name` or `message` getter throws) maps the same way as these, as an error on its field while the other fields resolve. |

### Production Security Checklist

- **Keep `introspection` and `explorer` at `'development'` (default):** unset `NODE_ENV` is treated as production-safe (`development = false`), and `NODE_ENV` is never constant-folded into compiled bundles.
- **`"Did you mean ...?"` suggestion suppression:** automatically enabled whenever introspection is disabled (across both `graphql@16` and `graphql@17`), stripping typo hints from validation errors. This does **not** stop schema-name enumeration through standard GraphQL validation errors (probing candidate field, argument, or type names still yields distinct validation errors such as unknown-field vs. missing-subfield or type-mismatch errors); require authentication or persisted/allowlisted operations if your schema names themselves must stay confidential.
- **Pre-validation `O(V + E)` Tarjan SCC query limits:** Vector runs an iterative, zero-recursion Tarjan strongly connected component analysis on fragment spread graphs **before** `graphql-js` validation, enforcing `depth`, `aliases`, `directives`, and `selections` (plus `tokens` during parse, `bodyBytes`, and optional `executionMs`) to stop exponential fragment-bomb DoS attacks. These count the selections in the query, not the size of the response: a short query of nested list fields within all of them can still return millions of objects, which is what `maxCost` (on by default, see [Query Cost](#query-cost)) rejects before execution. `executionMs` is no substitute, because it cannot interrupt synchronous resolver work.
- **Cookie-based auth CSRF defense (`allowGet: false`):** if your app authenticates GraphQL requests via browser cookies, set `allowGet: false` so browsers cannot issue cross-site `GET /graphql?query=...` requests without a CORS preflight.
- **CORS preflight and `Content-Type`:** GraphQL `POST` requests require `Content-Type: application/json` (non-JSON POST bodies are rejected with `415 Unsupported Media Type`), which forces browsers to send a CORS preflight before cross-origin requests. Configure an explicit `cors.origin` allowlist in `vector.config.ts` (combining `origin: '*'` with `credentials: true` is rejected at startup).
- **Rate limiting in `before` middleware:** enforce IP, API-key, or user-based rate limits in Vector's `before` middleware so abusive traffic is rejected before GraphQL parsing and execution.
- **Multipart file uploads:** GraphQL multipart uploads (`graphql-multipart-request-spec`) are intentionally out of scope in v1. Handle file uploads via standard Vector REST `route()` endpoints (`multipart/form-data` -> native `FormData` in [Routing and Request API](./routing.md#request-body-parsing)) and pass the resulting upload ID or URL into GraphQL mutations.

## Zero-CDN GraphQL Query Explorer

Vector ships a first-party, zero-CDN GraphQL Query Explorer with zero third-party script or stylesheet origins:

- **Dev-only by default (`explorer: 'development'`):** enabled only when `development: true` or `NODE_ENV === 'development'`. Outside development, Explorer HTML and asset routes fail closed with **zero disk I/O**.
- **Excluded from production `vector compile` binaries:** Explorer HTML, JS, and CSS are resolved lazily from disk relative to `import.meta.url` only when enabled and requested, so production standalone binaries contain **zero Explorer UI bytes** and perform zero Explorer disk reads.
- **Endpoint-scoped content-hashed assets:** assets are served at `${path}/_explorer/:hash/:file` (`explorer.js` and `explorer.css` only, verified against a 16-hex SHA-256 content hash with `ETag`, `304`, gzip negotiation, `Cache-Control: public, max-age=31536000, immutable`, and `auth: false`). Multiple GraphQL endpoints in the same app (e.g. `/graphql` and `/admin/graphql`) coexist with zero collisions, and each Explorer keeps its opt-in query history (queries and variables) and saved credentials in `localStorage` under keys scoped to its endpoint path, so they are never shared (keys from earlier versions, shared by the whole origin, are deleted when the Explorer opens).
- **Strict zero-CDN CSP:** Explorer HTML responses send:
  `Content-Security-Policy: default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'; frame-ancestors 'none'`
  along with `X-Content-Type-Options: nosniff`, `Referrer-Policy: no-referrer`, and `Cache-Control: no-store`.
- **Same-path negotiation:** `GET /graphql` with `Accept: text/html` and no `?query=` parameter serves the Explorer in development; `GET /graphql?query=...` **always** routes to GraphQL execution.

### Authenticated Endpoints with a Distinct `explorer.path`

When `/graphql` requires `auth: true`, browsers navigating directly to `/graphql` cannot send an `Authorization` header on the initial document navigation. Mount the Explorer on a distinct path with `auth: false` so developers can open the UI in development and supply a token in the Explorer's Headers panel while `/graphql` remains strictly authenticated (in production, `/graphql/explorer` still returns `404` automatically):

```ts
import { GraphQLObjectType, GraphQLSchema, GraphQLString } from 'graphql';
import { graphql } from 'vector-framework/graphql';

const schema = new GraphQLSchema({
  query: new GraphQLObjectType({
    name: 'Query',
    fields: { viewer: { type: GraphQLString, resolve: () => 'authenticated' } },
  }),
});

export const protectedGraphqlApi = graphql({
  path: '/graphql',
  schema,
  auth: true,
  explorer: {
    path: '/graphql/explorer',
    auth: false,
    title: 'Protected API Explorer',
  },
});
```

Setting `explorer.auth` to a different value than route `auth` without setting a distinct `explorer.path` throws a `ConfigurationError` at startup.

> **Security note — `explorer.headers` is embedded in the HTML:** Any headers configured in `explorer.headers` are serialized directly into the served Explorer HTML (`data-headers`), so when the Explorer is served with `auth: false` (as above) those header values are publicly readable by anyone who can fetch the Explorer page. Never place API keys, bearer tokens, or other secrets in `explorer.headers` on a public Explorer route; enter credentials in the Explorer's Headers panel at runtime instead.

## Standalone Binaries and Checkpoints

### Single-Realm `vector compile` Binaries

`vector compile` and `bun build --compile` bundle `vector-framework/graphql` and `graphql` into a **single module realm out of the box** — **no `--external graphql` flag is required**. Vector's build keeps a literal `require("graphql")` inside `dist/graphql/index.mjs` so Bun links both your direct `graphql` imports and `vector-framework/graphql` to the exact same `GraphQLSchema` constructor without dual-realm `instanceof` failures.

```bash
bun vector compile --outfile ./dist/server
```

### Zod v4 under `--disallow-code-generation-from-strings`

Vector's precompiled GraphQL executor uses zero `new Function()` or `eval()`, so GraphQL execution runs natively under Bun's `--disallow-code-generation-from-strings` hardening flag. If your schemas use **Zod v4** under that flag, disable Zod's internal JIT compilation once at startup:

```ts
import { z } from 'zod';

z.config({ jitless: true });
```

### Checkpoints (`'js'` and `'aot'`)

`graphql()` routes work with [Checkpoints](./checkpoints.md) (experimental; requires `experimental: { checkpoints: true }`) in both `compileMode: "js"` and `compileMode: "aot"` (`bun vector checkpoint publish --version 1.0.0 --aot`):

- **`VECTOR_CHECKPOINT_DEVELOPMENT` propagation:** when the parent server spawns a checkpoint child, `CheckpointProcessManager` forwards the parent's explicit `development` flag via `VECTOR_CHECKPOINT_DEVELOPMENT` (`'true'` / `'false'`, or strips it when unset). The child reads and caches it once at startup, ensuring `introspection: 'development'`, `maskErrors: 'development'`, `explorer: 'development'`, and `withArgs` `raw` issues match the parent gateway regardless of inherited `NODE_ENV`.
- **Single-realm bundling:** both `checkpoint.js` (`'js'`) and compiled `checkpoint` (`'aot'`) bundles preserve a single `graphql` module realm.
- **No child `CacheManager`:** remember `ctx.vector.cache` is `undefined` inside checkpoint children (see [Loaders and Caching](#loaders-and-caching)).

## Performance, Escape Hatches, Compliance, and Roadmap

### AOT-Safe Precompiled Execution Plan vs `graphql-js` `execute()`

By default (`compiledExecution: true`), Vector compiles each validated GraphQL operation into a cached typed execution plan using closures and pre-resolved field/type metadata — with **zero `new Function()` or `eval()`**:

- Safe under Bun AOT compilation, strict CSP, and `--disallow-code-generation-from-strings`.
- Plain object properties take a direct property-read fast path, and code-first resolvers generated by `createSchema()` skip `GraphQLResolveInfo` allocation when `info` is not read. Each sub-plan is compiled once per type and selection set and shared by every path that reaches it, so compile time and plan memory grow with selections × possible types, not with the number of paths: a selection nested ten levels deep through an interface field with 50 implementations compiles in about a millisecond. A document whose plan would still be too large, such as one that gives each of hundreds of implementations its own selection at every level, runs on `graphql-js` `execute()` instead, exactly as it would with `compiledExecution: false`.
- Set `compiledExecution: false` on `graphql()` or `createGraphQLHandler()` to delegate directly to `graphql-js` `execute()` with identical protocol, error-masking, and validation behavior. The compiled plan follows `graphql@17`, whichever peer is installed, so under `graphql@16` two cases differ from `execute()`. First, when a non-null field error nulls an object, `graphql@16` still reports the errors of that object's async fields that were already running, while the compiled plan drops them; `data` is the same, the response just lists fewer errors. Second, `graphql@16` rejects an async iterable (such as an async generator) returned for a list field with an "Expected Iterable" field error, while `graphql@17` and the compiled plan complete the list from it.

### Custom `handler` Escape Hatch and `createGraphQLHandler()`

- **Custom Fetch-based GraphQL server (e.g. GraphQL Yoga):** pass `handler: (req, ctx) => ...` to `graphql()` (mutually exclusive with `schema`) to mount an external GraphQL engine inside Vector's router, auth, middleware, CORS, and OpenAPI pipeline:

```ts
import { graphql } from 'vector-framework/graphql';

// Replace with: import { createYoga } from 'graphql-yoga';
declare const yoga: { fetch(req: Request, serverContext: unknown): Promise<Response> };

export const yogaApi = graphql({
  path: '/graphql',
  auth: true,
  handler: (req, ctx) => yoga.fetch(req, { vector: ctx, authUser: ctx.authUser }),
});
```

- **Lower-level handler:** `createGraphQLHandler(options)` returns a standalone `(ctx: { request: Request }) => Response | Promise<Response>` handler for mounting on custom `route()` definitions or invoking directly in tests.

### `graphql-http` Compliance

Vector's GraphQL HTTP transport is verified against **61/61** `graphql-http` `serverAudits` (0 errors, 0 warnings), covering RFC 9110 `Accept` negotiation (`application/graphql-response+json` vs `application/json` vs `406`), `GET`/`POST`/`HEAD`, `405` on `GET` mutations, `415` on non-JSON `POST`, strict UTF-8 validation (returning `400` on invalid UTF-8 request bodies), and protocol error status codes.

### Roadmap (Planned — Not Yet Shipped)

The following capabilities are planned for future releases and are **not shipped** in the current version:

- SSE and WebSocket GraphQL subscriptions (subscription operations over HTTP currently return `400`).
- Automatic Persisted Queries (APQ).
- Full-response GraphQL caching.
- `@cost` / `@listSize` schema directives for query cost (per-field `cost` and `listSize` are set on field definitions today; see [Query Cost](#query-cost)).
- Incremental delivery (`@defer` and `@stream`).
