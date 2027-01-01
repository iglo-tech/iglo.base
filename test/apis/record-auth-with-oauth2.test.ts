// Upstream: apis/record_auth_with_oauth2_test.go
//
// The paths that need a Go-injected provider or a public avatar host, in-process
// through the router's options, which the executable never sets: the
// provider is a stub here, and the avatar's address check is replaced
// so that a server on loopback stands in for a public host. The scenarios
// (test/scenarios/record-auth-oauth2.ts) and the differential cases cover
// the rest through the compiled executable.
//
// "creating user (with mapped OAuth2 fields and avatarURL->file field)" and
// "store name with Apple provider" are ported here; the rest are extra checks of
// the same paths.

import { afterAll, afterEach, beforeEach, describe, expect, test } from "bun:test";
import { generateKeyPairSync, sign } from "node:crypto";
import { tmpdir } from "node:os";
import { Webhooks } from "@/webhooks/delivery";
import { sign as signWebhook } from "@/webhooks/wire";
import { existsSync, readdirSync, mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { join } from "node:path";

import { newRouter } from "@/apis/base";
import type { RecordAuthOptions } from "@/apis/record-auth-with-oauth2";
import {
  OAuth2KnownFields,
  OAuth2ProviderConfig,
} from "@/collections/collection-model-auth-options";
import { findCollectionByNameOrId } from "@/collections/collection-query";
import { saveCollection } from "@/collections/collection-save";
import { AuthUser, BaseProvider } from "@/oauth2/base-provider";
import { Token } from "@/oauth2/token";
import { findFirstExternalAuthByExpr } from "@/records/external-auth-query";
import { HashExp } from "@/db/dbx/expression";
import { findAuthRecordByEmail } from "@/records/record-query";
import { deleteRecord } from "@/records/record-save";
import { Client } from "@/tools/subscriptions/client";

import { openFixtureApp } from "@test/app/app";
import type { TestApp } from "@test/app/app";
import { json as jsonResponse, stubFetch } from "@test/support/fetch-stub";
import type { JsonObject } from "@test/support/json";
import { serveTest } from "@test/support/router";
import { startS3Recorder } from "@test/support/s3-recorder";
import type { RecordedRequest, S3Recorder } from "@test/support/s3-recorder";

const pngPixel = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==",
  "base64",
);

const avatarServer = Bun.serve({
  hostname: "127.0.0.1",
  port: 0,
  fetch: () => new Response(pngPixel),
});

afterAll(() => avatarServer.stop(true));

const avatarURL = `http://127.0.0.1:${avatarServer.port}/images/logo.png`;

class StubProvider extends BaseProvider {
  constructor(readonly user: AuthUser) {
    super();
  }

  override fetchToken(): Promise<Token> {
    return Promise.resolve(new Token({ accessToken: "abc" }));
  }

  fetchAuthUser(): Promise<AuthUser> {
    return Promise.resolve(this.user);
  }
}

let app: TestApp;

beforeEach(async () => {
  app = await openFixtureApp();
});

afterEach(() => app.cleanup());

function useProvider(name: string, mappedFields?: OAuth2KnownFields): void {
  const users = findCollectionByNameOrId(app, "users");
  users.mfa.enabled = false;
  users.oauth2.enabled = true;
  users.oauth2.providers = [
    new OAuth2ProviderConfig({ name, clientId: "123", clientSecret: "456" }),
  ];
  if (mappedFields !== undefined) {
    users.oauth2.mappedFields = mappedFields;
  }
  saveCollection(app, users);
}

const options = (user: AuthUser, extra: RecordAuthOptions = {}): RecordAuthOptions => ({
  initProvider: () => new StubProvider(user),
  avatar: { isAllowedAddress: () => true },
  ...extra,
});

async function signIn(
  recordAuth: RecordAuthOptions,
  body: JsonObject,
  upstream = true,
): Promise<{ status: number; json: JsonObject }> {
  const res = await serveTest(
    newRouter(
      upstream
        ? {
            ...app,
            getenv: (name) =>
              name === "IGLO_OAUTH2_UPSTREAM_COMPAT" ? "_pb_users_auth_" : app.getenv(name),
          }
        : app,
      { recordAuth },
    ).buildMux(),
    {
      method: "POST",
      target: "/api/collections/users/auth-with-oauth2",
      body: JSON.stringify({ code: "123", redirectURL: "https://example.com", ...body }),
      headers: { "Content-Type": "application/json" },
    },
  );
  return { status: res.status, json: (await res.json()) as JsonObject };
}

