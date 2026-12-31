# Server-managed OAuth2

Use this flow when account creation needs a trusted decision and a complete initial record. The browser navigates to the provider and redeems a one-time cookie. The service owns the callback, verifier, provider credentials, identity, setup and redirect. The decision service runs outside iglo.base. It cannot register routes or run code in the server.

## Configure a collection

1. Listing a collection in `IGLO_OAUTH2` makes its record create, update and delete superuser-only, over the records API and batch, whatever its stored rules say. The stored rules are not rewritten, and a later rule change does not reopen these writes. Managed provisioning, superuser and dashboard writes, migrations, password login, verification, password reset, email change confirmation and unlinking (`_externalAuths`) keep working. Set the create, update and delete rules to locked (`null`) anyway, so they stay locked if the configuration is removed. Audit manage and list/view rules separately. Keep privileged fields inaccessible to untrusted writers. Leave password authentication enabled if needed. Configure an auth rule that checks stored account eligibility. A locked auth rule denies login.
2. Configure Google or one of `oidc`, `oidc2`, `oidc3` on that collection with its own client ID and secret. Use a provider supporting S256 PKCE, client credentials in the token POST body, JSON access tokens and a Bearer UserInfo endpoint with a stable `sub`, `email` and boolean `email_verified`. Pin all three endpoints to the intended issuer. Use HTTPS with no query or fragment. Only loopback tests may use HTTP on 127.0.0.1. Register exactly `https://app.example/api/collections/_pb_users_auth_/oauth2/callback` for the example below. Never repoint a provider name to another issuer while its links exist. Use a provider client of its own for the managed collection, with that callback as its only redirect URI ([why](#redirect-uris)).
3. Serve the application and API at one origin behind TLS. Set `IGLO_OAUTH2` to a JSON array, one entry per immutable collection ID. Supply a separate random secret of at least 32 characters per app in its named environment variable. The example assumes the listed custom fields already exist.

```json
[{
  "collectionId": "_pb_users_auth_",
  "provider": "google",
  "origin": "https://app.example",
  "returnPath": "/signed-in",
  "appId": "example",
  "signup": true,
  "linkVerifiedEmail": false,
  "presets": {"tier":"guest","status":"active","prepaidUsage":0,"prepaidLimit":0},
  "writable": ["prepaidLimit","customClaims"],
  "requiredChanges": ["prepaidLimit","customClaims"],
  "endpoint": "https://policy.example/oauth2",
  "secretEnv": "EXAMPLE_POLICY_KEY",
  "timeoutMs": 3000
}]
```

Set `signup` to false for login only. No configuration enables signup implicitly. A managed collection accepts only its configured provider. Start with `linkVerifiedEmail` false for existing links only. Opt in to matching existing verified local accounts by verified email only if the issuer is authoritative for those addresses. Consider domain reassignment and recycling before doing so. The provider subject takes precedence. A linked account with a different email, an unverified local account or an unverified provider email fails closed. Reconcile such accounts separately. The flow never changes a password or resets an existing account. So before you set `linkVerifiedEmail` to true on a collection that ever allowed public sign-up with a password, reset the passwords of the accounts that have no link to the configured provider, also when they are linked to another one: the password of such an account may have been chosen by somebody who did not own the address, and it would keep working after the owner of the address is linked.

Use a separate origin, provider client, key and receiver scope for each app. Keep environment configuration consistent on restart and restore. Removing the configuration restores the ordinary OAuth2 endpoint, including login without policy. Disable OAuth2 before rollback if that would be unsafe. The configuration and outstanding flows are absent from backups. No new database objects are required.

## Browser and session

```ts
// Sign-in button
const users = pb.collection("users")
location.assign((await users.startOAuth2()).url)

// In the fixed /signed-in page
const { record } = await pb.collection("users").finishOAuth2()
```

Both methods send an empty same-origin POST under `/api/collections/{collection}/oauth2/`, to `start` and `session` respectively. The server requires the exact Origin. The GET callback consumes the state and browser binding before exchange and redirects with 303 to the configured path only after commit. The callback never puts provider tokens, client credentials or a session in the URL. Avoid logging the callback query at the proxy. Use a dedicated return page without third-party scripts or further redirects based on user input.

Starting again in the same browser cancels the previous flow, including a callback waiting on the provider or policy, and revokes its outstanding handoff. Activity logs omit callback queries and referers even on middleware rejection. Apply equivalent filtering at the proxy.

The auth rule sees the initiating POST with OAuth2 context, including its headers, both before callback commit and when rechecking the current record on redemption. Callback and redemption headers cannot alter that decision. Treat browser-supplied headers as untrusted. If a rule depends on an internal header, have a trusted proxy strip incoming values and set it itself.

The session POST consumes the HttpOnly cookie, checks the link and account again, and returns the ordinary auth response without provider metadata. Standard MFA and login alerts apply. Handle a 401 with `mfaId` using an enabled second factor. Session redemption does no provisioning. Password, OTP, refresh and existing sessions retain their own access controls. OAuth policy is evaluated on each managed OAuth login. Use auth rules or revoke sessions if a ban must also affect other methods.

State lasts five minutes and a ticket lasts one minute. Cookies are HttpOnly and SameSite=Lax, with Secure and the __Host- prefix on HTTPS. One outstanding browser login per collection, one serving process per database. State and tickets expire on restart. The router caps outstanding entries at 4096. Rate-limit the auth endpoints. Concurrent signups on one collection can receive 403 while the first check is outstanding. Restart from the button after failure. A lost response after commit becomes an existing-account login on retry.

## What the server guarantees

- **One browser.** `start` binds the state to a random HttpOnly cookie. A callback opened in another browser is refused, whatever its client address, and leaves the original sign-in usable. Nobody can make a visitor finish somebody else's sign-in, because the visitor's browser does not have that cookie. On an HTTPS origin the cookies carry the `__Host-` prefix, so browsers refuse them from other hosts, sibling subdomains included; the server accepts only the exact cookie name. The handoff is redeemed only with its own cookie, by a request from the configured origin.
- **One use.** The server accepts the state and the handoff once, so a repeated callback or redemption is refused. Single use of the authorization code itself is up to the provider.
- **The verifier stays on the server.** `start` returns only the provider URL with the S256 challenge. The redirect URI comes from the configuration, and `start` refuses a body or a query.
- **No ordinary flow beside it.** For the collection, under its name or ID, `auth-methods` lists no OAuth2 provider and `auth-with-oauth2` is refused. Neither these endpoints nor the managed ones run in a batch.
- **No popup relay.** While every collection with OAuth2 enabled is managed, `/api/oauth2-redirect` hands no provider response to a realtime client and always answers with its failure page, and so does its confirmation step.
- **No client address.** None of these checks uses the client IP, so a wrong trusted proxy header does not weaken them. It still affects rate limits, logs and the superuser IP list ([reverse proxy](operations.md#reverse-proxy-with-tls)).

`test/apis/oauth2-browser-binding.test.ts` checks these over HTTP.

### Redirect URIs

The provider sends a code to any redirect URI registered for the client, so every extra one widens who can receive codes. Remove `https://<host>/api/oauth2-redirect` and any other callback of the ordinary flow from the provider client when the managed flow takes over, in the same maintenance window. The old sign-in stops working at that moment anyway, because the server refuses the ordinary exchange. Do not keep the URIs for a rollback: add them back only if you roll back. A separate client for the managed collection never has them. Google returns the same `sub` for every client, so existing links keep working. Check this first for a provider that issues a different subject per client.

### Managed and ordinary collections on one server

The popup relay is shared by the whole server. It stays on while any unmanaged collection has OAuth2 enabled, including one nobody uses, so disable OAuth2 where it is not needed. A code relayed for the ordinary flow cannot finish a managed sign-in: the managed token request names the managed callback, and the provider refuses a code issued for another redirect URI. That check is the provider's, so give the collections separate clients and keep the ordinary redirect URIs off the managed one.

An unmanaged collection keeps PocketBase's flow, where the client holds the state and the verifier. The server cannot tell which browser started a sign-in. It asks for a [confirmation](operations.md#oauth2-popup-confirmation) when the address or the site differs, but neither that nor `--origins` replaces the browser binding. Manage every collection whose accounts matter. If one must stay unmanaged, set `--origins` to your own sites and let only the reverse proxy reach the server.

## Signed decision

The server POSTs UTF-8 JSON. For example, a signup has this shape.

```json
{"id":"fae6b29a-1c53-42e5-99d7-a17a6a735104","event":"oauth2.signup","timestamp":1797000000,"appId":"example","data":{"collectionId":"_pb_users_auth_","provider":"google","sub":"123","email":"owner@example.com","presets":{"tier":"guest","status":"active","prepaidUsage":0,"prepaidLimit":0}}}
```

For `oauth2.login`, `data.recordId` replaces `data.presets`. No provider token or arbitrary claims are forwarded. The receiver verifies `X-Iglo-Signature` as lowercase hex HMAC-SHA256 with the app key over the exact request bytes, checks app scope, event, fresh integer Unix seconds and unused random invocation ID. Compare signatures in constant time. Respond with 2xx and sign the exact response bytes in the same header. Echo that invocation ID.

```json
{"id":"fae6b29a-1c53-42e5-99d7-a17a6a735104","allow":true,"changes":{"prepaidLimit":2500,"customClaims":{"countryCode":"unknown"}}}
```

Return only `id` and `allow` for login or denial. Only literal true permits access. Signup changes replace whole allowlisted field values over the presets. Use text, single select, finite number, boolean and JSON object or array fields. System fields are excluded. Enforce nested JSON constraints at the trusted receiver. Missing required changes, invalid fields, bad signatures, mismatched IDs, redirects, timeouts (default 3 seconds, maximum 10) and oversized responses (64 KiB) fail closed. No automatic retries. Keep decisions free of side effects. An allow can still be rolled back. Registration notifications belong after commit.

Identity and collection version are checked again inside the write transaction. Record validation, external link and auth-rule checks commit together. Issue grants only as initial field values. Use durable uniqueness at the application boundary for grants that must survive account deletion or writers outside this process.

## Migration and fixtures

Ordinary OAuth2 still follows the collection's create rule. By default new signups with nonempty `createData` and attempts to authenticate an unverified local account are refused. New links and signups also require a verified provider email. Google and OIDC require a matching subject, email and boolean verification claim. Apple also supports the string `"true"`. GitHub, Gitea, Bitbucket, Discord, GitLab, Kakao, LiveChat, Patreon and Monday use their adapter's verification check. Other profile addresses cannot establish ownership. Existing subject links to verified accounts still work without copying an unverified email. Existing verified logins ignore signup data. For an audited transition only, `IGLO_OAUTH2_UPSTREAM_COMPAT` accepts comma-separated collection IDs and restores PocketBase's client signup data and unverified-account reset behavior for those unmanaged collections. That includes identity overrides. Never enable it for untrusted clients. Managed collections always refuse the legacy exchange across HTTP, popup, code, SSR and deprecated SDK overloads. Their auth-methods response omits legacy provider discovery.

When a collection moves from the ordinary flow to the managed one, its existing sessions and provider links stay valid. To end the sessions, change the collection's auth token secret. Review accounts with an unexpected or second provider link before the switch, and remove the [old redirect URIs](#redirect-uris) with it.

### One-time allowance history

For YCD and Comments Tools, migrate each app independently. A user can unlink OAuth and confirm a new address even with locked record updates. Current addresses and external links alone cannot identify previous grants.

Add two optional hidden text fields to the application's `users` collection through its collection schema. Use the pattern `^[a-f0-9]{64}$` for nonempty values and an empty default for accounts without a grant. Declare these partial unique indexes in that same schema. Leave PocketBase system collections unchanged.

```sql
CREATE UNIQUE INDEX idx_users_grantSubject ON users (grantSubject) WHERE grantSubject != '';
CREATE UNIQUE INDEX idx_users_grantAddress ON users (grantAddress) WHERE grantAddress != '';
```

Set both `writable` and `requiredChanges` in the example policy to `["prepaidLimit","customClaims","grantSubject","grantAddress"]`. For an approved signup only, include both digests in the signed changes with the allowance and claims. The receiver computes lowercase hex HMAC-SHA256 over the UTF-8 bytes of each compact JSON array using a separate stable random 32-byte grant key per app.

- `grantSubject` uses `JSON.stringify(["subject", issuer, sub])`. Keep the exact case-sensitive subject. Bind the signed app ID, collection ID and provider to the configured issuer and fixed application origin. Pin the full issuer identifier including any tenant path independently of browser headers and callback URLs.
- `grantAddress` uses `JSON.stringify(["address", canonicalEmail])`. Lowercase the verified address. For gmail.com and googlemail.com only, discard the first plus and its suffix in the local part, remove dots there and use gmail.com.

Keep the grant key in the receiver's secret store, separate from the signing secret. Back it up securely and restore it with the matching history. Rotation of the signing secret must leave these digests stable. Stop signup if the grant key is missing or changes. Reconcile and reindex history before changing keys, canonicalization, issuer or subject namespace. Never derive the issuer from a new application origin.

The indexes reject either duplicate in the same commit as the allowance and link. Keep both values immutable through login, unlink, password resets and email changes. Hidden fields alone do not restrict writes. Audit privileged writers and lock owner deletion. For deletion, multiple grants per account or multiple historical identities, retain a separate durable application ledger covering every grant before allowing those operations.

### Cutover

1. Inventory paid and pending legacy accounts and links. Reconcile incomplete accounts, grants and aliases before turning off the `untiered-accounts.ts` sweep. Keep an audit of grants already applied. Pause signup and backfill both digests from original verified grant addresses and issuer/subject evidence, including spent and upgraded accounts. Preserve balances. Resolve duplicates before enabling the indexes, verify coverage against the audit and test both uniqueness constraints. Where original evidence is missing, keep the old deduplication and sweep in place and withhold new grants until reconciled.
2. Move the banned and disposable address checks and Gmail dot, plus and googlemail alias checks to the app's signed receiver. Normalize stored and incoming addresses consistently, including case, before comparing aliases and applying bans. Check all relevant existing addresses across every page. For large collections use an indexed application-owned lookup and enforce uniqueness across all trusted writers. Resolve country from trusted app data with `unknown` fallback. Return the initial 2500 allowance and claims only on signup. Keep email/password flows and `account-email.ts` domain checks.
3. Lock create, update and delete (all three rules null; the server already refuses non-superuser writes to managed collections), remove the pinned OAuth `createRule`, configure the provider callback and policy, and switch `Google.astro` to the SDK methods above. Remove browser `createData` and `oauthCreateData`. Verify paid balances, bans and password login before cutover.
4. Confirm owner deletion fails and both identifiers independently block a second grant after unlink and email change. Verify password login and spent allowance retention. Only after these checks and backfill should the sweep stop. Retire the OAuth setup and compensating delete paths in `/api/v2/auth` and the setup deduplication in `oauth-account.ts`. Preserve unrelated password routes. No second setup call or sweep is needed for new signups.

Run `bun run sdk:build` then `bun test test/apis/oauth2-managed.test.ts`. The two isolated server fixtures use synthetic data, mock OIDC, separate signed HTTP receivers and no mail. The fixture receiver uses two accounts per page so the mixed-case paid account is on the second page. Use a scoped, exhaustive lookup in a real receiver.
