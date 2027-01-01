// The client's automatic auth refresh. The first group ports js-sdk v0.30.0 tests/Client.spec.ts
// ("autoAuthRefresh" and the initial store state). The clock and the timers are fake: nothing
// sleeps.
import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import Client from "@sdk/Client";
import { ClientResponseError } from "@sdk/ClientResponseError";
import { createBrowserClient } from "@sdk/ssr/browser-client";
import { createSuperuserClient } from "@sdk/ssr/superuser-client";
import { BaseAuthStore } from "@sdk/stores/BaseAuthStore";
import { LocalAuthStore } from "@sdk/stores/LocalAuthStore";
import type { SendOptions } from "@sdk/tools/options";
import { dummyJWT } from "@sdk-test/mocks";
import {
  API,
  authToken,
  fakeTimers,
  json,
  record,
  settle,
  stubApi,
  testClock,
} from "@sdk-test/ssr/browser-support";
import type { Handler } from "@sdk-test/ssr/browser-support";

const START = 1_800_000_000_000;
const REFRESH = "POST /api/collections/users/auth-refresh";

const real = {
  setTimeout: globalThis.setTimeout,
  clearTimeout: globalThis.clearTimeout,
  fetch: globalThis.fetch,
  now: Date.now,
  EventSource: globalThis.EventSource,
};

let clock: ReturnType<typeof testClock>;
let ft: ReturnType<typeof fakeTimers>;

beforeEach(() => {
  clock = testClock(START);
  ft = fakeTimers(clock);
  Object.assign(globalThis, ft.timers);
  Date.now = clock;
});

afterEach(() => {
  const { now, EventSource, ...globals } = real;
  Object.assign(globalThis, globals);
  Object.defineProperty(globalThis, "EventSource", {
    configurable: true,
    writable: true,
    value: EventSource,
  });
  Date.now = now;
});

/** Serves the routes on the global `fetch`; returns the recorded calls. */
function serve(routes: Record<string, Handler>) {
  const api = stubApi(clock, routes);
  globalThis.fetch = api.fetch as typeof fetch;
  return api.calls;
}

/** A token that lives `sec` from now. */
function tokenFor(sec: number, id = "u1"): string {
  return authToken(clock() / 1000 + sec, id);
}

function refreshed(sec: number, id = "u1"): Handler {
  return () => json(clock, 200, { token: tokenFor(sec, id), record: record(id) });
}

/** A route whose answer the test gives by hand. */
function held() {
  const answer = Promise.withResolvers<Response>();
  return { handler: (() => answer.promise) as Handler, resolve: answer.resolve };
}

describe("initial auth store state (upstream)", () => {
  test("is cleared if not valid", () => {
    const store = new LocalAuthStore();
    store.save(tokenFor(-10));
    expect(new Client(API, store).authStore.token).toBe("");
  });

  test("is preserved if valid", () => {
    const store = new LocalAuthStore();
    store.save(tokenFor(1000));
    const client = new Client(API, store);
    expect(client.authStore.token).not.toBe("");
    expect(client.authStore.isValid).toBe(true);
  });
});

