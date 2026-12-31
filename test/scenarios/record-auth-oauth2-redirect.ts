// Upstream: apis/record_auth_with_oauth2_redirect_test.go
//
// Upstream's test registers stub clients in Go; here they are real SSE
// streams (test/realtime/scenario.ts), so both servers can run them. The Go
// checks of a client's state become what a client can observe:
//
//   - "the @oauth2 subscription was removed": a second redirect for the same
//     client fails;
//   - "client with different IP": the redirect comes from the connection's
//     source address 127.0.0.2 instead of a trusted proxy header (the
//     trusted proxy path is test/differential/serve/trusted-proxy.test.ts);
//   - "require confirmation flag": the subscription carries Sec-Fetch-Site;
//   - the confirmation key comes from the served page, not from the store;
//   - "discarded client with @oauth2 subscription": the stream was closed.
//
// The end of a redirect is recorded as the app-owned destination (the differences
// in docs/design/04-api-compatibility.md); upstreamObservation maps upstream's
// own pages to it.
//
// The Apple name in the store is checked in-process
// (test/apis/record-auth-with-oauth2.test.ts). ExpectedEvents are dropped.

import { expect } from "bun:test";

import { request } from "@test/realtime/client";
import type { HttpResult } from "@test/realtime/client";
import { events } from "@test/realtime/scenario";
import type {
  ObservedValue,
  Observation,
  RealtimeScenario,
  ScenarioContext,
} from "@test/realtime/scenario";
import type { RealtimeStream } from "@test/realtime/client";

const failure = "http://localhost:8090/auth/oauth2-redirect-failure";
const success = "http://localhost:8090/auth/oauth2-redirect-success";

const formHeaders = { "Content-Type": "application/x-www-form-urlencoded" };

function redirectResult(res: HttpResult, method = "GET"): Observation {
  return { method, status: res.status, location: res.headers.get("location"), body: res.body };
}

// Upstream's end of a redirect as iglo.base's: the dashboard pages of v0.42.3,
// the HTML pages (200 and 400) of v0.43.0 and later.
export function upstreamObservation(value: ObservedValue): ObservedValue {
  if (Array.isArray(value)) {
    return value.map(upstreamObservation);
  }
  if (value === null || typeof value !== "object") {
    return value;
  }
  const o = value as Observation;
  const { method, status, location, body } = o;
  if (typeof location === "string") {
    return { ...o, location: location.replace("../_/#", "http://localhost:8090") };
  }
  const ended =
    typeof method === "string" && typeof body === "string"
      ? status === 200 && body.includes("<h3>Authentication completed</h3>")
        ? success
        : status === 400 && body.includes("<h3>Authentication failed</h3>")
          ? failure
          : undefined
      : undefined;
  if (ended !== undefined) {
    return { method, status: method === "GET" ? 307 : 303, location: ended, body: "" };
  }
  return Object.fromEntries(Object.entries(o).map(([k, v]) => [k, upstreamObservation(v)]));
}

// the confirmation page, without its markup and its random key
function confirmPage(res: HttpResult) {
  const text = res.body.replaceAll(/<style>[^]*?<\/style>|<[^>]*>/g, " ").replaceAll(/\s+/g, " ");
  const attr = (pattern: RegExp): string => pattern.exec(res.body)?.[1] ?? "";
  const key = attr(/<button type="submit" name="key" value="([^"]*)"/);
  return {
    key,
    page: {
      status: res.status,
      location: res.headers.get("location"),
      type: res.headers.get("content-type"),
      form: attr(/<form (action="[^"]*" method="[^"]*")/),
      state: attr(/<input type="hidden" name="state" value="([^"]*)"/),
      keyLength: key.length,
      buttons: [...res.body.matchAll(/<button [^>]*>([^<]*)</g)].map((m) => m[1]),
      hostText: text.includes(
        "The host that initiated the authentication differs from the redirect.",
      ),
      ipText: /The client IP \( ?(.*?) ?\) that .*? authorized \( ?(.*?) ?\)\./
        .exec(text)
        ?.slice(1),
    },
  };
}

