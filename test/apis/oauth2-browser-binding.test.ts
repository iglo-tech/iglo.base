// The browser binding of server-managed OAuth2, over HTTP against the
// executable: who can start, finish and redeem a sign-in, and what the ordinary
// OAuth2 endpoints answer next to it. The provider and the decision service are
// loopback mocks. The provider checks the redirect URI and the PKCE verifier of
// each code, as RFC 6749 and RFC 7636 require.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { createHash, createHmac } from "node:crypto";
import { rmSync } from "node:fs";
import { connect } from "node:net";

import { OAuth2ProviderConfig } from "@/collections/collection-model-auth-options";
import { jsonRequest, RealtimeStream } from "@test/realtime/client";
import { copyDataDir, fixtureDir } from "@test/scenarios/fixture";
import { updateCollection } from "@test/scenarios/prepare";
import { queryRows } from "@test/scenarios/record-checks";
import { superuserToken } from "@test/scenarios/record-crud";
import { changeSettings } from "@test/scenarios/settings-prepare";
import { freePort, startServer, tempDir } from "@test/support/executable";
import type { JsonObject } from "@test/support/json";

const managedId = "_pb_users_auth_";
const users = "/api/collections/users";
const relay = "/api/oauth2-redirect";
const relayFailure = "https://app.example.test/base/auth/oauth2-redirect-failure";
const relaySuccess = "https://app.example.test/base/auth/oauth2-redirect-success";
const ipHeader = "X-Client-IP";
const visitorIP = "203.0.113.7";

// Sends the Cookie header byte for byte; fetch would encode it. Returns the status.
function sendRawCookie(method: string, target: string, cookie: string, origin: string) {
  const { hostname, port, pathname, search } = new URL(target);
  const { promise, resolve, reject } = Promise.withResolvers<number>();
  let response = "";
  const socket = connect(Number(port), hostname, () => {
    socket.write(
      `${method} ${pathname}${search} HTTP/1.1\r\nHost: ${hostname}:${port}\r\n` +
        `Origin: ${origin}\r\nContent-Length: 0\r\nConnection: close\r\nCookie: ${cookie}\r\n\r\n`,
      "latin1",
    );
  });
  socket.on("data", (chunk) => {
    response += chunk.toString("latin1");
    const status = /^HTTP\/1\.1 (\d{3}) /.exec(response)?.[1];
    if (status) {
      resolve(Number(status));
      socket.destroy();
    }
  });
  socket.on("error", reject);
  socket.on("close", () => reject(new Error(`No status line: ${response}`)));
  return promise;
}

// a no-break space is part of the name for a browser
const lookalikes = (cookie: string) => [`\u00a0${cookie}`, `a=b; \u00a0${cookie}`];

class Browser {
  #cookies = new Map<string, string>();

