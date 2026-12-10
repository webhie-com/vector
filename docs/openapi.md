# OpenAPI and Docs UI

Vector can generate OpenAPI documents from registered routes.

## Enable OpenAPI

```ts
import type { VectorConfigSchema } from "vector-framework";

const config: VectorConfigSchema = {
  // boolean: development mode defaults
  development: true,
  openapi: {
    // boolean: enable OpenAPI generation
    enabled: true,
    // string: OpenAPI JSON endpoint
    path: "/openapi.json",
    // string: output schema target
    target: "openapi-3.0",
    // boolean | { enabled, path, exposePaths }
    docs: false,
    info: {
      // string: OpenAPI info fields
      title: "My API",
      version: "1.0.0",
      description: "Example API",
    },
  },
};

export default config;
```

## OpenAPI Options

- `enabled`: defaults to `true` in development, `false` in production
- `path`: document endpoint (`/openapi.json` by default)
- `target`: output target — `openapi-3.0`, `draft-2020-12`, or `draft-07` (anything else throws at startup); `draft-07` documents set `jsonSchemaDialect: "http://json-schema.org/draft-07/schema#"` on the `3.1.0` document
- `docs`: `false` by default; enable to serve built-in docs UI
- `docs.exposePaths`: optional array of OpenAPI path strings/patterns to show in `/docs` (e.g. `["/health", "/users*"]`; `*` wildcard supported)
- `info`: OpenAPI info object fields
- `auth.defaultKind`: default `AuthKind` for `auth: true` routes (`HttpBearer` when unset)
- `auth.securitySchemeNames`: optional custom component key names per `AuthKind`
- `auth.securitySchemes`: optional per-`AuthKind` OpenAPI security scheme objects; a configured scheme replaces that kind's default scheme entirely (nothing of the default, such as `bearerFormat: "JWT"` or the placeholder OAuth2 flow, is kept), so give the complete scheme

## Hiding Routes: `openapi: false` vs `expose: false` vs `docs.exposePaths`

Three independent mechanisms, pick by intent:

| Option | Route still served? | In `GET /openapi.json`? | In `/docs` UI? |
| --- | --- | --- | --- |
| `route({ openapi: false })` | Yes (normal handling) | No | No |
| `route({ expose: false })` | No (`403 Forbidden`) | No | No |
| `openapi.docs.exposePaths: [...]` | Yes | Yes (unfiltered) | Only matching paths |