describe("autoAuthRefresh (upstream)", () => {
  test("no token", async () => {
    const calls = serve({});
    expect(new Client(API).authStore.token).toBe("");
    await ft.advance(7000);
    expect(calls).toHaveLength(0);
  });

  test("expired token", async () => {
    const calls = serve({});
    const client = new Client(API);
    client.authStore.save(tokenFor(-10));
    expect(client.authStore.isValid).toBe(false);
    await ft.advance(7000);
    expect(calls).toHaveLength(0);
  });

  test("disabled", async () => {
    const calls = serve({});
    const client = new Client(API);
    client.autoAuthRefresh(false);
    client.authStore.save(tokenFor(3));
    await ft.advance(7000);
    expect(calls).toHaveLength(0);
  });

  test("non-refreshable token", async () => {
    const calls = serve({});
    const client = new Client(API);
    client.authStore.save(
      dummyJWT({ exp: START / 1000 + 3, id: "u1", collectionId: "users", refreshable: false }),
    );
    await ft.advance(7000);
    expect(calls).toHaveLength(0);
  });

  test("token.exp < threshold (fires immediately)", async () => {
    const calls = serve({ [REFRESH]: refreshed(1000) });
    const client = new Client(API);
    const token = tokenFor(3);
    client.authStore.save(token);
    await ft.advance(0);
    expect(calls).toHaveLength(1);
    expect(calls[0]?.headers.get("authorization")).toBe(token);
    expect(client.authStore.token).toBe(tokenFor(1000));
    expect(client.authStore.record?.id).toBe("u1");
  });

  test("token.exp > threshold, with a replaced store and the sign-in's expand and fields", async () => {
    const calls = serve({
      "POST /api/collections/users/auth-with-password": refreshed(10),
      [REFRESH]: refreshed(1000),
    });
    const client = new Client(API);
    client.authStore = new LocalAuthStore(); // the setter attaches the auto refresh listener
    await client
      .collection("users")
      .authWithPassword("test@example.com", "123456", { fields: "a", expand: "b" });

    await ft.advance(3999);
    expect(calls).toHaveLength(1);
    await ft.advance(1);
    expect(calls).toHaveLength(2);
    const query = new URL(calls[1]?.url ?? "").searchParams;
    expect([query.get("fields"), query.get("expand")]).toEqual(["a", "b"]);
    expect(client.authStore.token).toBe(authToken(START / 1000 + 1004));
  });

  test("a token that is there at the start", async () => {
    const calls = serve({ [REFRESH]: refreshed(1000) });
    const store = new LocalAuthStore();
    store.save(tokenFor(3));
    const client = new Client(API, store);
    await ft.advance(0);
    expect(calls).toHaveLength(1);
    expect(client.authStore.token).toBe(tokenFor(1000));
  });
});

