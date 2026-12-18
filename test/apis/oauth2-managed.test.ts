import { combinedServer } from "@test/migration/combined";
// Isolated integration fixtures. Only loopback endpoints and synthetic accounts.
import PocketBase from "@iglo.tech/iglo.base";
import { Database } from "bun:sqlite";
import { join } from "node:path";
import { expect, test } from "bun:test";
import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { rmSync } from "node:fs";
import { OAuth2ProviderConfig } from "@/collections/collection-model-auth-options";
import { JSONField } from "@/fields/json";
import { NumberField } from "@/fields/number";
import { TextField } from "@/fields/text";
import { copyDataDir, fixtureDir } from "@test/scenarios/fixture";
import { setRateLimits, updateCollection } from "@test/scenarios/prepare";
import { queryRows } from "@test/scenarios/record-checks";
import { superuserToken } from "@test/scenarios/record-crud";
import { freePort, startServer, tempDir } from "@test/support/executable";
import type { JsonObject } from "@test/support/json";

const presets = { tier: "guest", status: "active", prepaidUsage: 0, prepaidLimit: 0 };
const grantFields = ["grantSubject", "grantAddress"];
const collectionId = "_pb_users_auth_";
const path = "/api/collections/users";
const cookie = (response: Response, kind: string) =>
  response.headers
    .getSetCookie()
    .find((s) => s.includes("iglo_" + kind + "_"))
    ?.split(";")[0] ?? "";

function canonical(email: string) {
  const normalized = email.toLowerCase();
  const [name, domain] = normalized.split("@");
  return domain === "gmail.com" || domain === "googlemail.com"
    ? name?.split("+")[0]?.replaceAll(".", "") + "@gmail.com"
    : normalized;
}

interface Message {
  id: string;
  event: string;
  timestamp: number;
  appId: string;
  data: {
    collectionId: string;
    provider: string;
    email: string;
    sub: string;
    presets?: JsonObject;
    recordId?: string;
  };
}

class BrowserCookies {
  private values = new Map<string, string>();
  header() {
    return [...this.values.values()].join("; ");
  }
  accept(response: Response) {
    for (const line of response.headers.getSetCookie()) {
      const pair = line.split(";")[0] ?? "";
      const name = pair.slice(0, pair.indexOf("="));
      if (line.includes("Max-Age=0")) {
        this.values.delete(name);
      } else {
        this.values.set(name, pair);
      }
    }
  }
}

