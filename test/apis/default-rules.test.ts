// The default API rules of collections on a fresh data directory, and rules
// that keep an owner field from being reassigned, over HTTP.
import { afterAll, beforeAll, expect, test } from "bun:test";
import { rmSync } from "node:fs";

import { copyDataDir, fixtureDir } from "@test/scenarios/fixture";
import { superuserToken } from "@test/scenarios/record-crud";
import { run, startServer, tempDir } from "@test/support/executable";
import type { RunningServer } from "@test/support/executable";
import type { JsonObject } from "@test/support/json";

const password = "1234567890";
const ruleNames = ["listRule", "viewRule", "createRule", "updateRule", "deleteRule"];
const locked = Object.fromEntries(ruleNames.map((name) => [name, null]));

let server: RunningServer;
let dataDir: string;
let superuser = "";

async function call(method: string, path: string, body?: unknown, token = "", url = server.url) {
  const response = await fetch(url + path, {
    method,
    headers: { "Content-Type": "application/json", Authorization: token },
    body: body === undefined ? null : JSON.stringify(body),
  });
  const text = await response.text();
  return { status: response.status, body: (text ? JSON.parse(text) : {}) as JsonObject };
}

async function login(collection: string, identity: string): Promise<string> {
  const { status, body } = await call("POST", `/api/collections/${collection}/auth-with-password`, {
    identity,
    password,
  });
  expect(status).toBe(200);
  return String(body["token"]);
}

async function createUser(email: string): Promise<{ id: string; token: string }> {
  const { status, body } = await call(
    "POST",
    "/api/collections/users/records",
    { email, password, passwordConfirm: password },
    superuser,
  );
  expect(status).toBe(200);
  return { id: String(body["id"]), token: await login("users", email) };
}

beforeAll(async () => {
  dataDir = tempDir();
  const created = await run([
    "superuser",
    "upsert",
    "admin@example.com",
    password,
    "--dir",
    dataDir,
  ]);
  expect(created.exitCode).toBe(0);
  server = await startServer([], dataDir);
  superuser = await login("_superusers", "admin@example.com");
}, 60_000);

afterAll(async () => {
  await server.stop();
  rmSync(dataDir, { recursive: true, force: true });
});

test("a new collection is superuser-only however it is created", async () => {
  const get = async (name: string) =>
    (await call("GET", `/api/collections/${name}`, undefined, superuser)).body;

  expect(await get("users")).toMatchObject({ ...locked, authRule: "", manageRule: null });

  const scaffolds = (await call("GET", "/api/collections/meta/scaffolds", undefined, superuser))
    .body;
  for (const type of ["base", "auth", "view"]) {
    expect(scaffolds[type], type).toMatchObject(locked);
  }

  for (const [name, extra] of [
    ["api_base", { type: "base" }],
    ["api_auth", { type: "auth" }],
    ["api_view", { type: "view", viewQuery: "select id from users" }],
  ] as const) {
    const created = await call("POST", "/api/collections", { name, ...extra }, superuser);
    expect(created.status, name).toBe(200);
    expect(await get(name)).toMatchObject(locked);
  }

  for (const name of ["users", "_superusers", "api_auth"]) {
    const auth = await get(name);
    expect(JSON.stringify(auth)).not.toContain("/_/#/auth/");
    for (const [field, action] of [
      ["verificationTemplate", "confirm-verification"],
      ["resetPasswordTemplate", "confirm-password-reset"],
      ["confirmEmailChangeTemplate", "confirm-email-change"],
    ] as const) {
      expect((auth[field] as JsonObject)["body"]).toContain(`{APP_URL}/auth/${action}/{TOKEN}`);
    }
  }

  const collections = ["base", "auth"].map((type) => ({ name: `import_${type}`, type }));
  const imported = await call("PUT", "/api/collections/import", { collections }, superuser);
  expect(imported.status).toBe(204);
  for (const { name } of collections) {
    expect(await get(name)).toMatchObject(locked);
  }
});

test("guests and users reach no record of a fresh users collection, but can sign in", async () => {
  const { id, token } = await createUser("member@example.com");
  const records = "/api/collections/users/records";
  const signup = { email: "guest@example.com", password, passwordConfirm: password };
  for (const auth of ["", token]) {
    for (const [method, path, body] of [
      ["GET", records, undefined],
      ["GET", `${records}/${id}`, undefined],
      ["POST", records, signup],
      ["PATCH", `${records}/${id}`, { name: "changed" }],
      ["DELETE", `${records}/${id}`, undefined],
    ] as const) {
      expect((await call(method, path, body, auth)).status, `${method} ${path}`).toBe(403);
    }
  }
  expect((await call("POST", "/api/collections/users/auth-refresh", {}, token)).status).toBe(200);
});

test("auth collection registration requires an explicit create rule", async () => {
  const name = "invitations";
  const created = await call("POST", "/api/collections", { type: "auth", name }, superuser);
  expect(created.status).toBe(200);
  expect(created.body.createRule).toBeNull();
  const path = "/api/collections/" + name;
  const signup = { email: "opt-in@example.com", password, passwordConfirm: password };
  expect((await call("POST", path + "/records", signup)).status).toBe(403);
  expect((await call("PATCH", path, { createRule: "" }, superuser)).status).toBe(200);
  expect((await call("POST", path + "/records", signup)).status).toBe(200);
});

