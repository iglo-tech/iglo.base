import { rejects } from "node:assert/strict";
import type { TextField } from "@/fields/text";
import { runCli } from "@/cli/root";
import { fixtureCopy, waitFor } from "@test/notify/support";
import { freePort } from "@test/support/executable";
import { createBackup } from "@/backups/create";
import { restoreBackup } from "@/backups/restore";
import {
  sendRecordAuthAlert,
  sendRecordOTP,
  sendRecordVerification,
  sendRecordPasswordReset,
  sendRecordChangeEmail,
} from "@/mail/mails/record";
import { routes, policies } from "@/webhooks/events";
import { saveRecordSync } from "@/records/record-save";
import { copyFileSync } from "node:fs";
import { findAllRecords } from "@/records/record-query";
import { superuserToken } from "@test/scenarios/record-crud";
import { newBaseCollection } from "@/collections/collection-model";
import { saveCollection, deleteCollection } from "@/collections/collection-save";
import { reloadSettings } from "@/settings/settings-query";
import { afterEach, beforeEach, test, expect } from "bun:test";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { newRouter } from "@/apis/base";
import { findCollectionByNameOrId } from "@/collections/collection-query";
import { auxRunInTransaction, runInTransaction } from "@/db/tx";
import { newRecord } from "@/records/record-model";
import { saveRecordNoValidateSync, deleteRecordSync } from "@/records/record-save";
import { Webhooks } from "@/webhooks/delivery";
import { events } from "@/webhooks/events";
import { sign, authentic } from "@/webhooks/wire";
import type { Post } from "@/webhooks/wire";
import { openFixtureApp } from "@test/app/app";
import type { TestApp } from "@test/app/app";
import { serveTest } from "@test/support/router";

let app: TestApp;
let directory: string;
let now = 0;
const key = crypto.randomUUID();
const created = "onRecordAfterCreateSuccess";
const config = {
  appId: "brand",
  ip: "93.184.216.34",
  url: "https://hooks.example.invalid/events",
  secretEnv: "SIGNING_KEY",
  notify: [created],
  policy: [] as Array<string>,
};
interface Envelope {
  id: string;
  event: string;
  timestamp: number;
  appId: string;
  data: { success?: boolean; recordId?: string; collectionId?: string; fields?: object };
}
let received: Array<Envelope>;
function open(
  options: Partial<typeof config & { collectionId: string; fields: Array<string> }> = {},
  send: Post = async (_url, _ip, body, signature) => {
    if (!authentic(key, Buffer.from(body), signature)) {
      throw new Error("signature");
    }
    received.push(JSON.parse(body) as Envelope);
    return { body: Buffer.alloc(0) };
  },
) {
  writeFileSync(join(directory, "config.json"), JSON.stringify({ ...config, ...options }));
  const hooks = Webhooks.open(
    directory,
    app.dataDir,
    () => key,
    app.clock,
    (message) => app.logger.error(message),
    send,
  );
  app.databases.webhooks = hooks;
  return hooks;
}
beforeEach(async () => {
  now = 1_800_000_000_000;
  received = [];
  app = await openFixtureApp({ clock: { now: () => new Date(now) } });
  directory = mkdtempSync(join(tmpdir(), "webhooks-"));
});
afterEach(async () => {
  await app.databases.webhooks?.close();
  await app.cleanup();
  rmSync(directory, { recursive: true, force: true });
});

