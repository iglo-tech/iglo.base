import { expect, test } from "bun:test";
import { createBearerClient, createServiceClient } from "@sdk/ssr/index";
import {
  API,
  APP,
  authToken,
  json,
  record,
  stubApi,
  testClock,
} from "@sdk-test/ssr/browser-support";

const worker = {
  url: API,
  identity: "worker@example.com",
  password: "worker-test-secret",
  collection: "workers",
};

function api() {
  const clock = testClock(1_800_000_000_000);
  let logins = 0;
  let refreshes = 0;
  let reads = 0;
  let writes = 0;
  let current = "";
  const status = { refresh: 200, login: 200, read: 200, write: 200 };
  const auth = () => {
    current = authToken(clock() / 1000 + 300, "w1", "workers");
    return { token: current, record: record("w1", "workers") };
  };
  const server = stubApi(clock, {
    "POST /api/collections/workers/auth-with-password": (call) => {
      logins++;
      expect(call.headers.has("authorization")).toBe(false);
      expect(call.body).toEqual({ identity: worker.identity, password: worker.password });
      return json(clock, status.login, status.login === 200 ? auth() : {});
    },
    "POST /api/collections/workers/auth-refresh": (call) => {
      refreshes++;
      expect(call.headers.get("authorization")).toBe(current);
      return json(clock, status.refresh, status.refresh === 200 ? auth() : {});
    },
    "GET /tasks": (call) => {
      reads++;
      expect(call.headers.get("authorization")).toBe(current);
      return json(clock, status.read, {});
    },
    "PATCH /tasks": (call) => {
      writes++;
      expect(call.headers.get("authorization")).toBe(current);
      return json(clock, status.write, {});
    },
  });
  const fetch = (url: RequestInfo | URL, init?: RequestInit) => {
    expect(init?.cache).toBe("no-store");
    return server.fetch(url, init);
  };
  return { clock, fetch, status, counts: () => ({ logins, refreshes, reads, writes }) };
}

test("worker refresh and expiry each share a single flight across parallel reads", async () => {
  const { clock, fetch, counts } = api();
  const client = await createServiceClient({ ...worker, clock, fetch });
  expect(client.authStore.isSuperuser).toBe(false);
  const parallel = () => Promise.all(Array.from({ length: 20 }, () => client.send("/tasks", {})));
  await parallel();
  expect(counts()).toEqual({ logins: 1, refreshes: 0, reads: 20, writes: 0 });
  clock.now += 245_000;
  await parallel();
  expect(counts()).toEqual({ logins: 1, refreshes: 1, reads: 40, writes: 0 });
  clock.now += 301_000;
  await parallel();
  expect(counts()).toEqual({ logins: 2, refreshes: 1, reads: 60, writes: 0 });
});

test("one 401 fallback for refresh, no fallback on server or policy errors", async () => {
  const { clock, fetch, status, counts } = api();
  const client = await createServiceClient({ ...worker, clock, fetch });
  clock.now += 245_000;
  for (const code of [503, 403, 429]) {
    status.refresh = code;
    await Promise.resolve(
      expect(client.send("/tasks", {})).rejects.toMatchObject({ status: code }),
    );
  }
  expect(counts()).toEqual({ logins: 1, refreshes: 3, reads: 0, writes: 0 });
  status.refresh = 401;
  await client.send("/tasks", {});
  expect(counts()).toEqual({ logins: 2, refreshes: 4, reads: 1, writes: 0 });
  clock.now += 245_000;
  status.login = 400;
  const results = await Promise.allSettled(
    Array.from({ length: 10 }, () => client.send("/tasks", {})),
  );
  expect(results.every((result) => result.status === "rejected")).toBe(true);
  expect(counts()).toEqual({ logins: 3, refreshes: 5, reads: 1, writes: 0 });
});