  get cookies(): string {
    return [...this.#cookies].map(([name, value]) => `${name}=${value}`).join("; ");
  }

  async open(url: string, init: RequestInit = {}): Promise<Response> {
    const response = await fetch(url, {
      ...init,
      redirect: "manual",
      headers: { ...(init.headers as Record<string, string>), cookie: this.cookies },
    });
    for (const line of response.headers.getSetCookie()) {
      const [, name = "", value = ""] = /^([^=]+)=([^;]*)/.exec(line) ?? [];
      if (value) {
        this.#cookies.set(name, value);
      } else {
        this.#cookies.delete(name);
      }
    }
    return response;
  }
}

// publicOrigin: the configured origin, when it is not the server's own address
async function fixture(options: { unmanaged: boolean; publicOrigin?: string }) {
  const dataDir = tempDir();
  copyDataDir(fixtureDir, dataDir);
  const port = await freePort();
  const url = `http://127.0.0.1:${port}`;
  const origin = options.publicOrigin ?? url;
  const callback = `${origin}/api/collections/${managedId}/oauth2/callback`;
  const secret = crypto.randomUUID();
  const codes = new Map<string, { challenge: string; redirect: string; email: string }>();
  const tokens = new Map<string, string>();
  const exchanges: Array<number> = [];

  const provider = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      const { pathname, searchParams } = new URL(request.url);
      if (pathname === "/authorize") {
        const redirect = searchParams.get("redirect_uri") ?? "";
        if (![callback, origin + relay].includes(redirect)) {
          return new Response(null, { status: 400 });
        }
        const code = crypto.randomUUID();
        codes.set(code, {
          redirect,
          challenge: searchParams.get("code_challenge") ?? "",
          email: request.headers.get("x-account") ?? "",
        });
        const state = encodeURIComponent(searchParams.get("state") ?? "");
        return Response.redirect(`${redirect}?code=${code}&state=${state}`);
      }
      if (pathname === "/token") {
        const form = new URLSearchParams(await request.text());
        const grant = codes.get(form.get("code") ?? "");
        const challenge = createHash("sha256")
          .update(form.get("code_verifier") ?? "")
          .digest("base64url");
        const ok = grant?.redirect === form.get("redirect_uri") && grant.challenge === challenge;
        exchanges.push(ok ? 200 : 400);
        if (!ok) {
          return Response.json({ error: "invalid_grant" }, { status: 400 });
        }
        codes.delete(form.get("code") ?? "");
        const token = crypto.randomUUID();
        tokens.set(`Bearer ${token}`, grant.email);
        return Response.json({ access_token: token });
      }
      const email = tokens.get(request.headers.get("authorization") ?? "") ?? "";
      return Response.json({ sub: `sub-${email}`, email, email_verified: true });
    },
  });
  const decision = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      const { id } = (await request.json()) as { id: string };
      const body = JSON.stringify({ id, allow: true });
      const signature = createHmac("sha256", secret).update(body).digest("hex");
      return new Response(body, { headers: { "X-Iglo-Signature": signature } });
    },
  });

  for (const name of ["users", "clients"]) {
    updateCollection(dataDir, name, (c) => {
      c.mfa.enabled = false;
      c.authAlert.enabled = false;
      c.oauth2.enabled = name === "users" || options.unmanaged;
      c.oauth2.providers = [
        new OAuth2ProviderConfig({
          name: "oidc",
          clientId: "client",
          clientSecret: "client-secret",
          authURL: `${provider.url}authorize`,
          tokenURL: `${provider.url}token`,
          userInfoURL: `${provider.url}user`,
        }),
      ];
    });
  }
  // the worst case for address checks: a trusted header any client can send
  changeSettings(dataDir, (settings) => {
    settings.meta = { ...settings.meta, appURL: "https://app.example.test/base/" };
    settings.trustedProxy = { headers: [ipHeader], useLeftmostIP: true };
    settings.batch = { ...(settings.batch as JsonObject), enabled: true };
  });

  const server = await startServer(
    [],
    dataDir,
    undefined,
    { name: String(port), urlPort: port },
    {
      POLICY_KEY: secret,
      IGLO_OAUTH2: JSON.stringify([
        {
          collectionId: managedId,
          provider: "oidc",
          appId: "app",
          origin,
          returnPath: "/signed-in",
          signup: true,
          presets: {},
          writable: [],
          endpoint: decision.url.href,
          secretEnv: "POLICY_KEY",
        },
      ]),
    },
  );

  return {
    url,
    origin,
    callback,
    exchanges,
    accounts: (email: string) =>
      queryRows(dataDir, "SELECT id FROM users WHERE email=?", email).length,
    post: (path: string, body: unknown, headers: Record<string, string> = {}) =>
      jsonRequest(url, "POST", path, body, headers),
    async start(browser: Browser): Promise<URL> {
      const response = await browser.open(`${url}${users}/oauth2/start`, {
        method: "POST",
        headers: { origin },
      });
      expect(response.status).toBe(200);
      const body = (await response.json()) as { url: string };
      expect(Object.keys(body)).toEqual(["url"]);
      return new URL(body.url);
    },
    // the account consents; returns where the provider sends the browser
    async consent(target: URL, email: string): Promise<string> {
      const response = await fetch(target, {
        redirect: "manual",
        headers: { "x-account": email },
      });
      expect(response.status).toBe(302);
      return response.headers.get("location") ?? "";
    },
    redeem: (browser: Browser) =>
      browser.open(`${url}${users}/oauth2/session`, { method: "POST", headers: { origin } }),
    // an anonymous stream listening for relayed provider responses
    async listen(ip: string): Promise<RealtimeStream> {
      const stream = await RealtimeStream.open(url, { headers: { [ipHeader]: ip } });
      const subscribed = await jsonRequest(
        url,
        "POST",
        "/api/realtime",
        { clientId: stream.clientId, subscriptions: ["@oauth2"] },
        { [ipHeader]: ip },
      );
      expect(subscribed.status).toBe(204);
      return stream;
    },
    async close() {
      await server.stop();
      await provider.stop(true);
      await decision.stop(true);
      rmSync(dataDir, { recursive: true, force: true });
    },
  };
}

