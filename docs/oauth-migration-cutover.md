# Moving YCD and Comments Tools to server-owned OAuth

This checklist is for the consuming applications. The fixtures use synthetic accounts and a local registration inbox. They never contact a live workflow. Treat the two applications as separate trust domains, even if they share an identity provider.

## Before switching traffic

1. Inventory each provider's registered callback, stable subject identifiers, existing provider links, account collection ID and login methods. Require verified identity. Quarantine ambiguous links and Gmail alias collisions for owner verification. Do not infer ownership of an existing paid account from a matching email alone.
2. Run each application's policy receiver with its own signing key and expected application ID. Keep banned and disposable address checks, domain rules, Gmail alias conflict detection and country derivation in the application. Check the trusted provider identity at signup and again at sign-in. Handle a missing trusted country as `unknown`. Do not trust a country header supplied directly by the browser. Only the signup decision may grant the initial allowance. A policy call can be repeated or followed by a rollback, so it must have no registration or billing side effects.
3. Preserve a durable record of prior grants keyed by issuer and subject and by canonical address. Backfill it from audited history before cutover. Users can change email and unlink providers independently of collection update rules. Retaining the current account alone is insufficient. Reconcile interrupted legacy setup before retiring the sweep. Pause the old signup path and drain in-flight setup jobs. Compare pending records with provider links, the account ledger, prior grants and prior registration receipts by immutable account ID. Preserve paid tiers, balances and usage. Neither zero balance nor a missing tier proves a grant is owed. Resolve uncertain cases separately, keep unresolved accounts inaccessible, and record each authorized repair once. Re-run the inventory until there are no pending records or outstanding retries. Seed the consumer's deduplication ledger with prior receipts before replaying old notifications.
4. Lock collection create, update and delete rules, remove any client-write exceptions for account fields and audit other privileged APIs. Test password login independently. If email/password signup depended on public record creation, migrate that signup to a trusted server path before locking the collection. Keep the existing password login route. If deletion is required, retain a durable grant ledger keyed to the stable provider identity before allowing it. A deleted account cannot prove prior use of a grant.
5. Exercise the new callback with separate test clients. Confirm that rejection leaves no account, link or usable session, that a returning paid account retains its values, and that concurrent callbacks cannot grant twice. Verify that only YCD schedules registration. Switch browser entry points only after these checks pass. Disable the old OAuth exchange for managed collections.

## Retire by responsibility

| Existing application code | Remove after cutover | Retain |
| --- | --- | --- |
| Google.astro and oauthCreateData | Browser createData, claims and billing defaults | Login initiation and ordinary session UI |
| Pinned createRule | Public signup exception and comparisons to browser defaults | Locked write rules and a separate review of every trusted writer |
| helpers/oauth-account.ts | In-memory deduplication, browser-triggered setup and allowance initialization | Trusted country derivation in policy and YCD registration in a durable consumer |
| helpers/untiered-accounts.ts | Rescue sweep after reconciliation and a clean repeat inventory | An audit trail for repairs and unresolved exceptions |
| pages/api/v2/auth.ts | Second OAuth setup call and deleting newly rejected accounts | Email/password login and unrelated handlers |
| helpers/account-email.ts | Duplicate browser-dependent enforcement | Authoritative banned, disposable and alias checks on signup and login |

## Registration and recovery

Configure only YCD to deliver account creation success to its registration destination. Scope it to the account collection. If that collection also accepts imports, password accounts or administrative creates, verify eligibility from trusted application data before scheduling OAuth-only work. A generic record creation event alone does not establish the authentication method.

The [receiver fixture](../test/migration/registration.ts) stores one local job per event ID and account ID in an application-owned database. Run `bun test ./test/migration/registration.test.ts` to exercise it. Acknowledge only after durable insertion. A retry uses the original event ID with a fresh signed timestamp. Keep the receipt after completion. For a downstream service, use a stable application and account key for idempotency as well. If the service cannot deduplicate an ambiguous result, reconcile it before resending. CT has no YCD registration destination or access to its signing key.

If a cutover fails, stop new OAuth initiation, leave collection rules locked and retain delivery queues, receipts and provider links. Restore the last verified server configuration before resuming logins. Reconcile committed accounts against the registration ledger before replay. Never replay signup grants as part of notification recovery.

## Combined verification

Run `bun run sdk:build` followed by `bun test ./test/apis/oauth2-managed.test.ts ./test/migration/ --timeout 120000`. The combined case uses the HTTP server adapter, a mock OIDC provider and signed decisions. The generic OAuth request veto runs at the callback. The generic auth veto runs before provisioning and has no record ID for a new account. The application-specific signup or login decision operates on the verified identity. Only the signup decision may set allowlisted fields. An enabled record-create policy checks the resulting candidate before a new account is written. Returning accounts skip this create policy. Session redemption does not call the auth veto a second time.

The test replaces the public TLS connection with a loopback HTTP POST. It checks the actual queue, loses the first acknowledgement after the receiver commits, reopens the queue with its clock advanced by a day and verifies one receipt. It also verifies that explicitly requesting hidden grant digests leaves them out of the signed payload. Separate subprocess tests interrupt signup on either side of the database commit and restart twice to distinguish recovery from rollback.

## Recovery across the account commit

For managed signup, subscribed record and model creation successes are first staged in the private webhook database. Staging failure aborts signup. The stage contains the event ID, the allowed payload and the generated provider link row ID. It contains no credentials. It is invisible to delivery and operator replay. Normal completion moves it to the delivery queue or discards it on rollback. If the process exits between those operations, startup checks for that exact link, collection and account in the committed application database before releasing the event. An unreadable database stops recovery. If the owner unlinks after a failed promotion and the account remains, recovery places the original UUID in the uncertain queue without delivering it. Stop serving and use the [operator controls](design/15-webhooks.md) to confirm only after independently establishing the commit. If neither account nor link exists, recovery discards the intent as a rollback. Deleting both before recovery requires external reconciliation. Never replace or edit the data directory between an interruption and recovery. Restores, manual link removal and other out-of-band changes require separate reconciliation.

Run `bun test ./test/migration/interrupt-signup.test.ts` to interrupt isolated subprocesses immediately before and immediately after application commit. Each case reopens the queue twice and checks the emitted IDs against the accounts on disk. This protection applies to managed signup creation events. Other events follow the [general delivery contract](design/15-webhooks.md).