const mappedAvatar = new OAuth2KnownFields({
  username: "name", // should be ignored because of the explicit submitted value
  id: "username",
  avatarURL: "avatar",
});

const oauth2User = (): AuthUser =>
  new AuthUser({
    id: "oauth2_id",
    email: "oauth2@example.com",
    username: "oauth2_username",
    avatarURL,
  });

function storedFiles(recordId: string): Array<string> {
  const dir = join(app.dataDir, "storage", "_pb_users_auth_", recordId);
  return existsSync(dir) ? readdirSync(dir).filter((f) => !f.endsWith(".attrs")) : [];
}

test("creating user (with mapped OAuth2 fields and avatarURL->file field)", async () => {
  useProvider("oidc", mappedAvatar);

  const { status, json } = await signIn(options(oauth2User()), {
    provider: "oidc",
    createData: { name: "test_name", emailVisibility: true, rel: "0yxhwia2amd8gec" },
  });

  expect(status).toBe(200);
  expect(json["meta"]).toMatchObject({ isNew: true });
  const record = json["record"] as JsonObject;
  expect(record).toMatchObject({
    email: "oauth2@example.com",
    emailVisibility: true,
    name: "test_name",
    username: "oauth2_id",
    verified: true,
    rel: "0yxhwia2amd8gec",
  });
  // normalized twice: by the download and by the internal request's multipart part
  expect(record["avatar"]).toMatch(/^logo_[a-z0-9]{10}_[a-z0-9]{10}\.png$/);

  expect(storedFiles(record["id"] as string)).toEqual([record["avatar"] as string]);
  const bytes = await Bun.file(
    join(
      app.dataDir,
      "storage",
      "_pb_users_auth_",
      record["id"] as string,
      record["avatar"] as string,
    ),
  ).bytes();
  expect(Buffer.from(bytes).equals(pngPixel)).toBe(true);
});

test("an explicit avatar in createData skips the download", async () => {
  useProvider("oidc", mappedAvatar);
  let downloads = 0;

  const { status } = await signIn(
    options(oauth2User(), {
      avatar: {
        isAllowedAddress: () => {
          downloads++;
          return true;
        },
      },
    }),
    { provider: "oidc", createData: { avatar: "" } },
  );

  expect(status).toBe(200);
  expect(downloads).toBe(0);
});

test("an existing user doesn't download the avatar", async () => {
  useProvider("oidc", mappedAvatar);
  let downloads = 0;
  const user = oauth2User();
  user.email = "test2@example.com";

  const { status, json } = await signIn(
    options(user, {
      avatar: {
        isAllowedAddress: () => {
          downloads++;
          return true;
        },
      },
    }),
    { provider: "oidc" },
  );

  expect(status).toBe(200);
  expect(json["meta"]).toMatchObject({ isNew: false });
  expect(downloads).toBe(0);
});

test("the production address check still refuses the avatar through the handler", async () => {
  useProvider("oidc", mappedAvatar);

  const { status, json } = await signIn(
    { initProvider: () => new StubProvider(oauth2User()) },
    { provider: "oidc" },
  );

  expect(status).toBe(200);
  expect((json["record"] as JsonObject)["avatar"]).toBe("");
  expect(app.warned.map((l) => l.message)).toContain("Failed to retrieve OAuth2 avatar");
});

test("the record create and the link are all or nothing, with the avatar too", async () => {
  useProvider("oidc", mappedAvatar);
  const user = oauth2User();
  user.id = ""; // the link's providerId is required

  const { status, json } = await signIn(options(user), { provider: "oidc" });

  expect(status).toBe(400);
  expect(json["data"]).toMatchObject({ providerId: { code: "validation_required" } });
  expect(() => findAuthRecordByEmail(app, "users", "oauth2@example.com")).toThrow();
  const dirs = readdirSync(join(app.dataDir, "storage", "_pb_users_auth_"));
  for (const id of dirs) {
    expect(storedFiles(id).some((f) => f.startsWith("logo_"))).toBe(false);
  }
});

function useS3(respond: (req: RecordedRequest) => Response): S3Recorder {
  const s3 = startS3Recorder(respond);
  Object.assign(app.settings.S3, {
    Enabled: true,
    Bucket: "avatars",
    Region: "us-east-1",
    Endpoint: s3.endpoint,
    AccessKey: "key",
    Secret: "secret",
    ForcePathStyle: true,
  });
  return s3;
}