test("record and model events distinguish commit, update, delete and outer rollback", async () => {
  const collection = findCollectionByNameOrId(app, "demo2");
  const hooks = open({ notify: [...events], collectionId: collection.id, fields: ["title"] });
  const row = newRecord(collection);
  row.set("title", "public");
  expect(() =>
    runInTransaction(app.databases, (databases) => {
      saveRecordNoValidateSync({ ...app, databases }, row);
      throw new Error("rollback");
    }),
  ).toThrow("rollback");
  await hooks.drain();
  expect(received.map((e) => e.event)).toEqual([
    "onModelCreate",
    "onRecordCreate",
    "onModelCreateExecute",
    "onRecordCreateExecute",
    "onModelAfterCreateError",
    "onRecordAfterCreateError",
  ]);
  received = [];
  runInTransaction(app.databases, (databases) =>
    saveRecordNoValidateSync({ ...app, databases }, row),
  );
  row.set("title", "changed");
  saveRecordNoValidateSync(app, row);
  deleteRecordSync(app, row);
  await hooks.drain();
  expect(received.filter((e) => e.event.endsWith("Success")).map((e) => e.event)).toEqual([
    "onModelAfterCreateSuccess",
    created,
    "onModelAfterUpdateSuccess",
    "onRecordAfterUpdateSuccess",
    "onModelAfterDeleteSuccess",
    "onRecordAfterDeleteSuccess",
  ]);
  expect(received.find((e) => e.event === created)?.data).toEqual({
    collectionId: collection.id,
    recordId: row.id,
    fields: { title: "public" },
  });
});

test("HTTP policy requires a fresh signed explicit allow and refuses forwarded deliveries", async () => {
  let reply: Buffer | undefined;
  let step = 0;
  open({ notify: [], policy: ["onRecordsListRequest"] }, async (_url, _ip, body, signature) => {
    if (sign(key, body) !== signature) {
      throw new Error("bad signature");
    }
    const event = JSON.parse(body) as Envelope;
    received.push(event);
    step++;
    if (step !== 2) {
      reply = Buffer.from(
        JSON.stringify({
          id: event.id,
          allow: step !== 4,
          changes: step === 5 ? { admin: true } : undefined,
        }),
      );
    }
    const bytes = reply ?? Buffer.alloc(0);
    return { body: bytes, signature: step === 3 ? "bad" : sign(key, bytes) };
  });
  const mux = newRouter(app).buildMux();
  const target = "/api/collections/demo2/records";
  for (const status of [200, 403, 403, 403, 403]) {
    const res = await serveTest(mux, { target });
    expect(res.status).toBe(status);
  }
  expect(new Set(received.map((e) => e.id)).size).toBe(5);
  expect(
    (await serveTest(mux, { target, headers: { "X-Iglo-Signature": "forwarded" } })).status,
  ).toBe(403);
});

test("lost acknowledgement survives restart, late retry signs a fresh timestamp, receiver applies once", async () => {
  const applied = new Set<string>();
  const receiver = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req) {
      const bytes = await req.bytes();
      if (!authentic(key, bytes, req.headers.get("X-Iglo-Signature"))) {
        return new Response(null, { status: 403 });
      }
      const event = JSON.parse(new TextDecoder().decode(bytes)) as Envelope;
      if (event.appId !== "brand" || event.timestamp !== now / 1000) {
        return new Response(null, { status: 403 });
      }
      received.push(event);
      applied.add(event.id);
      return new Response(null, { status: received.length === 1 ? 503 : 204 });
    },
  });
  const send: Post = async (_url, _ip, body, signature) => {
    const response = await fetch(receiver.url, {
      method: "POST",
      body,
      headers: { "X-Iglo-Signature": signature },
    });
    if (!response.ok) {
      throw new Error("retry");
    }
    return { body: await response.bytes() };
  };
  try {
    const hooks = open({}, send);
    const row = newRecord(findCollectionByNameOrId(app, "demo2"));
    saveRecordNoValidateSync(app, row);
    await hooks.drain();
    await hooks.close();
    app.databases.webhooks = undefined;
    expect(() => open({ appId: "other" })).toThrow("another application");
    const restarted = open({}, send);
    await restarted.drain();
    expect(received.length).toBe(1);
    now += 86_400_000;
    await restarted.drain();
    await restarted.drain();
    expect(received.length).toBe(2);
    expect(applied.size).toBe(1);
    expect(received[1]?.timestamp).toBe(now / 1000);
  } finally {
    await receiver.stop(true);
  }
});

test("invalid destinations and sensitive field opt-ins fail closed", () => {
  for (const ip of ["127.0.0.1", "169.254.169.254", "10.0.0.1", "::1", "localhost"]) {
    expect(() => open({ ip })).toThrow();
  }
  for (const field of ["tokenKey", "password", "apiSecret", "otp"]) {
    expect(() => open({ collectionId: "users", fields: [field] })).toThrow();
  }
});

