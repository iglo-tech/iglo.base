# AGENTS.md

## Repository identity

The project is `iglo.base`; its canonical repository is https://github.com/iglo-tech/iglo.base and its default branch is `main`.

iglo.base is an independently maintained port of PocketBase v0.44.0 (`150266e5f3e444a47b2e979ac430dd85dbbdc733`) to Bun and TypeScript. Upstream moved from GitHub (now archived at v0.40.6) to https://ganigeorgiev.com/pocketbase/pocketbase; clone it from `https://ganigeorgiev.com/git/pocketbase/pocketbase`. v0.44.0 keeps the data format of v0.40.x to v0.43.x, so `pb_data` from those versions works too. iglo.base is not an official PocketBase edition and is not intended to operate as a public open-source community project. It is published "as is": no formal support process, no issue triage process, no release promise, and no community governance files.

License: MIT, inherited from PocketBase. Keep PocketBase's copyright notice in `LICENSE`. Do not add code under incompatible licenses.

## Current state

v2.1.1 and SDK 1.3.1 fix the defects that the reviews of v2.1.0 found: batch creates with files on S3, OAuth2 redirects and usernames, and session races in the SDK. v2.1.0 is the move to the PocketBase v0.44.0 baseline (D49): the reference and the dashboard are v0.44.0, and SDK 1.3.0 ports the changes of JS SDK v0.30.0. It includes upstream's file handling security fix (#8384); hidden relations expand for superusers only, an auth record update that invalidates tokens answers `tokenKeyChanged: true`, and an OAuth2 popup sign-in that comes back from another IP or site asks for a confirmation. v2.0.0 changes [deployment and auth defaults](docs/operations.md#upgrade). SDK 1.2.0 adds server-only sessions, restricted workers and fetch-based realtime. Earlier releases include v1.4.0, v1.3.0 (2026-11-21), v1.2.1 (schema-as-code follow-ups: digit-led field names in renames, views readable in migrations, case-insensitive rename checks, paged `records()`, `// prettier-ignore` in generated types), v1.2.0 (schema as code, `serve --schema`, `schema pull`, `schema plan`, `schema types`, `serve --mode`), v1.1.0 (2026-11-06) and v1.0.0 (2026-11-05). v1.3.0 was the move to the PocketBase v0.42.3 baseline (D43), with SDK 1.1.0 as a copy of JS SDK v0.29.0. Since then an unknown, invalid or expired token gets 401 instead of guest access. The SDK's client clears its auth store on that 401; the SSR server and superuser clients keep theirs. Post-1.2 work follows the work plan. The design in `docs/design/` describes the code; read `docs/design/README.md` first. When code and design disagree, fix one of them in the same change.

## The two compatibility contracts

These override convenience, style and performance. Read `docs/design/03-data-compatibility.md` and `docs/design/04-api-compatibility.md` before touching storage or HTTP code.

1. **Data:** iglo.base opens a `pb_data` directory of PocketBase v0.40.x through v0.44.0 (one format) without converting it, and leaves it in a state PocketBase v0.44.0 can open. Never add iglo-specific tables, columns, indexes, triggers, `_params` rows or `_migrations` rows. Never rewrite stored values into a different format.
2. **API:** every endpoint, field, status code, error body, header and realtime message that PocketBase v0.44.0 exposes behaves the same for the requests real clients send. Match results, not implementations: port upstream logic where the result depends on it and use Bun and Web APIs elsewhere. Malformed or hand-crafted input must be handled safely but may get a different error (D26). The reference is the upstream binary, checked by the differential test suite. Deliberate differences are listed in `docs/design/04-api-compatibility.md` and nowhere else.