function stored(): Response {
  return new Response(null, { headers: { ETag: '"0"' } });
}

describe("with S3 file storage", () => {
  test("the avatar is stored before the transaction, under the new record's id", async () => {
    useProvider("oidc", mappedAvatar);
    const s3 = useS3(stored);

    const { status, json } = await signIn(options(oauth2User()), { provider: "oidc" });
    s3.stop();

    expect(status).toBe(200);
    const record = json["record"] as { [key: string]: string };
    expect(s3.requests.map((r) => `${r.method} ${r.path}`)).toEqual([
      `PUT /avatars/_pb_users_auth_/${record["id"]}/${record["avatar"]}`,
    ]);
    expect(s3.requests[0]?.headers.get("content-type")).toBe("image/png");
    expect(storedFiles(record["id"] as string)).toEqual([]);
  });

  test("a create that fails deletes the stored avatar", async () => {
    useProvider("oidc", mappedAvatar);
    const s3 = useS3(stored);
    const user = oauth2User();
    user.id = ""; // the link's providerId is required

    const { status } = await signIn(options(user), { provider: "oidc" });
    s3.stop();

    expect(status).toBe(400);
    expect(() => findAuthRecordByEmail(app, "users", "oauth2@example.com")).toThrow();
    const put = s3.requests.find((r) => r.method === "PUT");
    expect(put).toBeDefined();
    expect(s3.requests.map((r) => `${r.method} ${r.path}`)).toContain(`DELETE ${put?.path}`);
  });

  test("createData with an id:autogenerate modifier stores the avatar under the generated id", async () => {
    useProvider("oidc", mappedAvatar);
    const s3 = useS3(stored);

    const { status, json } = await signIn(options(oauth2User()), {
      provider: "oidc",
      createData: { "id:autogenerate": "" },
    });
    s3.stop();

    expect(status).toBe(200);
    const record = json["record"] as { [key: string]: string };
    expect(s3.requests.map((r) => `${r.method} ${r.path}`)).toEqual([
      `PUT /avatars/_pb_users_auth_/${record["id"]}/${record["avatar"]}`,
    ]);
  });

  test("createData with an existing record's id sends nothing to its directory", async () => {
    useProvider("oidc", mappedAvatar);
    const s3 = useS3(stored);
    const { id } = findAuthRecordByEmail(app, "users", "test2@example.com");

    const { status, json } = await signIn(options(oauth2User()), {
      provider: "oidc",
      createData: { id },
    });
    s3.stop();

    expect(status).toBe(400);
    expect(Object.keys(json["data"] as JsonObject)).toEqual(["id"]);
    // stored elsewhere, so that the time of a refused sign-up says nothing about the id
    expect(s3.requests.map((r) => r.method)).toContain("PUT");
    expect(s3.requests.filter((r) => `${r.path}?${r.query}`.includes(id))).toEqual([]);
  });

  test("an avatar that cannot be stored fails the sign-up", async () => {
    useProvider("oidc", mappedAvatar);
    const s3 = useS3(
      () => new Response("<Error><Code>AccessDenied</Code></Error>", { status: 403 }),
    );

    const { status, json } = await signIn(options(oauth2User()), { provider: "oidc" });
    s3.stop();

    expect(status).toBe(400);
    expect(json["message"]).toBe("Failed to create record.");
    expect(() => findAuthRecordByEmail(app, "users", "oauth2@example.com")).toThrow();
  });
});

test("store name with Apple provider", async () => {
  useProvider("apple");
  app.store.set("@redirect_name_test_code", "test_store_name");

  const { status, json } = await signIn(options(new AuthUser({ id: "test_id" })), {
    provider: "apple",
    code: "test_code",
  });

  expect(status).toBe(200);
  expect(json["meta"]).toMatchObject({ name: "test_store_name" });
  expect(app.store.has("@redirect_name_test_code")).toBe(false);
});

test("a name from Apple itself leaves the stored one", async () => {
  useProvider("apple");
  app.store.set("@redirect_name_test_code", "test_store_name");

  const { json } = await signIn(options(new AuthUser({ id: "test_id", name: "Apple Name" })), {
    provider: "apple",
    code: "test_code",
  });

  expect(json["meta"]).toMatchObject({ name: "Apple Name" });
  expect(app.store.has("@redirect_name_test_code")).toBe(true);
});