test("exhausted deliveries stay visible and operator replay keeps the event ID", async () => {
  const hooks = open({}, async (_url, _ip, body) => {
    received.push(JSON.parse(body) as Envelope);
    if (received.length <= 8) {
      throw new Error("unavailable");
    }
    return { body: Buffer.alloc(0) };
  });
  hooks.notify(created, { collectionId: "abc", recordId: "def" });
  for (let i = 0; i < 9; i++) {
    await hooks.drain();
    now += 86_400_000;
  }
  expect(received.length).toBe(8);
  const id = received[0]?.id ?? "";
  const status = Bun.spawnSync([process.execPath, "scripts/webhooks.ts", directory, "status"]);
  expect(status.stdout.toString()).toContain(id);
  expect(status.stdout.toString()).not.toContain("def");
  const replay = Bun.spawnSync([process.execPath, "scripts/webhooks.ts", directory, "replay", id]);
  expect(replay.exitCode).toBe(0);
  await hooks.drain();
  expect(received.length).toBe(9);
  expect(received[8]?.id).toBe(id);
});

test("non-CRUD observations carry no tokens, login input, SSE messages or settings", async () => {
  const hooks = open({
    notify: [
      "onRealtimeConnectRequest",
      "onRealtimeMessageSend",
      "onRecordAuthWithPasswordRequest",
      "onSettingsReload",
      "onFileDownloadRequest",
      "onBatchRequest",
      "onCollectionAfterCreateSuccess",
      "onCollectionValidate",
      "onCollectionAfterDeleteSuccess",
    ],
  });
  const mux = newRouter(app).buildMux();
  const response = await serveTest(mux, { target: "/api/realtime" });
  await response.body?.cancel();
  await serveTest(mux, {
    method: "POST",
    target: "/api/collections/users/auth-with-password",
    body: JSON.stringify({ identity: "user@example.com", password: "private-value" }),
    headers: { "Content-Type": "application/json" },
  });
  await serveTest(mux, { target: "/api/files/demo2/unknown/secret?token=private-value" });
  await serveTest(mux, { method: "POST", target: "/api/batch" });
  await reloadSettings(app);
  const c = newBaseCollection("hook_test");
  saveCollection(app, c);
  deleteCollection(app, c);
  await hooks.drain();
  expect(received.map((e) => e.event).toSorted()).toEqual(
    [
      "onRealtimeConnectRequest",
      "onRealtimeMessageSend",
      "onRecordAuthWithPasswordRequest",
      "onSettingsReload",
      "onFileDownloadRequest",
      "onBatchRequest",
      "onCollectionAfterCreateSuccess",
      "onCollectionValidate",
      "onCollectionAfterDeleteSuccess",
    ].toSorted(),
  );
  expect(JSON.stringify(received)).not.toMatch(
    /private-value|example.com|PB_CONNECT|smtp|password":/i,
  );
});

test("an inner auxiliary commit cannot confirm a rolled back data write", async () => {
  const hooks = open({ notify: [created, "onRecordAfterCreateError"] });
  const row = newRecord(findCollectionByNameOrId(app, "demo2"));
  expect(() =>
    runInTransaction(app.databases, (data) => {
      auxRunInTransaction(data, (databases) =>
        saveRecordNoValidateSync({ ...app, databases }, row),
      );
      throw new Error("outer rollback");
    }),
  ).toThrow("outer rollback");
  await hooks.drain();
  expect(received.map((m) => m.event)).toEqual(["onRecordAfterCreateError"]);
});

function policy(decide: (e: Envelope) => boolean): Post {
  return async (_url, _ip, raw, signature) => {
    if (sign(key, raw) !== signature) {
      throw new Error("signature");
    }
    const e = JSON.parse(raw) as Envelope;
    received.push(e);
    const body = Buffer.from(JSON.stringify({ id: e.id, allow: decide(e) }));
    return { body, signature: sign(key, body) };
  };
}

