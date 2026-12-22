// iglo.base addition. One provider and one fixed browser origin per managed collection.
import type { App } from "@/app/app";
import { RequestEventKeyInfoContext, RequestInfoContextOAuth2 } from "@/app/event-request";
import type { RequestEvent, RequestInfo } from "@/app/event-request";
import { findAuthCollection } from "@/apis/record-auth";
import { recordAuthResponseWithNewToken } from "@/apis/record-helpers";
import type { Collection } from "@/collections/collection-model";
import { findCollectionByNameOrId } from "@/collections/collection-query";
import { HashExp, newExp } from "@/db/dbx/expression";
import { runInTransaction } from "@/db/tx";
import { collectionPathRateLimit } from "@/middlewares/rate-limit";
import type { BaseProvider } from "@/oauth2/base-provider";
import { decide, endpoint, readJSONBytes } from "@/oauth2/policy";
import type { OAuthPolicy, Setup } from "@/oauth2/policy";
import { buildAuthURL, initProvider } from "@/oauth2/providers";
import { newExternalAuth, saveExternalAuthSync } from "@/records/external-auth-model";
import { findFirstExternalAuthByExpr } from "@/records/external-auth-query";
import { MFAMethodOAuth2 } from "@/records/mfa-model";
import { newRecord } from "@/records/record-model";
import type { Record as AuthRecord } from "@/records/record-model";
import { recordQuery, recordsTarget, findRecordById } from "@/records/record-query";
import { canAccessRecord } from "@/records/record-query-filter";
import { isNoRows, saveRecordSync, run, settlePasswordHashes } from "@/records/record-save";
import { ApiError } from "@/server/error";
import type { RouterGroup } from "@/server/group";
import { s256Challenge } from "@/tools/security/crypto";
import { randomString } from "@/tools/security/random";

interface Identity {
  email: string;
  sub: string;
}
interface Flow {
  state: string;
  info: RequestInfo;
  controller: AbortController;
  expires: number;
  collectionId: string;
  version: string;
  verifier: string;
}
interface Ticket extends Identity {
  info: RequestInfo;
  binding: string;
  expires: number;
  collectionId: string;
  version: string;
  recordId: string;
  tokenKey: string;
}

function providerFor(c: Collection, p: OAuthPolicy): BaseProvider {
  const [config, ok] = c.oauth2.getProviderConfig(p.provider);
  if (
    !ok ||
    !c.oauth2.enabled ||
    !c.isAuth() ||
    c.system ||
    c.id !== p.collectionId ||
    !config.clientId ||
    !config.clientSecret
  ) {
    throw new Error("OAuth2 unavailable");
  }
  const provider = initProvider(config);
  for (const url of [provider.authURL, provider.tokenURL, provider.userInfoURL]) {
    if (endpoint(url).search) {
      throw new Error("Unexpected OAuth2 endpoint query");
    }
  }
  provider.redirectURL = p.origin + "/api/collections/" + c.id + "/oauth2/callback";
  return provider;
}

// A direct code exchange and authenticated UserInfo request. Never follow
// redirects with credentials or accept a browser-supplied profile or JWT.
async function exchange(
  provider: BaseProvider,
  code: string,
  verifier: string,
  cancellation: AbortSignal,
): Promise<Identity> {
  const signal = AbortSignal.any([cancellation, AbortSignal.timeout(10_000)]);
  const token: unknown = JSON.parse(
    (
      await readJSONBytes(
        await fetch(provider.tokenURL, {
          method: "POST",
          signal,
          redirect: "error",
          headers: { Accept: "application/json" },
          body: new URLSearchParams({
            grant_type: "authorization_code",
            code,
            client_id: provider.clientId,
            client_secret: provider.clientSecret,
            redirect_uri: provider.redirectURL,
            code_verifier: verifier,
          }),
        }),
      )
    ).toString(),
  );
  if (
    !token ||
    typeof token !== "object" ||
    !("access_token" in token) ||
    typeof token.access_token !== "string" ||
    !token.access_token ||
    "error" in token
  ) {
    throw new Error("Invalid exchange");
  }
  const user: unknown = JSON.parse(
    (
      await readJSONBytes(
        await fetch(provider.userInfoURL, {
          signal,
          redirect: "error",
          headers: { Authorization: "Bearer " + token.access_token, Accept: "application/json" },
        }),
      )
    ).toString(),
  );
  if (
    !user ||
    typeof user !== "object" ||
    !("email_verified" in user) ||
    user.email_verified !== true ||
    !("sub" in user) ||
    typeof user.sub !== "string" ||
    !user.sub ||
    user.sub.trim() !== user.sub ||
    !("email" in user) ||
    typeof user.email !== "string" ||
    !/^[^\s@]+@[^\s@]+$/.test(user.email)
  ) {
    throw new Error("Invalid identity");
  }
  return { sub: user.sub, email: user.email.toLowerCase() };
}