// a provider whose init fails (a test seam stands in for one) is a clear error before any network call
test("a provider that fails to init is a clear error before any network call", async () => {
  useProvider("microsoft");

  const { status, json } = await signIn(
    {
      initProvider: () => {
        throw new Error("missing provider microsoft");
      },
    },
    { provider: "microsoft" },
  );

  expect(status).toBe(500);
  expect(json["message"]).toBe("Failed to init provider microsoft.");
});

// the Apple name of (POST) "Apple user's name json" and its nameKey error,
// checked in the store as upstream's AfterTestFunc does
async function redirectWithName(code: string): Promise<void> {
  const client = new Client();
  client.subscribe("@oauth2");
  app.subscriptionsBroker.register(client);

  const form = new URLSearchParams({
    code,
    state: client.id(),
    user: `{"name":{"firstName":"aaa","lastName":"${"b".repeat(200)}"}}`,
  });
  const res = await serveTest(newRouter(app).buildMux(), {
    method: "POST",
    target: "/api/oauth2-redirect",
    body: form.toString(),
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
  });
  expect(res.status).toBe(303);
  expect(res.headers.get("Location")).toContain("/oauth2-redirect-success");
  expect(client.hasSubscription("@oauth2")).toBe(false);
}

test("(POST) Apple user's name json", async () => {
  await redirectWithName("a".repeat(985));
  expect(app.store.get("@redirect_name_" + "a".repeat(985))).toBe("aaa " + "b".repeat(146));
});

test("(POST) Apple user's name json (nameKey error)", async () => {
  await redirectWithName("a".repeat(986));
  expect(app.store.get("@redirect_name_" + "a".repeat(986))).toBeUndefined();
});

const b64url = (value: string | Uint8Array): string => Buffer.from(value).toString("base64url");

// Apple's first-login name, end to end with the real Apple provider: the
// redirect stores it under the code, and the sign-in with that code adds it
// to the auth response. The token and JWKS endpoints are answered by a
// test-only fetch (test/support/fetch-stub.ts).
test("the Apple name from the redirect reaches the auth response", async () => {
  const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const jwk = {
    ...publicKey.export({ format: "jwk" }),
    kid: "apple-key",
    alg: "RS256",
    use: "sig",
  };
  const head = `${b64url(JSON.stringify({ alg: "RS256", kid: "apple-key" }))}.${b64url(
    JSON.stringify({
      iss: "https://appleid.apple.com",
      aud: "123",
      sub: "apple_user",
      iat: Math.floor(Date.now() / 1000) - 10,
      exp: Math.floor(Date.now() / 1000) + 3600,
      email: "apple@example.com",
      email_verified: "true",
    }),
  )}`;
  const idToken = `${head}.${b64url(sign("sha256", Buffer.from(head), privateKey))}`;

  const stub = stubFetch({
    "https://appleid.apple.com/auth/token": () =>
      jsonResponse({ access_token: "abc", token_type: "bearer", id_token: idToken }),
    "https://appleid.apple.com/auth/keys": () => jsonResponse({ keys: [jwk] }),
  });
  try {
    useProvider("apple");

    const client = new Client();
    client.subscribe("@oauth2");
    app.subscriptionsBroker.register(client);
    const redirect = await serveTest(newRouter(app).buildMux(), {
      method: "POST",
      target: "/api/oauth2-redirect",
      body: new URLSearchParams({
        code: "apple_code",
        state: client.id(),
        user: `{"name":{"firstName":"Ada","lastName":"Lovelace"}}`,
      }).toString(),
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
    });
    expect(redirect.status).toBe(303);

    const res = await serveTest(newRouter(app).buildMux(), {
      method: "POST",
      target: "/api/collections/users/auth-with-oauth2",
      body: JSON.stringify({
        provider: "apple",
        code: "apple_code",
        redirectURL: "https://example.com",
      }),
      headers: { "Content-Type": "application/json" },
    });
    const body = (await res.json()) as { meta: JsonObject; record: unknown };

    expect(res.status).toBe(200);
    expect(body.meta).toMatchObject({
      id: "apple_user",
      name: "Ada Lovelace",
      email: "apple@example.com",
      isNew: true,
    });
    expect(app.store.has("@redirect_name_apple_code")).toBe(false);
    expect(stub.calls).toEqual([
      "https://appleid.apple.com/auth/token",
      "https://appleid.apple.com/auth/keys",
    ]);
  } finally {
    stub.restore();
  }
});