async function fixture(
  appId: string,
  options: {
    registration?: boolean;
    timeoutMs?: number;
    authRule?: string;
    limited?: boolean;
    stockRules?: boolean;
  } = {},
) {
  const dataDir = tempDir();
  copyDataDir(fixtureDir, dataDir);
  const port = await freePort();
  const origin = "http://127.0.0.1:" + port;
  const secret = crypto.randomUUID();
  // A fresh data directory represents a new installation. Keep this key
  // separate from the rotatable wire secret for the life of its grant data.
  const grantKey = randomBytes(32);
  const digest = (...parts: Array<string>) =>
    createHmac("sha256", grantKey).update(JSON.stringify(parts)).digest("hex");
  const sign = (raw: string) => createHmac("sha256", secret).update(raw).digest("hex");
  const calls: Array<Message> = [];
  const banned = new Set(["blocked@example.com"]);
  const codes = new Map<
    string,
    { challenge: string; redirect: string; email: string; sub: string }
  >();
  const tokens = new Map<string, { email: string; sub: string }>();
  const waiting = Promise.withResolvers<void>();
  const resume = Promise.withResolvers<void>();
  const stalled = Promise.withResolvers<Response>();
  let email = "new@gmail.com";
  let subject = "id-" + email;
  const provider = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req) {
      const url = new URL(req.url);
      if (url.pathname === "/authorize") {
        const redirect = url.searchParams.get("redirect_uri") ?? "";
        const code = crypto.randomUUID();
        const challenge = url.searchParams.get("code_challenge") ?? "";
        if (
          redirect !== origin + "/api/collections/" + collectionId + "/oauth2/callback" ||
          url.searchParams.get("code_challenge_method") !== "S256" ||
          !challenge
        ) {
          return new Response(null, { status: 400 });
        }
        codes.set(code, { challenge, redirect, email, sub: subject });
        return Response.redirect(
          redirect + "?code=" + code + "&state=" + url.searchParams.get("state"),
        );
      }
      if (url.pathname === "/token") {
        const form = new URLSearchParams(await req.text());
        const code = form.get("code") ?? "";
        const entry = codes.get(code);
        codes.delete(code);
        if (
          !entry ||
          form.get("client_secret") !== "mock-client-secret" ||
          form.get("redirect_uri") !== entry.redirect ||
          createHash("sha256")
            .update(form.get("code_verifier") ?? "")
            .digest("base64url") !== entry.challenge
        ) {
          return new Response(null, { status: 400 });
        }
        const token = "provider-" + crypto.randomUUID();
        tokens.set("Bearer " + token, { email: entry.email, sub: entry.sub });
        return Response.json({ access_token: token });
      }
      const identity = tokens.get(req.headers.get("authorization") ?? "");
      return Response.json({
        ...identity,
        email_verified: identity?.email !== "unverified@example.com",
        customClaims: { countryCode: "spoof" },
      });
    },
  });
  const issuer = provider.url.origin;
  const receiver = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req) {
      const raw = await req.text();
      const signature = req.headers.get("X-Iglo-Signature") ?? "";
      if (
        req.method !== "POST" ||
        !/^[a-f0-9]{64}$/.test(signature) ||
        !timingSafeEqual(Buffer.from(signature), Buffer.from(sign(raw)))
      ) {
        return new Response(null, { status: 403 });
      }
      const message = JSON.parse(raw) as Message;
      const { id, event, data } = message;
      if (
        message.appId !== appId ||
        data.collectionId !== collectionId ||
        data.provider !== "oidc" ||
        !["oauth2.signup", "oauth2.login"].includes(event) ||
        !Number.isInteger(message.timestamp) ||
        Math.abs(Date.now() / 1000 - message.timestamp) > 60 ||
        calls.some((call) => call.id === id)
      ) {
        return new Response(null, { status: 403 });
      }
      calls.push(message);
      const address = data.email;
      if (address === "inflight@example.com") {
        waiting.resolve();
        await resume.promise;
      }
      if (address === "timeout@example.com") {
        return stalled.promise;
      }
      let allow = !banned.has(canonical(address)) && !address.endsWith("@disposable.example");
      let changes: JsonObject | undefined;
      if (event === "oauth2.signup") {
        // Small pages exercise the entire lookup even with a synthetic data set.
        for (let page = 1; allow; page++) {
          const response = await fetch(
            origin + path + "/records?fields=email&sort=id&perPage=2&page=" + page,
            {
              headers: { Authorization: superuserToken },
            },
          );
          if (!response.ok) {
            return new Response(null, { status: 503 });
          }
          const { items, totalPages } = (await response.json()) as {
            items: Array<{ email: string }>;
            totalPages: number;
          };
          allow = !items.some((row) => canonical(row.email) === canonical(address));
          if (page >= totalPages) {
            break;
          }
        }
        // Both unique indexes arbitrate the initial grant in the same commit
        // as the account, even after its original email and link are gone.
        if (allow) {
          changes = {
            prepaidLimit: 2500,
            customClaims: { countryCode: "unknown" },
            grantSubject: digest("subject", issuer, data.sub),
            grantAddress: digest("address", canonical(address)),
          };
        }
        if (changes && address === "missing@example.com") {
          delete changes["customClaims"];
        }
        if (changes && address === "override@example.com") {
          changes["verified"] = true;
        }
      }
      const body = JSON.stringify({
        id: address === "replay@example.com" ? "wrong" : id,
        allow,
        changes,
      });
      return new Response(body, {
        headers: {
          "X-Iglo-Signature": address === "forged@example.com" ? sign(body + "!") : sign(body),
        },
      });
    },
  });
  updateCollection(dataDir, "users", (c) => {
    // Stock rules: public create and owner update/delete, as shipped.
    if (!options.stockRules) {
      c.createRule = null;
      c.updateRule = null;
      c.deleteRule = null;
    }
    c.authRule = options.authRule ?? "email != 'rollback@example.com'";
    c.authAlert.enabled = false;
    c.mfa.enabled = false;
    c.oauth2.enabled = true;
    c.oauth2.providers = [
      new OAuth2ProviderConfig({
        name: "oidc",
        clientId: "mock",
        clientSecret: "mock-client-secret",
        authURL: provider.url + "authorize",
        tokenURL: provider.url + "token",
        userInfoURL: provider.url + "user",
      }),
    ];
    c.fields.add(
      new TextField({ name: "tier" }),
      new TextField({ name: "status" }),
      new NumberField({ name: "prepaidUsage" }),
      new NumberField({ name: "prepaidLimit" }),
      new JSONField({ name: "customClaims" }),
    );
    for (const name of grantFields) {
      c.fields.add(new TextField({ name, hidden: true, pattern: "^[a-f0-9]{64}$" }));
      c.addIndex("idx_users_" + name, true, name, name + " != ''");
    }
  });
  const policy = {
    collectionId,
    appId,
    provider: "oidc",
    origin,
    returnPath: "/signed-in",
    signup: true,
    linkVerifiedEmail: true,
    presets,
    writable: ["prepaidLimit", "customClaims", ...grantFields],
    requiredChanges: ["prepaidLimit", "customClaims", ...grantFields],
    endpoint: receiver.url.href,
    secretEnv: "POLICY_KEY",
    timeoutMs: options.timeoutMs ?? 10_000,
  };
  if (options.limited) {
    setRateLimits(dataDir, [{ label: "users:authWithOAuth2", duration: 60, maxRequests: 1 }]);
  }
  const env = { IGLO_OAUTH2: JSON.stringify([policy]), POLICY_KEY: secret };
  const delivery = options.registration
    ? await combinedServer(dataDir, port, env, collectionId)
    : undefined;
  const server =
    delivery ??
    (await startServer([], dataDir, undefined, { name: String(port), urlPort: port }, env));
  const post = (route: string, binding = "", body?: JsonObject) =>
    fetch(origin + path + route, {
      method: "POST",
      headers: { origin, cookie: binding, "Content-Type": "application/json" },
      body: body ? JSON.stringify(body) : null,
    });
  async function begin(
    address: string,
    jar = new BrowserCookies(),
    headers: Record<string, string> = {},
    sub = "id-" + address,
  ) {
    const start = await fetch(origin + path + "/oauth2/start", {
      method: "POST",
      headers: { origin, cookie: jar.header(), ...headers },
    });
    jar.accept(start);
    expect(start.status).toBe(200);
    const { url } = (await start.json()) as { url: string };
    expect(url).not.toContain("mock-client-secret");
    email = address;
    subject = sub;
    const consent = await fetch(url, { redirect: "manual" });
    const location = consent.headers.get("location") ?? "";
    const binding = cookie(start, "state");
    return {
      location,
      binding,
      callback: async (value = jar.header(), extra: Record<string, string> = {}) => {
        const response = await fetch(location, {
          redirect: "manual",
          headers: { cookie: value, ...extra },
        });
        jar.accept(response);
        return response;
      },
    };
  }
  async function session(callback: Response) {
    expect(callback.status).toBe(303);
    expect(callback.headers.get("location")).toBe(origin + "/signed-in");
    const handoff = cookie(callback, "session");
    expect(handoff).toBeTruthy();
    const res = await post("/oauth2/session", handoff);
    expect(res.status).toBe(200);
    expect((await post("/oauth2/session", handoff)).status).toBe(403);
    const result = (await res.json()) as { record: JsonObject; token: string };
    expect(result.token).toBeTruthy();
    expect(result).not.toHaveProperty("meta");
    return result;
  }
  return {
    origin,
    dataDir,
    delivery,
    post,
    begin,
    session,
    calls,
    banned,
    waiting: waiting.promise,
    resume: resume.resolve,
    async close(check?: (dataDir: string) => void) {
      resume.resolve();
      stalled.resolve(new Response());
      await server.stop();
      await provider.stop(true);
      await receiver.stop(true);
      try {
        check?.(dataDir);
      } finally {
        rmSync(dataDir, { recursive: true, force: true });
      }
    },
  };
}