for (const allow of [true, false]) {
  test("CRUD admission is charged once before policy, allow=" + String(allow), async () => {
    app.settings.RateLimits.Enabled = true;
    app.settings.RateLimits.Rules = [
      { Label: "demo2:list", Duration: 60, MaxRequests: 1, Audience: "" },
    ];
    open(
      { policy: ["onRecordsListRequest"] },
      policy(() => allow),
    );
    const mux = newRouter(app).buildMux();
    for (const status of [allow ? 200 : 403, 429, 429]) {
      expect((await serveTest(mux, { target: "/api/collections/demo2/records" })).status).toBe(
        status,
      );
    }
    expect(received.length).toBe(1);
  });
}

test("unvalidated record IDs never enter attempted or failed events", async () => {
  const hooks = open({
    notify: ["onRecordCreate", "onRecordValidate", "onRecordAfterCreateError", created],
  });
  const res = await serveTest(newRouter(app).buildMux(), {
    method: "POST",
    target: "/api/collections/demo2/records",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ id: "x".repeat(140_000), title: "invalid" }),
  });
  expect(res.status).toBe(400);
  await hooks.drain();
  expect(received.map((m) => m.event)).toEqual([
    "onRecordCreate",
    "onRecordValidate",
    "onRecordAfterCreateError",
  ]);
  for (const event of received) {
    expect(event.data.recordId).toBeUndefined();
  }
});

test("rejected primary key changes never identify another record as the update target", async () => {
  const target = "llvuca81nly1qls";
  const replacement = "achvryl401bhse3";
  const attempts = [
    "onRecordUpdateRequest",
    "onRecordUpdate",
    "onModelUpdate",
    "onRecordAfterUpdateError",
    "onModelAfterUpdateError",
  ];
  const hooks = open({
    notify: [...attempts, "onRecordAfterUpdateSuccess", "onModelAfterUpdateSuccess"],
  });
  const response = await serveTest(newRouter(app).buildMux(), {
    method: "PATCH",
    target: "/api/collections/demo2/records/" + target,
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ id: replacement }),
  });
  expect(response.status).toBe(400);
  await hooks.drain();
  expect(received.map((m) => m.event).sort()).toEqual(attempts.sort());
  for (const message of received) {
    expect(message.data.recordId).toBe(target);
  }
  expect(JSON.stringify(received)).not.toContain(replacement);
});

test("custom record IDs survive unrelated subscriptions, matching policies and delivery", async () => {
  const c = newBaseCollection("custom_ids");
  c.viewRule = "";
  const field = c.fields.getByName("id") as TextField;
  field.pattern = "^[a-z0-9-]+$";
  field.max = 150;
  saveCollection(app, c);
  const view = (id: string) =>
    serveTest(newRouter(app).buildMux(), { target: "/api/collections/custom_ids/records/" + id });
  const first = newRecord(c);
  first.id = "abc-def12345678";
  saveRecordSync(app, first);
  const long = newRecord(c);
  long.id = "a".repeat(101);
  saveRecordSync(app, long);
  const unrelated = open({ collectionId: "_pb_users_auth_" });
  expect((await view(first.id)).status).toBe(200);
  expect((await view(long.id)).status).toBe(200);
  await unrelated.close();
  const hooks = open(
    { collectionId: c.id, policy: ["onRecordViewRequest"] },
    policy((m) => m.data.recordId === first.id),
  );
  const other = newRecord(c);
  other.id = "xyz-def12345678";
  saveRecordSync(app, other);
  expect((await view(first.id)).status).toBe(200);
  expect((await view(other.id)).status).toBe(403);
  expect((await view(long.id)).status).toBe(403);
  await hooks.drain();
  expect(received.map((m) => [m.event, m.data.recordId])).toEqual([
    ["onRecordViewRequest", first.id],
    ["onRecordViewRequest", other.id],
    [created, other.id],
  ]);
});