test("default OAuth2 rejects client signup data and leaves unverified accounts alone", async () => {
  useProvider("oidc");
  const candidate = oauth2User();
  candidate.rawUser = { sub: candidate.id, email: candidate.email, email_verified: true };
  const attempts: Array<JsonObject> = [
    { email: "other@example.com" },
    { name: "override" },
    { tier: "admin" },
    { verified: true },
    { customClaims: { admin: true } },
  ];
  for (const createData of attempts) {
    const response = await signIn(options(candidate), { provider: "oidc", createData }, false);
    expect(response.status).toBe(403);
  }
  const unverified = new AuthUser({ id: "unverified", email: "test@example.com" });
  unverified.rawUser = { sub: unverified.id, email: unverified.email, email_verified: true };
  const before = findAuthRecordByEmail(app, "users", unverified.email);
  expect((await signIn(options(unverified), { provider: "oidc" }, false)).status).toBe(403);
  expect(findAuthRecordByEmail(app, "users", unverified.email).tokenKey()).toBe(before.tokenKey());
  const verified = new AuthUser({ id: "verified", email: "test2@example.com" });
  for (const claim of [false, "true", 1, null]) {
    verified.rawUser = { sub: verified.id, email: verified.email, email_verified: claim };
    expect((await signIn(options(verified), { provider: "oidc" }, false)).status).toBe(403);
  }
  verified.rawUser = { sub: verified.id, email: verified.email, email_verified: true };
  expect(
    (await signIn(options(verified), { provider: "oidc", createData: { name: "ignored" } }, false))
      .status,
  ).toBe(200);
  const linked = new AuthUser({
    id: verified.id,
    email: "attacker@example.com",
    rawUser: { email_verified: false },
  });
  const existing = await signIn(options(linked), { provider: "oidc" }, false);
  expect(existing.status).toBe(200);
  expect(existing.json["record"]).toMatchObject({ email: verified.email });
});

test("unmanaged profile email cannot link or create without ownership proof", async () => {
  useProvider("facebook");
  for (const email of ["test2@example.com", "new@example.com"]) {
    const user = new AuthUser({ id: "profile-only", email, rawUser: { email } });
    expect((await signIn(options(user), { provider: "facebook" }, false)).status).toBe(403);
  }
});

test("two routers in one process read their own OAuth configuration and secrets", async () => {
  useProvider("google");
  const instance = app;
  const browser = (origin: string) => {
    const policy = {
      collectionId: "_pb_users_auth_",
      provider: "google",
      appId: origin,
      origin,
      returnPath: "/",
      signup: false,
      presets: {},
      writable: [],
      endpoint: origin + "/policy",
      secretEnv: "APP_KEY",
    };
    const env = new Map([
      ["IGLO_OAUTH2", JSON.stringify([policy])],
      ["APP_KEY", crypto.randomUUID()],
    ]);
    const mux = newRouter({ ...instance, getenv: (name) => env.get(name) || "" }).buildMux();
    return (from: string) =>
      serveTest(mux, {
        method: "POST",
        target: "/api/collections/users/oauth2/start",
        headers: { origin: from },
      });
  };
  const a = "https://first.example";
  const b = "https://second.example";
  const first = browser(a);
  const second = browser(b);
  expect((await first(a)).status).toBe(200);
  expect((await second(b)).status).toBe(200);
  expect((await first(b)).status).toBe(403);
  expect((await second(a)).status).toBe(403);
});