describe("autoAuthRefresh", () => {
  test("keeps refreshing, and stops at a sign-out", async () => {
    const calls = serve({ [REFRESH]: refreshed(100) });
    const client = new Client(API, new BaseAuthStore());
    client.authStore.save(tokenFor(100));
    await ft.advance(94_000 * 3);
    expect(calls).toHaveLength(3);
    client.authStore.clear();
    await ft.advance(1_000_000);
    expect(calls).toHaveLength(3);
    expect(ft.count).toBe(0);
  });

  test("can be turned off and on again", async () => {
    const calls = serve({ [REFRESH]: refreshed(1000) });
    const client = new Client(API, new BaseAuthStore());
    client.authStore.save(tokenFor(100));
    client.autoAuthRefresh(false);
    expect(ft.count).toBe(0);
    client.autoAuthRefresh(true);
    await ft.advance(94_000);
    expect(calls).toHaveLength(1);
  });

  test("a failed refresh keeps the token and is not repeated", async () => {
    const calls = serve({ [REFRESH]: () => json(clock, 500, {}) });
    const client = new Client(API, new BaseAuthStore());
    const token = tokenFor(100);
    client.authStore.save(token);
    await ft.advance(200_000);
    expect(calls).toHaveLength(1);
    expect(client.authStore.token).toBe(token);
  });

  test("a token that is short by this device's clock is refreshed every 5 seconds, not in a loop", async () => {
    const calls = serve({ [REFRESH]: refreshed(3) });
    const client = new Client(API, new BaseAuthStore());
    client.authStore.save(tokenFor(3));
    await ft.advance(0);
    expect(calls).toHaveLength(1);
    expect(ft.delays()).toEqual([5000]);
    await ft.advance(20_000);
    expect(calls).toHaveLength(5);

    // saving the store again does not get around the interval
    for (let i = 0; i < 10; i++) {
      client.authStore.save(client.authStore.token, record());
      await ft.advance(0);
    }
    expect(calls).toHaveLength(5);
  });

  test("a refresh in flight during a sign-out does not sign the user back in", async () => {
    const answer = held();
    serve({ [REFRESH]: answer.handler });
    const client = new Client(API, new BaseAuthStore());
    client.authStore.save(tokenFor(3), record());
    await ft.advance(0);
    client.authStore.clear();
    answer.resolve(json(clock, 200, { token: tokenFor(1000), record: record() }));
    await settle();
    expect(client.authStore.token).toBe("");
    expect(client.authStore.record).toBeNull();
    expect(ft.count).toBe(0);
  });

  for (const status of [200, 401]) {
    test(`a refresh in flight during a user switch leaves the new user signed in (${status})`, async () => {
      const answer = held();
      serve({ [REFRESH]: answer.handler });
      const client = new Client(API, new BaseAuthStore());
      client.authStore.save(tokenFor(3), record());
      await ft.advance(0);
      const other = tokenFor(1000, "u2");
      client.authStore.save(other, record("u2"));
      answer.resolve(json(clock, status, { token: tokenFor(1000), record: record() }));
      await settle();
      expect(client.authStore.token).toBe(other);
      expect(client.authStore.record?.id).toBe("u2");
    });
  }

  test("a manual authRefresh() in flight during a sign-out returns its answer, but does not save it", async () => {
    const answer = held();
    serve({ [REFRESH]: answer.handler });
    const client = new Client(API, new BaseAuthStore());
    client.authStore.save(tokenFor(1000), record());
    const refreshing = client.collection("users").authRefresh();
    client.authStore.clear();
    const token = tokenFor(2000);
    answer.resolve(json(clock, 200, { token, record: record() }));
    expect((await refreshing).token).toBe(token);
    expect(client.authStore.token).toBe("");
  });

  test("a refresh in flight while the store is replaced does not change the new store", async () => {
    const answer = held();
    serve({ [REFRESH]: answer.handler });
    const client = new Client(API, new BaseAuthStore());
    client.authStore.save(tokenFor(3), record());
    await ft.advance(0);
    client.authStore = new BaseAuthStore();
    answer.resolve(json(clock, 200, { token: tokenFor(1000), record: record() }));
    await settle();
    expect(client.authStore.token).toBe("");
  });
});

/** Announces a connection whose OAuth2 sign-in the test completes. */
class OAuth2EventSource extends EventTarget {
  static last?: OAuth2EventSource;
  onerror: (() => void) | null = null;
  closed = false;
  constructor() {
    super();
    OAuth2EventSource.last = this;
    queueMicrotask(() => this.emit("PB_CONNECT", {}));
  }
  emit(type: string, data: { state?: string; code?: string }): void {
    this.dispatchEvent(
      new MessageEvent(type, { data: JSON.stringify(data), lastEventId: "state1" }),
    );
  }
  close(): void {
    this.closed = true;
  }
}

const oauth2Routes = {
  "GET /api/collections/users/auth-methods": () =>
    json(clock, 200, {
      oauth2: { providers: [{ name: "test", authURL: "https://p.test/?r=", codeVerifier: "v" }] },
    }),
  "POST /api/realtime": () => new Response(null, { status: 204 }),
  "POST /api/collections/users/auth-with-oauth2": refreshed(100),
  [REFRESH]: refreshed(100),
} satisfies Record<string, Handler>;

async function link(client: Client) {
  Object.defineProperty(globalThis, "EventSource", {
    configurable: true,
    writable: true,
    value: OAuth2EventSource,
  });
  const auth = await client.collection("users").authWithOAuth2({
    provider: "test",
    urlCallback: (url) => {
      expect(url).toContain("state=state1");
      OAuth2EventSource.last?.emit("@oauth2", { state: "state1", code: "c" });
    },
  });
  expect(auth.record.id).toBe("u1");
  expect(OAuth2EventSource.last?.closed).toBe(true);
}

