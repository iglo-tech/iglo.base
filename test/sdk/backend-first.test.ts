import { expect, test } from "bun:test";
import { rmSync } from "node:fs";
import { join } from "node:path";
import Client, { BaseAuthStore } from "@iglo.tech/iglo.base";
import {
  createServiceClient,
  createSessionCache,
  SSR_NO_CACHE_HEADERS,
} from "@iglo.tech/iglo.base/ssr";
import { createReactRouterAuth } from "@iglo.tech/iglo.base/ssr/react-router";
import { createPrivateApp } from "@examples/bun/server";
import { copyDataDir, fixtureDir } from "@test/scenarios/fixture";
import { setMFA } from "@test/scenarios/record-auth-prepare";
import { superuserToken } from "@test/scenarios/record-crud";
import { smtpToSink } from "@test/scenarios/settings-prepare";
import { startServer, tempDir } from "@test/support/executable";
import { sharedSmtpSink } from "@test/support/smtp-sink";

const origin = "https://private.example.com";
const email = "test@example.com";
const other = "test2@example.com";
const password = "1234567890";

async function backend(run: (url: string) => Promise<void>, mfa = false) {
  const root = tempDir();
  const dataDir = join(root, "pb_data");
  try {
    copyDataDir(fixtureDir, dataDir);
    setMFA("users", mfa, "")({ dataDir });
    smtpToSink()({ dataDir });
    const server = await startServer([], dataDir);
    try {
      await run(server.url);
    } finally {
      await server.stop();
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

function privateResponse(headers: Headers) {
  for (const [name, value] of Object.entries(SSR_NO_CACHE_HEADERS)) {
    expect(headers.get(name)).toBe(value);
  }
}

function sessionCookie(headers: Headers): string {
  privateResponse(headers);
  const line = headers.getSetCookie().find((item) => item.startsWith("__Host-pb_auth=")) ?? "";
  for (const attribute of ["HttpOnly", "Secure", "SameSite=Lax", "Path=/"]) {
    expect(line).toContain(attribute);
  }
  expect(line).not.toContain("Domain=");
  return line.split(";")[0] ?? "";
}

function post(path: string, fields: Record<string, string>, cookie = "", from = origin) {
  return new Request(origin + path, {
    method: "POST",
    headers: { origin: from, cookie },
    body: new URLSearchParams(fields),
  });
}

function get(path: string, cookie: string, authorization = "") {
  return new Request(origin + path, { headers: { cookie, authorization } });
}

async function mailValue(recipient: string, pattern: RegExp, start: number) {
  const messages = sharedSmtpSink().messages;
  const deadline = Date.now() + 5000;
  while (Date.now() < deadline) {
    for (const message of messages.slice(start)) {
      if (message.to.includes(recipient)) {
        const value = pattern.exec(message.data)?.[1];
        if (value) {
          return value;
        }
      }
    }
    await Bun.sleep(10);
  }
  throw new Error("Missing auth mail");
}

test(
  "server-only adapter isolates two signed-in users, rejects CSRF and leaves browser paths to the app",
  () =>
    backend(async (url) => {
      const auth = createReactRouterAuth({
        url,
        origin,
        sessionCache: createSessionCache(),
        mode: "server-only",
      });
      async function session(request: Request) {
        const result = await auth.session(request);
        if ("response" in result) {
          throw new Error("Unexpected adapter response " + result.response.status);
        }
        return result;
      }
      const users = await Promise.all(
        [email, other].map(async (identity) => {
          const { session: current, headers } = await session(post("/login", {}));
          const { record } = await current.server
            .collection("users")
            .authWithPassword(identity, password);
          expect(await current.browserToken()).toBeNull();
          return { cookie: sessionCookie(headers()), id: record.id };
        }),
      );
      expect(users[0]?.id).not.toBe(users[1]?.id);
      await Promise.all(
        users.flatMap(({ cookie, id }) =>
          ["/me", "/private", "/api/pb/renew", "/api/pb/popup"].map(async (path) => {
            const result = await session(post(path, {}, cookie));
            expect(result.session.server.authStore.record?.id).toBe(id);
            expect(await result.session.browserToken()).toBeNull();
            privateResponse(result.headers());
          }),
        ),
      );
      for (const { cookie } of users) {
        const result = await auth.session(
          post("/write", {}, cookie, "https://foreign.example.com"),
        );
        if (!("response" in result)) {
          throw new Error("Accepted foreign origin");
        }
        expect(result.response.status).toBe(403);
        privateResponse(result.response.headers);
      }
    }),
  120_000,
);

test(
  "Bun app handles cookies, bearer-only requests, logout, OTP and a scanner-safe password reset",
  () =>
    backend(async (url) => {
      const app = createPrivateApp(url, origin);
      const [a, b] = await Promise.all(
        [email, other].map(async (identity) => {
          const response = await app(post("/login", { email: identity, password }));
          expect(response.status).toBe(200);
          const cookie = sessionCookie(response.headers);
          const body = (await response.json()) as { id: string };
          expect(Object.keys(body)).toEqual(["id"]);
          return { cookie, id: body.id };
        }),
      );
      if (!a || !b) {
        throw new Error("Expected two sessions");
      }
      expect(a.id).not.toBe(b.id);
      for (const { cookie, id } of [a, b]) {
        const me = await app(get("/me", cookie));
        privateResponse(me.headers);
        expect(await me.json()).toEqual({ id });
        const refresh = await app(post("/refresh", {}, cookie));
        expect(await refresh.json()).toEqual({ id });
        privateResponse(refresh.headers);
        expect((await app(get("/api/me", cookie))).status).toBe(401);
        const rejected = await app(post("/logout", {}, cookie, "https://foreign.example.com"));
        expect(rejected.status).toBe(403);
        privateResponse(rejected.headers);
      }
      const token = (
        await new Client(url, new BaseAuthStore())
          .collection("users")
          .authWithPassword(email, password)
      ).token;
      const bearer = await app(get("/api/me", b.cookie, "Bearer " + token));
      expect(await bearer.json()).toEqual({ id: a.id });
      privateResponse(bearer.headers);
      expect(bearer.headers.has("set-cookie")).toBe(false);
      expect((await app(get("/api/me", b.cookie, "Bearer " + superuserToken))).ok).toBe(false);
      const logout = await app(post("/logout", {}, a.cookie));
      expect(logout.headers.get("set-cookie")).toContain("Max-Age=0");
      expect((await app(get("/me", ""))).status).toBe(401);
      expect(await (await app(get("/me", b.cookie))).json()).toEqual({ id: b.id });
      const start = sharedSmtpSink().messages.length;
      const otp = await app(post("/request-otp", { email }));
      const { otpId } = (await otp.json()) as { otpId: string };
      const code = await mailValue(email, /<strong>(\d+)<\/strong>/, start);
      const verified = await app(post("/otp", { otpId, code }));
      expect(await verified.json()).toEqual({ id: a.id });
      sessionCookie(verified.headers);
      expect((await app(post("/request-password-reset", { email }))).status).toBe(200);
      const path = await mailValue(email, /(\/auth\/confirm-password-reset\/[\w.-]+)/, start);
      const form = await app(get(path, ""));
      expect(form.headers.get("referrer-policy")).toBe("strict-origin");
      expect(await form.text()).toContain('method="post"');
      const changed = "different-test-password";
      expect((await app(post(path, { password: changed, passwordConfirm: changed }))).status).toBe(
        200,
      );
      const login = await app(post("/login", { email, password: changed }));
      expect(await login.json()).toEqual({ id: a.id });
    }),
  120_000,
);

test(
  "the Bun app receives verification and email-change links and confirms them by POST",
  () =>
    backend(async (url) => {
      const app = createPrivateApp(url, origin);
      const start = sharedSmtpSink().messages.length;
      expect((await app(post("/request-verification", { email }))).status).toBe(200);
      const verify = await mailValue(email, /(\/auth\/confirm-verification\/[\w.-]+)/, start);
      expect((await app(get(verify, ""))).status).toBe(200);
      expect((await app(post(verify, {}))).status).toBe(200);
      const login = await app(post("/login", { email, password }));
      const cookie = sessionCookie(login.headers);
      const newEmail = "changed@example.com";
      expect((await app(post("/request-email-change", { email: newEmail }, cookie))).status).toBe(
        200,
      );
      const change = await mailValue(newEmail, /(\/auth\/confirm-email-change\/[\w.-]+)/, start);
      expect((await app(get(change, cookie))).status).toBe(200);
      const confirmation = await app(post(change, { password }, cookie));
      expect(confirmation.status).toBe(200);
      expect(confirmation.headers.get("set-cookie")).toContain("Max-Age=0");
      const again = await app(post("/login", { email: newEmail, password }));
      expect(again.status).toBe(200);
      expect(await again.json()).toEqual(await login.json());
    }),
  120_000,
);

test(
  "Bun app keeps the password + OTP MFA challenge private until both factors succeed",
  () =>
    backend(async (url) => {
      const app = createPrivateApp(url, origin);
      const start = sharedSmtpSink().messages.length;
      const first = await app(post("/login", { email: other, password }));
      expect(first.status).toBe(401);
      privateResponse(first.headers);
      expect(first.headers.has("set-cookie")).toBe(false);
      const { mfaId } = (await first.json()) as { mfaId: string };
      expect(mfaId).toBeTruthy();
      const otp = await app(post("/request-otp", { email: other }));
      const { otpId } = (await otp.json()) as { otpId: string };
      const code = await mailValue(other, /<strong>(\d+)<\/strong>/, start);
      const complete = await app(post("/otp", { otpId, code, mfaId }));
      expect(complete.status).toBe(200);
      const cookie = sessionCookie(complete.headers);
      expect((await app(get("/me", cookie))).status).toBe(200);
    }, true),
  120_000,
);

async function provision(url: string) {
  const admin = new Client(url, new BaseAuthStore());
  admin.authStore.save(superuserToken);
  await admin.collections.create({ name: "workers", type: "auth" });
  const rule = '@request.auth.collectionName = "workers"';
  await admin.collections.create({
    name: "work_items",
    type: "base",
    listRule: rule,
    viewRule: rule,
    updateRule: rule,
    fields: [{ name: "done", type: "bool" }],
  });
  const task = await admin.collection("work_items").create({ done: false });
  const identity = "worker@example.com";
  const worker = await admin
    .collection("workers")
    .create({ email: identity, password, passwordConfirm: password });
  const options = { url, collection: "workers", identity, password };
  const client = await createServiceClient(options);
  return { admin, client, options, worker, task };
}

test(
  "a worker can update work but cannot create it or administer the service, including during rotation",
  () =>
    backend(async (url) => {
      const { admin, client, options, worker, task } = await provision(url);
      const tasks = client.collection("work_items");
      expect((await tasks.getFullList()).map((r) => r.id)).toEqual([task.id]);
      expect((await tasks.update(task.id, { done: true }))["done"]).toBe(true);
      await admin.collections.update("users", {
        createRule: null,
        updateRule: null,
        deleteRule: null,
      });
      for (const forbidden of [
        () => tasks.create({ done: false }),
        () => tasks.delete(task.id),
        () => client.collections.create({ name: "blocked", type: "base" }),
        () => client.collections.getList(),
        () => client.settings.getAll(),
        () => client.settings.update({ meta: { appName: "blocked" } }),
        () =>
          client
            .collection("users")
            .create({ email: "no@example.com", password, passwordConfirm: password }),
        () => client.collection("workers").update(worker.id, { verified: true }),
        () => client.backups.getFullList(),
        () => client.backups.create("blocked.zip"),
      ]) {
        await Promise.resolve(expect(forbidden()).rejects.toMatchObject({ status: 403 }));
      }
      const identity = "next-worker@example.com";
      const nextPassword = "new-worker-password";
      await admin
        .collection("workers")
        .create({ email: identity, password: nextPassword, passwordConfirm: nextPassword });
      const replacement = await createServiceClient({
        ...options,
        identity,
        password: nextPassword,
      });
      expect((await replacement.collection("work_items").getOne(task.id))["done"]).toBe(true);
      await admin
        .collection("workers")
        .update(worker.id, { password: nextPassword, passwordConfirm: nextPassword });
      await Promise.resolve(expect(tasks.getOne(task.id)).rejects.toMatchObject({ status: 400 }));
      const rotated = await createServiceClient({ ...options, password: nextPassword });
      expect((await rotated.collection("work_items").getOne(task.id)).id).toBe(task.id);
      expect((await replacement.collection("work_items").getOne(task.id)).id).toBe(task.id);
    }),
  120_000,
);

test(
  "native Bun realtime authorizes, delivers, reconnects and closes without DOM globals",
  () =>
    backend(async (url) => {
      for (const name of ["window", "document", "EventSource"]) {
        expect(name in globalThis).toBe(false);
      }
      const { admin, client, task } = await provision(url);
      const items = client.collection("work_items");
      let event = Promise.withResolvers<boolean>();
      let connected = Promise.withResolvers<void>();
      try {
        const stopConnect = await client.realtime.subscribe("PB_CONNECT", () =>
          connected.resolve(),
        );
        await connected.promise;
        const stop = await items.subscribe("*", (data) =>
          event.resolve(data.record["done"] as boolean),
        );
        await admin.collection("work_items").update(task.id, { done: true });
        expect(await event.promise).toBe(true);
        connected = Promise.withResolvers<void>();
        event = Promise.withResolvers<boolean>();
        await client.realtime.reconnect();
        await connected.promise;
        await admin.collection("work_items").update(task.id, { done: false });
        expect(await event.promise).toBe(false);
        await stopConnect();
        expect(client.realtime.isConnected).toBe(true);
        await stop();
        expect(client.realtime.isConnected).toBe(false);
        const pending = items.subscribe("*", () => {});
        await client.realtime.unsubscribe();
        await pending;
        expect(client.realtime.isConnected).toBe(false);
      } finally {
        await client.realtime.unsubscribe();
      }
    }),
  120_000,
);