test("only the configured brand emits the committed OAuth registration, once", async () => {
  useProvider("oidc");
  const directory = mkdtempSync(join(tmpdir(), "registration-"));
  const collectionId = findCollectionByNameOrId(app, "users").id;
  let decisions = 0;
  const messages: Array<JsonObject> = [];
  const secret = crypto.randomUUID();
  writeFileSync(
    join(directory, "config.json"),
    JSON.stringify({
      appId: "brand",
      collectionId,
      ip: "93.184.216.34",
      url: "https://hooks.example.invalid/events",
      secretEnv: "SIGNING_KEY",
      notify: ["onRecordAfterCreateSuccess", "onRecordAuthRequest"],
      policy: ["onRecordCreateRequest"],
    }),
  );
  const hooks = Webhooks.open(
    directory,
    app.dataDir,
    () => secret,
    app.clock,
    (message) => app.logger.error(message),
    async (_url, _ip, body, signature) => {
      if (signWebhook(secret, body) !== signature) {
        throw new Error("signature");
      }
      const event = JSON.parse(body) as JsonObject;
      if (event["event"] === "onRecordCreateRequest") {
        decisions++;
        const reply = Buffer.from(JSON.stringify({ id: event["id"], allow: decisions === 2 }));
        return { body: reply, signature: signWebhook(secret, reply) };
      }
      messages.push(event);
      return { body: Buffer.alloc(0) };
    },
  );
  const other = await openFixtureApp();
  const first = app;
  try {
    app.databases.webhooks = hooks;
    expect((await signIn(options(oauth2User()), { provider: "oidc" })).status).toBe(403);
    expect(() => findAuthRecordByEmail(app, collectionId, oauth2User().email)).toThrow();
    expect(() =>
      findFirstExternalAuthByExpr(
        app,
        new HashExp({ provider: "oidc", providerId: oauth2User().id }),
      ),
    ).toThrow();
    const result = await signIn(options(oauth2User()), { provider: "oidc" });
    expect(result.status).toBe(200);
    const record = result.json["record"] as JsonObject;
    expect((await signIn(options(oauth2User()), { provider: "oidc" })).status).toBe(200);
    app = other;
    useProvider("oidc");
    expect((await signIn(options(oauth2User()), { provider: "oidc" })).status).toBe(200);
    await hooks.drain();
    expect(decisions).toBe(2);
    expect(messages.map((m) => m["event"])).toEqual([
      "onRecordAfterCreateSuccess",
      "onRecordAuthRequest",
      "onRecordAuthRequest",
    ]);
    expect(messages[0]?.["data"]).toEqual({ collectionId, recordId: String(record["id"]) });
    expect(messages[0]).toMatchObject({ appId: "brand", event: "onRecordAfterCreateSuccess" });
  } finally {
    app = first;
    app.databases.webhooks = undefined;
    await other.cleanup();
    await hooks.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

test("synthetic OAuth create reports the final signup outcome once", async () => {
  useProvider("oidc");
  const directory = mkdtempSync(join(tmpdir(), "synthetic-"));
  const collectionId = findCollectionByNameOrId(app, "users").id;
  const messages: Array<JsonObject> = [];
  writeFileSync(
    join(directory, "config.json"),
    JSON.stringify({
      appId: "brand",
      collectionId,
      ip: "93.184.216.34",
      url: "https://hooks.example.invalid/events",
      secretEnv: "SIGNING_KEY",
      notify: ["onRecordCreateRequest"],
      policy: [],
    }),
  );
  const hooks = Webhooks.open(
    directory,
    app.dataDir,
    () => crypto.randomUUID(),
    app.clock,
    () => {},
    async (_url, _ip, body) => {
      messages.push(JSON.parse(body) as JsonObject);
      return { body: Buffer.alloc(0) };
    },
  );
  try {
    app.databases.webhooks = hooks;
    for (let n = 0; n < 2; n++) {
      expect((await signIn(options(oauth2User()), { provider: "oidc" })).status).toBe(200);
    }
    await hooks.drain();
    expect(messages.map((m) => m["data"])).toEqual([{ collectionId, success: true }]);
  } finally {
    app.databases.webhooks = undefined;
    await hooks.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

// with the verified email the OIDC adapter reports
const person = (id: string): AuthUser => {
  const email = id + "@example.com";
  return new AuthUser({
    id,
    email,
    username: "johndoe",
    rawUser: { sub: id, email, email_verified: true },
  });
};

const usernameOf = (res: { json: JsonObject }) => (res.json["record"] as JsonObject)["username"];

const signUp = (id: string) => signIn(options(person(id)), { provider: "oidc" }, false);

describe("a mapped username taken while the sign-up policy is asked", () => {
  const mapped = new OAuth2KnownFields({ username: "username" });
  interface Policy {
    asked: Array<JsonObject>;
    notified: Array<JsonObject>;
    // runs while the nth question is open; false denies it
    answer: (n: number) => Promise<boolean>;
    drain: () => Promise<void>;
  }

  async function withPolicy(
    fields: Array<string>,
    run: (policy: Policy) => Promise<void>,
  ): Promise<void> {
    const directory = mkdtempSync(join(tmpdir(), "username-"));
    const secret = crypto.randomUUID();
    writeFileSync(
      join(directory, "config.json"),
      JSON.stringify({
        appId: "brand",
        collectionId: findCollectionByNameOrId(app, "users").id,
        ip: "93.184.216.34",
        url: "https://hooks.example.invalid/events",
        secretEnv: "SIGNING_KEY",
        notify: ["onRecordAfterCreateSuccess"],
        policy: ["onRecordCreateRequest"],
        fields,
      }),
    );
    const policy: Policy = {
      asked: [],
      notified: [],
      answer: () => Promise.resolve(true),
      drain: () => hooks.drain(),
    };
    const hooks = Webhooks.open(
      directory,
      app.dataDir,
      () => secret,
      app.clock,
      (message) => app.logger.error(message),
      async (_url, _ip, body) => {
        const event = JSON.parse(body) as { id: string; event: string; data: JsonObject };
        if (event.event !== "onRecordCreateRequest") {
          policy.notified.push(event.data);
          return { body: Buffer.alloc(0) };
        }
        const allow = await policy.answer(policy.asked.push(event.data));
        const reply = Buffer.from(JSON.stringify({ id: event.id, allow }));
        return { body: reply, signature: signWebhook(secret, reply) };
      },
    );
    try {
      app.databases.webhooks = hooks;
      await run(policy);
    } finally {
      app.databases.webhooks = undefined;
      await hooks.close();
      rmSync(directory, { recursive: true, force: true });
    }
  }

  // "earlier" signs up while the policy is first asked about "later"
  async function overtake(policy: Policy, allow: (n: number) => boolean = () => true) {
    let earlier: Awaited<ReturnType<typeof signUp>> | undefined;
    policy.answer = async (n) => {
      if (n === 1) {
        earlier = await signUp("earlier");
      }
      return allow(n);
    };
    const later = await signUp("later");
    expect(earlier?.status).toBe(200);
    expect(earlier && usernameOf(earlier)).toBe("johndoe");
    return later;
  }

  beforeEach(() => useProvider("oidc", mapped));

  test("the later sign-up gets another one, and the policy sees what is stored", async () => {
    await withPolicy(["username"], async (policy) => {
      const later = await overtake(policy);
      expect(later.status).toBe(200);
      expect(usernameOf(later)).toMatch(/^users\d+$/);
      // later, earlier, then later again without the taken name
      expect(policy.asked.map((data) => data["fields"])).toEqual([
        { username: "johndoe" },
        { username: "johndoe" },
        {},
      ]);
      await policy.drain();
      expect(policy.notified).toHaveLength(2);
    });
  });

  test("a policy that is not shown the username is asked once", async () => {
    await withPolicy(["name"], async (policy) => {
      const later = await overtake(policy);
      expect(later.status).toBe(200);
      expect(usernameOf(later)).toMatch(/^users\d+$/);
      expect(policy.asked).toHaveLength(2);
    });
  });

  test("a refusal of the changed sign-up stores nothing", async () => {
    await withPolicy(["username"], async (policy) => {
      const later = await overtake(policy, (n) => n < 3);
      expect(later.status).toBe(403);
      expect(policy.asked).toHaveLength(3);
      expect(() => findAuthRecordByEmail(app, "users", "later@example.com")).toThrow();
      expect(() =>
        findFirstExternalAuthByExpr(app, new HashExp({ providerId: "later" })),
      ).toThrow();
      await policy.drain();
      expect(policy.notified).toHaveLength(1);
    });
  });

  test("a name freed meanwhile is not stored when the policy approved the sign-up without it", async () => {
    await withPolicy(["username"], async (policy) => {
      expect((await signUp("earlier")).status).toBe(200);
      policy.answer = async () => {
        await deleteRecord(app, findAuthRecordByEmail(app, "users", "earlier@example.com"));
        return true;
      };
      const later = await signUp("later");
      expect(later.status).toBe(200);
      expect(usernameOf(later)).toMatch(/^users\d+$/);
      expect(policy.asked.at(-1)?.["fields"]).toEqual({});
    });
  });

  test("the same identity signing up twice at once still gets one account", async () => {
    await withPolicy(["username"], async (policy) => {
      policy.answer = async (n) => {
        if (n === 1) {
          expect((await signUp("same")).status).toBe(200);
        }
        return true;
      };
      expect((await signUp("same")).status).toBe(400);
      expect(policy.asked).toHaveLength(2);
    });
  });
});
