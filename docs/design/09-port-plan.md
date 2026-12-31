# Port plan

## Upstream baseline

| | |
|---|---|
| Repository | https://ganigeorgiev.com/pocketbase/pocketbase (current home), cloned from `https://ganigeorgiev.com/git/pocketbase/pocketbase`. The GitHub archive (https://github.com/pocketbase/pocketbase) ends at v0.40.6 |
| Tag | `v0.44.0` |
| Commit | `150266e5f3e444a47b2e979ac430dd85dbbdc733` (2026-12-29) |
| License | MIT |
| Notes | v0.44.0 has the same data format and system migrations as v0.40.x to v0.43.x ([D43](10-decisions.md#d43-baseline-moved-from-v0410-to-v0423), [D49](10-decisions.md#d49-baseline-moved-from-v0423-to-v0440)), and the API changes are listed there. Its Go dependencies (fexpr, dbx, ozzo-validation) moved to the same host; their sources are under `https://ganigeorgiev.com/git/<project>/<repo>` (`fexpr/fexpr`, `pocketbase/dbx`) |

Release binaries of v0.44.0 for each platform are pinned by SHA-256 in `test/differential/upstream.lock` and used as the reference server. Upstream's stable download URL is `https://ganigeorgiev.com/meta/pocketbase/pocketbase/download/{tag}/{filename}`.

What gets ported, by upstream path (non-test Go lines):

| Upstream | Size | Becomes |
|---|---|---|
| `core` | about 22,400 | `src/collections`, `src/fields`, `src/records`, `src/resolver`, `src/auth`, `src/settings`, `src/backups`, `src/logs`, `src/db` |
| `apis` | about 8,700 | `src/apis`, `src/middlewares`, `src/realtime`, `src/batch`, `src/server` |
| `tools/filesystem` | about 5,100 | `src/files`, `src/tools/filesystem` |
| `tools/auth` | about 3,700 | `src/oauth2` |
| `tools/router`, `tools/search`, `tools/cron`, `tools/subscriptions`, `tools/mailer`, `tools/security`, `tools/types`, others | about 7,000 | matching modules |
| `migrations` | about 1,700 | `src/migrations`: the end-state schema plus `_migrations` rows; historical upgrade logic is not ported |
| `forms`, `mails` | about 1,000 | `src/records`, `src/mail` |
| `cmd`, `pocketbase.go` | about 600 | `src/cli` |
| `ui` | about 35,000 JS/CSS | `ui/` vendored with a patch set ([Admin UI](08-admin-ui.md)) |
| `apis/*_test.go` | about 21,000, about 720 named scenarios | `test/scenarios` as data |
| `tests/data` | fixture `pb_data` | `test/fixtures/pocketbase` (vendored byte for byte) |

Not ported: `plugins/jsvm` except the bindings migration files use, which M3.7 ports together with `plugins/migratecmd` (D23); `plugins/ghupdate` (the `update` command, D19), `tools/hook`, the hook and event plumbing in `core/events.go` and `core/event_*.go`, `tools/template` (only used by hooks), and the type generator (`tygoja`). That is roughly 6,000 lines of Go plus generated typings, and a large share of the indirection in `core`.

## Milestones

Each milestone ends with something usable and tested. The [work plan](12-work-plan.md) splits them into tasks.

| # | Milestone | Done when |
|---|---|---|
| M0 | **Skeleton and spikes:** Bun project, `@/` aliases, oxlint/oxfmt, hooks, CI, Renovate, `bun build --compile`, `Bun.serve` with `/api/health`, CLI flags, opening `pb_data` with upstream pragmas, the differential test harness that starts the upstream binary. Spikes, each with a short report in `docs/perf/`: read worker pool vs main-thread reads (D8), thumbnail library (D10), multipart memory, SSE with 1,000 connections, bcrypt `$2b$` round-trip through upstream, `setCustomSQLite` on macOS | The executable opens upstream's fixture `pb_data` read-only and serves `/api/health`; every spike has a recorded decision |
| M1 | **Data layer:** fresh-install schema identical to upstream (`sqlite_schema` diff is empty), open-time checks, settings (with encryption), collections model and validation, all field types, table sync for create/update/delete of collections, view collections | Creating and editing collections through internal calls produces the same `sqlite_schema` and `_collections` rows as upstream for the same operations |
| M2 | **Read path:** fexpr and filter-to-SQL with ported unit tables, record field resolver, records list and view, expand, fields picker, `skipTotal`, rules for list and view, superuser and record auth by token, `/api/collections` read endpoints | Ported list/view scenarios pass; the filter differential fuzzer runs clean for 100,000 cases |
| M3 | **Write path:** create, update, delete, validation messages, `+`/`-` modifiers, cascade delete, local file uploads and deletion, `.attrs`, batch API, collections write/import/truncate endpoints, settings API | Ported record, collection, batch and settings scenarios pass; the data round-trip suite passes |
| M4 | **Auth and mail:** password, refresh, verification, password reset, email change, OTP, MFA, auth origins and alerts, impersonation, OAuth2 with all providers, SMTP and sendmail, email templates, rate limits, superuser IPs | Ported auth scenarios pass; emails in Mailpit match upstream's |
| M5 | **Realtime and operations:** realtime SSE and permission-aware broadcast, files endpoint with thumbnails and protected files, S3 storage, backups (local and S3, scheduled, restore), logs and stats, crons, `/api/sql`, trusted proxy, gzip, CORS | The JS SDK scenario suite and realtime scenarios pass against iglo.base; backups restore across both servers |
| M6 | **Dashboard and CLI:** vendored UI with the patch set, installer, `superuser` commands, `serve` (plain HTTP; TLS at the reverse proxy, [D30](10-decisions.md#d30-no-tls-in-the-app)) | Dashboard smoke checks in `agent-browser` during the tasks; the full checklist and automated browser tests move after the MVP ([work plan](12-work-plan.md) P.5) |
| M7 | **1.0 (MVP):** performance comparison against upstream ([Architecture](02-architecture.md#performance-bar); results accepted by the owner, second pass after the MVP as P.3), release workflow on `v*` tags ([releasing](../releasing.md)). User documentation moves after the MVP (P.4, on iglo.tech) | Tagged release with the linux-x64 binary (D24; other platforms in P.2); a local copy of a production backup moved to iglo.base and rolled back to PocketBase once, with outbound settings disabled first (D20) |

M2 and M3 are the critical path. M4 and the S3/backups parts of M5 can run in parallel once M3's write path exists. Within M5, S3 backups come before S3 file storage, because the first real deployment uploads backups to S3 and keeps files local (D15).

After 1.0 (post-MVP): an official Docker image that wraps the same executable ([D3](10-decisions.md#d3-bun-typescript-one-executable)).

## Testing strategy

Compatibility is proven by running both servers, not by reading code.

### Reference tools

`bun run upstream:prepare` puts the pinned reference tools in `.upstream/` (git-ignored): the v0.44.0 source checkout at `.upstream/pocketbase`, and the host's `pocketbase`, `mailpit` and `versitygw` binaries in `.upstream/bin/`. Each archive is checked against its SHA-256 in `test/differential/upstream.lock`. `bun run test:reference` runs it and the smoke tests in `test/differential/`. Plain `bun test` needs none of this.

### Differential suite

The scenario format and the harness are a shared contract ([work plan](12-work-plan.md#shared-contracts)); changes go through the lead.

- **Format** (`test/scenarios/scenario.ts`): a scenario is one of upstream's `apis/*_test.go` table entries as typed TypeScript data, one module per area (`test/scenarios/<area>.ts`), grouped in suites by Go test function and listed in `test/scenarios/suites.ts`. Names stay verbatim so a scenario can be found in the Go file. It keeps every `ApiScenario` field (`name`, `method`, `url`, `body`, `headers`, `delayMs`, `timeoutMs`, `expectedStatus`, `expectedContent`, `notExpectedContent`) except `ExpectedEvents` (hook counts), which is dropped. `TestAppFactory` and `BeforeTestFunc` become `prepare`, which changes the scenario's fixture copy before any server starts on it; `AfterTestFunc` becomes `after`, which checks through public boundaries while the server still runs. Realtime subscriptions come with M5.1.
- **Fixture:** upstream's `tests/data`, vendored byte for byte in `test/fixtures/pocketbase/` (a `test:reference` test compares it with the pinned source). As in `NewTestApp`, every server gets its own fresh copy per scenario; the vendored files are never opened.
- **Request:** sent over a raw socket with the target exactly as written, carrying only what `httptest.NewRequest` would: `Host: example.com`, the default `content-type: application/json`, the scenario's headers (trimmed) and `Content-Length` for a body. `timeoutMs` stops reading the response at that point and checks what arrived (upstream cancels the request context instead).
- **Upstream-expectation mode** (plain `bun test`, `test/scenarios/scenario-tests.ts`, split over `test/scenarios/scenarios-<n>.test.ts`): each scenario runs against the compiled executable alone and is checked as `tests/api.go` checks it: the status, then the content lists against the body after Go's `jsontext` reformatting (compact, shortest string escaping, numbers verbatim, a trailing newline; bodies that are not valid JSON, have invalid UTF-8 or duplicate names stay unchanged), and an empty body when neither list is set.
- **Differential mode** (`bun run test:reference`, `test/differential/scenario-tests.ts`, split over `test/differential/scenarios-<n>.test.ts`): the prepared fixture is copied once more for each server; upstream v0.44.0 and iglo.base start on their copies and get the same request. Upstream must meet the scenario's expectations, which confirms that they describe real upstream behavior. iglo.base must meet them too, and its response is compared with upstream's (`test/differential/harness/compare.ts`): the status, `content-type` and upstream's security headers by value, and the body byte for byte after two normalizations, since member order, whitespace, string escaping, number text and the text of `json` field values (under any `fields` projection) are part of the API contract. First, generated values are replaced by the same placeholder on both sides: a value at a key upstream generates (`id`, `created`, `updated`, `token`, `otpId`, `mfaId`, `state`, `codeVerifier`, `codeChallenge`, `clientId`, listed in `generatedKeys`) that has the key's format, is not in the starting data and is not sent in the scenario's URL or body (raw, percent-decoded, or decoded from the body as upstream reads it: JSON strings, urlencoded form names and values, multipart part text including JSON parts such as `@jsonPayload`) is compared by format only, and must pair consistently with iglo.base's value within the scenario (timestamps pair per key and record, so a write and its read-back show the same pairing and an `updated` advances exactly where upstream's does; the one exception is a record's `updated` that appears a second time in one response, such as a batch's create and update of it, which pairs again when one side repeats its previous value and the other side's is the same or a later millisecond, at most 100 ms after its previous: two writes within one millisecond share a value on one server only; the SDK suite's step values may also show an `updated` pair that both servers showed together earlier, as a realtime event or a batch's first item shows its record at an earlier moment; `execTime` of `POST /api/sql` is replaced only when both sides are non-negative integers, upstream's int64 milliseconds); a string equal to a paired value elsewhere in the scenario (a relation to a new record) is replaced too. A `token` is the exception to value pairing: it is decoded on both sides, the header and every claim except `exp` must be equal (`id` and `collectionId` pair like generated ids, so two users never share a token), and `exp` may differ by at most 3 s (upstream's whole-second clock, plus the latency between the two requests); the signature is not compared. A `secret` (Apple client secret) pairs by value. Everything else, including request data that looks like an ID, compares exactly. Second, objects that upstream encodes from a Go map without `json.Deterministic`, whose member order changes from response to response (every object of a successful response with `fields`, `/api/health`'s `data`; listed in `unorderedObjects`), have their members sorted by name on both sides; each member keeps its bytes. The bytes around the top-level JSON value count too. When JSON bodies differ, a structural diff reports where. Only API JSON is normalized (upstream's `content-type` is `application/json` and the request is not a file download, `/api/files/{collection}/{record}/{filename}`); file downloads and other bodies are compared byte for byte. New rules are added as code in that file.
- **Markers:** `pending` (task id and reason) marks a scenario iglo.base cannot pass yet. It still runs in both modes and must fail; the run reports it, and the test fails once it passes, so the task that fixes it removes the marker. `difference` names a row of the [deliberate differences](04-api-compatibility.md#deliberate-differences) and gives iglo.base's own expectations: upstream is still checked against the scenario's, iglo.base against its own, and the responses are not compared.

### Data round-trip suite

Upstream → iglo.base → upstream on the same `pb_data`, compared with a control run of upstream alone, as described in [Data compatibility](03-data-compatibility.md#verification). `test/differential/roundtrip/`: the fixture and fresh-install runs are part of `bun run test:reference`, so they run on every change to `src/db`, `src/collections`, `src/fields`, `src/records`, `src/files`, `src/settings` and `src/migrations`; the generated dataset is `bun run test:roundtrip:large`.

### SDK suites

A differential suite written with the workspace JavaScript SDK (`@iglo.tech/iglo.base` in `sdk/`, D36; previously the `pocketbase` 0.28.1 devDependency) lives in `test/differential/sdk/`. Each test is one async function that drives the SDK against a server; it runs on upstream v0.44.0 and on iglo.base, each on its own copy of the fixture. Every step records the value the SDK method returned (or the `ClientResponseError` it threw), every HTTP exchange the call made, and the mail, realtime events and files it produced. The two recordings are compared step by step with the differential harness's normalization. Tokens in mail come from each server's own SMTP sink, S3 methods run on one S3 test server per side, and realtime uses a test-only `EventSource` on `fetch` (`test/support/event-source.ts`; Bun has none). The suite covers every public method of every SDK service; the table of methods and tests is in the pull request of task M5.8.

### Other

- **Filters:** ported unit tables plus the differential fuzzer ([Rules and filters](05-rules-and-filters.md#testing)).
- **Mail:** Mailpit, comparing upstream's and iglo.base's messages for the same action.
- **OAuth2:** a local mock provider per provider type.
- **Time:** injected clock for tokens, OTP/MFA expiry, macros and cron.
- **Crash and restart:** kill during a write transaction, during upload, during backup and during restore; the data directory must open cleanly in both servers afterwards.
- **Dashboard:** `agent-browser` checklist ([Admin UI](08-admin-ui.md#verification)).

## How to port a module

1. Read the upstream files and their tests. Note every hook call in the code path, and decide what the core itself needed from it (often realtime broadcast or file cleanup).
2. Turn upstream's table tests for the module into scenarios or unit tables first, and run them against the upstream binary to confirm they describe real behavior.
3. Port the code to TypeScript, keeping names and structure close to upstream's. Replace hook chains with direct calls. Name the upstream source file in each new file's header.
4. Run the scenarios against iglo.base and the differential suite against both. Any difference is either fixed or added to the deliberate-differences list with a reason.
5. If the module writes to `pb_data`, extend the round-trip suite.