test("YCD and Comments Tools managed OAuth2 with locked records and independent signed policies", async () => {
  const ycd = await fixture("YCD");
  const ct = await fixture("Comments Tools");
  try {
    const attack = {
      createData: {
        tier: "paid",
        prepaidLimit: 999_999,
        email: "test2@example.com",
        customClaims: { countryCode: "spoof" },
      },
      provider: "oidc",
      code: "bad",
    };
    for (const route of ["/auth-with-oauth2", "/oauth2/start", "/oauth2/session", "/records"]) {
      expect((await ycd.post(route, "", attack)).status).toBe(403);
    }
    expect(
      (
        await fetch(ycd.origin + path + "/oauth2/start", {
          method: "POST",
          headers: { origin: ct.origin },
        })
      ).status,
    ).toBe(403);
    expect(
      (
        await fetch(ycd.origin + "/api/collections/" + collectionId + "/auth-with-oauth2", {
          method: "POST",
        })
      ).status,
    ).toBe(403);
    const first = await ycd.begin("new@gmail.com");
    expect((await first.callback("")).status).toBe(403);
    expect(
      (
        await fetch(first.location.replace(ycd.origin, ct.origin), {
          headers: { cookie: first.binding },
          redirect: "manual",
        })
      ).status,
    ).toBe(403);
    const second = await ycd.begin("new@gmail.com");
    const callbacks = await Promise.all([first.callback(), second.callback()]);
    const success = callbacks.find((r) => r.status === 303);
    if (!success) {
      throw new Error(JSON.stringify(ycd.calls));
    }
    expect((await ct.post("/oauth2/session", cookie(success, "session"))).status).toBe(403);
    const { record, token } = await ycd.session(success);
    expect(record).toMatchObject({
      ...presets,
      verified: true,
      prepaidLimit: 2500,
      customClaims: { countryCode: "unknown" },
    });
    expect((await first.callback()).status).toBe(403);
    expect(ycd.calls.filter((m) => m.event === "oauth2.signup")).toHaveLength(1);
    expect(ycd.calls[0]?.data.presets).toEqual(presets);
    expect(ct.calls).toHaveLength(0);
    expect(
      (
        await fetch(ycd.origin + path + "/records/" + String(record["id"]), {
          method: "PATCH",
          headers: { Authorization: token, "Content-Type": "application/json" },
          body: JSON.stringify(attack.createData),
        })
      ).status,
    ).toBe(403);
    // Bun fetch has no browser cookie jar. Supply the two browser headers here.
    const pb = new PocketBase(ct.origin);
    let binding = "";
    pb.beforeSend = (url, options) => ({
      url,
      options: { ...options, headers: { ...options.headers, origin: ct.origin, cookie: binding } },
    });
    pb.afterSend = (response, data: unknown) => {
      if (response.url.endsWith("/oauth2/start")) {
        binding = cookie(response, "state");
      }
      return data;
    };
    const users = pb.collection("users");
    const { url } = await users.startOAuth2();
    const consent = await fetch(url, { redirect: "manual" });
    const callback = await fetch(
      consent.headers.get("location") + "&returnPath=https://evil.example&countryCode=forged",
      { redirect: "manual", headers: { cookie: binding } },
    );
    expect(callback.status, "CT callback after " + ct.calls.length + " policy requests").toBe(303);
    expect(callback.headers.get("location")).toBe(ct.origin + "/signed-in");
    binding = cookie(callback, "session");
    const other = await users.finishOAuth2();
    expect(pb.authStore.token).toBe(other.token);
    expect(other.record["customClaims"]).toEqual({ countryCode: "unknown" });
    const rejected: unknown = await users
      .authWithOAuth2Code("oidc", "bad", "bad", "https://evil.example", attack.createData)
      .catch((error: unknown) => error);
    expect(rejected).toMatchObject({ status: 403 });
    expect(other.record["id"]).not.toBe(record["id"]);
    expect(ct.calls[0]?.appId).toBe("Comments Tools");
    for (const [app, id, authToken] of [
      [ycd, String(record["id"]), token],
      [ct, other.record.id, other.token],
    ] as const) {
      const target = app.origin + path + "/records/" + id;
      expect(
        (
          await fetch(target, {
            method: "PATCH",
            headers: { Authorization: superuserToken, "Content-Type": "application/json" },
            body: JSON.stringify({ prepaidUsage: 1800 }),
          })
        ).status,
      ).toBe(200);
      expect(
        (await fetch(target, { method: "DELETE", headers: { Authorization: authToken } })).status,
      ).toBe(403);
      const again = await app.session(await (await app.begin("new@gmail.com")).callback());
      expect(again.record).toMatchObject({ id, prepaidLimit: 2500, prepaidUsage: 1800 });
      expect(app.calls.filter((m) => m.event === "oauth2.signup")).toHaveLength(1);
    }
    const links = () => queryRows(ycd.dataDir, "SELECT id FROM _externalAuths ORDER BY id");
    const before = links();
    for (const address of [
      "blocked@example.com",
      "foo@disposable.example",
      "n.e.w+trial@googlemail.com",
      "unverified@example.com",
      "test@example.com",
      "forged@example.com",
      "override@example.com",
      "missing@example.com",
      "replay@example.com",
      "rollback@example.com",
    ]) {
      const response = await (await ycd.begin(address)).callback();
      expect(response.status, address).toBe(403);
      expect(cookie(response, "session")).toBe("");
      if (address !== "test@example.com") {
        expect(queryRows(ycd.dataDir, "SELECT id FROM users WHERE email=?", address)).toEqual([]);
      }
    }
    expect(links()).toEqual(before);
    const paid = {
      tier: "paid",
      prepaidUsage: 777,
      prepaidLimit: 50_000,
      customClaims: { countryCode: "PL" },
    };
    const existing = "oap640cot4yru2s";
    const patch = await fetch(ycd.origin + path + "/records/" + existing, {
      method: "PATCH",
      headers: { Authorization: superuserToken, "Content-Type": "application/json" },
      body: JSON.stringify(paid),
    });
    expect(patch.status).toBe(200);
    const snapshot = () => queryRows(ycd.dataDir, "SELECT * FROM users WHERE id=?", existing);
    const original = snapshot();
    const login = async () => (await ycd.begin("test2@example.com")).callback();
    expect((await ycd.session(await login())).record).toMatchObject(paid);
    ycd.banned.add("test2@example.com");
    expect((await login()).status).toBe(403);
    ycd.banned.clear();
    expect((await ycd.session(await login())).record).toMatchObject(paid);
    expect(snapshot()).toEqual(original);
    expect(ycd.calls.slice(-3).map((m) => m.event)).toEqual(Array(3).fill("oauth2.login"));
  } finally {
    await Promise.all([ct.close(), ycd.close()]);
  }
}, 120_000);