- `openapi: false` (default `true`) keeps the route live but omits it from the OpenAPI document and docs UI — useful for internal endpoints (e.g. health checks or a [GraphQL](./graphql.md#options-reference) endpoint configured with `openapi: false`) that must not appear in the spec.
- `expose: false` both hides the route and blocks it at runtime with `403`.
- `docs.exposePaths` filters only the `/docs` UI view; `GET /openapi.json` still lists every exposed route.

```ts
import { route } from "vector-framework";

export const internal = route(
  { method: 'GET', path: '/internal', openapi: false },
  async () => ({ ok: true }),
); // serves 200, absent from /openapi.json and /docs
```

`openapi` is a boolean only (no object union; operation metadata stays on `schema`, e.g. `schema.tag`). There is no `defaults.route.openapi` global default.

## Route Auth -> OpenAPI Security

Route `auth` supports `boolean | AuthKind`. Two independent defaults exist, and route-level values always win:

- `auth: AuthKind.*` (e.g. `auth: AuthKind.HttpBasic`) always uses that exact scheme for the operation
- `auth: false` emits no operation security
- `defaults.route.auth: AuthKind.*` (router-level promotion) applies that kind when the route omits `auth` **and** rewrites an explicit `auth: true` to that kind before generation
- `openapi.auth.defaultKind: AuthKind.*` (document-level) is the fallback for `auth: true` when no `defaults.route.auth` promotion happened
- if neither mechanism sets a kind, `auth: true` uses `HttpBearer`
- an `auth` value that is neither `true`, `false`, nor an `AuthKind` falls back to the default kind and emits a generation warning

```ts
import { route, AuthKind } from "vector-framework";

export const admin = route(
  { method: "GET", path: "/admin", expose: true, auth: AuthKind.HttpBasic },
  async () => ({ ok: true }),
);
```

```ts
// vector.config.ts
import { AuthKind } from "vector-framework";

export default {
  defaults: { route: { auth: AuthKind.ApiKey } }, // promotes auth: true -> ApiKey
  openapi: {
    enabled: true,
    auth: { defaultKind: AuthKind.HttpBearer }, // document-level fallback for auth: true
  },
};
```

This emits:

- `components.securitySchemes` for used auth kinds
- operation-level `security` per route in `/openapi.json`
- matching auth inputs in `/docs`

For `OAuth2` and `OpenIdConnect`, default URLs are placeholders (`https://example.com/...`) unless you override them via `openapi.auth.securitySchemes`; generation warns when they are emitted without an override.

## Docs Path Filtering (`docs.exposePaths`)

Use `openapi.docs.exposePaths` when you want `/docs` to show only specific operations.

Behavior:

- `docs.enabled = true` and `docs.exposePaths` is omitted: show all exposed paths in `/docs`
- `docs.enabled = true` and `docs.exposePaths = []`: show all exposed paths in `/docs`
- `docs.enabled = true` and `docs.exposePaths` has entries: show only matching paths in `/docs`
- `GET /openapi.json` is not filtered by `docs.exposePaths`; it still includes all exposed paths

Wildcard rules:

- `*` matches any number of characters
- Matching is done against OpenAPI path keys (e.g. `/users/{id}`, not `/:id`)

Examples:

- `["/health"]` -> only `/health`
- `["/users*"]` -> `/users`, `/users/{id}`, `/users/search`
- `["*/health"]` -> `/v1/health`, `/internal/health`
- `["*"]` -> all paths

```ts
// @doc-skip: config property fragment, not a standalone module
openapi: {
  enabled: true,
  path: "/openapi.json",
  docs: {
    enabled: true,
    path: "/docs",
    exposePaths: ["/health", "/users*"],
  },
}
```

## Endpoints

- `GET /openapi.json`: returns generated document when enabled; served with `etag`, `cache-control: public, max-age=0, must-revalidate`, and `x-content-type-options: nosniff`, honors `If-None-Match` with `304`, and answers `HEAD` with the same headers and an empty body
- `GET /docs`: optional built-in docs UI when `openapi.docs.enabled` is `true`; also answers `HEAD`. The page loads its `docs.exposePaths`-filtered document from `<docs.path>/openapi.json` (`/openapi.json` when `docs.path` is `/`). With the docs UI enabled, startup throws if `openapi.path` equals `docs.path`, or, when `docs.exposePaths` is set, equals that document's path, which would serve the unfiltered document instead (e.g. `docs.path: '/'` with `exposePaths` needs an `openapi.path` other than `/openapi.json`)
- `GET <docs.path>/openapi.json` (and `HEAD`): serves the `docs.exposePaths`-filtered OpenAPI document loaded by the docs UI (the same path is `/openapi.json` when `docs.path` is `/`), with `etag`, `cache-control: public, max-age=0, must-revalidate`, `x-content-type-options: nosniff`, and the docs security headers (`content-security-policy`, `referrer-policy: no-referrer`)
- `GET /_vector/openapi/*` (and `HEAD`): reserved built-in asset paths when `openapi.docs.enabled` is `true`. The docs UI loads content-hashed assets under `/_vector/openapi/<hash>/*` (`docs.js`, `docs.css`, `logo_dark.svg`, `logo_white.svg`, and `favicon/*`, served with `cache-control: public, max-age=31536000, immutable` and docs security headers); legacy unversioned paths under `/_vector/openapi/*` (such as `/_vector/openapi/docs.js` and `/_vector/openapi/docs.css`) are also reserved and served with `cache-control: public, max-age=0, must-revalidate`
- `HEAD /openapi.json`, `HEAD /docs`, and `HEAD` on the docs page's document and assets: same status and headers as `GET`, `Content-Length` included, with no body. When `GET` would send gzip for the request's `Accept-Encoding`, `Content-Length` is the gzipped length
- **Middleware and auth bypass:** all built-in OpenAPI and docs endpoints (`openapi.path`, `docs.path`, `<docs.path>/openapi.json`, and `/_vector/openapi/*` assets) are answered directly before `before` middleware and `auth` (including `defaults.route.auth`), and global `after` (`finally`) middleware does **not** run for them. Only CORS applies (including `OPTIONS` preflight). Keep `openapi` disabled in production unless you intend these endpoints to be publicly accessible (or protect them at a reverse proxy)

## Simple Output Schema Example

```ts
import { route } from "vector-framework";
import { z } from "zod";

const CreateUserInput = z.object({
  body: z.object({
    email: z.string().email(),
  }),
});

const CreateUserOutput = z.object({
  id: z.string(),
  email: z.string().email(),
});

export const createUser = route(
  {
    method: "POST",
    path: "/users",
    expose: true,
    schema: {
      input: CreateUserInput,
      output: {
        201: CreateUserOutput,
      },
    },
  },
  async (ctx) => {
    return {
      id: "u_1",
      email: ctx.validatedInput.body.email,
    };
  },
);
```

Expected result:

- `/openapi.json` includes `paths./users.post.responses.201.content.application/json.schema`
- `/docs` shows a **Response Schemas** section for that endpoint, from the first media type that has a schema, JSON preferred (so a `responseContentType` such as `application/problem+json` or `text/csv` shows its schema too)

## Notes

- Routes matching the OpenAPI JSON path and `OPTIONS` routes are excluded from generated route docs. Routes whose method is not an OpenAPI Path Item field (anything but `GET`, `PUT`, `POST`, `DELETE`, `PATCH`, `HEAD` and `TRACE`, e.g. `PROPFIND`, `QUERY` or `ALL`) are excluded too, each with a warning naming the method and route.
- The docs UI path is excluded only when docs UI is enabled.
- When OpenAPI/docs are enabled, these built-in paths (`openapi.path`, plus `docs.path`, `<docs.path>/openapi.json`, and the `/_vector/openapi/*` asset paths when docs UI is enabled) are reserved at startup.
- If a user route conflicts with a reserved path, server startup throws a clear error.
- Routes added after `start()` invalidate the cached document, JSON body and docs HTML, so late registrations appear in `/openapi.json` and `/docs`; a late conflict with a reserved path logs an error and the built-in endpoint keeps precedence.
- No-body response statuses (e.g. `204`) are emitted without response content.
- Response keys accept numeric statuses, wildcard ranges (`1XX`–`5XX`), and `default` (described as `Default response`, not `OK`).
- Route paths convert by whole-path scan (`/:(\w+)\+?`, `*` → `{wildcard}`/`{wildcard2}`, …): `/files/:name.:ext` → `/files/{name}.{ext}` (2 params), and declared `in: 'path'` parameters always equal the template placeholders (extra ones are dropped with a warning naming the route and param). Paths that differ only in parameter names or a trailing slash (`/users/:id`, `/users/:userId`, `/users/:id/`) are all emitted, each later one with a warning that Vector matches them against the same URL paths (and, when parameter names differ, that OpenAPI forbids such equivalent paths). When routes convert to the same path and method (`GET /files/:wildcard+` and `GET /files/*`), the last one registered is documented and a warning names both.
- Greedy `:name+` and `*` parameters carry `x-vector-greedy: true` plus a description noting they may contain `/` (`*` may also be empty); the docs UI keeps `/` unencoded for those values.
- Non-object input roots (`anyOf`/`oneOf`/`allOf`/root `$ref`) are resolved and merged before splitting `params`/`query`/`headers`/`cookies`; `GET`/`HEAD`/`DELETE` never receive a `requestBody` from an unsplit root (warned). An `allOf` root (`z.intersection()` or `.and()`, nested ones included) merges each section across its branches: every branch's parameters are listed, each once, and required when any branch requires it. A parameter or `body` whose branches give different schemas gets an `allOf` of them.
- `operationId`s are unique: a `schema.operationId` override is used verbatim (trimmed; an empty or blank one counts as unset), whatever its characters; generated ids get stable `_2`, `_3` suffixes on collision, including with an override registered earlier. When OpenAPI is enabled the document is generated at startup, so an override that repeats an id already declared or generated for another documented route fails `start()` with an error naming both routes and whether each id was declared or generated (e.g. `GET /users (generated) and POST /people (declared)`). If routes added later make generation fail, the error is reused (each request for the document or docs UI returns `500`) until routes change again.
- GraphQL route groups (`graphql()` from `vector-framework/graphql`) emit `GET`/`POST` operations under the `'GraphQL'` tag by default (customizable via `openapi` / `schemaInfo`, or omitted with `openapi: false`; Query Explorer routes are always excluded from OpenAPI). See [GraphQL Options Reference](./graphql.md#options-reference).
- If a schema converter throws for unsupported types, Vector now falls back instead of dropping the route:
  - `z.date()` is mapped to `{ type: "string", format: "date-time" }`
  - `z.custom()` is mapped to `{ type: "object", additionalProperties: true }`
  - unknown converter failures fall back to `{}` with a warning
- With `target: "openapi-3.0"` (the default) the document is OpenAPI `3.0.3` and every schema keeps only the fields of the OpenAPI 3.0.3 Schema Object (plus `x-` extensions): type arrays, `const`, `examples`, `prefixItems` and numeric `exclusiveMinimum`/`exclusiveMaximum` are converted to their 3.0 forms, and any other JSON Schema keyword (`$comment`, `contentEncoding`/`contentMediaType` from zod `z.base64url()` or `z.file()`, `dependentRequired`, `patternProperties`, `if`/`then`/`else`, `unevaluatedProperties`, nested `$defs`, …) is dropped wherever it appears, with one warning per keyword and route, e.g. `[OpenAPI] /files: dropped JSON Schema keyword "contentEncoding" (not supported by OpenAPI 3.0).` `draft-2020-12` and `draft-07` documents keep these keywords. In every target, a local `$ref` other than `#/$defs/<name>` or `#/definitions/<name>` (e.g. `#/properties/a` or `#/$defs/Outer/$defs/Inner` in hand-written JSON Schema) is replaced by the subschema it points at (keywords next to the `$ref`, such as `description`, override the subschema's); one that does not resolve to a schema (such as an `$anchor` ref like `#node`) or that refers back to itself becomes `{}` with a warning. Local pointers in `discriminator.mapping` (`#/$defs/<name>`, `#/definitions/<name>`, `#`, or other local JSON pointers) are rewritten to `#/components/schemas/<name>` in the same way, and unresolvable or cyclic targets are dropped with a warning (omitting `mapping` if none remain). Not rewritten, so still invalid in a 3.0.3 document: boolean subschemas such as `properties: { a: true }`.
- Generation warnings (dropped keywords, converter fallbacks, placeholder OAuth URLs, dropped path parameters, unexpected `auth` values, skipped methods, equivalent paths, routes documented at the same path and method, unresolvable `$ref`s) are logged at `warn` level in development only, each time the document is generated: at startup when OpenAPI is enabled, and again on the next request for `/openapi.json` or the docs UI after routes change. Each distinct warning is logged once per server, so a rebuild logs only new ones. They go through Vector's logger, so `VECTOR_LOG_LEVEL` (`debug`, `info` (default), `warn`, `error` or `silent`) applies: `error` and `silent` hide them. Outside development they are not logged.