test("view, file, update and delete policies distinguish bounded record targets", async () => {
  const rows = findAllRecords(app, "demo2").slice(0, 2);
  const first = rows[0]?.id;
  open(
    {
      policy: [
        "onRecordViewRequest",
        "onRecordUpdateRequest",
        "onRecordDeleteRequest",
        "onFileDownloadRequest",
      ],
    },
    policy((m) => m.data.recordId === first && m.event === "onRecordViewRequest"),
  );
  const mux = newRouter(app).buildMux();
  for (const row of rows) {
    for (const method of ["GET", "PATCH", "DELETE"]) {
      const res = await serveTest(mux, {
        method,
        target: "/api/collections/demo2/records/" + row.id,
        headers: { Authorization: superuserToken },
      });
      expect(res.status).toBe(method === "GET" && row.id === first ? 200 : 403);
    }
    await serveTest(mux, { target: "/api/files/demo2/" + row.id + "/test" });
  }
  expect(received.map((m) => m.data.recordId)).toEqual(
    rows.flatMap((r) => [r.id, r.id, r.id, r.id]),
  );
  expect(received.length).toBe(8);
});

test("interrupted pending success is quarantined until explicit confirmation", async () => {
  const hooks = open();
  const copy = mkdtempSync(join(tmpdir(), "snapshot-"));
  try {
    const row = newRecord(findCollectionByNameOrId(app, "demo2"));
    runInTransaction(app.databases, (databases) => {
      saveRecordNoValidateSync({ ...app, databases }, row);
      copyFileSync(join(directory, "queue.db"), join(copy, "queue.db"));
    });
    await hooks.drain();
    const original = received[0]?.id ?? "";
    expect(original.length).toBe(36);
    await hooks.close();
    app.databases.webhooks = undefined;
    copyFileSync(join(copy, "queue.db"), join(directory, "queue.db"));
    received = [];
    const recovered = open();
    await recovered.drain();
    expect(received).toEqual([]);
    const status = Bun.spawnSync([process.execPath, "scripts/webhooks.ts", directory, "status"]);
    expect(status.stdout.toString()).toContain(original);
    await recovered.close();
    app.databases.webhooks = undefined;
    expect(
      Bun.spawnSync([process.execPath, "scripts/webhooks.ts", directory, "confirm", original])
        .exitCode,
    ).toBe(0);
    await open().drain();
    expect(received.map((e) => e.id)).toEqual([original]);
  } finally {
    rmSync(copy, { recursive: true, force: true });
  }
});

test("batch synthetic notifications wait for commit or rollback", async () => {
  const hooks = open({
    notify: ["onRecordCreateRequest", "onRecordUpdateRequest", "onRecordDeleteRequest"],
  });
  app.settings.Batch.Enabled = true;
  app.settings.Batch.MaxRequests = 10;
  const mux = newRouter(app).buildMux();
  const url = "/api/collections/demo2/records";
  const id = "sampleid0000001";
  const create = { url, method: "POST", body: { id, title: "new" } };
  const update = { url: url + "/" + id, method: "PATCH", body: { title: "updated" } };
  const remove = { url: url + "/" + id, method: "DELETE" };
  for (const requests of [
    [create, update, remove],
    [create, create],
  ]) {
    const res = await serveTest(mux, {
      method: "POST",
      target: "/api/batch",
      headers: { "Content-Type": "application/json", Authorization: superuserToken },
      body: JSON.stringify({ requests }),
    });
    expect(res.status).toBe(requests.length === 3 ? 200 : 400);
  }
  await hooks.drain();
  expect(received.map((e) => [e.event, e.data.success])).toEqual([
    ["onRecordCreateRequest", true],
    ["onRecordUpdateRequest", true],
    ["onRecordDeleteRequest", true],
    ["onRecordCreateRequest", false],
    ["onRecordCreateRequest", false],
  ]);
});

