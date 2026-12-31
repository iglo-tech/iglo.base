// Upstream: core/record_model.go PublicExport's tokenKeyChanged flag
// (commit 902579a), through the records HTTP API.

import { afterAll, beforeAll, expect, test } from "bun:test";

import { newRouter } from "@/apis/base";
import type { Mux } from "@/server/router";

import { openFixtureApp } from "@test/app/app";
import type { TestApp } from "@test/app/app";
import { superuserToken } from "@test/scenarios/record-crud";
import type { JsonObject } from "@test/support/json";
import { serveTest } from "@test/support/router";

let app: TestApp;
let mux: Mux;

beforeAll(async () => {
  app = await openFixtureApp();
  mux = newRouter(app).buildMux();
});

afterAll(() => app.cleanup());

async function request(
  method: string,
  target: string,
  body?: JsonObject,
): Promise<{ status: number; data: JsonObject }> {
  const res = await serveTest(mux, {
    method,
    target,
    headers: {
      "content-type": "application/json",
      Authorization: superuserToken,
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  return {
    status: res.status,
    data: text === "" ? {} : (JSON.parse(text) as JsonObject),
  };
}

test("auth record responses include tokenKeyChanged only when the tokenKey changed", async () => {
  const email = "token-key-changed@example.com";
  const password = "1234567890";

  const created = await request("POST", "/api/collections/users/records", {
    email,
    password,
    passwordConfirm: password,
  });
  expect(created.status).toBe(200);
  expect(Object.hasOwn(created.data, "tokenKeyChanged")).toBe(false);
  const id = String(created.data["id"]);

  const unchanged = await request("PATCH", `/api/collections/users/records/${id}`, {
    name: "changed",
  });
  expect(unchanged.status).toBe(200);
  expect(Object.hasOwn(unchanged.data, "tokenKeyChanged")).toBe(false);

  const passwordChanged = await request("PATCH", `/api/collections/users/records/${id}`, {
    password: "1234567891",
    passwordConfirm: "1234567891",
  });
  expect(passwordChanged.status).toBe(200);
  expect(passwordChanged.data["tokenKeyChanged"]).toBe(true);

  const tokenKeyChanged = await request("PATCH", `/api/collections/users/records/${id}`, {
    tokenKey: "a".repeat(30),
  });
  expect(tokenKeyChanged.status).toBe(200);
  expect(tokenKeyChanged.data["tokenKeyChanged"]).toBe(true);

  const read = await request("GET", `/api/collections/users/records/${id}`);
  expect(read.status).toBe(200);
  expect(Object.hasOwn(read.data, "tokenKeyChanged")).toBe(false);
});
