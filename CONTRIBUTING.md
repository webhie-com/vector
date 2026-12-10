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
| `bun run test:coverage` | Run the unit and integration layers with coverage (`test:coverage:unit` + `test:coverage:integration`). |
| `bun run test:coverage:<layer>` | Run one layer (`unit` = `tests/unit` + `tests/property`; `integration` = `tests/integration` + the harness's own real-server tests in `tests/harness`; `e2e`) with coverage, writing lcov to `coverage/<layer>/lcov.info`. `e2e` needs `bun run build` first. |
| `bun run coverage:gate <layer>` | Enforce the risk-based coverage gate for a layer's lcov (see [Coverage gate](#coverage-gate)). Without `--runs` it reads the existing lcov; `--runs=N` runs the layer's tests first and gates the result, N times (`--runs=1` is one fresh run); `--update-baseline --runs=10` rewrites that layer's baseline from the lowest value of 10 runs. |
| `bun run test:mutation` | Run Stryker mutation testing on critical modules with `VECTOR_MUTATION_RUN=1` and automatic `Timeout` mutant recheck (see [Mutation gate](#mutation-gate)). |
| `bun run mutation:gate` | Enforce the per-module mutation baseline gate against `reports/mutation/mutation.json`. For local changed-lines gating, run `bun run test:mutation -- --changed-lines [base-ref]` (or pass `--ranges <file:start-end,...>` alongside `--changed-lines` so cached untouched survivors are excluded). |
| `bun run test:e2e` | Run the end-to-end suite (sequential, `--max-concurrency 1`). |
| `bun run test:all` | `test` + `build` + `test:e2e`. |
| `bun run lint` | Lint the repository with oxlint using [`.oxlintrc.json`](.oxlintrc.json). `--max-warnings` equals the current warning count (21) and only ever goes down, towards 0. |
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

## Coverage gate

`scripts/coverage-gate.ts <layer>` replaces Bun's `coverageThreshold`, which Bun applies per file (oven-sh/bun#49598). It measures `src/**` only. Test code such as `tests/harness/` is never counted, because `bunfig.toml` ignores `tests/**`. Repo tooling under `scripts/` (for example `check-behaviour-coverage.ts`, or this gate itself) shows up in the unit lcov, but the gate skips it. It reads `coverage/<layer>/lcov.info` (lines and functions; Bun reports no branches) and three reviewed files:

- [`tests/critical-modules.yaml`](tests/critical-modules.yaml) sorts `src/**` into risk tiers (`critical`, `runtime`, `build`, `experimental`). It also sets each layer's per-tier targets (from the VEC-109 epic) and each tier's mode:
  - `ratchet` fails on any per-file or per-tier decrease from the baseline.
  - `target` fails when the tier is below its target, and still fails on any per-file decrease, so a file can't regress while its tier stays above target. A tier moves from `ratchet` to `target` when its layer ticket is Done. When a tier's files belong to several layer tickets, its `pending` globs list the files whose ticket is not Done yet: they stay out of the target and keep only the per-file ratchet. A pending file must have a baseline floor, so a new file under a pending glob fails until the baseline is regenerated (a reviewed diff). Remove a glob when its ticket lands; one that matches no file of the tier fails the gate.
  - `off` only reports the numbers.
- [`tests/coverage-baseline.json`](tests/coverage-baseline.json) holds the per-file and per-tier floor.
- [`tests/coverage-exclusions.yaml`](tests/coverage-exclusions.yaml) lists reasoned exclusions under one `exclusions:` key. Each entry needs a `file`, either `lines` or a `function`, and a `reason`; a reviewer approves each one. `lines: all` takes a whole file out of a layer, for code no test at that layer can run, such as browser bundles at the integration layer. An exclusion fails the gate when it goes stale, meaning the code is now covered or the line or function no longer exists (for `lines: all`, when the file leaves the report).

CI runs the unit and integration gates on every PR.

### Property tests

The fast-check suites in `tests/property/` run with a fixed seed (set in `tests/setup.ts`), so every PR and local run checks the same inputs. The nightly workflow `property-nightly.yml` runs them, and every unit or integration test file that uses fast-check, with `FC_SEED=random` and `FC_NUM_RUNS=1000`. A failing property prints its seed; rerun the failing file with that seed: `FC_SEED=<seed> FC_NUM_RUNS=<runs> bun test <failing file>`. New suites read `FC_NUM_RUNS` for their run count (default 100) and never set a seed themselves.

### Timing, temp directories and ports

Tests must pass on a busy machine, for example while another suite runs:

- **Timing.** A unit, property or integration test never asserts an absolute time under a millisecond. A per-operation budget, such as VEC-51's 50 µs for the GraphQL document-limits pass, is a regression guard in `bench/` (`bun run bench:graphql`). A test may keep a generous ceiling, far above what a loaded machine takes and below the pathological case it guards against, or compare two measurements it takes together. Use `expectElapsedBelow` and `timingTest` from `tests/helpers/timing.ts`: mutation runs set `VECTOR_MUTATION_RUN=1`, which skips these checks. A floor (a TTL or timeout must not fire early) goes through `expectElapsedAtLeast`, which load cannot fail, so it runs in mutation runs too.
- **Temp directories.** Create them with `tempDir(prefix)` from `tests/helpers/tmp.ts` and `await using`, or with `withTempDir` for a directory a whole file shares, and give them a `vec-` prefix. CI fails when a test run leaves a new `vec-*` entry in the OS temp directory (`scripts/check-temp-dirs.ts`).
- **Ports.** Servers listen on port `0` (an ephemeral port), never a fixed one; the harness's `startApp` does this for you. A test that must know the port before the server binds it (a numeric `port` option, a port written into a config file) takes it from `onFreePort` in `tests/harness`, which runs the test again on a new port if another process took the first one.

### Integration tests use the public API only

Tests under `tests/integration/` and `tests/harness/` drive Vector through a real server (`startApp`, `routerMatrix`; see [`tests/harness/README.md`](tests/harness/README.md)) and import only its public entry points: `src/index.ts`, `src/static.ts`, `src/types/index.ts`, `src/errors/index.ts`, `src/cache/redis.ts`, `src/graphql/index.ts` and `src/checkpoint/index.ts`, the sources of the package's `exports`. They never mock or spy on Vector's own modules. `bun run check:integration-imports` enforces this in CI, also through any `tests/` helper they import. Legacy files waiting for their rewrite are listed in the script's `PENDING` table with their ticket; remove a file from it once it passes, or the check fails.

### Updating the baseline

Some covered lines depend on timing or on the machine: a concurrency race, or whether a temp directory already exists. A baseline taken from one run can then fail the next run, with every test green. So:

- **A baseline is the lowest of several runs.** Regenerate a layer with `bun run coverage:gate <layer> --update-baseline --runs=10`. It runs `test:coverage:<layer>` ten times and keeps the lowest value per file and tier. A run whose tests fail, such as a timing assertion under load, is skipped, and the summary says how many runs were used. Five runs are not enough for integration. A checkpoint lock race (`removeStaleLock` in `src/checkpoint/artifacts/materializer.ts`) skips a line in some runs: 3 of 12 local runs, but none of 15 others. If the sampled runs miss a low value you have seen in a real run, you may lower that entry by hand, and say so in the PR. Never raise an entry by hand.
- **Never lock in a rise seen once.** The gate lists coverage above the baseline only when every run agrees, and that list is not a failure. Raise the floor only by regenerating from several runs, in the PR that added the tests.
- **Prefer a CI-like environment.** CI's gates run on a checkout without a built `dist/` and without `REDIS_URL` set (the live Redis tests run in their own job). Match that: run `rm -rf dist` first and don't set `REDIS_URL`. A built `dist/` lowers coverage: `src/graphql/explorer.ts` then serves the prebuilt assets, and the gate prints a note when `dist/` exists. Some paths only run on fresh machines. For example, `src/checkpoint/process-manager.ts` covers its missing-socket-directory path on CI runners but not on a machine that has run the tests before. A local minimum is lower than CI, which makes it a safe floor.

Commit the baseline diff for review.

## Mutation gate

Critical modules listed under `critical:` in [`tests/critical-modules.yaml`](tests/critical-modules.yaml) are gated on mutation score by [Stryker](https://stryker-mutator.io) (configured in [`stryker.conf.mjs`](stryker.conf.mjs) with `@hughescr/stryker-bun-runner` and the TypeScript checker) and [`scripts/check-mutation-gate.ts`](scripts/check-mutation-gate.ts).

### Running the mutation gate locally

All mutation commands automatically set `VECTOR_MUTATION_RUN=1` so wall-clock timing-budget assertions in `tests/helpers/timing.ts` skip under load, and automatically recheck any `Timeout` mutants at `concurrency=1` with a higher timeout so load-induced timeouts are not miscounted as kills:

```bash
# Run Stryker on all critical modules (writes reports/mutation/mutation.json + mutation.html)
bun run test:mutation

# Run Stryker and enforce the per-module baseline gate
bun run test:mutation -- --gate

# Fast single-module iteration while killing survivors
bun run test:mutation -- --mutate src/auth/protected.ts

# Preview the PR changed-lines check against origin/main (or omit the ref for uncommitted edits)
bun run test:mutation -- --changed-lines origin/main

# Re-run the gate script against an existing reports/mutation/mutation.json
bun run mutation:gate
bun run mutation:gate -- --list-all-survivors
```

### Reading survivors

When a module fails the gate (or when `--list-all-survivors` or `--changed-lines` reports survivors), each surviving or uncovered mutant is printed as `file:line`, status, mutator name, and replacement text:

```text
  - src/utils/thrown-value.ts:8 [Survived] BlockStatement -> {}
```

- **`file:line`** points directly to the mutated expression or statement in `src/`.
- **Status** is either `Survived` (covering tests ran and still passed with the mutation active) or `NoCoverage` (no test executed that code path).
- **Mutator and replacement** tell you what Stryker changed (for example, `BlockStatement -> {}` emptied a block, `EqualityOperator -> !==` inverted a comparison, `ConditionalExpression -> true` forced a branch).
- Open `reports/mutation/mutation.html` in a browser (or download the `mutation-report-pr` / `mutation-report-nightly` artifact from GitHub Actions) for an interactive side-by-side source view of every mutant and which tests covered it.

### Suppression policy

Kill survivors by strengthening tests whenever the mutant changes observable behavior. Only **equivalent mutants** (mutations that cannot change externally observable behavior — for example, a fast-path optimization whose fallback produces the identical result) may be suppressed, and **only** with a single-line, mutator-specific, reasoned comment reviewed in the PR:

```ts
// Stryker disable next-line BlockStatement: fast-path for strings; String(value) below returns the same string
if (typeof value === 'string') {
  return value;
}
```

- **Always name the specific mutator(s)** and include `: <reason>` after the mutator name (`// Stryker disable next-line <Mutator>: <reason>`).
- **Never use file-wide or block-wide disables** (`// Stryker disable all`) and never leave a suppression without a reason.

### CI workflows and raising a module to 85%

- **PR check ([`.github/workflows/mutation-pr.yml`](.github/workflows/mutation-pr.yml)):** When a PR changes lines in any critical module, CI restores the incremental cache from `main`, mutates **only the changed line ranges**, rechecks any `Timeout` mutants, and fails on any new unsuppressed survivor in the changed lines (budgeted to finish in ≤ 20 minutes).
- **Nightly ratchet ([`.github/workflows/mutation-nightly.yml`](.github/workflows/mutation-nightly.yml)):** Runs all critical modules sharded across parallel runners, rechecks `Timeout` mutants, merges the reports, refreshes the `main` incremental cache, uploads the HTML and JSON reports, and enforces [`tests/mutation-baseline.json`](tests/mutation-baseline.json). Any module that drops more than `1.0` percentage point below its recorded baseline fails the nightly run.
- **Raising a module to 85%:** Each module in [`tests/mutation-baseline.json`](tests/mutation-baseline.json) starts at its measured baseline score and ratchets upward as layer tickets kill survivors. Once a module's layer ticket is **Done** and its mutation score reaches at least 85%, lock its floor in [`tests/mutation-baseline.json`](tests/mutation-baseline.json) by regenerating the baseline (`bun run test:mutation -- --force --update-baseline`) and setting `"target": 85` on that module entry:

  ```json
  "src/auth/protected.ts": { "score": 91.5, "target": 85 }
  ```

  With `"target": 85` set, the gate fails both if the module drops more than `1.0` point below `score` **and** if it ever falls below `85%`. Commit the `tests/mutation-baseline.json` diff for review.

## Behaviour spec

[`tests/spec/behaviours.yaml`](tests/spec/behaviours.yaml) lists the behaviours the public surface promises, and tests tag the IDs they cover (`// @behaviour CACHE-001`). `bun run check:behaviours` checks both, in CI and in the docs workflow, so a doc-only PR runs it too. A `source:` that points into a file quotes a few words of it instead of naming a line:

```yaml
    source:
      - "docs/routing.md: store and read, so mutating a value returned"
      - "package.json#exports"
```

- **Doc edits.** Inserting, moving or rewrapping lines never touches a citation, so a doc PR needs no spec change for them, and parallel doc PRs don't conflict over citations. The check compares only the quoted words, with whitespace and line breaks collapsed: it fails, naming the entry, when a file no longer contains them. Then update the quote, and the statement if the promise changed. An edit elsewhere in the same sentence passes unnoticed, so quote the words that carry the promise.
- **New citations.** Copy a few words verbatim from one line, choosing words that occur only once in the file. The check doesn't require uniqueness, so later text that repeats the phrase breaks nothing. Any other source that starts with a file name and a colon (`docs/x.md:3-4`, `docs/x.md:quote`) fails the check.
- **Citing by line.** You may draft a source as a double-quoted item, `- "docs/routing.md:248"` or `source: "docs/routing.md:248"`, and run `bun run scripts/quote-spec-sources.ts`. It rewrites each one as a quote of that line, preferring the words the entry's statement uses, and prints each rewrite for you to check. A line repeated verbatim elsewhere, such as a code sample, is quoted whole. It exits `1` and lists any line source it left: a blank or missing line, or another YAML form (unquoted, single-quoted, with a trailing comment, or in a flow list). The check rejects a `file:line` source and names this command.
- **Statements and questions** name the file and quote its text; the check rejects a `file:line` reference there too.
- **A branch that still cites line numbers** converts them before it rebases, while the numbers still match its files. A `file:line` rebased over lines inserted on main can point at the wrong line, and the converter would quote that wrong line without complaint. The converter imports nothing else from the repo, so main's copy runs on an older branch: `git checkout origin/main -- scripts/quote-spec-sources.ts && bun run scripts/quote-spec-sources.ts`. Amend or squash the result into your own commit, then rebase. A separate conversion commit makes the rebase stop in `behaviours.yaml` twice. The rebase still conflicts on sources main changed after converting, such as the hand-picked quotes from VEC-134 and OAS-048 from VEC-144. Take main's side there, and for every entry you didn't change.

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
  - `bun run check:integration-imports`
  - `bun run check:behaviours` (see [Behaviour spec](#behaviour-spec))
  - `bun run test:coverage`, then `bun run coverage:gate unit` and `bun run coverage:gate integration` (see [Coverage gate](#coverage-gate))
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

- Dispatch it from `main`. A run from any other branch or a tag fails in its first step, before anything is built or published.
- The `version` input must equal the `package.json` version. The workflow's input check rejects build metadata (`1.4.0+build.5`). The version decides where the release goes ([`scripts/release-channel.ts`](scripts/release-channel.ts)):
  - A stable version (`1.4.0`) publishes to the npm `latest` dist-tag and creates a normal GitHub Release.
  - A prerelease publishes to the dist-tag named by its first prerelease identifier (`1.4.0-rc.1` → `rc`, `1.4.0-beta` → `beta`) and creates a GitHub prerelease. An identifier npm would read as a version range (`1.4.0-0`, `1.4.0-v1`, `1.4.0-x.1`) publishes to `next` instead, and `1.4.0-latest` is rejected. Users opt in with `npm install vector-framework@rc`; `latest` keeps pointing at the last stable version.

## Reporting bugs and requesting features

Use the [issue templates](https://github.com/webhie-com/vector/issues/new/choose): a bug report needs a minimal reproduction and version info. To report a **security** vulnerability, follow [SECURITY.md](SECURITY.md) instead of opening a public issue.
