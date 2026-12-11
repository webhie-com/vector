# Vector Docs

This directory contains detailed guides that were intentionally moved out of the main README to keep onboarding concise.

## Guides

- [Configuration](./configuration.md): Full `VectorConfigSchema` reference and examples.
- [Routing and Request API](./routing.md): Route options, request fields, and handler behavior.
- [GraphQL](./graphql.md): Code-first GraphQL schemas, Federation v2 subgraphs, batching loaders, Query Explorer, and production security.
- [TypeScript Types](./typescript.md): Custom app types for auth/state/metadata/cache.
- [Schema Validation](./schema-validation.md): `schema.input`/`schema.output`, validation behavior, and compatibility.
- [OpenAPI and Docs UI](./openapi.md): OpenAPI config, generated endpoints, and docs UI setup.
- [CLI and Route Discovery](./cli-and-discovery.md): CLI commands and auto-discovery patterns.
- [Checkpoints](./checkpoints.md) (experimental): Run frozen route-handler versions side by side, selected per request by header. Requires `experimental: { checkpoints: true }`.
- [Checkpoints Architecture](./checkpoints-architecture.md) (experimental): How checkpoint children, sockets, and the gateway work internally.
- [Error Reference](./errors.md): `APIError` response format and helpers.
- [Migration Notes](./migration.md): Practical notes for upgrading existing routes.
- [Performance Notes](./performance.md): Runtime design, Redis caching, and Bun AOT compilation.

## Contributing

See [CONTRIBUTING.md](../CONTRIBUTING.md) for development setup and [CHANGELOG.md](../CHANGELOG.md) for release notes. To report a vulnerability, see [SECURITY.md](../SECURITY.md).