test("only explicit origins grant browser access", async () => {
  const origin = "https://app.example.com";
  for (const method of ["GET", "OPTIONS"]) {
    const response = await fetch(server.url + "/api/health", {
      method,
      headers: { Origin: origin, "Access-Control-Request-Method": "GET" },
    });
    expect(response.status).toBe(method === "GET" ? 200 : 204);
    expect(response.headers.has("Access-Control-Allow-Origin")).toBe(false);
  }
});

test("a new file obeys the view rule, with an explicit public opt-out", async () => {
  const users = await call("GET", "/api/collections/users", undefined, superuser);
  expect(users.body.fields).toContainEqual(
    expect.objectContaining({ name: "avatar", protected: true }),
  );
  const files = await call(
    "POST",
    "/api/collections",
    {
      name: "attachments",
      type: "base",
      viewRule: "@request.auth.id != ''",
      fields: [
        { name: "privateFile", type: "file" },
        { name: "unspecified", type: "file", protected: null },
        { name: "publicFile", type: "file", protected: false },
      ],
    },
    superuser,
  );
  expect(files.status).toBe(200);
  expect(files.body.fields).toContainEqual(
    expect.objectContaining({ name: "unspecified", protected: true }),
  );
  const form = new FormData();
  form.set("privateFile", new File(["private"], "private.txt"));
  form.set("publicFile", new File(["public"], "public.txt"));
  const uploaded = await fetch(server.url + "/api/collections/attachments/records", {
    method: "POST",
    headers: { Authorization: superuser },
    body: form,
  });
  expect(uploaded.status).toBe(200);
  const record = (await uploaded.json()) as { id: string; privateFile: string; publicFile: string };
  const path = server.url + "/api/files/attachments/" + record.id + "/";
  const url = path + record.privateFile;
  expect((await fetch(url)).status).toBe(404);
  expect(await (await fetch(path + record.publicFile)).text()).toBe("public");
  const user = await createUser("reader@example.com");
  expect((await fetch(url, { headers: { Authorization: user.token } })).status).toBe(404);
  const issued = await call("POST", "/api/files/token", {}, user.token);
  expect(issued.status).toBe(200);
  const range = await fetch(url + "?token=" + String(issued.body.token), {
    headers: { Range: "bytes=0-2" },
  });
  expect(range.status).toBe(206);
  expect(await range.text()).toBe("pri");
});

test("opening an existing data directory keeps its rules", async () => {
  const existing = tempDir();
  copyDataDir(fixtureDir, existing);
  const other = await startServer([], existing);
  try {
    const { body } = await call(
      "GET",
      "/api/collections/users",
      undefined,
      superuserToken,
      other.url,
    );
    expect(body).toMatchObject({ createRule: "", updateRule: "id = @request.auth.id" });
    expect(body.fields).toContainEqual(
      expect.objectContaining({ name: "avatar", protected: false }),
    );
    const settings = await call("GET", "/api/settings", undefined, superuserToken, other.url);
    expect(settings.body.rateLimits).toMatchObject({ enabled: false });
  } finally {
    await other.stop();
    rmSync(existing, { recursive: true, force: true });
  }
}, 30_000);

test("rules on the submitted owner hold for plain and modified field names", async () => {
  const owner = await createUser("owner@example.com");
  const other = await createUser("other@example.com");
  const created = await call(
    "POST",
    "/api/collections",
    {
      name: "keys",
      type: "base",
      createRule: "@request.auth.id != '' && user = @request.auth.id",
      updateRule: "user = @request.auth.id && @request.body.user:changed = false",
      fields: [
        { name: "label", type: "text" },
        { name: "user", type: "relation", collectionId: "_pb_users_auth_", maxSelect: 1 },
      ],
    },
    superuser,
  );
  expect(created.status).toBe(200);
  const records = "/api/collections/keys/records";
  const forOther = await call("POST", records, { user: other.id }, owner.token);
  expect(forOther.status).toBe(400);
  const own = await call("POST", records, { user: owner.id }, owner.token);
  expect(own.status).toBe(200);
  const path = `${records}/${String(own.body["id"])}`;

  // prepending to a single relation keeps the current value
  expect((await call("PATCH", path, { "+user": other.id }, owner.token)).status).toBe(200);
  for (const body of [
    { user: other.id },
    { "user+": other.id },
    { "user-": owner.id },
    { user: owner.id, "user+": other.id },
    { user: "" },
  ]) {
    const { status } = await call("PATCH", path, body, owner.token);
    expect(status, JSON.stringify(body)).toBe(404);
  }
  expect((await call("GET", path, undefined, superuser)).body).toMatchObject({ user: owner.id });
  for (const body of [{ label: "mine" }, { label: "still mine", user: owner.id }]) {
    expect((await call("PATCH", path, body, owner.token)).status).toBe(200);
  }
  const stored = await call("GET", path, undefined, superuser);
  expect(stored.body).toMatchObject({ user: owner.id, label: "still mine" });
}, 30_000);