test("managed OAuth commits YCD registration before session handoff and retries without a second effect", async () => {
  const ycd = await fixture("YCD", { registration: true });
  const ct = await fixture("Comments Tools");
  try {
    const delivery = ycd.delivery;
    if (!delivery) {
      throw new Error("Missing delivery");
    }
    const email = "new@gmail.com";
    await ct.session(await (await ct.begin(email)).callback());
    for (const address of ["blocked@example.com", "rollback@example.com"]) {
      expect((await (await ycd.begin(address)).callback()).status).toBe(403);
    }
    for (const event of [
      "onRecordAuthWithOAuth2Request",
      "onRecordAuthRequest",
      "onRecordCreateRequest",
    ]) {
      delivery.veto(event);
      const rejected = await (await ycd.begin(email)).callback();
      expect(rejected.status).toBe(403);
      expect(cookie(rejected, "session")).toBe("");
      expect(queryRows(ycd.dataDir, "SELECT id FROM users WHERE email=?", email)).toEqual([]);
    }
    delivery.veto("");
    await delivery.drain();
    expect(delivery.attempts).toEqual([]);
    const first = await ycd.begin(email);
    const second = await ycd.begin(email);
    const callbacks = await Promise.all([first.callback(), second.callback()]);
    const success = callbacks.find((response) => response.status === 303);
    if (!success) {
      throw new Error("Signup denied");
    }
    await delivery.drain();
    expect(delivery.attempts).toHaveLength(1);
    const { record } = await ycd.session(success);
    expect(record["prepaidLimit"]).toBe(2500);
    const eventId = delivery.attempts[0];
    if (!eventId) {
      throw new Error("Missing event");
    }
    const receipt = [{ eventId, recordId: record["id"] }];
    expect(delivery.registrations()).toEqual(receipt);
    await delivery.recover();
    expect(delivery.attempts).toEqual([eventId, eventId]);
    delivery.veto("onRecordCreateRequest");
    await ycd.session(await (await ycd.begin(email)).callback());
    await delivery.drain();
    expect(delivery.attempts).toHaveLength(2);
    // Even an explicit projection must not disclose hidden grant history.
    expect(delivery.projections.length).toBeGreaterThanOrEqual(3);
    for (const fields of delivery.projections) {
      expect(fields).toEqual({ tier: "guest" });
    }
    expect(delivery.registrations()).toEqual(receipt);
  } finally {
    await Promise.all([ct.close(), ycd.close()]);
  }
}, 120_000);

