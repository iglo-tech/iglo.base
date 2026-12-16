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
  data: { recordId?: string; collectionId?: string; fields?: object };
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