test("every registered request passes through its matching signed policy", async () => {
  const hooks = open(
    { notify: [], policy: [...routes.values()] },
    policy(() => false),
  );
  const mux = newRouter(app).buildMux();
  for (const [pattern, name] of routes) {
    if (name === "onBatchRequest") {
      continue;
    }
    const target = pattern
      .slice(pattern.indexOf(" ") + 1)
      .replace("{collection}", "_superusers")
      .replaceAll(/\{\w+\}/g, "target123456789");
    const method = pattern.split(" ")[0] ?? "GET";
    const previous = received.length;
    const res = await serveTest(mux, {
      method,
      target,
      headers: { Authorization: superuserToken },
    });
    await res.body?.cancel();
    if (pattern.endsWith("/oauth2/callback")) {
      // Only registered with a managed provider. The signed veto on the
      // enabled route is exercised by the combined OAuth migration fixture.
      expect(res.status).toBe(404);
      expect(received).toHaveLength(previous);
      continue;
    }
    expect([name, res.status, received.at(-1)?.event]).toEqual([name, 403, name]);
  }
  await hooks.close();
  open(
    { policy: ["onBatchRequest"] },
    policy(() => false),
  );
  app.settings.Batch.Enabled = true;
  app.settings.Batch.MaxRequests = 10;
  const res = await serveTest(mux, {
    method: "POST",
    target: "/api/batch",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      requests: [
        { method: "POST", url: "/api/collections/demo2/records", body: { title: "example" } },
      ],
    }),
  });
  expect(res.status).toBe(403);
  expect(received.at(-1)?.event).toBe("onBatchRequest");
});

test("signed backup and mail vetoes precede all external work", async () => {
  const names = [...policies].filter((n) => /^on(Backup|Mailer)/.test(n));
  open(
    { policy: names },
    policy(() => false),
  );
  const row = findAllRecords(app, "users")[0];
  if (!row) {
    throw new Error("Missing user");
  }
  for (const request of [
    () => createBackup(app, "test.zip"),
    () => restoreBackup(app, "test.zip"),
    () => sendRecordAuthAlert(app, row, "secret"),
    () => sendRecordOTP(app, row, "secret", "pass"),
    () => sendRecordVerification(app, row),
    () => sendRecordPasswordReset(app, row),
    () => sendRecordChangeEmail(app, row, "private@example.invalid"),
    () =>
      app
        .newMailClient()
        .send({ from: { name: "", address: "" }, to: [], subject: "secret", html: "secret" }),
  ]) {
    await rejects(request(), /Webhook policy refused/);
  }
  expect(received.map((e) => e.event).toSorted()).toEqual(names.toSorted());
  expect(JSON.stringify(received)).not.toMatch(/secret|private|pass/);
});

test("lifecycle observations survive graceful serve shutdown", async () => {
  const dataDir = fixtureCopy();
  const port = await freePort();
  const shutdown = new AbortController();
  const notify = ["onBootstrap", "onTerminate", "onBootstrapClear"];
  writeFileSync(join(directory, "config.json"), JSON.stringify({ ...config, notify }));
  const send = policy(() => true);
  const finished = runCli({
    args: ["serve", "--http", "127.0.0.1:" + String(port), "--dir", dataDir, "--automigrate=false"],
    argv0: "iglo-base",
    cwd: directory,
    isCompiled: true,
    out: { stdout: () => {}, stderr: () => {}, now: () => new Date(), color: false },
    shutdown: shutdown.signal,
    getenv: (name) => (name === "IGLO_WEBHOOK_DIR" ? directory : name === "SIGNING_KEY" ? key : ""),
    webhookPost: send,
  });
  try {
    await waitFor("server", async () => {
      try {
        return (await fetch("http://127.0.0.1:" + String(port) + "/api/health")).ok || undefined;
      } catch {
        return undefined;
      }
    });
  } finally {
    shutdown.abort();
    expect(await finished).toBe(0);
  }
  const hooks = Webhooks.open(
    directory,
    dataDir,
    () => key,
    app.clock,
    () => {},
    send,
  );
  try {
    await hooks.drain();
    expect(received.map((e) => e.event)).toEqual(notify);
  } finally {
    await hooks.close();
  }
});