test("read retries are bounded, writes are never replayed, permission errors do not trigger logins", async () => {
  const { clock, fetch, status, counts } = api();
  const client = await createServiceClient({ ...worker, clock, fetch });
  status.read = 403;
  await Promise.resolve(expect(client.send("/tasks", {})).rejects.toMatchObject({ status: 403 }));
  expect(counts().logins).toBe(1);
  status.read = 401;
  await Promise.resolve(expect(client.send("/tasks", {})).rejects.toMatchObject({ status: 401 }));
  expect(counts()).toEqual({ logins: 2, refreshes: 0, reads: 3, writes: 0 });
  status.write = 401;
  await Promise.resolve(
    expect(client.send("/tasks", { method: "PATCH" })).rejects.toMatchObject({ status: 401 }),
  );
  expect(counts().writes).toBe(1);
  status.read = 200;
  await client.send("/tasks", {});
  expect(counts().logins).toBe(3);
});

test("out of order 401s share a new login and never discard a newer session", async () => {
  const { clock, fetch, counts } = api();
  const pending = [Promise.withResolvers<Response>(), Promise.withResolvers<Response>()];
  const started = Promise.withResolvers<void>();
  let index = 0;
  const client = await createServiceClient({
    ...worker,
    clock,
    fetch: (url, init) => {
      if (String(url).endsWith("/tasks") && index < pending.length) {
        const current = pending[index++];
        if (index === pending.length) {
          started.resolve();
        }
        if (current) {
          return current.promise;
        }
      }
      return fetch(url, init);
    },
  });
  const first = client.send("/tasks", {});
  const second = client.send("/tasks", {});
  await started.promise;
  pending[0]?.resolve(json(clock, 401, {}));
  await first;
  pending[1]?.resolve(json(clock, 401, {}));
  await second;
  expect(counts().logins).toBe(2);
});

test("private helpers refuse privileged collections before sending any credentials", async () => {
  const { clock, fetch, counts } = api();
  const request = new Request(APP, { headers: { authorization: "Bearer test" } });
  for (const collection of [
    "_superusers",
    "_SUPERUSERS",
    "pbc_3142635823",
    "_pbc_2773867675",
    "",
  ]) {
    await Promise.resolve(
      expect(createServiceClient({ ...worker, collection, clock, fetch })).rejects.toBeInstanceOf(
        TypeError,
      ),
    );
    await Promise.resolve(
      expect(createBearerClient({ url: API, request, collection, fetch })).rejects.toBeInstanceOf(
        TypeError,
      ),
    );
  }
  expect(counts().logins).toBe(0);
});

test("a single bearer is validated by the selected collection on every request", async () => {
  const clock = testClock(1_800_000_000_000);
  const stub = stubApi(clock, {
    "POST /api/collections/users/auth-refresh": ({ headers }) => {
      const id = headers.get("authorization") ?? "";
      const name = id === "other" ? "clients" : "users";
      return json(clock, 200, {
        token: authToken(clock() / 1000 + 60, id, name),
        record: record(id, name),
      });
    },
  });
  const authenticate = (authorization: string) =>
    createBearerClient({
      url: API,
      collection: "users",
      fetch: stub.fetch,
      request: new Request(APP, { headers: { authorization, cookie: "pb_auth=unrelated" } }),
    });
  for (const header of ["", "Basic a", "Bearer a, Bearer b", "Bearer a b"]) {
    await Promise.resolve(expect(authenticate(header)).rejects.toMatchObject({ status: 401 }));
  }
  expect(stub.calls).toHaveLength(0);
  const [a, b] = await Promise.all([authenticate("Bearer a"), authenticate("bearer b")]);
  expect(a.authStore.record?.id).toBe("a");
  expect(b.authStore.record?.id).toBe("b");
  expect(stub.calls).toHaveLength(2);
  expect(stub.calls.every((call) => !call.headers.has("cookie"))).toBe(true);
  await Promise.resolve(
    expect(authenticate("Bearer other")).rejects.toMatchObject({ status: 401 }),
  );
});
