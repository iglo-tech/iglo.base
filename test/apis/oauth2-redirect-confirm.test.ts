// The confirmation step of the all-in-one OAuth2 redirect in-process, for what
// the scenarios (test/scenarios/record-auth-oauth2-redirect.ts) cannot reach:
// the rate limit window on an injected clock, hostile values in the page, its
// headers, and what is logged.

import { heapStats } from "bun:jsc";
import { afterEach, beforeEach, expect, test } from "bun:test";

import { newRouter } from "@/apis/base";
import type { App } from "@/app/app";
import { RealtimeClientIPKey } from "@/realtime/realtime-events";
import type { Mux } from "@/server/router";
import { Client } from "@/tools/subscriptions/client";
import type { Message } from "@/tools/subscriptions/message";

import { openFixtureApp } from "@test/app/app";
import type { TestApp } from "@test/app/app";
import { startClock } from "@test/differential/rate-limit/clock";
import { serveTest } from "@test/support/router";

const redirectIP = "192.0.2.2";
const failure = "http://localhost:8090/auth/oauth2-redirect-failure";
const success = "http://localhost:8090/auth/oauth2-redirect-success";

let app: TestApp;
let mux: Mux;
let clock: ReturnType<typeof startClock>;
let warnings: Array<{ message: string; attrs: unknown }>;

beforeEach(async () => {
  clock = startClock(new Date("2026-01-01T00:00:00Z"));
  app = await openFixtureApp({ clock });
  warnings = [];
  const logger: App["logger"] = {
    ...app.logger,
    warn: (message, attrs) => warnings.push({ message, attrs }),
  };
  mux = newRouter({ ...app, logger }).buildMux();
});

afterEach(() => app.cleanup());

function connect(connectionIP: string) {
  const client = new Client();
  const sent: Array<string> = [];
  client.listen({
    message: (m: Message) => sent.push(new TextDecoder().decode(m.data)),
    discarded: () => {},
  });
  client.set(RealtimeClientIPKey, connectionIP);
  client.subscribe("@oauth2");
  app.subscriptionsBroker.register(client);
  return { client, sent };
}

const redirect = (client: Client, code = "secret_code"): Promise<Response> =>
  serveTest(mux, {
    target: `/api/oauth2-redirect?code=${code}&state=${client.id()}`,
    remoteAddr: `${redirectIP}:1234`,
  });

const confirm = (
  values: Record<string, string>,
  headers: Record<string, string> = {},
  remoteAddr = `${redirectIP}:1234`,
): Promise<Response> =>
  serveTest(mux, {
    method: "POST",
    target: "/api/oauth2-redirect/confirm",
    headers: { "Content-Type": "application/x-www-form-urlencoded", ...headers },
    body: new URLSearchParams(values).toString(),
    remoteAddr,
  });

const keyOf = (page: string): string => /name="key" value="([^"]*)"/.exec(page)?.[1] ?? "";

test("the page is self-contained, uncached, unframed and leaks no referrer", async () => {
  const { client } = connect("192.0.2.1");
  const res = await redirect(client);
  const page = await res.text();

  expect(res.status).toBe(200);
  expect(res.headers.get("Content-Type")).toBe("text/html; charset=utf-8");
  expect(res.headers.get("Cache-Control")).toBe("no-store");
  expect(res.headers.get("Referrer-Policy")).toBe("no-referrer");
  expect(res.headers.get("X-Frame-Options")).toBe("DENY");
  const csp = res.headers.get("Content-Security-Policy") ?? "";
  expect(csp).toContain("default-src 'none'");
  expect(csp).toContain("frame-ancestors 'none'");
  const style = /<style>([^]*?)<\/style>/.exec(page)?.[1] ?? "";
  const hash = new Bun.CryptoHasher("sha256").update(style).digest("base64");
  expect(csp).toContain(`style-src 'sha256-${hash}'`);

  expect(page).not.toMatch(/<script|<link|<img|https?:|\/_\/|style=|secret_code/i);
  expect(page).toContain("192.0.2.1");
  expect(page).toContain(redirectIP);
});

test("inserted values are escaped", async () => {
  const { client } = connect(`"><script>alert('1')</script>&`);
  const page = await (await redirect(client)).text();
  expect(page).not.toContain("<script");
  expect(page).toContain("&quot;&gt;&lt;script&gt;alert(&#x27;1&#x27;)&lt;/script&gt;&amp;");
});

test("a form sent with a null origin, as no-referrer pages do, is accepted", async () => {
  const { client, sent } = connect("192.0.2.1");
  const key = keyOf(await (await redirect(client)).text());
  const res = await confirm({ state: client.id(), key }, { Origin: "null" });
  expect(res.status).toBe(303);
  expect(res.headers.get("Location")).toBe(success);
  expect(res.headers.get("Cache-Control")).toBe("no-store");
  expect(res.headers.get("Referrer-Policy")).toBe("no-referrer");
  expect(sent).toEqual([`{"state":"${client.id()}","code":"secret_code"}`]);
});

// subscribes again and confirms with a wrong key
async function attempt(c: Client, remoteAddr?: string): Promise<void> {
  c.subscribe("@oauth2");
  const res = await confirm({ state: c.id(), key: "wrong" }, {}, remoteAddr);
  expect(res.headers.get("Location")).toBe(failure);
  expect(c.hasSubscription("@oauth2")).toBe(false);
}