test("owner unlink after failed promotion keeps the original event for reconciliation", async () => {
  const app = await fixture("YCD", { registration: true });
  try {
    const delivery = app.delivery;
    if (!delivery) {
      throw new Error("Missing delivery");
    }
    const restore = delivery.failPromotion();
    const { record, token } = await app.session(
      await (await app.begin("new@gmail.com")).callback(),
    );
    const eventId = restore();
    if (!eventId) {
      throw new Error("Missing signup intent");
    }
    const [link] = queryRows(
      app.dataDir,
      "SELECT id FROM _externalAuths WHERE recordRef=?",
      String(record["id"]),
    ) as Array<{ id: string }>;
    const unlink = await fetch(app.origin + "/api/collections/_externalAuths/records/" + link?.id, {
      method: "DELETE",
      headers: { Authorization: token },
    });
    expect(unlink.status).toBe(204);
    await delivery.recover();
    expect(delivery.attempts).toEqual([]);
    const command = (...args: Array<string>) => {
      const result = Bun.spawnSync([
        process.execPath,
        "scripts/webhooks.ts",
        delivery.directory,
        ...args,
      ]);
      expect(result.exitCode).toBe(0);
      return result.stdout.toString();
    };
    const status = JSON.parse(command("status")) as {
      uncertain: Array<{ id: string; recordId: string }>;
    };
    expect(status.uncertain).toMatchObject([{ id: eventId, recordId: record["id"] }]);
    await delivery.recover(() => {
      command("confirm", eventId);
    });
    expect(delivery.registrations()).toEqual([{ eventId, recordId: record["id"] }]);
    await delivery.recover();
    expect(delivery.attempts).toEqual([eventId, eventId]);
    expect(delivery.registrations()).toHaveLength(1);
  } finally {
    await app.close();
  }
}, 60_000);