describe("authWithOAuth2() leaves nothing behind", () => {
  test("on a signed-in client: no refresh after the sign-out", async () => {
    const calls = serve(oauth2Routes);
    const client = new Client(API, new BaseAuthStore());
    client.authStore.save(tokenFor(100), record());
    await link(client);
    client.authStore.clear();
    const before = calls.length;
    await ft.advance(1_000_000);
    expect(calls).toHaveLength(before);
    expect(ft.count).toBe(0);
  });

  test("on a browser client with a refreshable token: no refresh at all", async () => {
    const api = stubApi(clock, oauth2Routes);
    const calls = serve(oauth2Routes);
    const client = createBrowserClient({
      url: API,
      token: tokenFor(100),
      record: record(),
      fetch: api.fetch,
    });
    await link(client);
    client.authStore.clear();
    client.dispose();
    await ft.advance(1_000_000);
    expect(api.calls.filter((c) => c.path.endsWith("/auth-refresh"))).toHaveLength(0);
    expect(calls).toHaveLength(0); // every request of the flow uses the client's own fetch
    expect(ft.count).toBe(0);
  });
});

describe("the SDK's own deprecation warnings", () => {
  test("createSuperuserClient() with a password logs none, and still renews and signs in again", async () => {
    const warn = spyOn(console, "warn").mockImplementation(() => {});
    try {
      let logins = 0;
      let refreshes = 0;
      const auth = () => {
        const token = dummyJWT({
          exp: clock() / 1000 + 1000,
          id: "su1",
          collectionId: "_superusers",
          refreshable: true,
        });
        return json(clock, 200, { token, record: record("su1", "_superusers") });
      };
      const calls = serve({
        "POST /api/collections/_superusers/auth-with-password": () => {
          logins++;
          return auth();
        },
        "POST /api/collections/_superusers/auth-refresh": () => {
          refreshes++;
          return auth();
        },
        "GET /api/health": () => json(clock, 200, {}),
      });
      const client = await createSuperuserClient({ url: API, email: "a@x.test", password: "p" });
      await client.health.check();
      expect([logins, refreshes]).toEqual([1, 0]);

      clock.now += 800_000; // within the default 300 seconds of the expiry
      await client.health.check();
      expect([logins, refreshes]).toEqual([1, 1]);

      clock.now += 2_000_000; // expired
      await client.health.check();
      expect([logins, refreshes]).toEqual([2, 1]);
      expect(calls[calls.length - 1]?.headers.get("authorization")).toBe(client.authStore.token);
      expect(ft.count).toBe(0);
      expect(warn).not.toHaveBeenCalled();
    } finally {
      warn.mockRestore();
    }
  });

  test("the app's own autoRefreshThreshold still logs one", async () => {
    const warn = spyOn(console, "warn").mockImplementation(() => {});
    try {
      serve({ "POST /api/collections/_superusers/auth-with-password": refreshed(1000) });
      const client = new Client(API, new BaseAuthStore());
      await client
        .collection("_superusers")
        .authWithPassword("a@x.test", "p", { autoRefreshThreshold: 300 });
      expect(warn).toHaveBeenCalledTimes(1);
    } finally {
      warn.mockRestore();
    }
  });
});

test("a late 401 of an old session does not end the new one, and a current 401 ends it", async () => {
  const answer = held();
  serve({ "GET /old": answer.handler, "GET /now": () => json(clock, 401, {}) });
  const client = new Client(API, new BaseAuthStore());
  client.authStore.save(tokenFor(1000));
  const old = client.send("/old", {});
  client.authStore.save(tokenFor(1000, "u2"));
  answer.resolve(json(clock, 401, {}));
  expect(await old.catch((error: unknown) => error)).toBeInstanceOf(ClientResponseError);
  expect(client.authStore.token).toBe(tokenFor(1000, "u2"));
  const now = client.send("/now", {});
  expect(await now.catch((error: unknown) => error)).toBeInstanceOf(ClientResponseError);
  expect(client.authStore.token).toBe("");
});

