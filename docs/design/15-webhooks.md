# Signed webhooks

Only the server operator can select destinations. With `IGLO_WEBHOOK_DIR` unset or empty, delivery stays off. No dashboard setting, request parameter or migration selects a destination. Existing `pb_hooks` code never runs.

## Set up subscriptions

Create a persistent directory owned by the service account, mode 0700, outside the data and public directories. Set `IGLO_WEBHOOK_DIR` to its absolute path for this service only. Use separate directories and app IDs for independent applications. Supply a different random secret of at least 32 characters for **each** named environment variable, including across subscriptions. Save this example as `config.json` there and restart `serve` after edits.

```json
{
  "appId": "brand-a",
  "subscriptions": [
    {
      "id": "signup",
      "url": "http://api:3000/hooks",
      "secretEnv": "SIGNUP_REQUEST_KEY",
      "responseSecretEnv": "SIGNUP_RESPONSE_KEY",
      "collectionId": "_pb_users_auth_",
      "policy": ["onRecordCreateRequest"],
      "notify": ["onRecordAfterCreateSuccess"]
    },
    {
      "id": "catalog",
      "url": "https://hooks.example.invalid:8443/events",
      "secretEnv": "CATALOG_REQUEST_KEY",
      "responseSecretEnv": "CATALOG_RESPONSE_KEY",
      "collectionId": "products1234567",
      "fields": ["title"],
      "policy": [],
      "notify": ["onRecordAfterUpdateSuccess"]
    }
  ]
}
```

The Docker service approves signup requests and receives committed registrations, including OAuth signup. A returning OAuth user generates no create event. Set `policy` to `[]` for notifications alone. The catalog receives only committed updates to its collection. Replace the example address and collection ID. Multiple subscriptions can select the same event. Every matching policy must approve. Notification delivery and retries run independently.

### Configuration schema

The [JSON Schema](../../schema/webhooks.schema.json) supports editor validation. Startup also checks the following constraints.

| Key | Contract |
|---|---|
| appId | 1–64 ASCII letters, digits, underscores or hyphens |
| subscriptions | 1–64 independent objects |
| id | Unique stable subscription ID, 1–64 lowercase ASCII letters, digits, underscores or hyphens |
| url | HTTP or HTTPS URL with optional port and path. No credentials, query, fragment or redirects. Keep secrets out of the URL. |
| secretEnv, responseSecretEnv | Request and response key variable names matching `^[A-Z_][A-Z_0-9]*$` |
| policy, notify | Required arrays of exact [event names](webhook-events.md). Choose one mode per event per subscription. Empty arrays select nothing. |
| collectionId | Optional exact collection ID, 1–100 ASCII word characters. Excludes every event without this ID, including global events. Omit for app-wide subscriptions. |
| fields | Optional array of at most 16 explicit field names, only with collectionId. Each is 1–100 ASCII word characters. |

Use HTTPS with a trusted certificate for public addresses. HTTP works only on loopback, RFC 1918 IPv4 and IPv6 unique local addresses. Signatures provide no confidentiality. Use plaintext only on trusted isolated networks. The worker resolves names on each attempt and connects directly to a checked numeric address with the URL authority for Host and TLS. Public HTTP, link-local, known metadata addresses and unsupported special ranges fail delivery. Control DNS and restrict egress to trusted services. A changed private DNS answer can receive the next request. DNS changes require no configuration edit.

Legacy single-receiver files with top-level `url`, pinned public IPv4 `ip`, `secretEnv`, `appId`, `policy` and `notify` retain the original HTTPS port 443 protocol and root queue. They use one shared key, no subscription, mode or nonce, signed policy replies with only id and allow, and unsigned 2xx notification acknowledgments. Drain and reconcile the old queue before switching formats. New subscriptions never import legacy jobs.

Unknown options fail startup. The receiver gets IDs by default. Only select non-sensitive text, email, number or boolean fields. System collections, hidden and system fields, password fields, secret-like names, structured values and strings over 512 characters are excluded. The operator must review the contents of custom fields. A text field can contain anything. Field projection applies to record observations and submitted create/update values. Request projections reflect input before rules, modifiers and validation. Never use them as proof of the final stored state. The server sends no headers from clients, raw request bodies, passwords, auth tokens, OAuth credentials, mail contents, file names, URLs, error strings or SSE payloads.

## Protocol

