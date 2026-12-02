# Changelog

## Unreleased (1.4.0)

### BREAKING (security)

- CORS no longer reflects arbitrary request origins with credentials. `credentials` now defaults to `false` everywhere (previously `true`), and combining `origin: "*"` with `credentials: true` throws at startup with a descriptive error instead of silently echoing back any `Origin` header.
  - `cors: true` in `vector.config.ts` now expands to `{ origin: "*", credentials: false }`.
  - `cors: false` is now honored as an explicit opt-out (it is preserved by the config loader instead of being treated as "unset").
  - `vector start` no longer injects CORS when the config does not set `cors`; responses carry no `Access-Control-*` headers. `vector dev` still injects `origin: "*"` but never with `credentials: true`.
  - Origin reflection (`Access-Control-Allow-Origin: <request origin>` + `Access-Control-Allow-Credentials: true` + `Vary: Origin`) remains available only with an explicit `origin` list or an origin predicate function.
  - **Migration:** if you relied on the old credentialed wildcard behavior, set `credentials: true` together with an explicit `origin` list (or predicate), e.g. `cors: { origin: ["https://app.example.com"], credentials: true }`.