test("every dynamic model boundary fires through real commits and outer rollbacks", async () => {
  const names = [...events].filter(
    (n) =>
      /^on(Model|Collection|Record)(Validate|After|Create|Update|Delete)/.test(n) &&
      !n.endsWith("Request"),
  );
  expect(names.length).toBe(39);
  const hooks = open({ notify: [...names, "onRecordEnrich"] });
  await serveTest(newRouter(app).buildMux(), { target: "/api/collections/demo2/records" });
  for (const op of ["create", "update", "delete"]) {
    for (const abort of [true, false]) {
      const submit = () =>
        runInTransaction(app.databases, (databases) => {
          const tx = { ...app, databases };
          const c =
            op === "create"
              ? newBaseCollection("hook_matrix")
              : findCollectionByNameOrId(tx, "hook_matrix");
          const r =
            op === "create"
              ? newRecord(findCollectionByNameOrId(tx, "demo2"))
              : findAllRecords(tx, "demo2").find((row) => row.id === "sampleid0000001");
          if (!r) {
            throw new Error("Missing record");
          }
          if (op === "delete") {
            deleteRecordSync(tx, r);
            deleteCollection(tx, c);
          } else {
            r.id = "sampleid0000001";
            r.set("title", op);
            saveRecordSync(tx, r);
            saveCollection(tx, c);
          }
          if (abort) {
            throw new Error("test rollback");
          }
        });
      if (abort) {
        expect(submit).toThrow("test rollback");
      } else {
        submit();
      }
      await hooks.drain();
    }
  }
  expect([...new Set(received.map((e) => e.event))].toSorted()).toEqual(
    [...names, "onRecordEnrich"].toSorted(),
  );
}, 20_000);

test("rate-limited CRUD requests do not enqueue observations", async () => {
  app.settings.RateLimits.Enabled = true;
  app.settings.RateLimits.Rules = [
    { Label: "demo2:list", Duration: 60, MaxRequests: 1, Audience: "" },
  ];
  const hooks = open({ notify: ["onRecordsListRequest"] });
  const mux = newRouter(app).buildMux();
  for (const status of [200, 429]) {
    expect((await serveTest(mux, { target: "/api/collections/demo2/records" })).status).toBe(
      status,
    );
  }
  await hooks.drain();
  expect(received.map((m) => m.data.success)).toEqual([true]);
});

test("independent local subscribers verify both directions, filter fields and retry only unconfirmed deliveries", async () => {
  const collection = findCollectionByNameOrId(app, "demo2");
  const keys = new Map(["A", "B", "C", "D"].map((name) => [name, crypto.randomUUID()]));
  const secret = (name: string) => keys.get(name) ?? "";
  const calls: Array<Envelope & { nonce: string; subscription: string; mode: string }> = [];
  let bad = true,
    replay = "",
    redirected = false,
    redirect = false;
  const receiver = (id: string, requestKey: string, responseKey: string) =>
    Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      async fetch(req) {
        const bytes = await req.bytes();
        if (new URL(req.url).pathname !== "/hooks") {
          redirected = true;
          return new Response();
        }
        if (redirect) {
          return new Response(null, { status: 307, headers: { Location: "/forbidden" } });
        }
        if (!authentic(secret(requestKey), bytes, req.headers.get("X-Iglo-Signature"))) {
          return new Response(null, { status: 403 });
        }
        const m = JSON.parse(new TextDecoder().decode(bytes)) as (typeof calls)[number];
        calls.push(m);
        const policyMode = m.mode === "policy";
        const body = JSON.stringify({
          id: m.id,
          nonce: m.nonce,
          [policyMode ? "allow" : "ack"]: true,
        });
        let answer = body;
        if (id === "b" && !policyMode) {
          if (!replay) {
            replay = body;
          } else if (bad) {
            answer = replay;
          }
        }
        return new Response(answer, {
          headers: {
            "X-Iglo-Signature": sign(
              secret(id === "b" && bad && answer === body ? requestKey : responseKey),
              answer,
            ),
          },
        });
      },
    });
  const a = receiver("a", "A", "B"),
    b = receiver("b", "C", "D");
  try {
    const event = "onRecordCreateRequest";
    const common = { policy: [event], notify: [created], collectionId: collection.id };
    const first = {
      ...common,
      id: "a",
      url: "http://localhost:" + a.port + "/hooks",
      secretEnv: "A",
      responseSecretEnv: "B",
      fields: ["title"],
    };
    const second = {
      ...common,
      id: "b",
      url: "http://127.0.0.1:" + b.port + "/hooks",
      secretEnv: "C",
      responseSecretEnv: "D",
    };
    function configure(subscriptions: Array<unknown>) {
      writeFileSync(
        join(directory, "config.json"),
        JSON.stringify({ appId: "brand", subscriptions }),
      );
      return Webhooks.open(directory, app.dataDir, secret, app.clock, () => {});
    }
    expect(() => configure([{ ...first, responseSecretEnv: "A" }])).toThrow();
    for (const url of [
      "http://8.8.8.8",
      "https://169.254.169.254",
      "http://[fd00:ec2::254]",
      "https://[3fff::1]/",
      "https://user@example.com",
      "https://metadata.google.internal",
    ]) {
      expect(() => configure([{ ...first, url }])).toThrow();
    }
    let hooks = configure([first, second]);
    app.databases.webhooks = hooks;
    const data = hooks.projection(collection, { title: "visible" });
    hooks.notify(created, { collectionId: "other" });
    hooks.notify("onBootstrap");
    expect(await hooks.allow(event, data)).toBe(false);
    expect(calls).toHaveLength(2);
    expect(calls.find((m) => m.subscription === "a")?.data.fields).toEqual({ title: "visible" });
    expect(calls.find((m) => m.subscription === "b")?.data.fields).toBeUndefined();
    const row = newRecord(collection);
    row.set("title", "visible");
    saveRecordNoValidateSync(app, row);
    await hooks.drain();
    expect(calls).toHaveLength(4);
    await hooks.close();
    expect(() => configure([{ ...second, url: first.url }])).toThrow("another application");
    hooks = configure([second, first]);
    app.databases.webhooks = hooks;
    now += 5000;
    await hooks.drain();
    bad = false;
    now += 10_000;
    await hooks.drain();
    now += 20_000;
    await hooks.drain();
    const retries = calls.filter((m) => m.mode === "notify" && m.subscription === "b");
    expect(retries).toHaveLength(3);
    expect(new Set(retries.map((m) => m.id)).size).toBe(1);
    expect(new Set(retries.map((m) => m.nonce)).size).toBe(3);
    expect(calls).toHaveLength(6);
    expect(await hooks.allow(event, data)).toBe(true);
    redirect = true;
    expect(await hooks.allow(event, data)).toBe(false);
    expect(redirected).toBe(false);
  } finally {
    await a.stop(true);
    await b.stop(true);
  }
});