const unauthorized = () => json(clock, 401, {});

/** Sends a request that the server refuses with 401; returns the token that the store then has. */
async function refused(client: Client, options: SendOptions = {}): Promise<string> {
  const error: unknown = await client.send("/x", options).catch((error_: unknown) => error_);
  expect(error).toMatchObject({ status: 401 });
  return client.authStore.token;
}

function signedIn() {
  const calls = serve({ "GET /x": unauthorized });
  const client = new Client(API, new BaseAuthStore());
  const token = tokenFor(1000);
  client.authStore.save(token, record());
  return { calls, client, token };
}

describe("a 401 ends only the session whose token was sent", () => {
  for (const from of ["another user", "a guest"]) {
    test(`a request of ${from} held in beforeSend does not end a later sign-in`, async () => {
      const { calls, client, token } = signedIn();
      if (from === "a guest") {
        client.authStore.clear();
      }
      const gate = Promise.withResolvers<void>();
      client.beforeSend = async (url, options) => {
        await gate.promise;
        return { url, options };
      };
      const answer = refused(client);
      const other = tokenFor(1000, "u2");
      client.authStore.save(other, record("u2"));
      gate.resolve();
      expect(await answer).toBe(other);
      expect(calls[0]?.headers.get("authorization")).toBe(from === "a guest" ? null : token);
    });
  }

  test("beforeSend refreshes the token and sends the new one: the session ends", async () => {
    const { client } = signedIn();
    client.beforeSend = async (url, options) => {
      await settle();
      const token = tokenFor(2000);
      client.authStore.save(token, record());
      return { url, options: { ...options, headers: { authorization: token } } };
    };
    expect(await refused(client)).toBe("");
  });

  test("beforeSend refreshes the token but sends the old one: the session stays", async () => {
    const { client } = signedIn();
    client.beforeSend = (url, options) => {
      client.authStore.save(tokenFor(2000), record());
      return { url, options };
    };
    expect(await refused(client)).toBe(tokenFor(2000));
  });

  test("the current token is recognized in every form that fetch and the server accept", async () => {
    const forms = [
      (token: string) => new Headers({ Authorization: token }),
      (token: string) => [["authorization", token]],
      (token: string) => ({ AUTHORIZATION: `Bearer ${token}` }),
    ];
    for (const form of forms) {
      const { client, token } = signedIn();
      client.beforeSend = (url, options) => ({
        url,
        options: { ...options, headers: form(token) },
      });
      expect(await refused(client)).toBe("");
    }
  });

  test("a request with another token, or with an empty one, does not end the session", async () => {
    const { client, token } = signedIn();
    expect(await refused(client, { headers: { Authorization: tokenFor(1000, "u2") } })).toBe(token);
    expect(await refused(client, { headers: { Authorization: "" } })).toBe(token);
  });

  test("without the header, a request counts for the session that started it", async () => {
    const { client } = signedIn();
    client.beforeSend = (url, options) => ({ url, options: { ...options, headers: {} } });
    expect(await refused(client)).toBe("");

    client.authStore.save(tokenFor(1000), record());
    const other = tokenFor(1000, "u2");
    client.beforeSend = (url, options) => {
      client.authStore.save(other, record("u2"));
      return { url, options: { ...options, headers: {} } };
    };
    expect(await refused(client)).toBe(other);
  });

  test("header pairs that fetch refuses still reject with a ClientResponseError", async () => {
    const { client } = signedIn();
    client.beforeSend = (url, options) => ({
      url,
      options: { ...options, headers: [["X-Name", "\u0141"]] as never },
    });
    const error: unknown = await client.send("/x", {}).catch((error_: unknown) => error_);
    expect(error).toBeInstanceOf(ClientResponseError);
  });
});