type Fixture = Awaited<ReturnType<typeof fixture>>;

describe("every OAuth2 collection is managed", () => {
  let app: Fixture;
  beforeAll(async () => {
    app = await fixture({ unmanaged: false });
  }, 60_000);
  afterAll(() => app.close());

  test("start exposes only the S256 challenge and the fixed callback", async () => {
    const target = await app.start(new Browser());
    expect([...target.searchParams.keys()].toSorted()).toEqual([
      "client_id",
      "code_challenge",
      "code_challenge_method",
      "redirect_uri",
      "response_type",
      "scope",
      "state",
    ]);
    expect(target.searchParams.get("code_challenge_method")).toBe("S256");
    expect(target.searchParams.get("redirect_uri")).toBe(app.callback);
    const again = await app.start(new Browser());
    for (const key of ["state", "code_challenge"]) {
      expect(again.searchParams.get(key)).not.toBe(target.searchParams.get(key));
    }
  });

  test("start and session accept only an empty request from the configured origin", async () => {
    for (const step of ["start", "session"]) {
      for (const headers of [
        {},
        { origin: "null" },
        { origin: "https://other.example" },
        { origin: `${app.origin}.other.example` },
      ] as Array<Record<string, string>>) {
        const response = await fetch(`${app.url}${users}/oauth2/${step}`, {
          method: "POST",
          headers,
        });
        expect(response.status, JSON.stringify(headers)).toBe(403);
      }
      const redirected = `${users}/oauth2/${step}?redirect_uri=https://other.example`;
      expect((await app.post(redirected, undefined, { origin: app.origin })).status).toBe(403);
      const body = { redirectURL: "https://other.example" };
      expect((await app.post(`${users}/oauth2/${step}`, body, { origin: app.origin })).status).toBe(
        403,
      );
    }
  });

  test("a callback finishes only in the browser that started it, and only once", async () => {
    const email = "owner@example.com";
    const initiator = new Browser();
    const other = new Browser();
    const location = await app.consent(await app.start(initiator), email);
    const othersLocation = await app.consent(await app.start(other), "other@example.com");
    const before = app.exchanges.length;

    // without cookies, and in a browser with a sign-in of its own; the client
    // address of the initiator does not help
    for (const browser of [new Browser(), other]) {
      const response = await browser.open(location, { headers: { [ipHeader]: visitorIP } });
      expect(response.status).toBe(403);
      expect(response.headers.getSetCookie()).toEqual([]);
    }
    expect(app.exchanges).toHaveLength(before);
    expect(app.accounts(email)).toBe(0);

    // neither sign-in was disturbed
    const finished = await initiator.open(location);
    expect(finished.status).toBe(303);
    expect(finished.headers.get("location")).toBe(`${app.origin}/signed-in`);
    expect((await other.open(othersLocation)).status).toBe(303);

    // the handoff belongs to the browser and the configured origin too
    for (const [query, init] of [
      ["", {}],
      ["", { headers: { origin: "null" } }],
      ["", { headers: { origin: "https://other.example" } }],
      ["?redirect_uri=https://other.example", { headers: { origin: app.origin } }],
      ["", { headers: { origin: app.origin }, body: "{}" }],
    ] as Array<[string, RequestInit]>) {
      const response = await fetch(`${app.url}${users}/oauth2/session${query}`, {
        ...init,
        method: "POST",
        headers: { ...(init.headers as Record<string, string>), cookie: initiator.cookies },
      });
      expect(response.status).toBe(403);
    }
    expect((await app.redeem(new Browser())).status).toBe(403);
    const replayed = new Browser();
    expect((await replayed.open(location)).status).toBe(403);
    expect((await initiator.open(location)).status).toBe(403);
    const handoff = initiator.cookies;
    const session = await app.redeem(initiator);
    expect(session.status).toBe(200);
    expect(((await session.json()) as { record: JsonObject }).record).toMatchObject({ email });
    const reused = await fetch(`${app.url}${users}/oauth2/session`, {
      method: "POST",
      headers: { origin: app.origin, cookie: handoff },
    });
    expect(reused.status).toBe(403);
    const own = await app.redeem(other);
    expect(((await own.json()) as { record: JsonObject }).record).toMatchObject({
      email: "other@example.com",
    });
  });

  test("the ordinary OAuth2 endpoints are closed under every name of the collection", async () => {
    for (const name of ["users", "USERS", managedId]) {
      const base = `/api/collections/${name}`;
      const methods = (await (await fetch(`${app.url}${base}/auth-methods`)).json()) as JsonObject;
      expect(methods, name).toMatchObject({
        oauth2: { enabled: false, providers: [] },
        authProviders: [],
      });
      const exchange = { provider: "oidc", code: "code", codeVerifier: "v", redirectURL: relay };
      expect((await app.post(`${base}/auth-with-oauth2`, exchange)).status, name).toBe(403);
      for (const route of ["auth-with-oauth2", "oauth2/start", "oauth2/session"]) {
        const batch = await app.post(
          "/api/batch",
          { requests: [{ method: "POST", url: `${base}/${route}`, body: exchange }] },
          { origin: app.origin },
        );
        expect(batch.status, `${name} ${route}`).toBe(400);
        expect(batch.headers.getSetCookie()).toEqual([]);
      }
    }
  });

  test("a provider response is never relayed to a realtime client", async () => {
    const stream = await app.listen(visitorIP);
    try {
      const target = await app.start(new Browser());
      target.searchParams.set("state", stream.clientId);
      target.searchParams.set("redirect_uri", app.origin + relay);
      const location = await app.consent(target, "visitor@example.com");
      const headers = { [ipHeader]: visitorIP };
      const got = await fetch(location, { redirect: "manual", headers });
      expect(got.headers.get("location")).toBe(relayFailure);
      const posted = await fetch(app.url + relay, {
        method: "POST",
        redirect: "manual",
        headers,
        body: new URLSearchParams({ state: stream.clientId, code: "code" }),
      });
      expect(posted.headers.get("location")).toBe(relayFailure);
      // nor is there a confirmation to give, or to cancel
      const elsewhere = await fetch(location, { redirect: "manual" });
      expect(elsewhere.headers.get("location")).toBe(relayFailure);
      for (const key of ["", "key"]) {
        const confirmed = await fetch(`${app.url}${relay}/confirm`, {
          method: "POST",
          redirect: "manual",
          headers,
          body: new URLSearchParams({ state: stream.clientId, key }),
        });
        expect(confirmed.status).toBe(303);
        expect(confirmed.headers.get("location")).toBe(relayFailure);
      }
      expect(await stream.settle()).toEqual([]);
    } finally {
      stream.close();
    }
  });

  test("enabling OAuth2 on an unmanaged collection turns the relay on again", async () => {
    for (const [enabled, location] of [
      [true, relaySuccess],
      [false, relayFailure],
    ] as const) {
      const changed = await fetch(`${app.url}/api/collections/clients`, {
        method: "PATCH",
        headers: { Authorization: superuserToken, "Content-Type": "application/json" },
        body: JSON.stringify({ oauth2: { enabled } }),
      });
      expect(changed.status).toBe(200);
      const stream = await app.listen(visitorIP);
      const response = await fetch(`${app.url}${relay}?code=code&state=${stream.clientId}`, {
        redirect: "manual",
        headers: { [ipHeader]: visitorIP },
      });
      stream.close();
      expect(response.headers.get("location")).toBe(location);
      expect(response.headers.get("referrer-policy")).toBe("no-referrer");
      expect(response.headers.get("cache-control")).toBe("no-store");
    }
  });
});