function optional<T>(read: () => T): T | undefined {
  try {
    return read();
  } catch (error) {
    if (!isNoRows(error)) {
      throw error;
    }
    return undefined;
  }
}

// A case-sensitive unique index can still contain two case variants.
// Never choose one of several local identities for email linking.
function byEmail(app: App, c: Collection, email: string): AuthRecord | undefined {
  const matches = recordQuery(app, c)
    .andWhere(newExp("[[email]] = {:email} COLLATE NOCASE", { email }))
    .limit(2)
    .all<AuthRecord>(recordsTarget);
  if (matches.length > 1) {
    throw new Error("Ambiguous email");
  }
  return matches[0];
}

function resolveIdentity(app: App, c: Collection, p: OAuthPolicy, user: Identity) {
  const link = optional(() =>
    findFirstExternalAuthByExpr(
      app,
      new HashExp({ collectionRef: c.id, provider: p.provider, providerId: user.sub }),
    ),
  );
  const record = link ? findRecordById(app, c, link.recordRef()) : byEmail(app, c, user.email);
  if (
    record &&
    (!record.verified() ||
      record.email().toLowerCase() !== user.email ||
      (!link && !p.linkVerifiedEmail))
  ) {
    throw new Error("Identity mismatch");
  }
  if (!record && !p.signup) {
    throw new Error("Signup disabled");
  }
  return { link, record };
}

function provision(c: Collection, user: Identity, values: Setup): AuthRecord {
  const record = newRecord(c);
  record.setEmail(user.email);
  record.setVerified(true);
  record.setRandomPassword();
  for (const [key, value] of Object.entries(values)) {
    const field = c.fields.getByName(key);
    if (!field || field.getSystem() || field.getName() !== key) {
      throw new Error("Invalid preset");
    }
    const type = field.type();
    if (
      !(
        (["text", "select"].includes(type) && typeof value === "string") ||
        (type === "bool" && typeof value === "boolean") ||
        (type === "number" && typeof value === "number" && Number.isFinite(value)) ||
        (type === "json" && value !== null && typeof value === "object")
      )
    ) {
      throw new Error("Invalid preset type");
    }
    record.set(key, value);
  }
  return record;
}