POST a UTF-8 JSON object with `Content-Type: application/json`. The signature is `X-Iglo-Signature`, lowercase hexadecimal HMAC-SHA256 with the UTF-8 secret over the exact bytes. Verify before parsing, compare in constant time, check the expected app and collection, and reject timestamps outside a short clock window. Keep clocks synchronized.

```json
{"id":"7d027463-517f-4d02-90ea-de179fd9c88d","event":"onRecordAfterCreateSuccess","nonce":"cb778a86-98af-473a-88b6-6b8eb401a5a9","mode":"notify","subscription":"signup","timestamp":1800000000,"appId":"brand-a","data":{"collectionId":"_pb_users_auth_","recordId":"a7g28vt8u64yr5t"}}
```

Verify the request with the secret named by `secretEnv`. Check the expected subscription, mode and event as well. Respond within three seconds with a complete 2xx response of at most 8192 bytes. Sign the exact response bytes using **responseSecretEnv** and the same signature header. Echo the delivery ID and attempt nonce exactly.

- For `policy`, return `{"id":"<id>","nonce":"<nonce>","allow":true}` to proceed. Return false to veto. Each invocation has a fresh UUID. Reject replays. Only explicit authenticated approval proceeds. Each receiver allows up to 16 concurrent policy calls. Approval never bypasses normal PocketBase checks or changes submitted values.
- For `notify`, return `{"id":"<id>","nonce":"<nonce>","ack":true}` after persisting the effect and unique tuple `(appId,subscription,id)` atomically. Retries reuse the ID with a fresh nonce and updated timestamp and signature. Acknowledge duplicates with their current nonce without repeating the effect. Keep deduplication records as long as replay remains possible.

Extra response keys, failed authentication, mismatched IDs or nonces, timeouts and transport errors deny policies or leave notifications for retry. The [Bun receiver](../../scripts/webhook-receiver.ts) implements the signup example. Run `bun scripts/webhook-receiver.ts` behind a reverse proxy on the same host with `APP_ID=brand-a`, `SUBSCRIPTION_ID=signup`, `COLLECTION_ID=_pb_users_auth_`, a private absolute `INBOX_DB` path per subscription, and the two signup secrets supplied as `WEBHOOK_KEY` and `WEBHOOK_RESPONSE_KEY` respectively. It listens on 127.0.0.1:8099. Replace the sample first-request approval with your own decision. Avoid writing back to subscribed resources. The API rejects forwarded deliveries bearing the signature header. A new request stripped of that header cannot be recognized as a loop.

## Coverage and timing

The [83-row matrix](webhook-events.md) comes from `core/app.go`, `core/base.go` and `plugins/jsvm/binds.go` at PocketBase v0.44.0, commit `150266e5f3e444a47b2e979ac430dd85dbbdc733`. The JS loader reflects methods beginning with On and excludes OnServe. Router and cron registration helpers are functions, outside the reflected event set. Run `bun run upstream:prepare` and `bun scripts/webhook-parity.ts` to check the source and matrix. Use `--write` to regenerate the matrix. The differential test enumerates the binary's globals and compares observed record events for rejection, validation and CRUD. The delivery tests exercise all request policies, real record and collection saves and rollbacks, backup and mail vetoes, graceful serve shutdown, enrichment, settings and realtime. The OAuth fixture exercises the auth response and signup.