test("a stalled signup policy leaves no account, link or handoff", async () => {
  const app = await fixture("YCD", { timeoutMs: 1000 });
  try {
    const snapshot = () => ({
      accounts: queryRows(app.dataDir, "SELECT id FROM users ORDER BY id"),
      links: queryRows(app.dataDir, "SELECT id FROM _externalAuths ORDER BY id"),
    });
    const before = snapshot();
    const response = await (await app.begin("timeout@example.com")).callback();
    expect(app.calls.at(-1)?.data.email).toBe("timeout@example.com");
    expect(response.status).toBe(403);
    expect(cookie(response, "session")).toBe("");
    expect(snapshot()).toEqual(before);
  } finally {
    await app.close();
  }
}, 60_000);

test("managed OAuth uses the initiating POST for method and header rules, even before redemption", async () => {
  const app = await fixture("rules", {
    authRule:
      "(@request.method = 'POST' && @request.context = 'oauth2' && @request.headers.x_tenant = 'allowed' && email != 'get@example.com') || (@request.method = 'GET' && email = 'get@example.com')",
  });
  try {
    const before = queryRows(app.dataDir, "SELECT id FROM _externalAuths ORDER BY id");
    for (const email of ["get@example.com", "header@example.com"]) {
      const attempt = await app.begin(email);
      const denied = await attempt.callback(attempt.binding, { "X-Tenant": "allowed" });
      expect(denied.status).toBe(403);
      expect(cookie(denied, "session")).toBe("");
      expect(queryRows(app.dataDir, "SELECT id FROM users WHERE email=?", email)).toEqual([]);
      expect(queryRows(app.dataDir, "SELECT id FROM _externalAuths ORDER BY id")).toEqual(before);
    }
    const attempt = await app.begin("post@example.com", new BrowserCookies(), {
      "X-Tenant": "allowed",
    });
    const callback = await attempt.callback(attempt.binding, { "X-Tenant": "denied" });
    expect(callback.status).toBe(303);
    expect(
      queryRows(app.dataDir, "SELECT prepaidLimit FROM users WHERE email='post@example.com'"),
    ).toEqual([{ prepaidLimit: 2500 }]);
    expect((await app.session(callback)).record["email"]).toBe("post@example.com");
  } finally {
    await app.close();
  }
}, 60_000);

test("new starts revoke the previous handoff and cancel an outstanding callback", async () => {
  const app = await fixture("restart");
  const browser = new BrowserCookies();
  try {
    const email = "switch@example.com";
    const allowed = await (await app.begin(email, browser)).callback();
    expect(allowed.status).toBe(303);
    const previous = cookie(allowed, "session");
    expect(browser.header()).toBe(previous);
    app.banned.add(email);
    const retry = await app.begin(email, browser);
    expect(browser.header()).not.toContain("iglo_session");
    expect((await retry.callback()).status).toBe(403);
    expect((await app.post("/oauth2/session", browser.header())).status).toBe(403);
    expect((await app.post("/oauth2/session", previous)).status).toBe(403);
    const late = (await app.begin("inflight@example.com", browser)).callback();
    await app.waiting;
    const replacement = await app.begin("replacement@example.com", browser);
    app.resume();
    const canceled = await late;
    expect(canceled.status).toBe(403);
    expect(cookie(canceled, "session")).toBe("");
    expect(
      queryRows(app.dataDir, "SELECT id FROM users WHERE email='inflight@example.com'"),
    ).toEqual([]);
    expect((await app.session(await replacement.callback())).record["email"]).toBe(
      "replacement@example.com",
    );
  } finally {
    await app.close();
  }
}, 60_000);

test("activity logs omit code and state on rejected and rate-limited callbacks", async () => {
  const app = await fixture("logs", { limited: true });
  const route = path + "/oauth2/callback";
  const url = app.origin + route + "?code=privateCode&state=privateState";
  try {
    for (const status of [403, 429]) {
      expect((await fetch(url, { headers: { Referer: url } })).status).toBe(status);
    }
  } finally {
    await app.close((dir) => {
      const db = new Database(join(dir, "auxiliary.db"), { readonly: true });
      try {
        const rows = db
          .query("SELECT message,CAST(data AS TEXT) AS data FROM _logs WHERE message LIKE ?")
          .all("%" + route + "%");
        expect(rows).toHaveLength(2);
        expect(JSON.stringify(rows)).not.toContain("privateCode");
        expect(JSON.stringify(rows)).not.toContain("privateState");
      } finally {
        db.close();
      }
    });
  }
}, 60_000);

