# Signed webhooks

A server operator can send events from one app to one HTTPS receiver. Each server runs independently. No dashboard setting, request parameter or migration selects a destination. With `IGLO_WEBHOOK_DIR` unset or empty, the service stays off. Existing `pb_hooks` code never runs.

## Set up one brand

Create a persistent directory owned by the service account, mode 0700, outside both the data and public directories. Give each brand a separate directory, key, app ID and receiver trust boundary. Set `IGLO_WEBHOOK_DIR` to its absolute path for this service only. Supply a random secret of at least 32 characters through the named environment variable. Save this example as `config.json` there and replace the example hostname and IP with your receiver's hostname and public IPv4 address. Restart `serve` after edits.

```json
{
  "appId": "brand-a",
  "url": "https://hooks.example.invalid/events",
  "ip": "93.184.216.34",
  "secretEnv": "WEBHOOK_KEY",
  "collectionId": "_pb_users_auth_",
  "policy": ["onRecordCreateRequest"],
  "notify": ["onRecordAfterCreateSuccess"]
}
```

For registration notifications alone set `policy` to `[]`. The example receives every newly committed user, including OAuth signup. A returning OAuth user generates no create event. New server OAuth paths should call `saveRecordSync(txApp, record)` in the same `runInTransaction` as the external auth link. The existing save path registers the notification automatically. Do not send a second notification from the provider. Before starting the transaction for a new account, await `hooks.allow("onRecordCreateRequest", hooks.projection(collection, payload))` if hooks are enabled. Reject a denial and recheck the account, link and approved draft inside the transaction. Legacy OAuth performs this preflight for new signups only. The generic OAuth request veto applies to returning users too.

### Configuration schema

The [JSON Schema](../../schema/webhooks.schema.json) supports editor validation. Startup also enforces the restrictions below.

| Key | Contract |
|---|---|
| appId | 1–64 ASCII letters, digits, underscores or hyphens |
| url | HTTPS DNS hostname on port 443 and a path. No credentials, query, fragment or redirects. Keep credentials out of paths. |
| ip | Pinned public IPv4 for the TLS connection. Host and certificate validation use the URL hostname. Update the pin when the receiver moves. |
| secretEnv | Uppercase environment variable name matching `^[A-Z_][A-Z_0-9]*$` |
| policy, notify | Required arrays of exact [event names](webhook-events.md). Choose one mode per event. Use empty arrays for unused modes. |
| collectionId | Optional exact collection ID, 1–100 ASCII word characters. Excludes every event without this ID, including global events. Omit it for app-wide subscriptions. |
| fields | Optional array of at most 16 explicit field names, only with collectionId. Each is 1–100 ASCII word characters. |

Unknown options fail startup. The receiver gets IDs by default. Only select non-sensitive text, email, number or boolean fields. System collections, hidden and system fields, password fields, secret-like names, structured values and strings over 512 characters are excluded. The operator must review the contents of custom fields. A text field can contain anything. Field projection applies to record observations and submitted create/update values. Request projections reflect input before rules, modifiers and validation. Never use them as proof of the final stored state. The server sends no headers from clients, raw request bodies, passwords, auth tokens, OAuth credentials, mail contents, file names, URLs, error strings or SSE payloads.

## Protocol

POST a UTF-8 JSON object with `Content-Type: application/json`. The signature is `X-Iglo-Signature`, lowercase hexadecimal HMAC-SHA256 with the UTF-8 secret over the exact bytes. Verify before parsing, compare in constant time, check the expected app and collection, and reject timestamps outside a short clock window. Keep clocks synchronized.

```json
{"id":"7d027463-517f-4d02-90ea-de179fd9c88d","event":"onRecordAfterCreateSuccess","timestamp":1800000000,"appId":"brand-a","data":{"collectionId":"_pb_users_auth_","recordId":"a7g28vt8u64yr5t"}}
```

A policy receives a fresh random UUID for each invocation. Return a 2xx response with exactly `{"id":"<same id>","allow":true}` or `allow: false`, signed over the raw response bytes with the same header and key. Only explicit authenticated approval proceeds. Unknown keys including `changes`, replayed IDs, malformed or oversized responses, transport failures and timeouts deny the operation. The service allows 16 concurrent policy calls, a three-second deadline per call and an 8192-byte response. Approval never bypasses normal PocketBase checks. No receiver can rewrite records or run code in the server.

Notifications accept a complete 2xx response within the same limits. The response has no authority to alter state. Persist the effect and the unique pair `(appId,id)` atomically before acknowledging. Retries reuse the ID and refresh the timestamp and signature. Keep deduplication records as long as replay remains possible. The [Bun receiver](../../scripts/webhook-receiver.ts) stores an inbox and signs policy responses. Run `bun scripts/webhook-receiver.ts` behind a TLS proxy with `APP_ID`, `COLLECTION_ID`, `WEBHOOK_KEY` and an absolute private `INBOX_DB` path. Its sample policy admits a first request and rejects a replay. Replace that decision with your own validation. Keep receiver actions idempotent and avoid writing back to subscribed resources. The API rejects forwarded deliveries bearing the signature header. A new request stripped of that header cannot be recognized as a loop.

## Coverage and timing