function confirm(ctx: ScenarioContext, values: Record<string, string>): Promise<HttpResult> {
  return request(ctx.url, "/api/oauth2-redirect/confirm", {
    method: "POST",
    headers: formHeaders,
    body: urlEncoded(values),
  });
}

const otherIP = "127.0.0.2";

function expectPage(o: Observation, id: string, ips?: Array<string>): void {
  expect(o).toEqual({
    status: 200,
    location: null,
    type: "text/html; charset=utf-8",
    form: 'action="/api/oauth2-redirect/confirm" method="POST"',
    state: id,
    keyLength: 50,
    buttons: ["Cancel authentication", "Confirm authentication"],
    hostText: ips === undefined,
    ipText: ips,
  });
}

// A redirect from another IP, then `answer` (with the page's key), then a
// confirmation that must fail because the subscription is gone.
function confirmScenario(
  name: string,
  answer: (ctx: ScenarioContext, id: string, key: string) => Promise<HttpResult>,
  location: string,
  message: (id: string) => string,
): RealtimeScenario {
  return {
    func: "TestRecordAuthWithOAuth2Redirect",
    name: `redirect confirmation - ${name}`,
    since: "v0.43.0",
    run: async (ctx) => {
      const stream = await subscribed(ctx, "test1", "@oauth2");
      const id = stream.clientId;
      const { page, key } = confirmPage(await get(ctx, `?code=123&state=${id}`, otherIP));
      const before = events(await stream.settle());
      const answered = redirectResult(await answer(ctx, id, key), "POST");
      const reused = redirectResult(await confirm(ctx, { state: id, key }), "POST");
      return { id, page, before, answered, reused, messages: events(await stream.settle()) };
    },
    check(o) {
      const id = o["id"] as string;
      expectPage(o["page"] as Observation, id, ["127.0.0.1", otherIP]);
      expect(o["before"]).toEqual([]);
      expectRedirect(o["answered"] as Observation, 303, location);
      expectRedirect(o["reused"] as Observation, 303, failure);
      expect(o["messages"]).toEqual([{ id, event: "@oauth2", data: message(id) }]);
    },
  };
}

// Whether the redirect of the connection's own IP asks for a confirmation
// after subscriptions with these Sec-Fetch-Site values ("" for no header).
function fetchSiteScenario(sites: Array<string>, asks: boolean): RealtimeScenario {
  return {
    func: "TestRecordAuthWithOAuth2Redirect",
    name: `redirect confirmation - Sec-Fetch-Site ${sites.map((s) => s || "(none sent)").join(", then ")}`,
    since: "v0.43.0",
    run: async (ctx) => {
      const stream = await ctx.open();
      const id = stream.clientId;
      const statuses: Array<number> = [];
      for (const site of sites) {
        const headers: Record<string, string> = site === "" ? {} : { "Sec-Fetch-Site": site };
        const res = await ctx.subscribe(id, ["@oauth2"], undefined, undefined, headers);
        statuses.push(res.status);
      }
      const res = await get(ctx, `?code=123&state=${id}`);
      const result = asks ? confirmPage(res).page : redirectResult(res);
      return { id, statuses, result, messages: events(await stream.settle()) };
    },
    check(o) {
      const result = o["result"] as Observation;
      expect(o["statuses"]).toEqual(sites.map(() => 204));
      if (asks) {
        expectPage(result, o["id"] as string);
      } else {
        expectRedirect(result, 307, success);
      }
      expect((o["messages"] as Array<unknown>).length).toBe(asks ? 0 : 1);
    },
  };
}

function get(ctx: ScenarioContext, query: string, localAddress?: string): Promise<HttpResult> {
  return request(ctx.url, `/api/oauth2-redirect${query}`, { localAddress });
}

function post(
  ctx: ScenarioContext,
  body: string,
  headers: Record<string, string> = formHeaders,
): Promise<HttpResult> {
  return request(ctx.url, "/api/oauth2-redirect", { method: "POST", headers, body });
}

// a client subscribed to the topics
async function subscribed(ctx: ScenarioContext, ...topics: Array<string>): Promise<RealtimeStream> {
  const stream = await ctx.open();
  const res = await ctx.subscribe(stream.clientId, topics);
  if (res.status !== 204) {
    throw new Error(`subscribe: ${res.status} ${res.body}`);
  }
  return stream;
}