test("a code relayed for an unmanaged collection cannot finish a managed sign-in", async () => {
  const app = await fixture({ unmanaged: true });
  try {
    const email = "visitor@example.com";
    const stream = await app.listen(visitorIP);
    const browser = new Browser();
    const target = await app.start(browser);
    const state = target.searchParams.get("state") ?? "";
    target.searchParams.set("state", stream.clientId);
    target.searchParams.set("redirect_uri", app.origin + relay);
    const location = await app.consent(target, email);
    const relayed = await fetch(location, {
      redirect: "manual",
      headers: { [ipHeader]: visitorIP },
    });
    expect(relayed.headers.get("location")).toBe(relaySuccess);
    const [message] = await stream.settle();
    stream.close();
    const { code } = JSON.parse(message?.data ?? "{}") as { code: string };
    expect(code).toBeTruthy();

    // the token request names the managed callback, so the provider refuses it
    const response = await browser.open(`${app.callback}?code=${code}&state=${state}`);
    expect(response.status).toBe(403);
    expect(response.headers.getSetCookie().join()).not.toContain("iglo_session");
    expect(app.exchanges).toEqual([400]);
    expect((await app.redeem(browser)).status).toBe(403);
    for (const name of ["users", managedId]) {
      const exchange = await app.post(`/api/collections/${name}/auth-with-oauth2`, {
        provider: "oidc",
        code,
        redirectURL: app.origin + relay,
      });
      expect(exchange.status).toBe(403);
    }
    expect(app.accounts(email)).toBe(0);
  } finally {
    await app.close();
  }
}, 60_000);

