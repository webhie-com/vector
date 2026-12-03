# Contributing to Vector

Thank you for your interest in contributing to `vector-framework`!

## Getting started

1. Install [Bun](https://bun.sh) (`bun --version` must satisfy the `engines.bun` range in `package.json`).
2. For Node-based tooling, use the version pinned in [`.nvmrc`](.nvmrc): `nvm use`.
3. Clone the repository and install dependencies:

   ```bash
   bun install
   ```

4. Create a branch from `main` following the [branch naming](#branch-naming) convention.

## Development commands

| Command | Description |
| --- | --- |
| `bun run dev` | Start the dev server with route auto-discovery and reload. |
| `bun run build` | Build the publishable `dist/` bundle (`build:lib` pipeline: clean, compile, bundle, assets, shims, dts, CLI, dist check). |
| `bun run test` | Run the unit test suite (`bun test ./tests/*.test.ts`). |
| `bun run test:coverage` | Run tests with coverage. Must meet the `coverageThreshold` floors configured in [`bunfig.toml`](bunfig.toml) (currently `lines = 0.60`, `functions = 0.35`). |
| `bun run test:e2e` | Run the end-to-end suite (sequential, `--max-concurrency 1`). |
| `bun run test:all` | `test` + `build` + `test:e2e`. |
| `bun run lint` | Lint the repository with oxlint using [`.oxlintrc.json`](.oxlintrc.json) (`--max-warnings 166`; the budget covers the remaining `no-explicit-any` warnings burned down in VEC-44). |
| `bun run lint:fix` | Lint and auto-fix with oxlint. |
| `bun run format` | Format all files with Biome (`biome format --write .`). |
| `bun run format:fix` | Run Biome checks and apply auto-fixes (`biome check --write .`). |
| `bun run format:check` | CI-style check (`biome ci .`); must pass before opening a PR. |
| `bun run typecheck` | Type-check the project with `tsc --noEmit`. |

### Benchmarks

| Command | Description |
| --- | --- |
| `bun run bench` | Core benchmark (`bench/benchmark.ts`). |
| `bun run bench:load` | Load benchmark (`bench/load.ts`). |
| `bun run bench:soak` | Soak/stability benchmark (`bench/soak.ts`). |
| `bun run bench:checkpoint` | Checkpoint raw-fetch benchmark. |
| `bun run bench:io-schema` | I/O schema concurrency benchmark. |
| `bun run bench:all` | Run `bench:load`, `bench:soak`, and `bench` in sequence. |

## Commit conventions

This repository uses [Conventional Commits](https://www.conventionalcommits.org/):

```text
<type>(<optional scope>): <short, imperative summary>
```

Examples (from the existing history):

- `fix(router): detect CORS preflight via Origin + Access-Control-Request-Method`
- `test: pin port-binding tests to 127.0.0.1 for deterministic same-family collision`
- `docs: add CONTRIBUTING guide`
- `chore: pin Node version in .nvmrc`

Common types: `feat`, `fix`, `docs`, `test`, `refactor`, `perf`, `chore`. Mark breaking changes with `!` after the type/scope (e.g. `feat(cache)!: ...`) or a `BREAKING CHANGE:` footer.

## Branch naming

Branches follow `<type>/<short-description>` in kebab-case, using the same Conventional Commits type — for example:

- `fix/cache-key-isolation`
- `docs/community-docs`
- `feat/openapi-webhooks`

## Pull requests

- Keep one PR scoped to one ticket/concern; small diffs are easier to review.
- **Commit before review:** push every local commit before marking a PR ready for review or responding to a reviewer — reviews happen on the committed branch, never on uncommitted local work. Address feedback with follow-up commits (or a force-push rebase on your own PR branch) so the review delta stays visible.
- Before requesting review, make sure all of the following pass locally:
  - `bun run test`
  - `bun run lint`
  - `bun run format:check`
  - `bun run typecheck`
  - `bun run test:coverage` — coverage must stay at or above the `coverageThreshold` configured in `bunfig.toml`
- **Docs with behavior changes:** update `README.md` and the relevant `docs/*.md` guide in the same PR whenever user-visible behavior changes (new config options, changed defaults, new error codes, etc.).

### Adding a CHANGELOG entry

Every user-visible change gets one bullet under `## Unreleased` in [`CHANGELOG.md`](CHANGELOG.md), in the appropriate [Keep a Changelog](https://keepachangelog.com/en/1.1.0/) group:

- `Added` — new features
- `Changed` — behavior changes to existing features
- `Fixed` — bug fixes
- `Security` — vulnerability fixes

```markdown
### Fixed

- Route paths are now regex-escaped so `/a+b` no longer matches `/aab`.
```

Do not create version headings (`## 1.4.0`) — maintainers cut releases from `## Unreleased`.

## Releases

`npm publish` from laptops is unsupported — the `release.yml` workflow is the gate (verify → publish → tag + GitHub Release; see its `workflow_dispatch` inputs).

## Reporting bugs and requesting features

Use the [issue templates](https://github.com/webhie-com/vector/issues/new/choose): a bug report needs a minimal reproduction and version info. To report a **security** vulnerability, follow [SECURITY.md](SECURITY.md) instead of opening a public issue.
