import { combinedServer } from "@test/migration/combined";
// Isolated integration fixtures. Only loopback endpoints and synthetic accounts.
import PocketBase from "@iglo.tech/iglo.base";
import { expect, test } from "bun:test";
import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import { rmSync } from "node:fs";
import { OAuth2ProviderConfig } from "@/collections/collection-model-auth-options";
import { JSONField } from "@/fields/json";
import { NumberField } from "@/fields/number";
import { TextField } from "@/fields/text";
import { copyDataDir, fixtureDir } from "@test/scenarios/fixture";
import { updateCollection } from "@test/scenarios/prepare";
import { queryRows } from "@test/scenarios/record-checks";
import { superuserToken } from "@test/scenarios/record-crud";
import { freePort, startServer, tempDir } from "@test/support/executable";
import type { JsonObject } from "@test/support/json";

const presets = { tier: "guest", status: "active", prepaidUsage: 0, prepaidLimit: 0 };
const collectionId = "_pb_users_auth_";
const path = "/api/collections/users";
const cookie = (response: Response, kind: string) =>
  response.headers
    .getSetCookie()
    .find((s) => s.includes("iglo_" + kind + "_"))
    ?.split(";")[0] ?? "";

function canonical(email: string) {
  const [name, domain] = email.split("@");
  return domain === "gmail.com" || domain === "googlemail.com"
    ? name?.split("+")[0]?.replaceAll(".", "") + "@gmail.com"
    : email;
}

interface Message {
  id: string;
  event: string;
  timestamp: number;
  appId: string;
  data: { email: string; sub: string; presets?: JsonObject; recordId?: string };
}

async function fixture(appId: string, registration = false) {
  const dataDir = tempDir();
  copyDataDir(fixtureDir, dataDir);
  const port = await freePort();
  const origin = "http://127.0.0.1:" + port;
  const secret = crypto.randomUUID();
  const sign = (raw: string) => createHmac("sha256", secret).update(raw).digest("hex");
  const calls: Array<Message> = [];
  const banned = new Set(["blocked@example.com"]);
  const codes = new Map<string, { challenge: string; redirect: string; email: string }>();
  const tokens = new Map<string, string>();
  const stalled = Promise.withResolvers<Response>();
  let email = "new@gmail.com";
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
        codes.set(code, { challenge, redirect, email });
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
        tokens.set("Bearer " + token, entry.email);
        return Response.json({ access_token: token });
      }
      const address = tokens.get(req.headers.get("authorization") ?? "");
      return Response.json({
        sub: "id-" + address,
        email: address,
        email_verified: address !== "unverified@example.com",
        customClaims: { countryCode: "spoof" },
      });
    },
  });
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
        !["oauth2.signup", "oauth2.login"].includes(event) ||
        !Number.isInteger(message.timestamp) ||
        Math.abs(Date.now() / 1000 - message.timestamp) > 60 ||
        calls.some((call) => call.id === id)
      ) {
        return new Response(null, { status: 403 });
      }
      calls.push(message);
      const address = data.email;
      if (address === "timeout@example.com") {
        return stalled.promise;
      }
      let allow = !banned.has(address) && !address.endsWith("@disposable.example");
      let changes: JsonObject | undefined;
      if (event === "oauth2.signup") {
        const response = await fetch(origin + path + "/records?fields=email&perPage=100", {
          headers: { Authorization: superuserToken },
        });
        const { items } = (await response.json()) as { items: Array<{ email: string }> };
        allow &&= !items.some((row) => canonical(row.email) === canonical(address));
        changes = { prepaidLimit: 2500, customClaims: { countryCode: "unknown" } };
        if (address === "missing@example.com") {
          delete changes["customClaims"];
        }
        if (address === "override@example.com") {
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
    c.createRule = null;
    c.updateRule = null;
    c.authRule = "email != 'rollback@example.com'";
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
    writable: ["prepaidLimit", "customClaims"],
    requiredChanges: ["prepaidLimit", "customClaims"],
    endpoint: receiver.url.href,
    secretEnv: "POLICY_KEY",
    timeoutMs: 1000,
  };
  const env = { IGLO_OAUTH2: JSON.stringify([policy]), POLICY_KEY: secret };
  const delivery = registration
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
  async function begin(address: string) {
    const start = await post("/oauth2/start");
    expect(start.status).toBe(200);
    const { url } = (await start.json()) as { url: string };
    expect(url).not.toContain("mock-client-secret");
    email = address;
    const consent = await fetch(url, { redirect: "manual" });
    const location = consent.headers.get("location") ?? "";
    const binding = cookie(start, "state");
    return {
      location,
      binding,
      callback: (value = binding) =>
        fetch(location, { redirect: "manual", headers: { cookie: value } }),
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
    async close() {
      stalled.resolve(new Response());
      await server.stop();
      await provider.stop(true);
      await receiver.stop(true);
      rmSync(dataDir, { recursive: true, force: true });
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
      "timeout@example.com",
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
  const ycd = await fixture("YCD", true);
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
    for (const event of ["onRecordAuthWithOAuth2Request", "onRecordAuthRequest"]) {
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
    await ycd.session(await (await ycd.begin(email)).callback());
    await delivery.drain();
    expect(delivery.attempts).toHaveLength(2);
    expect(delivery.registrations()).toEqual(receipt);
  } finally {
    await Promise.all([ct.close(), ycd.close()]);
  }
});
