# Decisions

Short records. Each one says what was decided, why, and what was considered instead. Change a decision by editing its record and noting the date. Numbers are not reused; a missing number is a removed decision.

## D1. Port of PocketBase v0.41.0, not a tracking fork

Decided 2026-10-27.

- **Decision:** port PocketBase v0.41.0 to TypeScript and own the result. Do not track upstream automatically; review later upstream releases by hand ([D16](#d16-upstream-releases-after-v0410-fixes-only-by-hand)).
- **Why:** the stack differs (Go upstream, Bun here), so a tracking fork is impossible anyway. v0.41.0 is the current release and the first on upstream's new host. Its data format and REST API are the same as v0.40.6's ([D21](#d21-baseline-moved-from-v0406-to-v0410)).
- **Considered:**
  - a Go fork with the extension code deleted, which keeps a second language and toolchain;
  - a clean-room reimplementation from the docs, which would miss the undocumented behavior that compatibility depends on.

## D2. MIT

- **Decision:** license iglo.base under MIT and keep PocketBase's copyright notice next to iglo.base's.
- **Why:** PocketBase is MIT; keeping the same license is the simplest correct option. fexpr (BSD-3-Clause) and Shablon (0BSD) keep their notices where they are vendored.

## D3. Bun, TypeScript, one executable

- **Decision:** Bun ≥ 1.4 and TypeScript, shipped as one compiled executable with the dashboard embedded. The MVP ships only that executable.
- **Post-MVP:** an official Docker image that wraps the same executable. Not before the executable works and 1.0 ships. Decided in [D33](#d33-the-docker-image-wraps-the-release-executable).
- **Why:** the same stack and release model as iglo.monitor and iglo.email. Bun's server, SQLite, S3 client, password hashing and bundler cover most of what upstream needs third-party Go modules for. PocketBase is also one executable, so the deployment model does not change.

## D4. PocketBase's data format, unchanged and two-way

- **Decision:** read and write `pb_data` exactly as PocketBase v0.41.0 does. No iglo-specific tables, columns, `_params` rows or `_migrations` rows.
- **Why:** moving without migrations was the main requirement. Keeping the format two-way also makes rollback trivial and lets upstream be the test oracle on the same files.
- **Considered:** an own schema with an importer. Rejected: it turns every move into a migration project and removes the easy rollback.

## D5. No extension surface

- **Decision:** no Go framework mode, no JS hooks, no user migrations, no dashboard extensions, no plugin API, no public library API.
- **Why:**
  - it was the one explicitly requested simplification;
  - upstream's core is shaped around hooks: removing them shrinks `core` and makes behavior fixed and testable;
  - an embedded JS VM is the riskiest and largest dependency to port;
  - custom logic belongs in the apps, talking to iglo.base over its API and realtime stream.
- **Consequence:** deployments that used hooks must move that logic out first ([Data compatibility](03-data-compatibility.md#cutover-checklist)).
- **Changed by D23 (2026-10-28):** user migrations (`pb_migrations`, the `migrate` command, `--migrationsDir`, `--automigrate`) are supported again; the rest of this decision stands.

## D6. Upstream's binary is the specification

- **Decision:** API behavior is defined by what upstream v0.41.0 does, checked by the differential suite, not by the docs or by reading code.
- **Why:** "100% compatible" can only be shown by comparison. Upstream's ~720 API scenarios give a large head start.

## D7. Reuse upstream's dashboard

- **Decision:** vendor upstream's `ui/` with a small, listed patch set.
- **Why:** it is a pure API client, so it works unchanged against a compatible server, and it is about 35,000 lines that would otherwise be rewritten for no product gain.
- **Considered:** rewriting it in the style of iglo.email (server-rendered TSX) or iglo.monitor (Vue). Rejected: large cost, and it would lose the dashboard as a compatibility check.

## D8. SQLite access: main-thread connection, read worker pool for timed reads

Decided by agents on 2026-10-28, for owner review (M0.6 spike, [report](../perf/M0.6-read-path.md)). Amended by [D31](#d31-the-request-log-batches-are-written-off-the-main-thread): the `_logs` batch inserts have their own writer connection on a worker.

- **Decision:**
  - One connection per database file on the main thread runs every write, every transaction and every synchronous read, as upstream's nonconcurrent DB does. The db API stays synchronous.
  - The concurrent builders also have async resolvers (`oneAsync`, `allAsync`, `rowAsync`, `columnAsync`). Outside a transaction these run on a pool of Bun workers, each with read-only connections to both files, with upstream's pragmas. Request-path reads that can be slow use them: lists, views, counts, expands, logs, and rule checks outside write transactions. In a transaction both builders are the transaction, so its reads stay on its connection and run synchronously.
  - Default pool size: 4 workers (`defaultReadWorkers`). Queries wait in a queue for a free worker, as Go's `database/sql` waits for a free connection.
  - `--queryTimeout`: as upstream, `ModelQuery`, `AuxModelQuery` (and M1.8's `RecordQuery`) give their query a deadline of the timeout (≤ 0 means 30 s) for all lock-retry attempts. On the pool, a query still running at the deadline, or still queued, fails at the deadline with upstream's error, `context deadline exceeded; failed query: <SQL>`. The worker that runs it is terminated and replaced at once, so the pool always has its 4 live workers. A synchronous query (main thread or transaction), and the rows of `rows()`, are checked before the statement runs and before and after each step. It fails with the same error, also when no row was found, but late, because it cannot be interrupted. This is a deliberate difference ([04](04-api-compatibility.md#deliberate-differences)). The checks cost nothing measurable (8.2–8.7 µs per lookup by id and 277–323 µs per 30-row page, before and after, within run-to-run noise).
- **Why:**
  - **Small reads are faster on the main thread.** A lookup by id takes 0.011 ms there and 0.13–0.18 ms through a worker. The hop costs 0.06–0.11 ms per query. Moving every read to the pool would slow the many tiny internal reads (settings, collection cache, auth lookups) and would force an async API onto transactions, which must stay synchronous on the single write connection.
  - **Slow reads must leave the main thread.** An unindexed filter over 1M rows takes about 610 ms. On the main thread, a trivial request waits for every such query in front of it: the event loop lagged 3 s with 8 queued. On the pool, the event loop lag stays under 3 ms, and throughput grows with the pool size (indexed 30-row page on 1M rows: 359 q/s main, 576/1,039/1,288 q/s with 2/4/6 workers).
  - **The pool is the only way to meet the timeout without blocking.** `bun:sqlite` (Bun 1.4.4) has no `sqlite3_interrupt` and no progress handler, and `Worker.terminate()` does not stop a running statement. Calling `sqlite3_interrupt` through `bun:ffi` from a helper thread is not possible either: `Database#handle` is a counter (`handleNumber`), not the `sqlite3*`, and no API returns that pointer; on Linux SQLite is compiled into the bun binary with no exported or symbol-table `sqlite3_*` entries, and `Database.setCustomSQLite` returns false there; only macOS loads the system `libsqlite3.dylib`. Only a worker lets the caller get upstream's error at the deadline while other requests go on.
  - Each worker costs about 12 MiB idle and about 40 MiB with its page caches warm on the 1M-row database. Going from 4 to 6 workers added 24 % page throughput for 80 MiB.
- **Costs and limits:**
  - **A timed-out statement keeps running.** Its terminated thread uses one core and holds its WAL read snapshot until the statement returns. The pool keeps at most 2 × size abandoned threads (8 by default), so at most 3 × size threads in all. At that limit a worker whose query times out is not terminated: the query still fails at its deadline, and the worker takes queries again when its statement returns, or is replaced as soon as an abandoned thread exits. Only then can queries wait behind a timed-out statement.
  - **Reads on the pool see committed data only.** A read sees what the main thread committed before it was issued, because each statement starts its own read transaction in WAL. Uncommitted writes of a running transaction are visible only through that transaction's builders.
  - **Pool connections are read-only.** A statement that writes (for example `INSERT … RETURNING` through `concurrentDB().newQuery(...).allAsync()`) fails there with "attempt to write a readonly database". Upstream's concurrent connections can write.
  - **No early interrupt for synchronous reads.** A synchronous read, and any read in a write transaction, is not interrupted at the deadline as upstream's is: it fails after it finishes, and the event loop is blocked until then. Listed in the deliberate differences.
  - **Extra build entry point.** `bun build --compile` needs `src/db/read-worker.ts` as a second entry point (`package.json` `build`).
- **Considered:**
  - Everything on the main thread: simplest and fastest for small queries, but one slow filter stalls every request, and `--queryTimeout` cannot hold.
  - Every read on the pool: costs the hop on every small read, and makes transactions async.
  - A pool of child processes: killing a process does stop its statement, but it costs a process per connection and IPC serialization. Not needed while a terminated worker's statement is bounded by the data.
  - One worker per request: too much startup overhead.

## D9. Port the filter language, do not redesign it

- **Decision:** port fexpr, `tools/search` and the record field resolver file by file, aiming for the same SQL text.
- **Why:** rules are security boundaries. A "cleaner" implementation that differs in an edge case leaks or hides records. Same SQL text makes differences easy to find.

## D10. Thumbnails without native addons: `Bun.Image` and upstream's geometry

Decided by agents on 2026-10-30, for owner review (M0.7 spike, [report](../perf/M0.7-thumbnails.md)).

- **Decision:**
  - `Bun.Image` (built into Bun ≥ 1.4: libjpeg-turbo, spng, libwebp, a GIF and BMP decoder) decodes and encodes JPEG (quality 95) and PNG. No runtime dependency is added.
  - What upstream reads before the decode is read as Go reads it, not from `Bun.Image`'s `metadata()`: a port of `image.DecodeConfig` for JPEG, PNG, GIF and WebP gives the size for the `PB_THUMBS_MAX_SOURCE_PIXELS` check (for a GIF the logical screen, which `Bun.Image` does not report) and fails where Go fails (for example a JPEG that is not SOF0–2). The geometry is planned on the size `imaging.Decode` returns: a GIF's first frame, and a JPEG turned by the port of imaging's `readOrientation`, which reads only the first APP1 segment. `Bun.Image` decodes with `autoOrient: false`, and that orientation is applied with its `rotate`, `flip` and `flop` (identical pixels to imaging's transforms), before any resize. `Bun.Image`'s own orientation also finds an Exif segment after an XMP one, which upstream ignores.
  - The resize and crop are a TypeScript port of disintegration/imaging v1.6.2's `Resize`, `Fit`, `Fill` and `CropAnchor` with the `Linear` filter. GIF output is a port of Go's `gif.Encode` (Plan 9 palette, Floyd–Steinberg, LZW). Their MIT and BSD-3-Clause notices go into `LICENSE`.
  - Thumbs run in a pool of Bun Workers, bounded as upstream (`PB_THUMBS_MAX_WORKERS`, `PB_THUMBS_MAX_WAIT`, singleflight per thumb path). A walk to the JPEG EOI marker makes cut JPEGs fail as Go's decoder does, because libjpeg-turbo only warns about them. On any error the original is served.
  - Originals over 16 megapixels are first reduced by `Bun.Image` itself, to at least 4 source pixels per thumb pixel. The port then finishes on the reduced pixels. Originals up to 16 MP take the exact path (about 370 MiB in the worker at most). The threshold was chosen by the lead on 2026-10-30, as the report proposed, for bounded memory on small hosts; M5.2 implements it.
- **Why:**
  - Against upstream's own thumbnails, the dimensions and content types are equal in all 150 cases (15 originals × 10 sizes). PNG, GIF and lossless WebP give identical pixels. JPEG differs by about 1/255 per channel, lossy WebP by 5–8/255, both from the decoders.
  - With the Go header and imaging's orientation, a second set of 147 cases gives the same outcome (thumb or original), dimensions and content type as upstream: EXIF orientations 1–8 in both byte orders, an XMP APP1 before and after the Exif one, a GIF whose first frame is smaller than its logical screen, and originals at and over a `PB_THUMBS_MAX_SOURCE_PIXELS` of 1,000,000 in every thumbed format.
  - It adds about 0.04 MiB to the executable (the ported TypeScript). `@jsquash/*` adds 0.9 MiB, fails on CMYK JPEG and differs twice as much. wasm-vips 0.0.19 adds 5 MiB and hangs under Bun 1.4.4. sharp's native addon is not embedded by `bun build --compile`.
  - With the pre-reduction, a 100x100 thumb of a 50-megapixel JPEG takes 0.24 s and 72 MiB, against upstream's 1.06 s and 238 MiB. A 1200x0 thumb takes 1.2 s and 404 MiB, against 1.05 s and 140 MiB. Without it, the exact path needs about 23 bytes per source pixel (1.1 GiB for 50 MP).
  - TIFF (no Linux decoder in `Bun.Image`) and BMP/TIFF encoding are not needed: upstream thumbs only `image/png`, `image/jpg`, `image/jpeg`, `image/gif` and `image/webp` originals.
- **Considered:** `sharp` (fast, native, not embeddable), `wasm-vips` (complete, larger, does not run under Bun 1.4.4), `@jsquash/*` codecs with the same ported resize (works, larger, less exact), `Bun.Image`'s own `linear` resize without the port (fastest, but its fill crop comes after the resize and it differs about 3× more).

## D11. Upstream's names win over iglo.\* conventions

- **Decision:** keep `pb_data`, `pb_public`, `PB_*` environment variables, upstream flags and command names.
- **Why:** drop-in replacement. Existing systemd units, scripts and backups keep working.

## D12. Accept only v0.40.x data

- **Decision:** refuse to open data that has not run all v0.41.0 system migrations; tell the user to run PocketBase v0.41.0 on it once. v0.40.x data has the same system migrations (the newest, `1778828400_normalize_indexes.go`, shipped in v0.38.1) and opens directly.
- **Why:** upstream's historical upgrade migrations (v0.22 → v0.23 and later) are large, one-off and well tested upstream. Porting them adds risk for no lasting value.

## D13. No Effect, plain TypeScript

- **Decision:** plain async TypeScript with small explicit helpers, as in iglo.email.
- **Why:** the port translates Go code, which maps directly to plain TypeScript. A second paradigm would make the port and its review slower.

## D14. `json` values are raw text

- **Decision:** values of `json` fields, `_params.value` and collection `fields`/`options` JSON are kept as raw text and only re-serialized when changed.
- **Why:** upstream keeps raw JSON (`types.JSONRaw`). `JSON.parse` loses precision above 2^53 and moves integer-like keys first, which would silently change user data and API output.

## D15. Source data is plain v0.40.x

Decided 2026-10-27, after reading a production backup.

- **Decision:** the first data to be moved is treated as standard PocketBase v0.40.x data: the stock binary, no `pb_hooks`, no custom Go build, files on local storage, backups uploaded to S3.
- **Checked in the backup:** all v0.41.0 system migrations are recorded (the newest is `1778828400_normalize_indexes.go`); `s3.enabled` is false and files are under `storage/`; `backups.s3.enabled` is true with a weekly schedule.
- **`pb_migrations` rows:** the data also records 58 `*.js` migrations. Upstream's dashboard wrote them automatically on every schema change (`--automigrate`); nobody wrote them by hand. They are not needed to run: the schema itself lives in `_collections` and the tables. iglo.base keeps the rows. Since D23 it also runs `pb_migrations` and writes migration files on schema changes, as upstream (the original text said it ignored them, per D5).
- **Consequence:** S3 backups are tested early in M5, before S3 file storage.

## D16. Upstream releases after v0.41.0: fixes only, by hand

Decided 2026-10-27.

- **Decision:** review each upstream release by hand. Port security fixes and bug fixes that do not change the data format or the API. Data-format and API changes are not followed in 1.x; following them would be a new compatibility target and a new major version.
- **Why:** the compatibility contracts are fixed to v0.41.0. Following upstream automatically is impossible across languages (D1), and following its format changes would break rollback to v0.41.0.
- **Consequence:** apps that upgrade their SDKs past the v0.41 era may expect newer server behavior. That is checked per app, not followed by default.

## D17. Dashboard branding: iglo.base only

Decided 2026-10-27.

- **Decision:** the dashboard shows only iglo.base: name, logo, page title and footer. No "PocketBase-compatible" label or PocketBase link in the dashboard. Its documentation links point to iglo.base's own documentation ([Open questions](11-open-questions.md) has where it lives).
- **Why:** users see one product. Credit to PocketBase stays where the license requires it (`LICENSE`) and in the README and docs.
- **Consequence:** the documentation pages the dashboard links to must exist by 1.0.

## D18. Release platforms

Decided 2026-10-27.

- **Decision:** release binaries for linux-x64, linux-arm64 and darwin-arm64 only. Amended by [D24](#d24-mvp-targets-linux-x64-only): the MVP shipped linux-x64 only; linux-arm64 and darwin-arm64 followed in P.2 ([D34](#d34-macos-sqlite-built-embedded-and-loaded-arm64-and-darwin-releases)); amended again by [D35](#d35-linux-only): Linux only, darwin-arm64 dropped.
- **Why:** these are the platforms iglo.\* projects ship and deployments use. Windows needs extra work (no `sendmail`, restart by re-exec, file locking during restore) for no current user. Upstream's other targets (Windows, FreeBSD, 32-bit ARM and others) are dropped.

## D19. Drop the `update` command

Decided 2026-10-27.

- **Decision:** iglo.base has no `update` command. `plugins/ghupdate` is not ported.
- **Why:** deployments run iglo.base inside a container image that is rebuilt on every deploy, so a binary that replaces itself does nothing useful. Dropping it removes a network feature and a release-download path.
- **Consequence:** this is the one removal beyond the extension surface. Scripts that call `pocketbase update` change to rebuilding the image with a new iglo.base release.

## D20. Rehearse the cutover on a staging copy of production data

Decided 2026-10-27.

- **Decision:** compatibility is proven by upstream's test suite and the differential suite (D6). In addition, a copy of a real production backup is used locally in M7 to rehearse the move to iglo.base and the rollback to PocketBase v0.41.0. The first instance runs locally.
- **Handling:** the copy is production data. It is kept outside the repository and never committed, quoted or uploaded. Before either server is started on it, the copy's settings are changed so nothing leaves the machine: scheduled backups off, backup S3 upload off, SMTP pointed at Mailpit. Backups are never uploaded to the bucket the production settings name. If an S3 run is needed, the owner provides a separate test bucket; otherwise the local S3 test server is used.
- **Why:** real data catches field and rule combinations no fixture has. Production settings also schedule outbound work (S3 uploads, email) that a local run must not trigger.

## D21. Baseline moved from v0.40.6 to v0.41.0

Decided 2026-10-27, before any code.

- **Decision:** port PocketBase v0.41.0 (`f6baa0c43f379de21cd806de97ad6a2b8ca97b83`, 2026-10-26) instead of v0.40.6. Source: `https://ganigeorgiev.com/git/pocketbase/pocketbase`, tag `v0.41.0`.
- **Checked:** the 11 commits between the tags change no system migration (comments only) and no REST endpoint, field or status code. The fexpr, dbx and ozzo-validation bumps only change their import paths to the new host. What changed for iglo.base:
  - `PB_THUMBS_MAX_SOURCE_PIXELS` defaults to `100 << 20` (104,857,600) instead of `250 << 20`;
  - mail: SMTP no longer sets an empty HTML part; `sendmail` sends `text/plain` when there is no HTML, adds custom headers and a random `Message-ID`;
  - the `serve` banner uses `>` lines instead of tree characters;
  - the dashboard dropped dprint from its build and has small UI fixes.
  The rest (module move, `Event.Extra`, `ServeEvent.StartBannerFunc`, goja and JS VM types) belongs to the extension surface and is not ported.
- **Why:** it is the current upstream release, so the port starts current at no format cost. Data written by v0.40.x opens unchanged, and rollback works to v0.41.0 or v0.40.x.

## D22. Requests are normalized by `Bun.serve`

Decided by agents on 2026-10-27, for owner review (M0.3, [PR #3](https://github.com/iglo-tech/iglo.base/pull/3)).

- **Context:** `Bun.serve` hands the handler a parsed `Request`, not the raw request line and header list. Three things are already normalized by then, and none can be recovered:
  - `.` and `..` path segments, including percent-encoded `%2e%2e`, are resolved. Upstream's Go `ServeMux` answers such paths with a `307` redirect to the cleaned path, and does not treat `%2e%2e` as a dot segment (`/x/%2e%2e/api/health` is a 404 upstream).
  - `\` in the path becomes `/` (WHATWG URL parsing). Upstream treats it as an ordinary character, so `/api\health` is a 404 `File not found.` upstream.
  - Repeated request header lines are joined into one value with `", "`. Upstream's request info (`@request.headers.*` in rules) takes the first line only.
- **Decision:** keep `Bun.serve` (AGENTS.md stack) and accept these differences: iglo.base answers the normalized path, and sees a repeated header as the joined value. Recorded in [API compatibility](04-api-compatibility.md#deliberate-differences) and checked in `test/differential/router.test.ts` where HTTP can observe them.
- **Why:** the alternative, serving through Bun's `node:http` to see the raw request, changes the HTTP stack for every request to match inputs that SDKs and browsers do not send (they normalize URLs and do not repeat these headers). The normalized path still goes through the same route matching, rules and auth, so no check is skipped. A joined header value grants nothing a client could not already send as a single header. `pb_public` file serving (M5.7) must stay inside its root either way.
- **For later tasks:** M5.7 (trusted proxy `RealIP`) must decide how a joined value of a single-address header such as `X-Real-IP` is read, and record it here.
- **RealIP (M5.7):** upstream reads the last line of a trusted proxy header. Bun 1.4.4 gives no access to the separate lines (`Headers.getAll` supports only `Set-Cookie`), so RealIP reads the joined value as one comma-separated list. The rightmost valid IP (the default) is the same as upstream's, unless the last line is empty (upstream then tries the next header). With `useLeftmostIP`, the leftmost valid IP of the first line is used, where upstream uses the leftmost of the last line. Proxies append to one line (nginx `$proxy_add_x_forwarded_for`, Cloudflare and Fly set their own header once), and the leftmost IP of such a header is client-controlled either way, which upstream's setting description warns about. Recorded in the repeated-header row of [API compatibility](04-api-compatibility.md#deliberate-differences); `test/app/event-request.test.ts` checks it.
- **Revisit:** if a later `Bun.serve` exposes the raw request target and header lines, match upstream and remove the rows.

## D23. JavaScript migrations are supported

Decided by the owner on 2026-10-28.

- **Decision:** support upstream's JavaScript migrations: `pb_migrations/*.js` applied at startup and recorded in `_migrations`, the `migrate` command (`up`, `down`, `create`, `collections`, `history-sync`), `--migrationsDir` and `--automigrate`, with the globals upstream gives migration files ([Scope](01-scope.md#kept-javascript-migrations)). `pb_hooks` stays removed (D5).
- **Why:** the owner asked for it: only `pb_hooks` was meant to go. Existing deployments keep their migration workflow, and the 58 recorded `*.js` migrations in the source data (D15) stay meaningful.
- **How:** migration files are run by Bun itself, each in its own `node:vm` context, so no JS VM is embedded. The globals are thin bindings over the internal modules (collections, records, fields, db, security), which stay internal; the bindings are the only surface, and only migration files see them.
- **Consequence:** task M3.7 ported `plugins/migratecmd` and the migration bindings from `plugins/jsvm`.

- **Amended by [D40](#d40-schema-as-code)** (2026-11-09): TypeScript data migrations next to a schema file run after these, in the same startup transaction.

## D24. MVP targets Linux x64 only

Decided by the owner on 2026-10-28. Amended by [D35](#d35-linux-only): darwin-arm64 dropped; releases are Linux only.

- **Decision:** the MVP (1.0) is built, tested and released for linux-x64 only. CI runs one Linux x64 job (`bun run check` and `bun run test:reference`); the macOS job is removed. macOS (darwin-arm64) and linux-arm64 builds, the bundled SQLite for macOS (`Database.setCustomSQLite`) and macOS CI move to after 1.0 (task P.2).
- **Why:** the owner wants a working MVP for x86 Linux first, with a lean CI, and no time spent on other platforms until then.
- **Consequence:** (done in P.2, [D34](#d34-macos-sqlite-built-embedded-and-loaded-arm64-and-darwin-releases)) workers, fixers and the council do not investigate or fix macOS-only behavior before 1.0. Code that already handles macOS (for example `legacy_alter_table=OFF`, read-only WAL fixtures) stays. Amends D18.


## D25. One independent reviewer, local verification only

Decided by the owner on 2026-10-29. Amended on 2026-11-01 (findings and approvals backed by probes) and 2026-11-07 (the lead and the reviewer only judge).

- **Decision:** each PR is reviewed by one independent reviewer, always a fresh agent that did not work on the change. The council is the lead and that reviewer: a PR merges when both agree, that is, the reviewer approves the head, or the lead and the reviewer agree that every remaining finding is out of scope (logged in the hardening backlog in `docs/status.md`). The lead and the reviewer only judge; coding, small fixes included, goes to workers and fixers. The reviewer backs findings with probes, and an approval says what was probed. Verification is local: the worker, fixer and reviewer run `bun run check` and `bun run test:reference` on this host. CI is not a merge gate and runs only on demand (`workflow_dispatch`).
- **Why:** one of the two council members approved almost every head (about 38 approvals and 13 change requests over PRs #1–#28) while the other raised most findings, so the second review added little. For the same reason findings and approvals must be backed by probes. CI repeated the local runs on the same single environment and only added waiting.
- **Consequence:** replaces the two-member council in the [work plan](12-work-plan.md) and the [runbook](../chief-of-staff.md). Amends D24 (CI is no longer run on every push).

## D26. Compatible results, not ported implementations

Decided by the owner on 2026-10-29.

- **Decision:** the API contract is about results for the requests real clients send (the SDKs, the dashboard, browsers, ordinary HTTP tools): the same status codes, bodies, error texts, headers and stored data as upstream. It is not a requirement to port upstream's or Go's implementation. Code ports upstream logic where the result depends on it (rules and filters, field validation and normalization, token formats, bcrypt, Go regexp semantics for stored patterns, the data format) and uses Bun and Web platform APIs elsewhere when they give the same results for those requests.
- **Exotic input:** malformed or hand-crafted transport input that no normal client produces (unusual multipart encodings, chunked bodies placed at the exact body limit, escapes split at internal read-buffer boundaries, integer arguments at int64 overflow, and similar) must be handled safely: no crash, no corrupted or partial data, no security or rule bypass, bounded memory. Its exact status code and error text may differ from upstream. Such differences are not review blockers; the reviewer reports them as backlog items, and they are listed in the hardening backlog in `docs/status.md`.
- **Never relaxed:** the data contract (anything written to or read from `pb_data`), access rules and auth, and the results of requests a normal client sends.
- **Consequence:** reviewers must name the realistic client and request behind a blocking finding. Existing ports of Go standard library code stay unless they cost performance; M7.1 may replace them with native APIs (for example multipart parsing with Bun's `formData()` plus part-count and size checks) while the differential suite stays green. A class row is added to the deliberate differences in [API compatibility](04-api-compatibility.md).

## D27. Follow-ups from the M0.8 spikes

Decided by agents on 2026-10-29, for owner review (M0.8 spikes, reports [multipart](../perf/M0.8-multipart.md), [SSE](../perf/M0.8-sse.md), [bcrypt](../perf/M0.8-bcrypt.md)).

- **Multipart (M3.2):** port Go's `ReadForm` spill: file part bytes beyond 16 MiB per request go to a temporary file, the record gets a `Bun.file`-backed `File`, and the temporary files are removed when the request ends. M3.2 re-measures with `scripts/spikes/M0.8/multipart.ts`.
- **Realtime (M5.1):** the idle timeout is turned off on the realtime request only (Bun's 10 s default closed all idle streams), upstream's 5-minute idle and 30-minute maximum timers are ported, and queued bytes are counted per client. A client whose unsent queue exceeds 8 MiB is closed; upstream never drops such a client, so M5.1 adds this as a deliberate difference in [API compatibility](04-api-compatibility.md) (bounded memory, D26).
- **bcrypt (M7.1):** hashing and verification move off the event loop (for example a worker pool), because eight concurrent cost-12 sign-ins block every other request for about 1.9 s. Results are unchanged (158 cross-server checks matched); this is performance only.
- **Request cap:** `Bun.serve`'s 128 MiB `maxRequestBodySize` is lifted (merged in M0.8); the body limit middleware decides, as upstream.

## D28. A batch runs synchronously in one write transaction

Decided by agents on 2026-10-30, for owner review (M3.3 brief).

- **Decision:** `POST /api/batch` has two phases. Before the transaction, everything asynchronous runs: reading and binding the body, reading uploaded files (first bytes, spill per D27), building each item's request and request info. Then one `runInTransaction` runs all items synchronously on `txApp`, where reads already stay on the transaction's connection (D8). The record create, update and delete handlers keep one implementation of their rule and save steps, with the reads behind a small seam: the read pool on the routes, the transaction's builders in a batch. The lead does not prescribe the seam's form, but rule logic is never copied into a second path.
- **Why:** D8 keeps transactions synchronous on the single write connection. An `await` inside an open transaction would let other requests' writes join it, and queueing every write behind an async gate would change every write path. A batch's items must see each other's uncommitted writes, so they cannot read through the pool.
- **Costs:** the event loop is blocked while a batch runs, bounded by `batch.maxRequests` and the items' work, and upstream's `batch.timeout` cannot interrupt a running item. The deadline is checked between items and before commit: past it the batch rolls back with upstream's error, but late. This goes into the deliberate differences.

## D30. No TLS in the app

Direction from the owner on 2026-11-02.

- **Decision:** iglo.base serves plain HTTP only. Upstream's automatic HTTPS (`serve example.com`, `--https`, autocert with Let's Encrypt) is not ported; TLS is terminated by the reverse proxy in front of iglo.base. `serve` with `--https` or domain arguments fails before `pb_data` is opened, with a message that names [01-scope.md](01-scope.md#removed-automatic-https). Task M6.3 is dropped, and the `acme-client` dependency is removed from the design.
- **Why:** certificate handling is the reverse proxy's role in the deployments iglo.base targets; it keeps an ACME client, a certificate cache and a second listener out of the app.
- **Consequence:** listed in [01-scope.md](01-scope.md#removed-automatic-https) and the deliberate differences of [04-api-compatibility.md](04-api-compatibility.md). The `--https` flag stays parsed, so its use gets this error instead of "unknown flag". Upstream's `.autocert_cache` is left alone and stays excluded from backups.

## D31. The request log batches are written off the main thread

Decided by agents on 2026-11-03, for owner review (M7.1a profile, [report](../perf/M7.1a-profile.md)).

- **Decision:** the `BatchHandler`'s batch insert into `_logs` runs on one dedicated Bun worker with its own read-write connection to `auxiliary.db` and upstream's pragmas. The main thread only queues log objects and posts each batch; the 3 s tick, the 200-log batch, the level and size rules, the flush when the app stops and the rows written stay as they are. This amends D8: `auxiliary.db` has two writers (the main thread for log deletion, `VACUUM`, backups and restore, and the log writer for inserts), serialized by SQLite's lock with `busy_timeout` and the existing lock retry; a batch waits for a lock the main thread holds and is retried up to 12 times (about two minutes of a held lock), after which it is dropped, as is a batch that fails for any other reason. Backup and restore stop the log writer (drain its queue first, for at most 60 s; after that the worker is terminated and its unwritten batches dropped, P.10a) before they read or replace the files, and start it again after, so neither sees a half-written batch or an open connection to a replaced file.
- **Why:** the M7.1a profile puts the log write at 39% of the main thread on `/api/health` and the largest single cost on create; with it gone, health went 2.6–4.2× and create +47%. Upstream writes the batch from a goroutine too.
- **Consequence:** one more build entry point (the worker file) in `package.json` `build`; a few MiB of RSS for the worker. Logs reach `/api/logs` after the batch commits, as now; tests that read logs must wait for the flush as they do today.

## D32. An agent runs the cutover rehearsal on the staging copy

Direction from the owner on 2026-11-05.

- **Decision:** M7.4 is run by a worker agent on the staging copy in `~/iglo.base-staging` (the production backup of 2026-10-25), not with the owner at the keyboard. This amends the work plan's "M7.4 waits for the owner" and D20's "with the owner"; everything else in D20 holds. Production uses no `pb_hooks` and only auto-generated `pb_migrations` (owner, 2026-11-05).
- **Handling:** the worker works on copies under `~/iglo.base-staging/` and never changes the original zip. Before either server starts, the copy's settings are changed in the database so nothing leaves the machine (SMTP off, scheduled backups off, backup S3 off, file-storage S3 off), and both servers and every probe run inside a network namespace with no network (`unshare -rn`, loopback only). Nothing from the copy (names, ids, emails, values, schema) goes into the repository, a PR, a commit or a thread reply; the detailed report stays in `~/iglo.base-staging/`, and the repository gets only the generic runbook and counts.
- **Why:** the owner prefers not to spend time on it; the network namespace makes a missed setting harmless.


## D33. The Docker image wraps the release executable

Task P.1, after v1.0.0 shipped.

- **Decision:** `ghcr.io/iglo-tech/iglo.base:<version>` (and `:latest` only when the tag is the repository's latest published release) is a linux/amd64 image built by `.github/workflows/docker.yml` when a release is published, or by hand for an existing tag. The workflow downloads the release's `iglo-base_<version>_linux_amd64.zip` and `SHA256SUMS`, verifies the checksum and the `Dockerfile` copies the executable in; nothing is built from source. The base is `gcr.io/distroless/base-debian13:nonroot`, pinned by digest: the executable links only libc, libm, libdl and libpthread, and that image adds CA certificates and tzdata (SMTP, S3 and OAuth2 over TLS) with no shell or package manager. It runs as uid/gid 65532, with `/pb_data` and `/pb_migrations` as volumes, the executable at `/iglo-base` with working directory `/` (so the "next to the executable" defaults are `/pb_data`, `/pb_public`, `/pb_migrations` for serve and every CLI command), as PID 1 (SIGTERM reaches it), and `serve --http 0.0.0.0:8090` as the default command.
- **Why:** the release stays the single source of truth, so the image holds the bytes that were reviewed and checksummed. Distroless base is the smallest glibc image with certificates; a debian slim image adds a shell and package tooling that nothing needs. ghcr.io needs no secrets beyond `GITHUB_TOKEN`.
- **Consequence:** the digest is bumped by hand (Renovate may take it over later). Docker Hub and macOS images are out of scope; the linux/arm64 image came with [D34](#d34-macos-sqlite-built-embedded-and-loaded-arm64-and-darwin-releases). Amends D3's "post-MVP" note.

## D34. macOS SQLite: built, embedded and loaded; arm64 and darwin releases

> History. The macOS parts (the darwin release, the bundled SQLite, `check-macos`) were removed by [D35](#d35-linux-only); the linux-arm64 release and the multi-arch image stay.

Task P.2, after v1.0.0 shipped. Completes D24's post-1.0 part and amends [D33](#d33-the-docker-image-wraps-the-release-executable)'s "linux/amd64".

- **Decision:** every release also ships `iglo-base_<version>_linux_arm64.zip` and `iglo-base_<version>_darwin_arm64.zip`, next to the linux_amd64 one, with one `SHA256SUMS` for all three. Each is built (`bun build --compile`, same entry points and flags; `IGLO_TARGET` can cross-target) and smoke-tested by `release.yml` on a runner of its own platform (`ubuntu-latest`, `ubuntu-24.04-arm`, `macos-15`); only linux-x64 runs `bun run check` there. The on-demand `ci.yml` has a job per extra platform (`check-linux-arm64`, `check-macos`) running `bun run check` and `bun run test:reference` natively. The Docker image is one linux/amd64 + linux/arm64 manifest; `docker.yml` smoke-tests each image on a runner of its architecture before pushing, and the `Dockerfile` copies `${TARGETARCH}/iglo-base`. Windows, darwin-x64, signing and notarization stay out ([D18](#d18-release-platforms)).
- **macOS SQLite.** `bun:sqlite` on macOS uses the system library, which differs by macOS version (version, compile options, `legacy_alter_table`). The darwin executable therefore carries `libsqlite3.dylib`:
  - **Built** by `scripts/build-sqlite.ts` on macOS: a shallow clone of `https://github.com/sqlite/sqlite` at tag `version-3.53.4` (the commit is checked against a constant, so a moved tag fails), `./configure && make sqlite3.c`, then `clang -dynamiclib -arch arm64 -O2` with the compile options of Bun 1.4.4's SQLite on Linux that are not SQLite defaults. The script then loads the result and fails unless `sqlite_version()`, `sqlite_source_id()` and `PRAGMA compile_options` (compiler name aside) equal `test/fixtures/sqlite-linux.json`, which was taken from Bun on Linux. Nothing is fetched from sqlite.org or any host but GitHub.
  - **Shipped** inside the executable: `src/main.ts` imports `dist/libsqlite3.dylib` as a file, as it does the dashboard pack, so `bun build --compile` embeds it and it appears in `Bun.embeddedFiles` (an extra command-line input would change the bundle's root directory and break the worker paths). `scripts/sqlite-embed.ts` makes sure the file exists before a build: on macOS it runs `scripts/build-sqlite.ts` if the library is missing; elsewhere it writes an empty placeholder, and a darwin target on another host is refused, so darwin builds happen on macOS. The release stays one file per platform (AGENTS.md).
  - **Loaded** by `src/db/sqlite-lib.ts`: on darwin the embedded bytes are written once to `~/Library/Caches/iglo-base/sqlite/libsqlite3-<SHA-256 prefix>.dylib` (`$XDG_CACHE_HOME` if set; the directory must be the current user's and not group- or world-writable; temp file plus rename; an existing file is reused only if its hash matches), then `Database.setCustomSQLite(path)` runs before the first `new Database` of every thread (Bun keeps one SQLite per process, so a worker's call may be refused; every call ends by checking that `sqlite_version()` and the source hash in `sqlite_source_id()` are the bundled release's, and that check decides; a thread whose extraction fails but finds the bundled SQLite already in use goes on, so a full disk after a purged cache cannot fail a later worker): `main.ts`, the read workers and log writer (through `src/db/connect.ts`), the backup worker, restore and the system-migration checks. If the library cannot be extracted or loaded the process stops with "cannot load the bundled SQLite library (...); iglo-base does not fall back to the system SQLite on macOS". From source (tests, development) the library is the file named by `IGLO_SQLITE_LIB`; the compiled executable ignores that variable.
- **Why:** a library next to the executable would break the one-file release and be lost when only the executable is copied; embedding keeps it for about 1.5 MB and one file write per version. A content-addressed cache path needs no cleanup and survives upgrades. The same SQLite version and options as Linux keep one behavior for filters (math, JSON, `->>`), `legacy_alter_table` and error messages on all platforms. Building from the GitHub mirror at a verified commit uses no other host. The dylib cannot be cross-compiled from Linux, hence the macOS runner. The extra platforms exist only as GitHub runners, which is why their tests are on-demand jobs; D25 (local verification) still holds for linux-x64.
- **Known differences on the new platforms** (found by the native test runs): on arm64 the GIF thumbs of `photo.gif` and the GIFs with a 600x400 first frame differ from upstream's, listed in [04-api-compatibility.md](04-api-compatibility.md#deliberate-differences) with the measurement; the differential suite allows 25 for those files on arm64 (Linux and macOS) only. `Bun.Image` on macOS decodes with the system's image library and returns the whole logical screen for a GIF whose first frame is smaller than it (the thumb was 50x38 against upstream's 50x33); `createThumb` crops the decode to the first frame, so the thumb is the same on every OS (the macOS run then showed only the arm64 difference above). A few tests read `/proc` or assume no sendmail and run on Linux only or are skipped where the host has a sendmail.
- **Consequence:** a Bun upgrade that changes SQLite on Linux fails `test/db/sqlite-lib.test.ts` until the fixture, the tag and commit and the defines in `scripts/build-sqlite.ts` follow. macOS users must clear the quarantine attribute ([releasing.md](../releasing.md)); the executable is not signed or notarized. The distroless base digest must list linux/arm64 (the arm64 smoke job fails before any push otherwise).

## D35. Linux only

Task P.9, owner direction 2026-11-06: "we should drop macOS and Windows build, just Linux x86 and arm. If someone wants to run this elsewhere, can use the source code." Amends [D18](#d18-release-platforms), [D24](#d24-mvp-targets-linux-x64-only) and [D34](#d34-macos-sqlite-built-embedded-and-loaded-arm64-and-darwin-releases).

- **Decision:** releases ship `iglo-base_<version>_linux_amd64.zip`, `iglo-base_<version>_linux_arm64.zip` and one `SHA256SUMS`, plus the linux/amd64 + linux/arm64 Docker image. There is no darwin or Windows build. Other systems run from source with Bun; that is not tested or supported. The 1.0.0 and 1.1.0 releases keep their archives, darwin included.
- **Removed:** the darwin release job, `check-macos` in `ci.yml`, the bundled macOS SQLite (`scripts/build-sqlite.ts`, `scripts/sqlite-embed.ts`, `src/db/sqlite-lib.ts` and its calls, `IGLO_SQLITE_LIB`, the `dist/libsqlite3.dylib` import, the test preload, `test/db/sqlite-lib.test.ts` and its fixture). `scripts/build.ts` accepts `bun-linux-x64` and `bun-linux-arm64` only; any other `IGLO_TARGET` is refused.
- **Kept:** code that is harmless and portable stays (`legacy_alter_table=OFF`, which matches upstream; `open` or `xdg-open` for `--open`; darwin-arm64 in `test/differential/upstream.lock` so the reference suite still runs from source on a Mac).
- **Why:** nobody uses the macOS build, and it cost a SQLite build, a runner and a platform-specific test matrix. Running from source on macOS uses Bun's own SQLite.
- **Considered:** keeping darwin-arm64 as an unsupported, untested build. Rejected: it would still need the bundled SQLite (D34) and a macOS runner for every release.
- **Consequence:** the Bun-SQLite check against Linux (D34) is gone, so a Bun upgrade that changes SQLite is no longer caught by a fixture; the Linux test suite covers the behavior.

## D36. iglo.base owns its JavaScript SDK

Tasks P.11 and P.12, owner direction 2026-11-07: "I want own the SDK, start with just copying it and adjusting to the project stack, full TypeScript coverage, auto releases on CI"; kept in this repository and published to npm (owner). Details decided by agents on 2026-11-07, for owner review.

- **Decision:** the PocketBase JavaScript SDK v0.28.1 (`ff30f71041aeb8107001bb1ac82ad56a4fbeb93c`, MIT, https://github.com/pocketbase/js-sdk, archived) is copied into `sdk/` as a Bun workspace and published to npm as `iglo.base`. It keeps the `pocketbase` package's API: the same default export `PocketBase`, named exports and runtime support (browsers, Node, Deno, Bun, React Native), but ships ES modules only (owner, 2026-11-07: "it's 2026, we are using only ESM"): the one entry point is `.`, with its types; `react-native` points to the same file. Upstream's `./cjs` and `./umd` entry points and its script-tag global are not shipped. The repository's private root package is renamed `iglo.base-server`.
- **Stack:** Bun for build (`Bun.build`), tests (`bun test`) and installs; `tsc` for type checking and declaration files; oxlint and oxfmt with the repository's settings. The SDK's source uses no Bun-only APIs, since it runs in browsers and Node too. It has no runtime dependencies.
- **Types:** strict TypeScript with the repository's compiler settings, no `any` in the SDK's source (lint error), and type tests for the public generics. Upstream's deliberately loose public shapes (for example the `RecordModel` index signature) keep their assignability for user code, each with a lint exception and a reason.
- **Versions:** independent semver starting at 1.0.0, tags `sdk-v<version>`. A merge to `main` that changes `sdk/package.json`'s version publishes that version to npm with provenance through npm trusted publishing (no token in the repository after the bootstrap), then tags it and creates a GitHub release; the initial 1.0.0 publish supports a one-time bootstrap via repository secret `NPM_TOKEN` because npm requires a package to exist before configuring a trusted publisher, after which `NPM_TOKEN` is deleted and revoked.
- **Testing:** the SDK's own unit tests (upstream's, ported to `bun test`) run in `bun run check`; the differential SDK suite (M5.8, `test/differential/sdk/`) uses the workspace SDK instead of the `pocketbase` package, so every SDK method runs against both servers.
- **Build output (P.11):** `sdk/dist/` holds `iglo-base.es.mjs`, source maps and declarations in `types/`. Upstream's `./cjs`, `./umd` and script-tag builds (including `.es.js` and deprecated `pocketbase.iife.js`) are not shipped. `tsc` emits ES2021 JavaScript first, because `Bun.build` does not lower syntax, and `Bun.build` bundles that into ESM.
- **Loose types (P.11):** the one `any` lives in `sdk/src/tools/loose.ts` as `Loose` and `LooseObject`, used by the public shapes upstream left open on purpose.
- **Why:** the owner wants a client that follows iglo.base. The SDK is a client library, not a server extension surface (D5 is unaffected); it adds a second published artifact next to the executables and the Docker image.
- **Considered:** a separate repository (rejected by the owner); the unscoped `iglo.base` (matched the project and was free on 2026-11-07; replaced on 2026-11-12, see below); a scoped `@iglo-tech/...` name (rejected on 2026-11-07 because it needs an npm organization, which the owner later chose as `iglo.tech`); GitHub Packages (consumers would need registry auth even for a public package).
- **Amended 2026-11-12 (owner):** package name `@iglo.tech/iglo.base` (owner, 2026-11-12), published under the npm organization `iglo.tech`; replaces `iglo.base`. The package is public (`publishConfig.access`). Owner decision: no npm tokens. The first publish is manual, with the owner's interactive `npm login` and `npm logout` afterwards, so the `NPM_TOKEN` bootstrap described under **Versions** is withdrawn; the trusted publisher then validates within 2 days with a throwaway prerelease. Task P.14; [releasing.md](../releasing.md#one-time-npm-setup).
- **Amended 2027-01-01 (owner):** the SDK is meant to be something else than PocketBase's. Upstream changes are ported when they help iglo.base's users, not to stay identical; better behavior may differ and is listed in `sdk/README.md`. The compatible public API stays.

## D38. SSR in the SDK

Task P.13, owner direction 2026-11-07: SSR must work out of the box with any JavaScript framework, solved in the SDK with superuser clients in memory and a user client per request resumed from the cookie, no re-authentication per request, and the user record kept in the cookie. The browser-token and server-change choices were decided by the lead on 2026-11-07 (owner: "make up your mind"), for owner review. Design: [13-ssr.md](13-ssr.md).

- **Decision:** `@iglo.tech/iglo.base/ssr` and framework adapters in the SDK package; an HttpOnly session cookie with the token and the user record; a bounded in-memory session cache (5-minute TTL, 10,000 entries by default) with sliding refresh at half the token's lifetime; browser and realtime use 15-minute tokens minted by the app server's superuser client through `impersonate`, falling back to a JavaScript-readable cookie without superuser credentials; OAuth2 by PKCE redirect or popup hand-off; Origin checks on state-changing requests.
- **Why:** every problem PocketBase lists has an SDK answer, and iglo.base's stateless tokens make refresh races harmless. The short browser token keeps the long-lived session away from page JavaScript at no server cost.
- **Considered:** a JavaScript-readable cookie for everyone (Supabase, PocketBase's advice): simpler, but any XSS steals a 7-day session; iglo.base reading the auth cookie itself: new API behavior and a CSRF surface on the server, and nothing in the design needs it; JWKS tokens: would change the token format.
- **Consequence:** a revoked session can render as signed in for up to the cache TTL; data calls are unaffected. Apps without superuser credentials get the weaker readable cookie.
- **Amended 2026-11-12 (owner):** package name `@iglo.tech/iglo.base` (owner, 2026-11-12), published under the npm organization `iglo.tech`; replaces `iglo.base`. The import paths are `@iglo.tech/iglo.base/ssr` and the subpaths under it (for example `@iglo.tech/iglo.base/ssr/browser`), in place of `iglo.base/ssr`. Task P.14.

## D40. Schema as code

Tasks S.1–S.6 ([#76](https://github.com/iglo-tech/iglo.base/issues/76)–[#81](https://github.com/iglo-tech/iglo.base/issues/81)), owner direction 2026-11-06 (the issues) and 2026-11-09 (built on `develop`, released when all six are merged). Amends [D23](#d23-javascript-migrations-are-supported) and [D5](#d5-no-extension-surface) as described below.

- **Goal:** the database schema lives in the app's repository as one file, as in Convex, so one agent can change the schema, the data and the types in one commit, while the database stays a separate server. The file and migrations are applied at startup, and in development mode also when the file changes on a running server; iglo.base is not built for live migrations of very large data sets.
- **Source of truth:** `iglo.schema.json` in the app's repository, with a `$schema` URL to a JSON Schema published with each release. It lists collections, fields, rules, indexes, auth options and view queries, keyed by name and without ids; a relation names its target collection. Extra keys for the type generator only: `tsType` on `json` fields and `description` anywhere.
  - **Ids:** iglo.base keeps the ids already in the database. New collections and fields get their ids as the dashboard gives them (a collection or field saved with an empty id: `pbc_<crc32(type+name)>` or `<type><crc32(name)>`, with a number added on a collision), so ids are the same across environments and the stored result equals what the dashboard produces.
  - **System collections** (`_superusers`, `_externalAuths`, `_mfas`, `_otps`, `_authOrigins`) are never dropped. One left out of the file means upstream's default for it; `schema pull` writes one only when it differs from that default, so pull then apply is a round trip. System fields are implied. `users` is not a system collection.
  - **No secrets in the file:** the auth collections' token `secret` values and the whole OAuth2 `providers` list (it holds `clientSecret`) are never written by `schema pull` and are not read from the file; an apply keeps what the database has and creates new token secrets as the dashboard does. OAuth2 providers are set in the dashboard in development, and in production (where collection writes are locked, D41) by a JavaScript migration in `pb_migrations` (D23), which reads the secrets with `$os.getenv`; possibly in the file later, with secrets from environment variables.
- **Migrations change data, not structure.** They are TypeScript files that Bun runs, forward only; the structure comes from the schema file. Renames of fields and collections are declared in a migration file and run as real renames, so the data stays. Applied files are recorded in `_migrations` as `@schema/<file name>`, a name no `pb_migrations` file can produce (D23 records bare file names, `.ts` included), as PocketBase records its own migration files; these rows belong to the user's migration files, as D23's do, so D4 holds (S.5 checks on the v0.41.0 binary that PocketBase starts with rows whose files it does not have, and records the result here). `migrate history-sync` never deletes a `@schema/` row, so data migrations never run twice, and treats every other row as upstream does (S.5). The TypeScript migrations directory defaults to `migrations/` next to the schema file and is set with `--schemaMigrationsDir`; `--migrationsDir` keeps its upstream meaning (`pb_migrations`). `up` is synchronous, like D23's migrations, because the write transaction is (D8); an `up` that returns a thenable fails the apply. It has no network access (mail, S3, OAuth2), because no network call may run inside a write transaction, and the record helpers take no file uploads, because files written in a transaction that rolls back would stay in storage.
- **Apply order.** First, outside any transaction: compute the plan; if nothing would change and no migration is pending, stop here (no backup, no record check). Otherwise back up `pb_data` with the existing backups code (`pre-schema-<UTC time>.zip`, to the configured backup storage, local or S3) and refuse to start if the backup fails; S.3 sets the retention of these backups (`backups.cronMaxKeep` prunes only automatic ones) and the disk-space error. Then, in one write transaction:
  1. pending JavaScript migrations from `pb_migrations` (D23), which may still change structure, as in an existing PocketBase deployment that adopts `--schema`; the file is compared with the state they leave;
  2. declared renames of collections and fields. Stored rules and indexes that name a renamed or removed field, or a renamed collection (`@collection.<old name>`), are cleared first (rules to superuser-only, the index dropped) and set from the file in step 6; no request sees this state, since nothing is served during the transaction. `schema plan` lists the settings rate-limit rules that a collection rename changes;
  3. drop the SQL views of the view collections that the file changes or that read a changed collection, keeping their `_collections` rows and ids;
  4. widen: add collections and fields, keep the old ones;
  5. pending TypeScript migrations;
  6. narrow: new constraints, rules, options and indexes from the file, for every collection except views (a view save rebuilds its SQL view); drop what the file no longer has;
  7. recreate those SQL views and re-save their view collections with the file's query, rules and options, keeping their ids;
  8. check every record against the final schema;
  9. commit, or roll back, report and exit nonzero, leaving the database as it was.

  `schema plan` runs the transaction and rolls back; on a live database it holds the write lock for that time, which its docs say (S.3 may plan on a copy instead). Dropping a field or collection that holds data is refused without a declared rename or `--allow-data-loss`. The apply runs on every bootstrap of `serve`, including the restart after a restore, so restored data gets the file's schema; a failed apply then leaves the server down.
- **Types** are generated from the applied schema (so view collections get their resolved fields) for the `iglo.base` SDK ([D36](#d36-iglobase-owns-its-javascript-sdk)) and its SSR clients ([D38](#d38-ssr-in-the-sdk)); since the SDK keeps the `pocketbase` package's API, they work with that package too.
- **Modes:** `serve --mode dev|prod`, default `dev` (owner, 2026-11-12), with or without `--schema`. Without `--schema` nothing changes. A production deployment passes `--mode prod`; the docs say so wherever they show `--schema`. In development, schema changes made in the dashboard or the collections API are written back to the file (and the types), and editing the file or adding a migration file applies them on the running server with the same steps, but without the backup; a failed apply changes nothing and is shown in the terminal. The server ignores a file change whose content equals what it last wrote or applied, so its own write-back never re-applies. `--automigrate` is off while `--schema` is set. In production the schema is applied at startup and then locked: collection and settings writes answer `403`, a deliberate API difference recorded as D41 by S.6.
- **Compatibility:** the data contract is unchanged; collections are stored exactly as the dashboard stores them, so PocketBase v0.41.0 opens the data after an apply. The API is unchanged except the production lock (D41). The `schema` command, `--schema`, `--mode` and the related flags are additions beyond PocketBase, listed in [01-scope.md](01-scope.md#added-schema-as-code).
- **Not an extension surface (D5):** the server reads a data file; the only user code it runs is migration files, which D23 already allows. TypeScript migrations get typed record helpers (`records`, `findFirst`, `findById`, `create`, `update`, `delete`, `sql`) that save through the API's validation, in place of D23's upstream bindings; they run only inside the apply transaction (at startup, or on a file change in development), never on a request.
- **Not covered:** live (online) migrations, down migrations, settings in the schema file (possible later, without secrets).
- **Why:** collections edited in a dashboard drift from the app's code, and PocketBase's generated migrations hold ids and full collection dumps that agents and reviewers cannot read. One readable file plus data-only migrations keeps the schema reviewable in `git diff`, and one transaction with a final check makes a bad deploy refuse to start instead of half-applying.
- **Considered:** PocketBase's collections import JSON as the file format (ids everywhere, arrays that reorder in diffs, relations by id); keeping `--automigrate` files as the source of truth (they record changes, not the resulting schema); applying changes on a running production server (live migrations need online backfills and are out of scope; development mode re-applies only on local data); a schema in TypeScript instead of JSON (needs the server to run user code to read it).
- **Consequence:** an apply that changes something reads every record once to check it, so it grows with the data; S.3 measures it. A failed apply leaves the server down until the file or a migration is fixed, by design.
- **Amended 2026-11-13: a dry run before the backup; retention also after a failed apply.** Before the backup, the apply runs its whole transaction as `schema plan` does, and rolls it back. When that dry run fails, the report is printed and the start fails with no backup, so a restart loop makes no backups (the first version made one per start and filled the disk). A dry run that passes is followed by the backup, and the retention (the three newest `pre-schema-*` backups) runs after every apply that made one, successful or failed: at most three exist once the apply returns. Backup names carry milliseconds (`pre-schema-20261113T172429.123Z.zip`); when a backup of that name already exists, the time moves on by a millisecond, so no backup is replaced. The steps of the transaction are as above, with three details that the review of S.3 found: step 3 also drops the SQL views of the removed view collections (a removed view may read a column or a view that the transaction drops); step 6 deletes the removed collections after the collections that relate to them (a cycle of relations is cut first); and an implied auth index that the file lists is compared by definition, as the stored index, and is not an added index.
- **Checked 2026-11-13 (S.5): PocketBase v0.41.0 opens `@schema/` rows whose files it does not have.** On the pinned v0.41.0 binary, a copy of a data directory with two `@schema/` rows (`@schema/20261113_add_title.ts`, `@schema/20261114_rename.ts`) starts, answers `GET /api/health` with 200, and runs `migrate up` ("No new migrations to apply"); the rows stay. The differential test `test/differential/schema/migrations.test.ts` repeats this on a copy of iglo.base's data, with the stored records and the renamed field read back through upstream's API. Nothing upstream refuses the rows, so the `@schema/` name stays.
- **Amended 2026-11-14 (S.5 review round 1): with any declared rename, all rules and non-implied indexes are cleared, not only those naming the renamed names.** Step 2 sets every stored rule of the non-view, non-system collections to null and drops every index except the implied auth ones (`tokenKey`, `email`); step 6 sets them from the file, as before. The renames then run file by file in name order, each against the names the earlier files left, and every view is created again (steps 3 and 7). Without a declared rename nothing changes. The reason: a stored rule or index can name a renamed name in forms that the apply cannot list (relation paths, back relations, aliases, expression and partial indexes), and the save of any collection validates them. Measured on 10,000 records in [S.5-migrations](../perf/S.5-migrations.md).

- **Amended 2026-11-14 (S.5 review round 2): the views go first, the auth references are cleared, system indexes are kept.** With a declared rename, every SQL view is dropped before step 2, since SQLite refuses to rename a column that a view over a view reads through another view. The identity fields of an auth collection are set to `["email"]` and its MFA rule to `""`, since either can name a renamed field and is validated on save. A system collection keeps its own indexes, since upstream requires some of them (the unique index on the system fields of `_externalAuths`); it loses only an index that names a renamed field (a custom field of `_superusers`). Step 6 sets all of them from the file. `schema plan` shows the changes against the stored state before step 2, so an unchanged rule or option is not listed and an index the file keeps is listed as `index rebuilt`.
- **Amended 2026-11-14 (S.8 review round 1): the views of the file are created before the TypeScript migrations and dropped after them, and the removed views go in step 7.** The steps of the transaction are now: 1. the pending JavaScript migrations; 2. the renames; 3. the changes, the data-loss guard, the SQL views that the changes affect and the removed views dropped; 4. widen: new collections with their plain fields, and the new plain fields of the existing ones; 5. widen: the new relation fields, then the SQL views of the file, created so that step 5a can read them; 5a. the TypeScript migrations, then those views dropped again; 6. narrow: the new and changed collections in full, and after each save the views of step 5 and the removed views dropped again (a save re-saves the views whose fields it changed, and SQLite refuses to drop a column that a view reads); 7. the views of the file created again, each after the views its query reads; then the removed views; then the removed collections, each after the collections that relate to them; 8. the record check; 9. commit, or roll back. A new view over a new view, or a removed view, failed the start before, because a collection's delete saves every view again and the view it reads was not in the database yet.
- **Amended 2026-11-14 (S.8 review round 2): the removed views go in dependency order.** In step 7 each removed view goes before the removed views it reads (a view that no other removed view reads goes first), not in name order. A delete saves every remaining view again, so the removed views that another removed view reads are created again first, innermost first. A removed chain whose inner view reads a field or collection that the same file removes or renames is still refused by the start, with the database unchanged: the views go in one start and the field or collection in the next.
- **Amended 2026-11-14 (S.6 review round 1): a file that leaves providers out gets none from the database, the watch follows the migrations directory, and a re-apply follows the content.** A write-back, or a `schema pull` over an existing file, writes providers only for a collection whose providers the file already lists; otherwise it leaves them out, so the database keeps them and the start needs no variable. A plain `schema pull` with no file keeps the generated references and their note. A re-apply runs when the schema text or a TypeScript migration's content changes (a content hash), a failed content is reported once, and other changes in those directories are ignored. A migrations directory made after the start is watched through its parent. A TypeScript migration is loaded from a bundle of its own text: Bun caches a module by its path and ignores a query string on a file, so a fix in place would load the old version. A dashboard change made while a file edit is pending is replaced by the file when it applies, and the terminal says so.
- **Amended 2026-11-13 (S.6, owner direction): OAuth2 providers may be in the file, with their secrets as environment references.** An auth collection's `oauth2.providers` may list the providers, so that its whole setup lives in the file, with no JavaScript migration. Every secret key holds a reference, `{"env": "NAME"}`, which is read from the process environment when the apply or the plan runs; a plain secret is refused. Upstream v0.41.0 has one secret key, `clientSecret`. The other keys (the ids, URLs, display name, PKCE flag and extra map) may be a value or a reference. A variable that is not set fails `schema plan` and the start, and the message names it; no value is written to the file, the logs or a report. The plan reports a changed secret by its key ("github: clientSecret changed"). `schema pull` and the development write-back write references: a provider the file already lists keeps its references, and a new one gets generated names (`USERS_GITHUB_CLIENT_SECRET`), which the terminal lists. A file that leaves `providers` out keeps the stored providers, as before. Token secrets stay out of the file. Built in S.6 ([design](14-schema.md#modes-and-providers-s6)).

## D41. Production mode: the file locks the schema and settings

Owner direction 2026-11-12 (the `--mode` flag) and 2026-11-13 (the lock, the write-back and the OAuth2 references); built in S.6 ([#81](https://github.com/iglo-tech/iglo.base/issues/81)). Choices the agents made for owner review are marked.

- **Modes:** `serve --mode dev|prod`, default `dev`. Without `--schema`, neither mode changes anything: the server is upstream's and the differential suite runs unchanged in both.
- **Production (`--mode prod --schema`):** the file is applied at startup as in D40, and then the schema is locked. Collection create, update, delete and import, and `PATCH /api/settings`, answer `403` in upstream's error format, with the message "The schema and settings are managed by the schema file (production mode, --mode prod): change the collections in the schema file and restart the server. Change the settings with a JavaScript migration in pb_migrations (app.settings(), then app.save) and restart the server." Superusers get the `403` too. Records, auth, files, backups (restore included), logs and the other endpoints work as in upstream. A restore restarts the process, and the start applies the file again. The file and migrations directory are not watched.
- **Development (`--mode dev --schema`):** a collection change through the dashboard or the collections API is written back to the file, and to `--types` when given, within one second. The file's edits and new TypeScript migration files are applied while the server runs, with the steps of the start but no backup; a failed apply prints its report, changes nothing, and the server keeps the old schema. The server does not apply what it wrote itself. *(Agents, 2026-11-14, for owner review: a write-back does not overwrite file edits that are not applied yet; it prints that the dashboard change to the collection will be replaced by the pending file edit, since the file is the source of truth.)*
- **Dashboard:** in production the collection and settings screens are read-only: the collection edit controls are hidden, the settings forms are inert, and a notice names the file. The screens learn the lock from `schemaLocked` in the superuser health check, which the server gives only in production with a schema (`ui/src/base/schemaLock.js`, `ui/PATCHES.md`).
- **Invalidating the tokens:** "Invalidate all previously issued tokens" is a collection update, so in production it is a JavaScript migration in `pb_migrations`, which sets a new `authToken.secret` and saves the collection. The operations guide has it. *(Agents, 2026-11-14, for owner review.)*
- **Settings:** the settings change the same way: a JavaScript migration that edits `app.settings()` and saves it, at the next start. The TypeScript migrations have no settings helpers, so they cannot. *(Agents, 2026-11-14, for owner review; the settings migration is tested.)*
- **`--types` at the start:** the types file is written at every start that applies the file, in both modes. *(Agents, 2026-11-14, for owner review.)*
- **Not locked:** the SQL console, backups, logs, records, auth and files. The owner named the locked endpoints; the lock covers only those.
- **Compatibility:** the `403` responses are a deliberate difference from PocketBase v0.41.0, listed in [04-api-compatibility.md](04-api-compatibility.md#deliberate-differences). The health data has `schemaLocked: true` only in production with a schema, so its response is otherwise upstream's.

## D42. Read-only replicas: not built, research kept

Owner decision 2026-11-20, after the R.1 spike ([#82](https://github.com/iglo-tech/iglo.base/issues/82)) and the R.2 write-hop gate ([#83](https://github.com/iglo-tech/iglo.base/issues/83), closed). iglo.base stays one process (D8). This record keeps the research so it is not repeated; the numbers are in [replicas-spike.md](../perf/replicas-spike.md) and [R.2-gate.md](../perf/R.2-gate.md), and the prototypes are kept as tags `archive/replicas-r1-spike` and `archive/replicas-r2-gate`.

- **The design measured:** the primary (today's server) on a Unix socket in a private directory; N replica processes on the public port with `Bun.serve({ reusePort: true })`, each with read-only SQLite connections, answering `GET`/`HEAD` for record list and view and `/api/files/`; everything else, realtime included, relayed to the primary. Its responses matched today's server on a 21-request check (reads, expand, errors, auth, upload, realtime).
- **Reads scale:** p50 at 50 clients, as a ratio to PocketBase v0.41.0 (below 1 is faster): today 1.69 list, 2.31 expand, 2.06 view, 0.41 filter + sort; 2 replicas 0.96, 1.11, 1.07, 0.61; 4 replicas 0.59, 0.61, 0.53, 0.32. One-client reads get faster too (view 0.55 → 0.33 ms).
- **Writes do not scale and pay a hop:** one primary write thread is the limit for every N (create at 50 clients is 2.5–3.2× PocketBase's). A one-client create entering through a replica costs +0.5 ms with an HTTP hop (pooled client on the socket) and +0.18 ms with the cheapest hop built (a raw byte relay pinned by the first request, which in turn slows reads). One extra process on the path costs about +0.07 ms on this host before any HTTP work, so no relay design can meet a +0.1 ms bar. Under load, creates through replicas were not slower (20.7 against 25.8 ms at 50 clients).
- **Cost:** about 60 MiB idle and 80 MiB after load per replica (2 replicas: 301 MiB in all, against 197 MiB today).
- **Options considered:**
  - **(0) Not now (chosen).** One process serves about 2,400 list and 6,600 view requests per second on the test host; no deployment has hit a read limit.
  - **(A) Replicas for reads, writes sent to the primary's own address by the deployment.** No write cost, but each deployment needs a proxy with iglo-specific routes, and `GET` requests that write (OAuth2 redirects, missing thumbnails, rate limits) break silently when misrouted. Not recommended.
  - **(B) One public port, writes relayed with hop A (+0.2–0.5 ms per idle write).** The lead's pick if replicas are ever built: the routing lives in tested code, and the write cost is small next to network latency.
- **If revisited:** build (B) as R.2 phase 2 with the brief's conditions: `--replicas N` only with `--mode prod --schema` (so the schema can't change under the replicas); a D8 read pool per replica (filter + sort was slower than today with 1–2 replicas without one); missing thumbnails made by the primary; replicas' request logs sent to the primary's writer; the full differential suite in replicas mode; crash and shutdown tests. Start from `src/replicas/primary-hop.ts` on `archive/replicas-r2-gate`. The trigger is a real deployment limited by reads, not a benchmark.

## D43. Baseline moved from v0.41.0 to v0.42.3

Owner decision 2026-11-20 (option A of two: move the baseline, or stay on v0.41.0 and take only internal fixes). Ships as server v1.3.0.

- **Decision:** the reference becomes PocketBase v0.42.3 (`c5003ce63deee71cc6821f338f0d4e1994b3db40`, 2026-11-16), and the JS SDK reference becomes v0.29.0. The differential suite runs against the v0.42.3 binary. Work plan tasks U.1 (server) and U.2 (dashboard, SDK, release prep).
- **Checked:** v0.41.1–v0.42.3 add no system migration and change no table, column or stored format. Data moves freely between iglo.base, v0.40.x, v0.41.x and v0.42.x, so rollback is unchanged. What changes for iglo.base:
  - **API:** a request with an `Authorization` token that loads no auth record (unknown, invalid or expired, for example after a password change) gets 401 instead of running as a guest (`apis/middlewares.go` `rejectUnknownToken`). Apps that send stale tokens to public endpoints will notice; the v1.3.0 release notes say so.
  - **API:** a realtime client may change its subscriptions from a different IP than the one that opened the connection; the OAuth2 redirect also accepts the IP that made the `@oauth2` subscription (`apis/realtime.go`, `apis/record_auth_with_oauth2_redirect.go`). This fixes failed OAuth2 logins on devices with several network interfaces.
  - **Logs:** the `__pbLogsCleanup__` cron runs `VACUUM` on `auxiliary.db` after 50k or more logs were deleted since the last one, and `wal_checkpoint(TRUNCATE)` after every run; request logs use upstream's new attribute order and the "benign error" level rule; OAuth2 redirect failures log at WARN instead of DEBUG.
  - **Files:** `image/jxl` is served inline; the "image too large" thumbnail error names `PB_THUMBS_MAX_SOURCE_PIXELS`.
  - **Uploads:** `gabriel-vasile/mimetype` v1.4.16 (ported whole): ID3v2 tags above 10 MiB are no longer rejected, CDF files are typed from the root storage's own streams, and Ppt and Xls fall through to their name checks when CDF detection names another type; the GHSA-jjmc-jx7j-hp68 slow-parse fix is ported too.
  - **CLI:** pflag v1.1.0 texts: an invalid boolean flag value says `must be true or false`, an invalid integer flag (such as `--queryTimeout=x`) says `must be an integer`.
  - **Dashboard:** OAuth2 providers can be reordered, JPEG XL preview, `.webm` video, logs chart axis width, the login page clears a stale token on 401, license notes for the vendored fonts.
  - **SDK 0.29.0:** `authStore` is cleared automatically after a 401 (`autoClearAuthStore(false)` turns it off).
  The rest is not ported: Go and `modernc.org/sqlite` bumps, `golang.org/x/oauth2` v0.38.0 (its device flow only), `golang.org/x/net` v0.62.0's `render.go` and its parser text buffering (the same tree), `golang.org/x/text` v0.44.0 (no upstream import), the Go cron race guard, hex encoding, `update/Config.Channel` (the `update` command is dropped, D19), JS VM types (extension surface). The S3 `CompleteMultipartUpload` body check was already in iglo.base.
- **Why:** it keeps "behaves like upstream" literally true and takes a real OAuth2 login fix, at no data-format cost. Staying on v0.41.0 would have left the OAuth2 bug and made the next baseline move larger.

## D44. Lint with @cloudflare/oxlint-config

Owner request 2026-11-21. Task L.1.

- **Decision:** the lint config spreads `@cloudflare/oxlint-config` (which builds on `@nkzw/oxlint-config`) with oxlint ≥ 1.94 and its type-aware backend `tsrs`, plus the project's own rules (the `@/` import alias, `no-explicit-any`, `eqeqeq`, the `ui/` and `examples/` ignores). Every issue it reports is fixed. A rule is turned off or narrowed only where fixing it would change behavior (the data and API contracts, SDK parity with upstream, D36), break a project rule (CLI output is allowed console output) or rewrite raw stored JSON; each such exception is listed in the L.1 PR.
- **Why:** stricter type-safety and promise rules catch unhandled rejections and unchecked `any` flows that `tsc` and the old category-based config miss. The packages are dev dependencies only and do not ship in the executable or the SDK.
- **Split (decided by agents on 2026-11-21, for owner review):** L.1 fixed about 14,000 findings but left twelve type-safety rules off (5,286 findings: `no-unsafe-type-assertion`, `no-unsafe-dictionary-type`, `no-known-value-widening`, `no-unknown-returns`, `no-non-null-assertion`, `no-unsafe-call`, `no-unsafe-assignment`, `no-unsafe-member-access`, `no-unsafe-argument`, `only-throw-error`, `no-unsafe-return`, `unbound-method`). Most need typed boundaries or runtime guards rather than mechanical edits. L.1 merges on its own after review; L.2, L.3 and L.4 turn these rules on in three groups (569, 1,525 and 3,192 findings) and fix them. One PR touching 925 files is already at the limit of what a review can check for behavior changes.
- **`typescript/no-unsafe-type-assertion` stays off (owner decision, 2026-12-22):** L.4 fixed the findings that had a type-only fix ([#114](https://github.com/iglo-tech/iglo.base/pull/114), 3,366 → 3,237) and ends there. Almost none of the remaining 3,237 has one. Runtime guards everywhere would be a very large change to working code, with regression and performance risk; about 3,000 disable comments would add noise with almost no benefit. Accepted downside: the linter does not flag new unsafe assertions of this kind.

## D45. CI in parallel shard jobs; the release check is skipped after a CI pass

Owner request 2026-12-12 (CI speedup across the owner's repositories). Amends [D35](#d35-linux-only)'s "only linux-x64 runs `bun run check` there" and the `check-linux-arm64` job name.

- **Decision:** `ci.yml` runs, per platform, `scripts/verify --shard=K/2` and `scripts/verify --reference-only --shard=K/2` as four parallel jobs instead of one sequential `scripts/verify --with-reference`; the shards (`bun test --shard`, balanced by `test/timings.json`) of a platform run every test file once. `release.yml` skips its linux-x64 `bun run check` when a `ci.yml` run succeeded on exactly the tagged commit, and runs it otherwise (no run, or an API error). Linux jobs that do real work first run `lockyer-labs/github-actions-hacks`, pinned by SHA, with `docker: false`.
- **Why:** the same checks with about a third of the wall time (631 s → 181 s in the measuring runs, one each), for about 12% more runner time (setup and the test executable build repeat per job). A CI pass on the commit already covers `bun run check` on both platforms, plus `test:reference`.
- **Consequence:** CI stays on demand and is not a merge gate (D25). A release whose commit had no CI pass runs the check as before.

## D47. Managed OAuth2 turns the popup relay off

Decided by agents on 2026-12-22, for owner review.

- **Decision:** when `IGLO_OAUTH2` is set and every collection with OAuth2 enabled is managed, `/api/oauth2-redirect` answers with its failure redirect and sends nothing to realtime clients. The check reads the collections on each redirect, and on each answer of the confirmation page (`/api/oauth2-redirect/confirm`), so enabling OAuth2 on an unmanaged collection turns the relay on again. Nothing changes without `IGLO_OAUTH2`.
- **Why:** the managed flow has its own callback and never uses the relay. Leaving it on kept a second receiver for provider codes on the server, and only the provider's redirect URI check stood between such a code and the managed exchange.
- **Unmanaged collections stay as upstream.** The popup flow leaves the state and the verifier with the client, so the server cannot bind a sign-in to a browser there. Any binding needs a change in the client or a first request to the server from the popup, which the API contract rules out as a default: existing SDKs open the provider directly, and frontends on another origin are supported. The safest default within the contract is the current one: the ordinary flow only for collections that are not managed, with the verified-email and signup-field checks on, and documentation that says accounts that matter belong in the managed flow.
- **Not chosen:** refusing to start when a managed and an unmanaged collection share a provider client. The provider's redirect URI check already keeps such codes out of the managed flow, and a dashboard edit could then stop the next start. The guide asks for separate clients instead.

## D48. New collections are superuser-only

Owner request 2026-12-22: every collection is reachable only by superusers until somebody opens it on purpose. Details decided by agents on the same day, for owner review.

- **Decision:** the five API rules of the `users` collection that a fresh data directory gets are `null`. Upstream opens sign-up to everyone and gives each user list, view, update and delete on the own record. Every other path already defaults to `null`, as upstream: the collections API, import, the scaffolds, JavaScript migrations and the schema file.
- **Existing data is not touched.** The default applies when iglo.base creates the baseline in an empty directory. A `pb_data` that has a `users` collection, from either server, keeps its rules, and PocketBase opens a directory made by iglo.base as before.
- **The auth rule stays `""`.** It decides which existing accounts may sign in and opens no records. With `null` nobody could sign in to a new auth collection. With the create rule at `null`, only superusers and managed OAuth2 create accounts.
- **Dashboard:** unlocking or clearing a rule leaves it `null` until a rule is typed. A public rule (`""`) needs the "Make public" button and is labelled in red in the rules tab, the collections overview and the change confirmation. Upstream's unlock button sets `""` at once. A duplicated collection starts superuser-only too, with only its auth rule copied. The manage rule offers no public choice, because the API refuses it empty.
- **`schema plan`** lists every public rule of the file under `PUBLIC rules`, and marks the ones the change opens with `(new)`. The list is part of the report of an apply too.
- **API behavior is unchanged.** `""` sent through the API or written in the file still means everyone.
- **Consequence:** a migration or a client that relied on the open rules of a fresh `users` must set them itself.

## D49. Baseline moved from v0.42.3 to v0.44.0

2026-12-31. Ships as server v2.1.0 with SDK 1.3.0.

- **Decision:** the reference becomes PocketBase v0.44.0 (`150266e5f3e444a47b2e979ac430dd85dbbdc733`, 2026-12-29), and the JS SDK reference becomes v0.30.0. The differential suite runs against the v0.44.0 binary. The changes were ported first, in [#141](https://github.com/iglo-tech/iglo.base/pull/141) to [#146](https://github.com/iglo-tech/iglo.base/pull/146); the pin moved last, with what the audit of the whole upstream diff still found.
- **Checked:** the data format is unchanged. The upstream diff v0.42.3..v0.44.0 touches nothing in `migrations/`, `core/migrations_*.go` or the system collections' setup, and no field changes its column type or stored value. The round-trip suite (upstream, iglo.base, upstream on one directory) and the fresh-install comparison pass with the v0.44.0 binary. Both PocketBase binaries embed the same SQLite version. Data moves freely between iglo.base and v0.40.x through v0.44.0, so rollback is unchanged. What changes for iglo.base:
  - **Security, files:** a create that names the id of an existing record no longer touches that record's files (v0.43.2, upstream discussion #8384). It fails with `validation_invalid_or_existing_id` before anything is stored.
  - **API:** `expand` of a hidden relation field, also as a back-relation, works for superusers only.
  - **API:** the response and the realtime message of an auth record update that invalidates its tokens carry `tokenKeyChanged: true`. The name is reserved: an auth collection cannot get a field called that.
  - **API:** superusers may use hidden fields in realtime subscription filters. A connection subscribed to `@oauth2` closes 5 minutes after it opened, whatever messages it gets.
  - **API:** JOIN aliases are joined with `-`, so a collection and field name can no longer collide with another alias and give wrong rows.
  - **OAuth2:** a popup sign-in whose redirect comes from another IP, or whose subscription came from another site (`Sec-Fetch-Site`), asks the user to confirm instead of failing. Providers without a username of their own, such as Google, Microsoft and Facebook, give one derived from the display name (`John Doe` becomes `johndoe`) when the collection maps the username.
  - **API:** `POST /api/sql` shows an empty blob as `""`, not `null`. PocketBase changed to that with its SQLite driver; iglo.base always did it.
  - **Jobs:** `__pbDBOptimize__` runs twice a day, on both databases, and checks all tables.
  - **Migrations:** `$inflector`; the fetch callback of `expandRecord` gets the relation field instead of the collection; `validateValue` and `validateSettings` of a field take no context; `app.db()` and the other databases have `unwrap()`, and only the unwrapped transaction has `commit` and `rollback`.
  - **Dashboard and SDK:** the v0.44.0 dashboard and JS SDK v0.30.0 (automatic auth refresh, `authStore.tokenPayload`, realtime that follows auth changes), [#143](https://github.com/iglo-tech/iglo.base/pull/143).
- **Not ported:** `app.context()`, `app.withContext()` and `TimeoutContext` in migrations: there is no context to pass and `bun:sqlite` cannot interrupt a statement ([scope](01-scope.md)). The Go API changes around contexts have no visible effect. The Go 1.27.5, `modernc.org/sqlite`, `goja` and `golang.org/x/*` updates do not apply; the packages iglo.base ported code from (`net/http` ServeMux, `x/net/html`, dbx) are the same in the parts it uses.
- **Deliberate difference that became visible:** v0.43.0 answers the OAuth2 redirect with its own HTML pages; iglo.base still redirects to the app's pages (v2.0.0). The tests map one to the other, and the activity logs differ by one row for a failed redirect ([API compatibility](04-api-compatibility.md#deliberate-differences)).
- **Why:** the security fix is in, and "behaves like upstream" stays checked against a binary that has it.