test("three confirmations per state and IP in 180 seconds", async () => {
  const { client, sent } = connect("192.0.2.1");
  const other = connect("192.0.2.1");
  const invalid = `{"state":"${client.id()}","code":"","error":"Missing or invalid OAuth2 client data."}`;
  const limited = `{"state":"${client.id()}","code":"","error":"Too many attempts, please try again later."}`;

  for (let i = 0; i < 4; i++) {
    await attempt(client);
  }
  expect(sent.splice(0)).toEqual([invalid, invalid, invalid, limited]);

  // another state and another address have their own allowance
  await attempt(other.client);
  expect(other.sent[0]).toContain("Missing or invalid OAuth2 client data.");
  await attempt(client, "192.0.2.3:1234");
  expect(sent.splice(0)).toEqual([invalid]);

  clock.advance(179_000);
  await attempt(client);
  expect(sent.splice(0)).toEqual([limited]);
  clock.advance(2000);
  await attempt(client);
  expect(sent).toEqual([invalid]);
});

test("the warnings name the client and never the code or the key", async () => {
  const { client } = connect("192.0.2.1");
  const clientId = client.id();
  const key = keyOf(await (await redirect(client)).text());
  expect(warnings).toEqual([]);

  await confirm({ state: clientId });
  await confirm({ state: clientId, key });
  await redirect(client);
  await serveTest(mux, { target: "/api/oauth2-redirect", remoteAddr: `${redirectIP}:1234` });
  for (let i = 0; i < 3; i++) {
    client.subscribe("@oauth2");
    await confirm({ state: clientId, key: "wrong" });
  }

  const missing = "Missing or invalid OAuth2 subscription client";
  const failed = "Failed OAuth2 redirect due to an error or missing code parameter";
  const invalid = { error: "Missing or invalid OAuth2 client data.", clientId };
  expect(warnings).toEqual([
    { message: failed, attrs: { error: "Cancelled authentication.", clientId } },
    { message: missing, attrs: { error: null, clientId } },
    { message: missing, attrs: { error: null, clientId, userIP: redirectIP } },
    { message: "Missing OAuth2 state parameter", attrs: { userIP: redirectIP } },
    { message: failed, attrs: invalid },
    { message: failed, attrs: invalid },
    {
      message: "OAuth2 redirect confirm - internal rate limit reached",
      attrs: { clientId, userIP: redirectIP },
    },
    {
      message: failed,
      attrs: { error: "Too many attempts, please try again later.", clientId },
    },
  ]);
  const text = JSON.stringify(warnings);
  expect(text).not.toContain("secret_code");
  expect(text).not.toContain(key);
});

const redirectFrom = (client: Client, code: string, ip: string): Promise<Response> =>
  serveTest(mux, {
    method: "POST",
    target: "/api/oauth2-redirect",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ code, state: client.id() }).toString(),
    remoteAddr: `${ip}:1234`,
  });

function heldBytes(): number {
  Bun.gc(true);
  const { heapSize, extraMemorySize } = heapStats();
  return heapSize + extraMemorySize;
}

test("unanswered redirects of one client hold no memory and leave its own sign-in alone", async () => {
  const { client, sent } = connect("192.0.2.1");
  const key = keyOf(await (await redirect(client, "own_code")).text());
  await redirectFrom(client, "warm-up", "198.51.100.1");

  const before = heldBytes();
  for (let i = 0; i < 300; i++) {
    const code = String(i).padEnd(200_000, "x");
    const res = await redirectFrom(client, code, `198.51.100.${i % 250}`);
    expect(res.status).toBe(200);
    await res.arrayBuffer();
  }
  // the codes add up to 60 MB
  expect(heldBytes() - before).toBeLessThan(15_000_000);

  const res = await confirm({ state: client.id(), key });
  expect(res.headers.get("Location")).toBe(success);
  expect(sent).toEqual([`{"state":"${client.id()}","code":"own_code"}`]);
});

test("a key works only for its own client and only as issued", async () => {
  const first = connect("192.0.2.1");
  const second = connect("192.0.2.1");
  const key = keyOf(await (await redirect(first.client)).text());
  await redirect(second.client);

  const changed = (key.startsWith("A") ? "B" : "A") + key.slice(1);
  for (const [{ client, sent }, value] of [
    [second, key],
    [first, changed],
  ] as const) {
    const res = await confirm({ state: client.id(), key: value });
    expect(res.headers.get("Location")).toBe(failure);
    expect(sent).toEqual([
      `{"state":"${client.id()}","code":"","error":"Missing or invalid OAuth2 client data."}`,
    ]);
  }
});

test("the confirmed code is the redirect's, byte for byte", async () => {
  const { client, sent } = connect("192.0.2.1");
  const code = `4/0A+b c&d="é€😀"<\\>`;
  const key = keyOf(await (await redirectFrom(client, code, redirectIP)).text());
  expect((await confirm({ state: client.id(), key })).headers.get("Location")).toBe(success);
  expect(JSON.parse(sent[0] ?? "")).toEqual({ state: client.id(), code });
});