test("the cookies of an HTTPS origin are host-only, Secure, HttpOnly and SameSite=Lax", async () => {
  const app = await fixture({ unmanaged: false, publicOrigin: "https://app.example" });
  try {
    const browser = new Browser();
    const started = await browser.open(`${app.url}${users}/oauth2/start`, {
      method: "POST",
      headers: { origin: app.origin },
    });
    const { url } = (await started.json()) as { url: string };
    const location = await app.consent(new URL(url), "owner@example.com");
    const finished = await browser.open(location.replace(app.origin, app.url));
    expect(finished.status).toBe(303);
    for (const [response, kind] of [
      [started, "state"],
      [finished, "session"],
    ] as const) {
      const cookie = response.headers
        .getSetCookie()
        .find((line) => line.startsWith(`__Host-iglo_${kind}_${managedId}=`) && /=[^;]/.test(line));
      const attributes = cookie?.split("; ") ?? [];
      for (const attribute of ["Path=/", "Secure", "HttpOnly", "SameSite=Lax"]) {
        expect(attributes, kind).toContain(attribute);
      }
      expect(cookie).not.toContain("Domain=");
    }
  } finally {
    await app.close();
  }
}, 60_000);

test("only a cookie with the exact name counts, whatever bytes surround it", async () => {
  const app = await fixture({ unmanaged: false, publicOrigin: "https://app.example" });
  try {
    const browser = new Browser();
    const started = await browser.open(`${app.url}${users}/oauth2/start`, {
      method: "POST",
      headers: { origin: app.origin },
    });
    const { url } = (await started.json()) as { url: string };
    const location = await app.consent(new URL(url), "owner@example.com");
    const callback = location.replace(app.origin, app.url);
    const session = `${app.url}${users}/oauth2/session`;

    for (const cookie of lookalikes(browser.cookies)) {
      expect(await sendRawCookie("GET", callback, cookie, app.origin)).toBe(403);
    }
    // the genuine cookie still works next to a lookalike in front of it
    const planted = `\u00a0${browser.cookies.replace(/=.*/, "=other")}`;
    expect((await browser.open(callback)).status).toBe(303);
    for (const cookie of lookalikes(browser.cookies)) {
      expect(await sendRawCookie("POST", session, cookie, app.origin)).toBe(403);
    }
    const handoff = `${planted.replace("_state_", "_session_")}; \t${browser.cookies} `;
    expect(await sendRawCookie("POST", session, handoff, app.origin)).toBe(200);
  } finally {
    await app.close();
  }
}, 60_000);