for (const appId of ["YCD", "Comments Tools"]) {
  test(
    appId + " retains grant history through owner unlink and trusted email change",
    async () => {
      const app = await fixture(appId);
      try {
        const paid = await fetch(app.origin + path + "/records/oap640cot4yru2s", {
          method: "PATCH",
          headers: { Authorization: superuserToken, "Content-Type": "application/json" },
          body: JSON.stringify({
            email: "Paid.User@Gmail.com",
            verified: true,
            tier: "paid",
            prepaidUsage: 777,
            prepaidLimit: 50_000,
          }),
        });
        expect(paid.status).toBe(200);
        const snapshot = () => ({
          users: queryRows(app.dataDir, "SELECT * FROM users ORDER BY id"),
          links: queryRows(app.dataDir, "SELECT * FROM _externalAuths ORDER BY id"),
        });
        const prior = snapshot();
        const alias = await (await app.begin("paiduser+promo@googlemail.com")).callback();
        expect(alias.status).toBe(403);
        expect(cookie(alias, "session")).toBe("");
        expect(snapshot()).toEqual(prior);
        const original = "grant@gmail.com";
        const changed = "changed@example.com";
        const originalSub = "id-" + original;
        const { record, token } = await app.session(await (await app.begin(original)).callback());
        for (const field of grantFields) {
          expect(record).not.toHaveProperty(field);
        }
        const id = String(record["id"]);
        const history = () =>
          queryRows(
            app.dataDir,
            "SELECT id,grantSubject,grantAddress FROM users WHERE grantSubject != '' OR grantAddress != ''",
          );
        const before = history();
        expect(before).toEqual([
          {
            id,
            grantSubject: expect.stringMatching(/^[a-f0-9]{64}$/),
            grantAddress: expect.stringMatching(/^[a-f0-9]{64}$/),
          },
        ]);
        const links = () =>
          queryRows(app.dataDir, "SELECT id FROM _externalAuths WHERE recordRef=?", id);
        const [link] = links() as Array<{ id: string }>;
        expect(
          (
            await fetch(app.origin + "/api/collections/_externalAuths/records/" + link?.id, {
              method: "DELETE",
              headers: { Authorization: token },
            })
          ).status,
        ).toBe(204);
        expect(links()).toEqual([]);
        const password = crypto.randomUUID();
        const update = await fetch(app.origin + path + "/records/" + id, {
          method: "PATCH",
          headers: { Authorization: superuserToken, "Content-Type": "application/json" },
          body: JSON.stringify({
            email: changed,
            password,
            passwordConfirm: password,
            verified: true,
            prepaidUsage: 1800,
          }),
        });
        expect(update.status).toBe(200);
        const allLinks = () => queryRows(app.dataDir, "SELECT id FROM _externalAuths ORDER BY id");
        const remaining = allLinks();
        for (const [address, sub] of [
          [original, originalSub],
          ["g.r.ant+second@googlemail.com", "different-subject"],
          ["fresh@example.com", originalSub],
        ] as const) {
          const denied = await (await app.begin(address, undefined, undefined, sub)).callback();
          expect(app.calls.at(-1)).toMatchObject({
            event: "oauth2.signup",
            data: { email: address, sub },
          });
          expect(denied.status, address).toBe(403);
          expect(cookie(denied, "session")).toBe("");
          expect(queryRows(app.dataDir, "SELECT id FROM users WHERE email=?", address)).toEqual([]);
        }
        expect(allLinks()).toEqual(remaining);
        expect(history()).toEqual(before);
        const login = await app.post("/auth-with-password", "", { identity: changed, password });
        expect(login.status).toBe(200);
        expect(await login.json()).toMatchObject({
          record: { id, email: changed, prepaidLimit: 2500, prepaidUsage: 1800 },
        });
        const again = await app.session(await (await app.begin(changed)).callback());
        expect(again.record).toMatchObject({ id, prepaidLimit: 2500, prepaidUsage: 1800 });
        expect(history()).toEqual(before);
      } finally {
        await app.close();
      }
    },
    60_000,
  );
}