const urlEncoded = (values: Record<string, string>): string =>
  new URLSearchParams(values).toString();

function expectRedirect(o: Observation, status: number, location: string): void {
  expect(o["status"]).toBe(status);
  expect(o["location"]).toBe(location);
}

// runs one redirect for a client, then a second one that must fail because
// the subscription is gone
function clientScenario(
  name: string,
  topics: Array<string>,
  send: (ctx: ScenarioContext, id: string) => Promise<HttpResult>,
  status: number,
  location: string,
  message?: (id: string) => string,
): RealtimeScenario {
  return {
    func: "TestRecordAuthWithOAuth2Redirect",
    name,
    run: async (ctx) => {
      const stream = await subscribed(ctx, ...topics);
      const id = stream.clientId;
      const first = redirectResult(await send(ctx, id), status === 303 ? "POST" : "GET");
      const second = redirectResult(await get(ctx, `?code=again&state=${id}`));
      return { first, second, id, messages: events(await stream.settle()) };
    },
    check(o) {
      expectRedirect(o["first"] as Observation, status, location);
      expectRedirect(o["second"] as Observation, 307, failure);
      const messages = o["messages"] as Array<{ event: string; data: string }>;
      expect(messages.map((m) => m.event)).toEqual(message ? ["@oauth2"] : []);
      if (message) {
        expect(messages[0]?.data).toBe(message(o["id"] as string));
      }
    },
  };
}

const appleUser = `{"name":{"firstName":"aaa","lastName":"${"b".repeat(200)}"}}`;

