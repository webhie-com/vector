# Security Policy

## Supported versions

We release security fixes only for the **latest minor version** of `vector-framework` on npm.

| Version | Supported |
| --- | --- |
| Latest `1.x` minor (see [npm](https://www.npmjs.com/package/vector-framework)) | ✅ |
| Older minor / patch versions | ❌ |

Please reproduce against the latest minor release before reporting — many issues are already fixed there.

## Reporting a vulnerability privately

Do **not** open a public issue for security problems. Report them privately via GitHub Security Advisories:

- Go to <https://github.com/webhie-com/vector/security/advisories/new> (Security tab → “Report a vulnerability”), or
- Use the **Security** tab of [`github.com/webhie-com/vector`](https://github.com/webhie-com/vector) → *Report a vulnerability*.

This creates a private advisory visible only to you and the maintainers. We aim to acknowledge reports within a few business days and will coordinate the fix, advisory, and disclosure timeline with you.

## Out of scope

The following are generally considered out of scope for security reports:

- **Denial of service via request body size** — `maxRequestBodySize` (`vector.config.ts`) and per-route `bodyLimit` are configuration; tune them to your deployment's limits. A framework default exists, but bounding memory/CPU under hostile traffic is ultimately an operator/runtime concern.
- **Experimental features**, until they graduate: anything enabled through the `experimental` config block. Today that is checkpoints (`experimental: { checkpoints: true }`, the `checkpoint` config block, `checkpointGateway` / `vector-framework/checkpoint`, and the `vector checkpoint` CLI).
- Issues that require the attacker to already have local or filesystem access to the host running the server (including writing checkpoint bundles outside the managed directory).
- Vulnerabilities in your own application code, dependencies, infrastructure, or network configuration that this package merely sits in front of.
- Reports that depend on explicitly enabling insecure settings in production (`development: true`, `openapi: true` exposing internals, `cache.shared: true`, `credentials: true` with broad `origin` lists) — these are documented opt-ins.
