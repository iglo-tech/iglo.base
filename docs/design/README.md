# iglo.base design

Kickoff design for porting PocketBase v0.44.0 to Bun + SQLite, without its extension surface, as a drop-in replacement. Read in order.

| # | Doc | Covers |
|---|---|---|
| 1 | [Scope](01-scope.md) | Goals, non-goals, exactly what is removed (the extension surface) and what is kept |
| 2 | [Architecture](02-architecture.md) | Runtime, process model, SQLite access, module layout, configuration, dependencies |
| 3 | [Data compatibility](03-data-compatibility.md) | The `pb_data` format, schema, values, system migrations, settings, tokens, backups, cutover and rollback |
| 4 | [API compatibility](04-api-compatibility.md) | What compatible means, every endpoint, realtime, batch, files, deliberate differences |
| 5 | [Rules and filters](05-rules-and-filters.md) | The filter language and the semantics that must match exactly |
| 6 | [Auth](06-auth.md) | Tokens, password, OTP, MFA, OAuth2 providers, emails, rate limits |
| 7 | [Files, mail, backups, jobs and logs](07-files-mail-backups-jobs.md) | Local and S3 storage, thumbnails, SMTP, backups, built-in cron jobs, logs |
| 8 | [Admin UI](08-admin-ui.md) | Reusing upstream's dashboard, the patch set, installer |
| 9 | [Port plan](09-port-plan.md) | Upstream baseline, what is ported, milestones, testing strategy |
| 10 | [Decisions](10-decisions.md) | Short decision records with reasons |
| 11 | [Open questions](11-open-questions.md) | What still needs the owner |
| 12 | [Work plan](12-work-plan.md) | How the port is split into tasks for agents, briefed, reviewed and merged |
| 13 | [SSR](13-ssr.md) | Server-side rendering with the SDK: clients, session cookie and cache, browser tokens, OAuth2, CSRF, adapters |
| 14 | [Schema as code](14-schema.md) | The schema file: the description, the reader and the writer, defaults and implied fields, the JSON Schema |
| 15 | [Signed webhooks](15-webhooks.md) | Operator configuration, [event matrix](webhook-events.md), policy, delivery and replay |

## Decisions at a glance

- Port of PocketBase **v0.44.0** (`150266e`, 2026-12-29), not an upstream-tracking fork. Same data format as v0.40.x to v0.43.x (D21, D43, D49).
- **MIT**, inherited from PocketBase, with its copyright notice kept.
- **Bun ≥ 1.4, TypeScript, one compiled executable.** An official Docker image comes after the MVP (D3).
- **The extension surface is removed:** no Go framework mode, `pb_hooks` or dashboard extensions. JavaScript migrations (`pb_migrations`, the `migrate` command, `--automigrate`) are kept (D23). The `update` command is also dropped (D19). Nothing else is removed.
- **PocketBase's `pb_data` format, unchanged and two-way:** open existing data without migration, and leave it readable by PocketBase for rollback.
- **PocketBase's API, verified against the upstream binary** by a differential test suite seeded with upstream's ~720 API scenarios.
- **Upstream's dashboard is reused** with a small, listed patch set and iglo.base branding only (D17).
- **Upstream releases after v0.44.0:** security and bug fixes ported by hand (D16).
- **Release binaries:** linux-x64 and linux-arm64 (D18, D24, D35).
- **A JavaScript SDK of its own:** upstream's SDK v0.30.0 is copied into `sdk/` and published to npm as `@iglo.tech/iglo.base`. It keeps the `pocketbase` package's API, ships ES modules only (no `./cjs`, `./umd` or script-tag build; D36).
- **Filters and rules are ported file by file,** aiming for the same SQL, because they are security boundaries.
- **Upstream's names stay:** `pb_data`, `pb_public`, `PB_*` variables, flags and commands.

## Status

Design phase. No code. The [port plan](09-port-plan.md) starts with the skeleton and the spikes that settle the two provisional decisions (D8 SQLite access, D10 thumbnails). The [work plan](12-work-plan.md) splits it into tasks.