export const oauth2RedirectScenarios: Array<RealtimeScenario> = [
  {
    func: "TestRecordAuthWithOAuth2Redirect",
    name: "no state query param",
    run: async (ctx) => redirectResult(await get(ctx, "?code=123")),
    check: (o) => expectRedirect(o, 307, failure),
  },
  {
    func: "TestRecordAuthWithOAuth2Redirect",
    name: "invalid or missing client",
    run: async (ctx) => redirectResult(await get(ctx, "?code=123&state=missing")),
    check: (o) => expectRedirect(o, 307, failure),
  },
  clientScenario(
    "no code query param",
    ["test1", "@oauth2"],
    (ctx, id) => get(ctx, `?state=${id}`),
    307,
    failure,
    (id) => `{"state":"${id}","code":""}`,
  ),
  clientScenario(
    "error query param",
    ["test1", "@oauth2"],
    (ctx, id) => get(ctx, `?error=example&code=123&state=${id}`),
    307,
    failure,
    (id) => `{"state":"${id}","code":"123","error":"example"}`,
  ),
  {
    func: "TestRecordAuthWithOAuth2Redirect",
    name: "discarded client with @oauth2 subscription",
    run: async (ctx) => {
      const stream = await subscribed(ctx, "@oauth2");
      const id = stream.clientId;
      stream.close();
      // the client is unregistered once the server notices the closed stream
      for (let i = 0; i < 50 && (await ctx.subscribe(id, [])).status !== 404; i++) {
        await Bun.sleep(20);
      }
      return redirectResult(await get(ctx, `?code=123&state=${id}`));
    },
    check: (o) => expectRedirect(o, 307, failure),
  },
  {
    func: "TestRecordAuthWithOAuth2Redirect",
    name: "client without @oauth2 subscription",
    run: async (ctx) => {
      const stream = await subscribed(ctx, "test1", "test2");
      const result = redirectResult(await get(ctx, `?code=123&state=${stream.clientId}`));
      return { result, messages: events(await stream.settle()) };
    },
    check(o) {
      expectRedirect(o["result"] as Observation, 307, failure);
      expect(o["messages"]).toEqual([]);
    },
  },
  clientScenario(
    "client with @oauth2 subscription",
    ["test1", "@oauth2"],
    (ctx, id) => get(ctx, `?code=123&state=${id}`),
    307,
    success,
    (id) => `{"state":"${id}","code":"123"}`,
  ),
  clientScenario(
    "(POST) client with @oauth2 subscription",
    ["test1", "@oauth2"],
    (ctx, id) => post(ctx, urlEncoded({ code: "123", state: id })),
    303,
    success,
    (id) => `{"state":"${id}","code":"123"}`,
  ),
  clientScenario(
    "(POST) Apple user's name json (nameKey error)",
    ["test1", "@oauth2"],
    (ctx, id) => post(ctx, urlEncoded({ code: "a".repeat(986), state: id, user: appleUser })),
    303,
    success,
    (id) => `{"state":"${id}","code":"${"a".repeat(986)}"}`,
  ),
  clientScenario(
    "(POST) Apple user's name json",
    ["test1", "@oauth2"],
    (ctx, id) => post(ctx, urlEncoded({ code: "a".repeat(985), state: id, user: appleUser })),
    303,
    success,
    (id) => `{"state":"${id}","code":"${"a".repeat(985)}"}`,
  ),
  // Redirect confirmation
  // -----------------------------------------------------------
  confirmScenario(
    "confirm",
    (ctx, id, key) => confirm(ctx, { state: id, key }),
    success,
    (id) => `{"state":"${id}","code":"123"}`,
  ),
  confirmScenario(
    "confirm (JSON body)",
    (ctx, id, key) =>
      request(ctx.url, "/api/oauth2-redirect/confirm", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ state: id, key }),
      }),
    success,
    (id) => `{"state":"${id}","code":"123"}`,
  ),
  confirmScenario(
    "cancel",
    (ctx, id) => confirm(ctx, { state: id }),
    failure,
    (id) => `{"state":"${id}","code":"","error":"Cancelled authentication."}`,
  ),
  confirmScenario(
    "confirm (different key)",
    (ctx, id) => confirm(ctx, { state: id, key: "invalid" }),
    failure,
    (id) => `{"state":"${id}","code":"","error":"Missing or invalid OAuth2 client data."}`,
  ),
  confirmScenario(
    "confirm (the key of another client store value)",
    (ctx, id) => confirm(ctx, { state: id, key: "pbRealtimeClientIP" }),
    failure,
    (id) => `{"state":"${id}","code":"","error":"Missing or invalid OAuth2 client data."}`,
  ),
  {
    func: "TestRecordAuthWithOAuth2Redirect",
    name: "redirect confirmation - client with discarded @oauth2 subscription",
    since: "v0.43.0",
    run: async (ctx) => {
      const { clientId } = await subscribed(ctx, "test1");
      return redirectResult(await confirm(ctx, { state: clientId }), "POST");
    },
    check: (o) => expectRedirect(o, 303, failure),
  },
  {
    func: "TestRecordAuthWithOAuth2Redirect",
    name: "redirect confirmation - missing client",
    since: "v0.43.0",
    run: async (ctx) => redirectResult(await confirm(ctx, { state: "missing" }), "POST"),
    check: (o) => expectRedirect(o, 303, failure),
  },
  {
    func: "TestRecordAuthWithOAuth2Redirect",
    name: "redirect confirmation - an unreadable body",
    since: "v0.43.0",
    run: async (ctx) =>
      redirectResult(
        await request(ctx.url, "/api/oauth2-redirect/confirm", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: `{"state"`,
        }),
        "POST",
      ),
    check: (o) => expectRedirect(o, 303, failure),
  },
  {
    // the @oauth2 subscription's own IP no longer counts (it did in v0.42.3)
    func: "TestRecordAuthWithOAuth2Redirect",
    name: "redirect confirmation - the subscription's IP",
    since: "v0.43.0",
    run: async (ctx) => {
      const { clientId: id } = await ctx.open();
      const { status } = await ctx.subscribe(id, ["@oauth2"], undefined, otherIP);
      const { page } = confirmPage(await get(ctx, `?code=123&state=${id}`, otherIP));
      return { id, status, page };
    },
    check(o) {
      expect(o["status"]).toBe(204);
      expectPage(o["page"] as Observation, o["id"] as string, ["127.0.0.1", otherIP]);
    },
  },
  {
    // an error is not worth a confirmation
    ...clientScenario(
      "redirect confirmation - an error from another IP",
      ["@oauth2"],
      (ctx, id) => get(ctx, `?error=denied&code=123&state=${id}`, otherIP),
      307,
      failure,
      (id) => `{"state":"${id}","code":"123","error":"denied"}`,
    ),
    since: "v0.43.0",
  },
  {
    // the fourth confirmation of a client that keeps subscribing again; the
    // earlier key stays valid while the client is connected
    func: "TestRecordAuthWithOAuth2Redirect",
    name: "redirect confirmation - rate limit",
    since: "v0.43.0",
    run: async (ctx) => {
      const stream = await subscribed(ctx, "@oauth2");
      const id = stream.clientId;
      const { key } = confirmPage(await get(ctx, `?code=123&state=${id}`, otherIP));
      const results: Array<Observation> = [];
      for (let i = 0; i < 4; i++) {
        await ctx.subscribe(id, ["@oauth2"]);
        results.push(redirectResult(await confirm(ctx, { state: id, key }), "POST"));
      }
      return { id, results, messages: events(await stream.settle()) };
    },
    check(o) {
      const id = o["id"] as string;
      const sent = (o["messages"] as Array<{ data: string }>).map((m) => m.data);
      const code = `{"state":"${id}","code":"123"}`;
      expect(sent).toEqual([
        code,
        code,
        code,
        `{"state":"${id}","code":"","error":"Too many attempts, please try again later."}`,
      ]);
      const locations = (o["results"] as Array<Observation>).map((r) => r["location"]);
      expect(locations).toEqual([success, success, success, failure]);
    },
  },
  fetchSiteScenario([""], false),
  fetchSiteScenario(["same-origin"], false),
  fetchSiteScenario(["same-site"], false),
  fetchSiteScenario(["cross-site"], true),
  fetchSiteScenario(["none"], true),
  fetchSiteScenario(["cross-site", "same-site"], false),
  fetchSiteScenario(["cross-site", ""], false),
  fetchSiteScenario(["same-origin", "cross-site"], true),

  // beyond upstream's scenarios
  // -----------------------------------------------------------
  {
    func: "differential",
    name: "(POST) no state",
    run: async (ctx) => redirectResult(await post(ctx, urlEncoded({ code: "123" })), "POST"),
    check: (o) => expectRedirect(o, 303, failure),
  },
  {
    func: "differential",
    name: "(POST) unknown client",
    run: async (ctx) => redirectResult(await post(ctx, urlEncoded({ state: "missing" })), "POST"),
    check: (o) => expectRedirect(o, 303, failure),
  },
  {
    func: "differential",
    name: "(POST) an unreadable body",
    run: async (ctx) =>
      redirectResult(await post(ctx, `{"state"`, { "Content-Type": "application/json" }), "POST"),
    check: (o) => expectRedirect(o, 303, failure),
  },
  clientScenario(
    "(POST) error in the form",
    ["@oauth2"],
    (ctx, id) => post(ctx, urlEncoded({ error: "denied", state: id })),
    303,
    failure,
    (id) => `{"state":"${id}","code":"","error":"denied"}`,
  ),
  clientScenario(
    "(POST) a JSON body, where the Apple user is ignored",
    ["@oauth2"],
    (ctx, id) =>
      post(ctx, JSON.stringify({ state: id, code: "123", user: appleUser }), {
        "Content-Type": "application/json",
      }),
    303,
    success,
    (id) => `{"state":"${id}","code":"123"}`,
  ),
  clientScenario(
    "(POST) the query string is not read",
    ["@oauth2"],
    (ctx, id) =>
      request(ctx.url, `/api/oauth2-redirect?state=${id}&code=fromquery`, {
        method: "POST",
        headers: formHeaders,
        body: urlEncoded({ state: id, code: "fromform" }),
      }),
    303,
    success,
    (id) => `{"state":"${id}","code":"fromform"}`,
  ),
  clientScenario(
    "the code is escaped in the message",
    ["@oauth2"],
    (ctx, id) => get(ctx, `?code=a%22b%3Cc%3E%26%C3%A9&state=${id}`),
    307,
    success,
    (id) => `{"state":"${id}","code":"a\\"b<c>&é"}`,
  ),
];
