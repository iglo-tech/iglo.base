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