test("batch preflights scoped PUT, PATCH and DELETE and rolls back a changed upsert", async () => {
  const collection = findCollectionByNameOrId(app, "demo2");
  let deny = false;
  open(
    {
      notify: [],
      collectionId: collection.id,
      fields: ["title"],
      policy: ["onRecordCreateRequest", "onRecordUpdateRequest", "onRecordDeleteRequest"],
    },
    policy(() => !deny),
  );
  app.settings.Batch.Enabled = true;
  app.settings.Batch.MaxRequests = 10;
  const mux = newRouter(app).buildMux();
  const submit = async (...requests: Array<unknown>) =>
    (
      await serveTest(mux, {
        method: "POST",
        target: "/api/batch",
        headers: { "Content-Type": "application/json", Authorization: superuserToken },
        body: JSON.stringify({ requests }),
      })
    ).status;
  const url = "/api/collections/demo2/records",
    id = "sampleid0000001";
  const put = { url, method: "PUT", body: { id, title: "new" } };
  const del = { url: url + "/" + id, method: "DELETE" };
  expect(await submit(put, put)).toBe(400);
  expect(await submit(put)).toBe(200);
  expect(received.at(-1)?.event).toBe("onRecordCreateRequest");
  expect(received.at(-1)?.data.fields).toEqual({ title: "new" });
  expect(await submit(put)).toBe(200);
  expect(received.at(-1)?.event).toBe("onRecordUpdateRequest");
  expect(received.at(-1)?.data.recordId).toBe(id);
  deny = true;
  expect(await submit({ ...del, method: "PATCH", body: { title: "change" } })).toBe(403);
  expect(await submit(del)).toBe(403);
  expect(received.at(-1)?.event).toBe("onRecordDeleteRequest");
  expect(received.at(-1)?.data.recordId).toBe(id);
  const count = received.length;
  expect(await submit({ url: "/api/collections/demo1/records", method: "POST", body: {} })).toBe(
    200,
  );
  expect(received).toHaveLength(count);
  deny = false;
  expect(await submit(del)).toBe(200);
});