test("managed collections refuse untrusted record writes under stock and changed rules", async () => {
  const app = await fixture("YCD", { stockRules: true });
  const json = (method: string, url: string, body: JsonObject, token = "") =>
    fetch(app.origin + url, {
      method,
      headers: { Authorization: token, "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
  try {
    const rules = () =>
      queryRows(
        app.dataDir,
        "SELECT createRule,updateRule,deleteRule FROM _collections WHERE id=?",
        collectionId,
      );
    // The guard never rewrites the stored schema.
    expect(rules()).toEqual([
      { createRule: "", updateRule: "id = @request.auth.id", deleteRule: "id = @request.auth.id" },
    ]);
    const password = crypto.randomUUID();
    const signup = {
      email: "direct@example.com",
      password,
      passwordConfirm: password,
      tier: "paid",
      prepaidLimit: 999_999,
    };
    const direct = await json("POST", path + "/records", signup);
    expect(direct.status).toBe(403);
    const batch = await json("POST", "/api/batch", {
      requests: [
        { method: "POST", url: path + "/records", body: signup },
        { method: "POST", url: "/api/collections/demo2/records", body: { title: "batched" } },
      ],
    });
    expect(batch.status).toBe(400);
    expect(queryRows(app.dataDir, "SELECT id FROM users WHERE email=?", signup.email)).toEqual([]);
    expect(queryRows(app.dataDir, "SELECT id FROM demo2 WHERE title='batched'")).toEqual([]);

    // Managed provisioning still creates the account with trusted values.
    const { record, token } = await app.session(
      await (await app.begin("owner@example.com")).callback(),
    );
    const id = String(record["id"]);
    expect(record).toMatchObject({ email: "owner@example.com", prepaidLimit: 2500 });
    const stored = () => queryRows(app.dataDir, "SELECT * FROM users WHERE id=?", id);
    const original = stored();
    const ownerWrites = async () => {
      expect(
        (await json("PATCH", path + "/records/" + id, { prepaidLimit: 999_999 }, token)).status,
      ).toBe(403);
      expect(
        (
          await json(
            "POST",
            "/api/batch",
            {
              requests: [{ method: "PATCH", url: path + "/records/" + id, body: { tier: "paid" } }],
            },
            token,
          )
        ).status,
      ).toBe(400);
      expect(
        (
          await fetch(app.origin + path + "/records/" + id, {
            method: "DELETE",
            headers: { Authorization: token },
          })
        ).status,
      ).toBe(403);
      expect(
        (
          await json(
            "POST",
            "/api/batch",
            {
              requests: [{ method: "DELETE", url: path + "/records/" + id }],
            },
            token,
          )
        ).status,
      ).toBe(400);
      expect(stored()).toEqual(original);
    };
    await ownerWrites();

    // A later rule change cannot reopen ordinary writes.
    const opened = await json(
      "PATCH",
      "/api/collections/" + collectionId,
      { createRule: "", updateRule: "", deleteRule: "" },
      superuserToken,
    );
    expect(opened.status).toBe(200);
    expect(rules()).toEqual([{ createRule: "", updateRule: "", deleteRule: "" }]);
    expect((await json("POST", path + "/records", signup)).status).toBe(403);
    await ownerWrites();

    // Trusted superuser writes and ordinary password login keep working.
    const trusted = await json(
      "PATCH",
      path + "/records/" + id,
      { password, passwordConfirm: password, prepaidUsage: 10 },
      superuserToken,
    );
    expect(trusted.status).toBe(200);
    const login = await app.post("/auth-with-password", "", {
      identity: "owner@example.com",
      password,
    });
    expect(login.status).toBe(200);
    expect(await login.json()).toMatchObject({
      record: { id, prepaidLimit: 2500, prepaidUsage: 10 },
    });
    const created = await json(
      "POST",
      path + "/records",
      { ...signup, email: "admin@example.com" },
      superuserToken,
    );
    expect(created.status).toBe(200);
    const createdId = String(((await created.json()) as JsonObject)["id"]);
    expect(
      (
        await fetch(app.origin + path + "/records/" + createdId, {
          method: "DELETE",
          headers: { Authorization: superuserToken },
        })
      ).status,
    ).toBe(204);

    // Unmanaged collections keep their PocketBase rules, including in batch.
    expect((await json("POST", "/api/collections/demo2/records", { title: "open" })).status).toBe(
      200,
    );
    const unmanaged = await json("POST", "/api/batch", {
      requests: [
        { method: "POST", url: "/api/collections/demo2/records", body: { title: "open batch" } },
      ],
    });
    expect(unmanaged.status).toBe(200);
    expect(
      queryRows(app.dataDir, "SELECT title FROM demo2 WHERE title LIKE 'open%' ORDER BY title"),
    ).toEqual([{ title: "open" }, { title: "open batch" }]);
  } finally {
    await app.close();
  }
}, 60_000);
