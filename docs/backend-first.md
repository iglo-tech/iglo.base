# Running a private backend

Keep iglo.base on a private network. The application owns the public routes, including [email actions and OAuth2 results](operations.md#application-owned-auth). For a working sign-in flow see the [Bun app](../examples/bun/README.md) and [server-only SDK adapters](ssr.md). Give ordinary users and workers separate identities.

## Stream an attachment

Use a single-file `documents.attachment` field with `protected: true`. Set a restrictive collection view rule. A protected download evaluates that rule as a guest when the file token is absent or invalid. An empty view rule (`""`) therefore still grants public access. A locked rule (`null`) permits only superusers.

Mount this on a GET route such as `/documents/:id/file`. Pass a validated record ID and a fixed internal backend URL. Use the user's request-scoped client for both the record read and the file token. For a cookie route take the client from your existing SSR adapter instead of calling `createBearerClient`.

```ts
import { createBearerClient } from "@iglo.tech/iglo.base/ssr";

async function attachment(request: Request, id: string, backend: string) {
  const pb = await createBearerClient({ request, collection: "users", url: backend });
  const doc = await pb.collection("documents").getOne(id);
  const headers = new Headers({ "Cache-Control": "private, no-store", "X-Content-Type-Options": "nosniff" });
  if (!doc.attachment) return new Response(null, { status: 404, headers });

  const thumbnail = new URL(request.url).searchParams.get("thumb") === "100x100";
  const url = pb.files.getURL(doc, doc.attachment, {
    token: await pb.files.getToken(),
    thumb: thumbnail ? "100x100" : "",
    download: !thumbnail,
  });
  const input = new Headers({ "Accept-Encoding": "identity" });
  for (const key of ["Range", "If-Range"]) {
    const value = request.headers.get(key);
    if (value) input.set(key, value);
  }
  const file = await fetch(url, {
    headers: input, redirect: "error", cache: "no-store", signal: request.signal,
  });
  for (const key of ["Content-Type", "Content-Length", "Content-Disposition", "Content-Range",
    "Accept-Ranges", "Last-Modified", "ETag", "Content-Security-Policy"]) {
    const value = file.headers.get(key);
    if (value) headers.set(key, value);
  }
  return new Response(file.body, { status: file.status, headers });
}
```

Return generic errors with the same private cache policy from the route's error handler. Keep upstream URLs, tokens and raw exceptions out of browser redirects, analytics and proxy logs. A range can yield 206 or 416. Thumbnails can fall back to the original, so restrict inline previews to safe image types and force downloads for other formats. Test a valid read, a byte range, a thumbnail and another tenant's denied read.

## Durable jobs and idempotency

Use ordinary collections and a restricted [service client](ssr.md#restricted-workers). Keep the scheduler and workers in the application. Enable the batch API in settings and set request, body and time limits for your transaction.

1. Accept a stable operation ID for each logical command. Bind it to the authorized tenant, operation kind, caller and canonical input. Reuse it for retries. Add a collection index such as `CREATE UNIQUE INDEX idx_job_op ON jobs (tenant, operationId)`. Store an input hash and the result or a result reference. Keep identity and input fields immutable.
2. With the app's restricted writer, insert the job and update the business record together. Verify the order belongs to the caller's tenant before enqueueing and enforce that boundary in the API rules.

```ts
const batch = app.createBatch();
batch.collection("jobs").create({ tenant, operationId, inputHash, status: "pending" });
batch.collection("orders").update(orderId, { status: "queued" });
await batch.send();
```

3. After an ambiguous response or uniqueness conflict, read the job by tenant and operation ID. Return its status or result only for the same authorized caller and input. Reject mismatches. If no row exists, distinguish a validation failure from a transient failure before retrying.
4. Poll due jobs, including expired leases, even if realtime usually wakes the worker. To contend for a job, insert a claim with a unique index on `(job, attempt)` and update its lease and state in one batch. Derive the next attempt from the previously committed claim. Only the successful writer proceeds. Check the current claim and worker identity in the update rule when completing or extending a lease.
5. Call external services outside transactions, passing the stable operation ID as their idempotency key. A crash can happen after a side effect and before completion. Reconcile with the provider before retrying a non-idempotent effect. Save the outcome, use bounded retries with backoff and move exhausted work to manual review.

## Two brands and tenant boundaries

Suppose each user belongs to one tenant and each tenant to one of two brands, North and South. Make `users.tenant` and `documents.tenant` required single relations. Only operators assign tenants and brand membership. A tenant can contain several users. Use the brand hostname for routing and check it against the authenticated tenant's brand. Never accept the hostname or an input tenant ID as proof of membership.

| Principal | North tenant A | North tenant B | South tenant C | Administration |
|---|---|---|---|---|
| Guest | Deny | Deny | Deny | Deny |
| North A member | Read and create | Deny | Deny | Deny |
| North B editor | Deny | Read, create and edit | Deny | Deny |
| South C member | Deny | Deny | Read and create | Deny |
| North A worker | Assigned jobs only | Deny | Deny | Deny |

Use `@request.auth.collectionName = "users" && @request.auth.tenant != "" && tenant = @request.auth.tenant` for document list, view and create. Require the same expression plus `@request.auth.role = "editor" && @request.body.tenant:changed = false` for update. Lock delete and all writes to role and membership. If a record references another tenant-owned record, check that relation's tenant too. Give workers a separate jobs rule scoped by their auth collection, tenant and assignment. Test both brands, two tenants of the same brand, forged writes, expansion, batch items, protected files and realtime. A filtered list can return 200 with no rows, and a denied document can look missing.

## Production checklist

- Restrict direct access to the listener. Protect [`/_/*`](operations.md#dashboard-access) with Cloudflare Access or your reverse proxy. Keep cross-origin grants off unless a browser needs a specific origin. Test login and confirmation from outside the operator network.
- Supply a 32-character settings key through a secret manager and `--encryptionEnv IGLO_SETTINGS_KEY`. Use the same key on every invocation that opens the directory. Verify a settings save, restart and read. Keep a recoverable copy of the key separate from the backups. The key protects settings, not the database or attachments.
- Configure [trusted proxy headers](operations.md#proxy-settings) only on an isolated listener. Have the trusted hop overwrite the client IP header. Check two clients get separate rate allowances. An app proxy that sends no client IP shares one allowance, so also rate-limit at the app boundary.
- Choose retention in `logs.maxDays` and limit IP and identity logging. Restrict log access and redact query strings in upstream services. Leave `--dev` off. Test with synthetic values and review data stored before upgrading.
- Keep encrypted off-host [backups](operations.md#backups), including a separate recovery plan for external object storage, application migrations, configuration and out-of-directory worker state. Restore into an isolated directory with outbound deliveries blocked. Verify health, login, row counts, a protected file, a denied file and pending-job reconciliation. Record the recovery time and last recoverable operation before relying on the backup.