async function authorize(
  e: RequestEvent,
  c: Collection,
  p: OAuthPolicy,
  user: Identity,
  before: ReturnType<typeof resolveIdentity>,
  flow: Flow,
): Promise<AuthRecord> {
  // A generic auth veto must precede provisioning. A new account has no ID yet.
  const hooks = e.app.databases.webhooks;
  if (
    hooks &&
    !(await hooks.allow("onRecordAuthRequest", {
      collectionId: c.id,
      recordId: before.record?.id,
    }))
  ) {
    throw new Error("Auth policy denied");
  }
  const changes = await decide(p, e.app, flow.controller.signal, user, before.record?.id);
  const candidate = before.record ?? provision(c, user, { ...p.presets, ...changes });
  const create = before.record ? undefined : hooks?.projection(c, null, candidate);
  if (hooks && create && !(await hooks.allow("onRecordCreateRequest", create))) {
    throw new Error("Signup creation denied");
  }
  if (!before.record) {
    await run(settlePasswordHashes(e.app, candidate));
  }
  // No await between the final cancellation check and the synchronous commit.
  flow.controller.signal.throwIfAborted();
  if (flow.expires <= e.app.clock.now().getTime()) {
    throw new Error("OAuth2 expired");
  }
  let result: AuthRecord | undefined;
  runInTransaction(e.app.databases, (databases) => {
    if (hooks && create) {
      databases.txInfo()?.onComplete((error) => {
        hooks.notify("onRecordCreateRequest", {
          ...create,
          success: error === null,
          recordId: error === null ? candidate.id : undefined,
        });
      });
    }
    const app = { ...e.app, databases };
    const current = findCollectionByNameOrId(app, c.id);
    if (current.id !== c.id || current.updated.toString() !== c.updated.toString()) {
      throw new Error("Collection changed");
    }
    const { record, link } = resolveIdentity(app, current, p, user);
    if (
      record?.id !== before.record?.id ||
      record?.tokenKey() !== before.record?.tokenKey() ||
      link?.id !== before.link?.id
    ) {
      throw new Error("Identity changed");
    }
    const account = record ?? candidate;
    if (!record) {
      saveRecordSync(app, account);
    }
    if (!link) {
      const rel = newExternalAuth(app);
      rel.setCollectionRef(c.id);
      rel.setRecordRef(account.id);
      rel.setProvider(p.provider);
      rel.setProviderId(user.sub);
      saveExternalAuthSync(app, rel);
      if (!record) {
        hooks?.stageSignup(databases, account, rel.id);
      }
    }
    if (!canAccessRecord(app, account, flow.info, current.authRule)) {
      throw new Error("Auth rule denied");
    }
    result = account;
  });
  if (!result) {
    throw new Error("Missing account");
  }
  return result;
}

function cookie(e: RequestEvent, p: OAuthPolicy, kind: string, value?: string): string {
  const secure = p.origin.startsWith("https:");
  const name = (secure ? "__Host-" : "") + "iglo_" + kind + "_" + p.collectionId;
  const previous =
    e.request.headers
      .get("cookie")
      ?.split(";")
      // trim() also strips a no-break space, which browsers keep in a cookie name:
      // another host could then set a cookie that reads as the __Host- one
      .map((s) => s.replaceAll(/^[ \t]+|[ \t]+$/g, ""))
      .find((s) => s.startsWith(name + "="))
      ?.slice(name.length + 1) ?? "";
  if (value !== undefined) {
    e.response.header.append(
      "Set-Cookie",
      name +
        "=" +
        value +
        "; Path=/; HttpOnly; SameSite=Lax; Max-Age=" +
        (value ? 300 : 0) +
        (secure ? "; Secure" : ""),
    );
  }
  return previous;
}

