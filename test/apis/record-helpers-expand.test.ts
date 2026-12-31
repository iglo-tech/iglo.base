import { afterAll, beforeAll, expect, test } from "bun:test";

import { RequestInfo } from "@/app/event-request";
import { findCollectionByNameOrId } from "@/collections/collection-query";
import { saveCollection } from "@/collections/collection-save";
import { findAuthRecordByEmail, findRecordById } from "@/records/record-query";
import { expandFetch } from "@/apis/record-helpers";
import { expandRecord } from "@/records/record-query-expand";

import { openFixtureApp } from "@test/app/app";
import type { TestApp } from "@test/app/app";

let app: TestApp;

beforeAll(async () => {
  app = await openFixtureApp();
  const demo4 = findCollectionByNameOrId(app, "demo4");
  const relation = demo4.fields.getByName("self_rel_one");
  if (relation === null) {
    throw new Error("missing self_rel_one fixture field");
  }
  relation.setHidden(true);
  saveCollection(app, demo4);
});

afterAll(async () => app.cleanup());

function requestInfo(email: string, collection: string): RequestInfo {
  const info = new RequestInfo();
  info.auth = findAuthRecordByEmail(app, collection, email);
  return info;
}

test("direct hidden relation expands only for superusers", async () => {
  const record = findRecordById(app, "demo4", "qzaqccwrmva4o1n");
  const denied = record.fresh();
  const userErrs = await expandRecord(
    app,
    denied,
    ["self_rel_one"],
    expandFetch(app, requestInfo("test@example.com", "users")),
  );
  expect(userErrs.size).toBe(1);
  expect(userErrs.get("self_rel_one")?.message).toContain(
    'only superusers can expand hidden field "self_rel_one"',
  );

  expect(Object.keys(denied.expand())).toEqual([]);

  const expanded = record.fresh();
  const superuserErrs = await expandRecord(
    app,
    expanded,
    ["self_rel_one"],
    expandFetch(app, requestInfo("test@example.com", "_superusers")),
  );
  expect([...superuserErrs].map(([key, error]) => [key, error.message])).toEqual([]);
  expect(expanded.expandedOne("self_rel_one")?.id).toBe(record.getString("self_rel_one"));
});

test("back relation inherits hidden status and expands only for superusers", async () => {
  const record = findRecordById(app, "demo4", "qzaqccwrmva4o1n");
  const denied = record.fresh();
  const userErrs = await expandRecord(
    app,
    denied,
    ["demo4_via_self_rel_one"],
    expandFetch(app, requestInfo("test@example.com", "users")),
  );
  expect(userErrs.size).toBe(1);
  expect(userErrs.get("demo4_via_self_rel_one")?.message).toContain(
    'only superusers can expand hidden field "demo4_via_self_rel_one"',
  );

  expect(Object.keys(denied.expand())).toEqual([]);

  const expanded = record.fresh();
  const superuserErrs = await expandRecord(
    app,
    expanded,
    ["demo4_via_self_rel_one"],
    expandFetch(app, requestInfo("test@example.com", "_superusers")),
  );
  expect([...superuserErrs].map(([key, error]) => [key, error.message])).toEqual([]);
  expect(expanded.expandedAll("demo4_via_self_rel_one")?.length).toBeGreaterThan(0);
});