Keep every admin page, asset and UI-only route under `/_/*`, including login and installation. The iglo.tech deployment default is one Cloudflare Access or reverse proxy rule for that prefix. Keep `/api/*` reachable by client apps with PocketBase authentication and authorization intact. See [dashboard access](docs/operations.md#dashboard-access) and [application-owned auth](docs/operations.md#application-owned-auth). Keep confirmation links and ordinary OAuth2 popup results under the consumer app’s `/auth/` paths. Translate legacy templates only at send time so existing `pb_data` stays unchanged.

Preserve the [private service defaults](docs/operations.md#private-service-defaults). New auth records require an explicit create rule for guest access. New file fields default to protected, including dashboard copies. Keep the legacy interpretation of an omitted flag when reading storage. Set `protected: false` or `--origins=*` explicitly in parity fixtures that need upstream's public behavior. Only fresh settings enable the new rate rules automatically. Sanitize request URLs and referers before truncation, message decoding and all log sinks. Exercise real file tokens in the logging tests.

Managed OAuth2 is an explicit server feature. Read `docs/oauth2.md` before changing auth. Keep the signed signup/login decision outside write transactions, deny client setup fields by default and keep the legacy exchange disabled for managed collection IDs. Read OAuth settings through app.getenv. Record create, update and delete on managed collections are superuser-only whatever their rules (`isManagedCollection` in record-crud); keep them locked in one-time allowance fixtures too. Upstream OAuth2 scenarios explicitly select compatibility mode. Run `bun run sdk:build` then `bun test test/apis/oauth2-managed.test.ts` for both isolated app fixtures.

The five SDK adapters share `sdk/src/ssr/adapter.ts`. Preserve the server-only default with no browser routes or superuser credentials. Keep bearer clients request-scoped and worker sessions separate in the server entry point. Test native Bun realtime without installing the upstream EventSource shim. After `bun run sdk:build`, use `bun scripts/test.ts test/sdk` for the private app, worker and SSE integration tests.

## Signed webhooks

Operator-configured webhook subscriptions run under `serve` only. Require HTTPS for public addresses, check DNS answers before dialing, and keep event selection, request and response keys, and durable queues independent per subscription. Check every matching policy, including batch items before the transaction, and recheck batch targets and operations inside it. Read `docs/design/15-webhooks.md` before changing delivery. Keep policy I/O outside transactions, stage write success before commit and promote it only after confirmed commit, and keep the queue out of `pb_data`. Never serialize raw models or secrets. Run `bun scripts/webhook-parity.ts` after upstream preparation and keep the runtime inventory test in the differential suite.

## No embedded extension surface

Do not add hooks, plugins, event buses for user code, an embedded JavaScript VM, custom route registration, dashboard extensions, a public library API or "escape hatch" configuration that runs user code. See `docs/design/01-scope.md` and decision D5. The one exception is JavaScript migrations in `pb_migrations` (D23), run by Bun with the bindings upstream gives migration files. TypeScript data migrations next to the schema file (D40, built on `develop`) are the same exception: migration files, run only when the schema is applied (at startup, or on a file change in development mode). Internal modules may call each other; that is not an extension API.

## Stack

- Bun ≥ 1.4, TypeScript, native ESM. Bun is the package manager (`bun.lock`).
- `Bun.serve` for HTTP. No Express or other framework.
- `bun:sqlite` as the only database. No other database, Redis or external queue.
- Upstream's S3 client ported on `fetch` for S3 storage and backups (`Bun.S3Client` cannot return the raw error bodies the API shows), `Bun.password` for bcrypt, Web Crypto for JWT and AES-GCM.
- The admin dashboard is upstream's `ui/` (vanilla JS, Shablon, Vite), vendored with a small patch set (`docs/design/08-admin-ui.md`).
- Native executable builds and executable tests use `scripts/compile.ts` with `--compile --aot --aot-allow-code-from-disk` for dynamic migrations. Keep all four worker entry points explicit. Stable Bun 1.5.0 runs the scripts and SDK build. For reproducible native builds, install optional dependencies and pin both glibc Linux `@oven/bun-linux-*` packages together in package.json and bun.lock (currently 1.5.0). Build on the target architecture. `IGLO_TARGET` checks the host and cross-compilation fails. Verify version, health, workers and migrations after compiler upgrades. See `docs/perf/aot.md`.
- One compiled executable per platform (linux-x64, linux-arm64; D24, D35) is the release artifact. The official Docker image (`Dockerfile`, `.github/workflows/docker.yml`, D33; linux/amd64 and linux/arm64) only wraps those executables; it never builds from source. Do not add compose files, other registries or other distribution paths.
- The JavaScript SDK in `sdk/` (a Bun workspace; D36) is a second published artifact: the npm package `@iglo.tech/iglo.base`, our own SDK, begun as a fork of the PocketBase JS SDK (last ported from v0.30.0). It keeps the `pocketbase` package's API and ships ES modules only (no `./cjs`, `./umd` or script-tag build). It is built with `Bun.build` and `tsc` into `sdk/dist/`, uses no Bun-only APIs and no runtime dependencies, and has its own `@sdk/*` alias (the root's `@/*` maps to `src/`). Strict types, no `any` in `sdk/src` except the aliases in `sdk/src/tools/loose.ts`. It is a product of its own, not a mirror: take an upstream change only when it helps iglo.base's users, behave differently where that is better, and list such differences in `sdk/README.md`. The npm package is the only other distribution path allowed.

## Rules

- Use `@/` path-alias imports everywhere, including tests. No relative imports (`./`, `../`) unless a tool cannot resolve aliases.
- Import from the module that owns a symbol. No barrel files, re-export layers, service locators or generic registries.
- No process-global state. Modules receive the database, settings and clock they use.
- Keep module and function names close to upstream's Go packages where that helps side-by-side review. Each ported file names its upstream source file in a header comment.
- `json` field values, `_params.value` and other stored JSON are passed through as raw text unless a value must be changed. `JSON.parse` + `JSON.stringify` reorders integer-like keys and loses precision on large numbers.
- Network calls (SMTP, OAuth2, S3) never run inside a database write transaction.
- Add a runtime dependency only when the design lists it or a decision record justifies it.
- Do not restore upstream community files (`CONTRIBUTING.md`, `CODE_OF_CONDUCT.md`, `SECURITY.md`, issue or PR templates, funding files).
- Dependency updates use Renovate. Do not add Dependabot.
- Application code logs only errors and things that need attention. No informational console output. CLI command output (including the `serve` banner, which upstream prints) is fine.

## Tests

- Tests verify observable behavior through public boundaries: HTTP API, realtime streams, emails received by the SMTP sink (Mailpit), files on disk or in an S3 test server, and the `pb_data` directory read back by upstream PocketBase. Never read source files as text or assert on implementation details.
- Upstream PocketBase v0.44.0 is the reference: the differential suite runs the same requests against both and compares normalized responses. Use `copyDataDir` before opening the vendored fixture with SQLite. Even a read-only connection can create WAL sidecars and fail the byte-for-byte fixture check.
- Port upstream's Go API scenarios (`apis/*_test.go`) as data-driven tests. Drop only their hook-event expectations.
- Time-dependent behavior is tested with an injected clock, not by sleeping.
- Use `agent-browser` to verify the admin dashboard.
- Store manual test data and test credentials in regular `.md` files in the repository.
- Never commit production data, backups or anything taken from them. The staging copy of production data lives outside the repository, and its outbound settings (S3 backups, SMTP) are disabled before any server runs on it (`docs/design/10-decisions.md` D20).

## Work split

The port is split into tasks in `docs/design/12-work-plan.md`. A task's worker follows its brief and the worker rules there, and changes only the modules the task owns. The chief of staff follows `docs/chief-of-staff.md` and keeps `docs/status.md` current. Agents decide and merge without the owner; decisions are logged for later review.

## Verification

Run from the repository root. Verification is local (D25): run `scripts/verify --with-reference` on this host before a PR is ready. CI (`.github/workflows/ci.yml`) runs the same entrypoint only on demand and is not a merge gate. Per platform (linux-x64, linux-arm64) it runs `scripts/verify --shard=K/2 --keep-going` and test:reference (`scripts/verify --reference-only --shard=K/2`) as four parallel jobs (`bun test --shard`, balanced by `test/timings.json`, so refreshed timings keep the shards even). `release.yml` skips its `bun run check` step when a `ci.yml` run succeeded on the tagged commit. Linux jobs that do real work start with `lockyer-labs/github-actions-hacks` pinned by SHA (`docker: false`; `docker.yml` does not use it: its image only copies files, so dockerd's overlay `metacopy` would not help).

`scripts/verify` is the canonical entrypoint:

- `scripts/verify` (or `--full`): lint, format:check, typecheck, test, build, sdk:check-package (the steps of `bun run check`).
- `scripts/verify --with-reference`: the same, then `test:reference`. This is what a PR needs.
- `scripts/verify --changed[=REF]`: fast gate while iterating: lint, format:check, typecheck and only the test files affected by changes against REF (default `origin/main`, `bun test --changed`); with `--with-reference`, the affected differential files too. Not enough for a PR: `--changed` follows imports, and the many tests that reach `src/` only through the compiled executable or the reference servers import none of it.
- `scripts/verify --reference-only` runs only test:reference; `--shard=K/N` runs shard K of N of the test files in test and test:reference (`bun test --shard`; CI uses both).
- `--keep-going` runs every step after a failure (CI uses it). Each step prints its time.

It sets `TMPDIR` to a fresh `/dev/shm/iglo-base-verify-<pid>` on Linux when `/dev/shm` is writable, allows running programs and has 2 GiB free, and the host has 4 GiB `MemAvailable` (deleted on exit and on INT/TERM/HUP, which go to the running step's process group; a later run deletes the directories of killed runs; SQLite's fsyncs cost nothing there). Stop it with INT or TERM, not a SIGKILL of its process group, which would leave the running step behind. It runs headless (`DISPLAY` unset, `BROWSER=true`). `bun run test` and `bun run test:reference` go through `scripts/test.ts`, which runs `bun test --parallel` (one isolated worker process per CPU core, each test file in a fresh module registry and its own temp root) and builds the test executable once per run in a directory shared by the workers (`IGLO_TEST_SHARED_DIR`). `test/timings.json` holds per-file durations so the slowest files start first; refresh it with `bun run test --update-timings` and `bun run test:reference --update-timings` after adding or splitting slow files. Under `--parallel` a test file must pass alone and on a busy host: no state shared with other files, no reliance on modules another file loaded first, and no timing margins of a few tens of milliseconds. Long data-driven files are split into shards (the API scenarios: `test/scenarios/scenarios-<n>.test.ts`, `test/differential/scenarios-<n>.test.ts`). Releases ship linux-x64 and linux-arm64 executables (D35); this host runs linux-x64 only, and linux-arm64 is tested natively by the on-demand `ci.yml` jobs `check (linux-arm64, K/2)` and `reference (linux-arm64, K/2)`. Other systems run from source with Bun (not tested or supported).

```sh
bun install --frozen-lockfile   # install
bun run lint                    # builds sdk/dist types, then oxlint --deny-warnings (config: oxlint.config.ts, @cloudflare/oxlint-config, D44)
bun run format:check            # bun fmt --check (bun run format writes)
bun run typecheck               # bun check for the app, SDK and SDK tests
scripts/verify --with-reference # everything below that a PR needs, fast (see above)
bun run test                    # bun test --parallel (scripts/test.ts); builds the executable and tests it
bun run build                   # scripts/build.ts: dashboard pack, then bun build --compile --aot of src/main.ts and the workers into dist/iglo-base (IGLO_VERSION sets the version)
bun run upstream:prepare        # pinned reference tools into .upstream/ (network; verified by SHA-256)
bun run sdk:build               # sdk/scripts/build.ts: tsc + Bun.build of sdk/ into sdk/dist/ (ESM bundle and declarations)
bun run sdk:check-package       # npm pack, install into a temporary project, import with Node and Bun, bun build, tsc consumer checks
bun run test:reference          # sdk:build and upstream:prepare, then the smoke tests in test/differential/
bun run test:browser            # dashboard browser tests in test/browser/ (needs agent-browser; not part of check)
bun run test:examples         # example apps in examples/ against both servers, one at a time (needs agent-browser; not part of check)
```

`bun run check` runs lint, format:check, typecheck (which builds the SDK first and checks `sdk/` too), test (which includes the SDK's unit tests in `sdk/test`, upstream's ported to `bun test` against a fetch mock), build (server executable and SDK) and `sdk:check-package` after install; `bun test` skips `test/differential/` (see `bunfig.toml`). `bun run test:reference` needs `git`, `unzip` and `tar`; Windows and macOS are out of scope (D18, D35). `bun run hooks:install` sets `core.hooksPath` to `.githooks`, whose pre-commit hook formats staged files with oxfmt. Markdown is not formatted by oxfmt.

Changes to the database access layer, filters, realtime or file handling must include before/after measurements, stored under `docs/perf/`. Give absolute values (ms, req/s, MB), not only ratios.