export function bindManagedOAuth(
  app: App,
  sub: RouterGroup<RequestEvent>,
  policies: Map<string, OAuthPolicy>,
): void {
  for (const policy of policies.values()) {
    const collection = findCollectionByNameOrId(app, policy.collectionId);
    providerFor(collection, policy);
    for (const key of [...Object.keys(policy.presets), ...policy.writable]) {
      const field = collection.fields.getByName(key);
      if (
        !field ||
        field.getSystem() ||
        field.getName() !== key ||
        !["text", "number", "bool", "select", "json"].includes(field.type())
      ) {
        throw new Error("Invalid OAuth2 setup field");
      }
    }
  }
  // Keep consumed flows addressable by browser binding until all async work finishes.
  const flows = new Map<string, Flow>();
  const tickets = new Map<string, Ticket>();
  const pending = new Map<string, Flow>();
  const bind = (step: "start" | "callback" | "session") => {
    const handler = async (e: RequestEvent) => {
      e.response.header.set("Cache-Control", "no-store");
      e.response.header.set("Referrer-Policy", "no-referrer");
      e.set(RequestEventKeyInfoContext, RequestInfoContextOAuth2);
      const c = findAuthCollection(e);
      if (c instanceof ApiError) {
        return c;
      }
      const p = policies.get(c.id);
      const deny = () => e.forbiddenError("OAuth2 authorization failed.", null);
      if (
        !p ||
        e.auth ||
        (step !== "callback" &&
          (e.request.headers.get("origin") !== p.origin ||
            e.request.rawQuery ||
            e.request.contentLength !== 0))
      ) {
        return deny();
      }
      try {
        const now = () => e.app.clock.now().getTime();
        const version = c.updated.toString();
        const provider = providerFor(c, p);
        if (step === "start") {
          const info = await e.requestInfo();
          if (info instanceof Error) {
            return deny();
          }
          const time = now();
          const previous = cookie(e, p, "state");
          const handoff = cookie(e, p, "session", "");
          for (const [id, flow] of flows) {
            if (flow.expires <= time || (id === previous && flow.collectionId === c.id)) {
              flow.controller.abort();
              flows.delete(id);
            }
          }
          for (const [id, ticket] of tickets) {
            if (
              ticket.expires <= time ||
              (ticket.collectionId === c.id && (id === handoff || ticket.binding === previous))
            ) {
              tickets.delete(id);
            }
          }
          if (flows.size + tickets.size >= 4096) {
            return deny();
          }
          const state = randomString(48);
          const verifier = randomString(64);
          const binding = randomString(48);
          flows.set(binding, {
            state,
            info,
            controller: new AbortController(),
            collectionId: c.id,
            version,
            expires: time + 300_000,
            verifier,
          });
          cookie(e, p, "state", binding);
          return e.json(200, {
            url: buildAuthURL(
              provider,
              state,
              ["code_challenge", s256Challenge(verifier)],
              ["code_challenge_method", "S256"],
            ),
          });
        }
        if (step === "session") {
          const id = cookie(e, p, "session", "");
          const ticket = tickets.get(id);
          if (
            !ticket ||
            ticket.collectionId !== c.id ||
            ticket.version !== version ||
            ticket.expires <= now()
          ) {
            return deny();
          }
          tickets.delete(id);
          const { record, link } = resolveIdentity(e.app, c, p, ticket);
          if (
            !link ||
            !record ||
            record.id !== ticket.recordId ||
            record.tokenKey() !== ticket.tokenKey
          ) {
            return deny();
          }
          return await recordAuthResponseWithNewToken(
            e,
            record,
            MFAMethodOAuth2,
            undefined,
            "approvedAtCallback",
            ticket.info,
          );
        }
        const query = e.request.query();
        const state = query.get("state")?.[0] ?? "";
        const binding = cookie(e, p, "state");
        const flow = flows.get(binding);
        if (
          !flow ||
          flow.collectionId !== c.id ||
          flow.version !== version ||
          flow.expires <= now() ||
          !state ||
          flow.state !== state
        ) {
          return deny();
        }
        flow.state = "";
        try {
          const code = query.get("code")?.[0];
          if (
            !code ||
            query.has("error") ||
            query.get("state")?.length !== 1 ||
            query.get("code")?.length !== 1
          ) {
            return deny();
          }
          const user = await exchange(provider, code, flow.verifier, flow.controller.signal);
          flow.controller.signal.throwIfAborted();
          // Keep conflicting signup checks out of the same policy window.
          const before = resolveIdentity(e.app, c, p, user);
          const key = before.record ? c.id + ":" + user.sub : c.id;
          if (pending.get(key)?.controller.signal.aborted === false) {
            return deny();
          }
          pending.set(key, flow);
          try {
            const account = await authorize(e, c, p, user, before, flow);
            flow.controller.signal.throwIfAborted();
            const id = randomString(48);
            tickets.set(id, {
              binding,
              info: flow.info,
              ...user,
              collectionId: c.id,
              recordId: account.id,
              tokenKey: account.tokenKey(),
              version,
              expires: now() + 60_000,
            });
            cookie(e, p, "state", "");
            cookie(e, p, "session", id);
            return e.redirect(303, new URL(p.returnPath, p.origin).href);
          } finally {
            if (pending.get(key) === flow) {
              pending.delete(key);
            }
          }
        } finally {
          flows.delete(binding);
        }
      } catch {
        return deny();
      }
    };
    const path = "/oauth2/" + step;
    const route = step === "callback" ? sub.GET(path, handler) : sub.POST(path, handler);
    route.bind(collectionPathRateLimit("", "authWithOAuth2", "auth"));
  };
  bind("start");
  bind("callback");
  bind("session");
}