The [83-row matrix](webhook-events.md) comes from `core/app.go`, `core/base.go` and `plugins/jsvm/binds.go` at PocketBase v0.42.3, commit `c5003ce63deee71cc6821f338f0d4e1994b3db40`. The JS loader reflects methods beginning with On and excludes OnServe. Router and cron registration helpers are functions, outside the reflected event set. Run `bun run upstream:prepare` and `bun scripts/webhook-parity.ts` to check the source and matrix. Use `--write` to regenerate the matrix. The differential test enumerates the binary's globals and compares observed record events for rejection, validation and CRUD. The delivery tests exercise all request policies, real record and collection saves and rollbacks, backup and mail vetoes, graceful serve shutdown, enrichment, settings and realtime. The OAuth fixture exercises the auth response and signup.

- Route policies run after route middleware, before the action. Notifications describe the outcome of that action with `data.success`. CRUD admission precedes policy and projection, including denied decisions. Earlier middleware rejections and unmatched collections do not pass through this boundary. View, update, delete and download carry the target recordId (1–100 Unicode code points, excluding forbidden primary key characters). Custom IDs such as hyphenated keys are preserved. A matching policy refuses unrepresentable targets before delivery. Notifications omit those IDs without blocking the request. This validates syntax only. Failed creates and attempts omit the submitted ID. Update attempts and errors use the persisted target ID even if the request supplies a replacement. Envelopes are capped at 131072 bytes. Synthetic batch and OAuth write notifications report their outcome after the transaction finishes, with success false for rolled back items. Batch has its own request event. With any record write request policy enabled, direct batch requests are refused to avoid bypass via synchronous subrequests.
- For managed OAuth, the generic auth policy runs before the account transaction, with a record ID only for a returning account. Redemption uses that decision. For other authentication paths, auth response policy runs after the collection auth rule and before MFA. Earlier side effects, including signup, may already have committed. Record enrichment observes regular response records. Expanded relations and internal synchronous enrichment have no separate callback.
- Model events cover record and collection operations and settings writes. Validate and Execute describe attempts. Only After…Success means commit. Failures and rollbacks use After…Error. Synchronous model work, including cascades and migrations under serve, cannot pause for HTTP. Direct SQL, auxiliary log writes and offline CLI commands produce no such callbacks.
- Mail and backup events describe attempts at operation entry. Their policies can stop the send or backup. Realtime observes connection and subscription requests and successful SSE enqueue, including the initial connect message. Enqueue gives no client receipt guarantee. Settings reload observes the loaded settings. Bootstrap fires once the server app opens, termination on graceful exit and clear after cleanup. Shutdown events can wait for the next start.
- HTTP cannot implement in-process continuations, mutate Go objects, change transaction order, customize routes or run arbitrary scripts. The matrix checks names and supported boundaries. It does not claim matching callback counts, priorities or identical internal timing.

## Delivery and recovery

The separate `queue.db` uses SQLite FULL synchronization. It binds to the canonical data path, app ID and receiver URL. Use a single serving process per queue. Protect this directory like application data. Monitor free space and back it up separately. PocketBase backups and restores exclude it. Rotate keys in coordination with the receiver. For an endpoint change drain the old queue first and use a fresh directory. Stop the service and unset the variable to disable delivery while preserving jobs.

Transaction success events get a stable UUID and a durable pending row before the data commit. Staging failure raises a write error. On known commit the callback atomically moves the row to runnable jobs. Rollback removes it. A crash between staging and finalization or a failed callback leaves an uncertain row. Ordinary uncertain rows require manual reconciliation. Managed signup transfers record and model creation successes to [automatic recovery](../oauth-migration-cutover.md#recovery-across-the-account-commit) under their original UUIDs before commit. The stores have no shared atomic commit. Attempt, failure, lifecycle and ordinary request observations are queued separately and can be lost before enqueue. Enqueue errors are logged. Once queued, an unacknowledged job survives restart. A crash after receiver acceptance can cause duplicate delivery. There is no ordering guarantee. The worker wakes every 500 ms and handles up to 32 jobs serially per pass. After a failure it retries after 5, 10, 20, 40, 80, 160 and 320 seconds. Eight failures leave a visible exhausted job. Changed subscriptions and revoked field opt-ins block pending delivery.

```sh
bun scripts/webhooks.ts "$IGLO_WEBHOOK_DIR" status
bun scripts/webhooks.ts "$IGLO_WEBHOOK_DIR" replay EVENT_UUID
# Only with serve stopped, after independent reconciliation
bun scripts/webhooks.ts "$IGLO_WEBHOOK_DIR" confirm EVENT_UUID
bun scripts/webhooks.ts "$IGLO_WEBHOOK_DIR" discard EVENT_UUID
```

Status reports counts, up to 100 failed jobs and up to 100 pending entries with event and target IDs and creation time in Unix milliseconds. Pending includes in-flight work. Stop serve before reconciling. Check durable evidence of the exact write, including later updates or deletes and any restores. Only confirm a proven commit. Confirmation preserves the event ID. Discard proven rollbacks. Leave ambiguous entries pending. Repeat status to see further entries. A null due time marks exhaustion. Replay resets one exhausted job, retaining its original identity. Successful jobs are deleted. Fix receiver or configuration failures before replaying.