- Route policies run after route middleware, before the action. Notifications describe the outcome of that action with `data.success`. CRUD admission precedes policy and projection, including denied decisions. Earlier middleware rejections and unmatched collections do not pass through this boundary. View, update, delete and download carry the target recordId (1–100 Unicode code points, excluding forbidden primary key characters). Custom IDs such as hyphenated keys are preserved. A matching policy refuses unrepresentable targets before delivery. Notifications omit those IDs without blocking the request. This validates syntax only. Failed creates and attempts omit the submitted ID. Update attempts and errors use the persisted target ID even if the request supplies a replacement. Envelopes are capped at 131072 bytes. Synthetic batch and OAuth write notifications report their outcome after the transaction finishes, with success false for rolled back items. Batch has its own request event. Direct batches preflight applicable item policies before opening the transaction. PUT selects update for an existing ID and create otherwise. The transaction resolves each item again. A changed policy target or operation without matching approval rolls back the entire batch, including when an earlier item changed the PUT outcome. Split dependent writes when their operation would change. Managed OAuth write restrictions still apply.
- For an ordinary OAuth2 signup, `onRecordCreateRequest` sees the draft built from the provider's profile. Another signup can take the mapped username while the policy is asked. The draft then goes on without it, as if the two signups had run one after the other: the username field gets its autogenerated value, or stays empty if it has no pattern. The policy never sees that value, before or after. If a subscription selects the username in `fields`, every matching policy is asked a second time about the changed draft, with a fresh delivery ID and outside the transaction, and a refusal stores nothing. Otherwise the projection is unchanged and the first approval stands. So two approvals can belong to one signup; count signups from `onRecordAfterCreateSuccess`. A name that becomes free again after the approval is not used. Managed OAuth derives no username from the provider, so this does not apply there.
- For managed OAuth, the generic auth policy runs before the account transaction, with a record ID only for a returning account. Redemption uses that decision. For other authentication paths, auth response policy runs after the collection auth rule and before MFA. Earlier side effects, including signup, may already have committed. Record enrichment observes regular response records. Expanded relations and internal synchronous enrichment have no separate callback.
- Model events cover record and collection operations and settings writes. Validate and Execute describe attempts. Only After…Success means commit. Failures and rollbacks use After…Error. Synchronous model work, including cascades and migrations under serve, cannot pause for HTTP. Direct SQL, auxiliary log writes and offline CLI commands produce no such callbacks.
- Mail and backup events describe attempts at operation entry. Their policies can stop the send or backup. Realtime observes connection and subscription requests and successful SSE enqueue, including the initial connect message. Enqueue gives no client receipt guarantee. Settings reload observes the loaded settings. Bootstrap fires once the server app opens, termination on graceful exit and clear after cleanup. Shutdown events can wait for the next start.
- HTTP cannot implement in-process continuations, mutate Go objects, change transaction order, customize routes or run arbitrary scripts. The matrix checks names and supported boundaries. It does not claim matching callback counts, priorities or identical internal timing.

## Delivery and recovery

Each subscription’s separate `subscription-<id>/queue.db` uses SQLite FULL synchronization. It binds to the canonical data path, app ID and receiver URL. Use a single serving process per queue. Protect this directory like application data. Monitor free space and back it up separately. PocketBase backups and restores exclude it. Rotate keys in coordination with the receiver. For a URL change drain the old queue first and use a fresh subscription ID. Removing a subscription preserves its directory without running its worker. Reordering subscriptions preserves their queues. Stop the service and unset the variable to disable delivery while preserving jobs.

Transaction success events get a stable UUID and a durable pending row before the data commit. Staging failure raises a write error. On known commit the callback atomically moves the row to runnable jobs. Rollback removes it. A crash between staging and finalization or a failed callback leaves an uncertain row. Ordinary uncertain rows require manual reconciliation. Managed signup transfers record and model creation successes to [automatic recovery](../oauth-migration-cutover.md#recovery-across-the-account-commit) under their original UUIDs before commit. The stores have no shared atomic commit. Attempt, failure, lifecycle and ordinary request observations are queued separately and can be lost before enqueue. Enqueue errors are logged. Once queued, an unacknowledged job survives restart. A crash after receiver acceptance can cause duplicate delivery. There is no ordering guarantee. The worker wakes every 500 ms and handles up to 32 jobs serially per pass. After a failure it retries after 5, 10, 20, 40, 80, 160 and 320 seconds. Eight failures leave a visible exhausted job. Changed subscriptions and revoked field opt-ins block pending delivery.

```sh
queue="$IGLO_WEBHOOK_DIR/subscription-signup"  # legacy uses $IGLO_WEBHOOK_DIR itself
bun scripts/webhooks.ts "$queue" status
bun scripts/webhooks.ts "$queue" replay EVENT_UUID
# Only with serve stopped, after independent reconciliation
bun scripts/webhooks.ts "$queue" confirm EVENT_UUID
bun scripts/webhooks.ts "$queue" discard EVENT_UUID
```

Status reports counts, up to 100 failed jobs and up to 100 pending entries with event and target IDs and creation time in Unix milliseconds. Pending includes in-flight work. Stop serve before reconciling. Check durable evidence of the exact write, including later updates or deletes and any restores. Only confirm a proven commit. Confirmation preserves the event ID. Discard proven rollbacks. Leave ambiguous entries pending. Repeat status to see further entries. A null due time marks exhaustion. Replay resets one exhausted job, retaining its original identity. Successful jobs are deleted. Fix receiver or configuration failures before replaying.
