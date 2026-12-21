// The API rules tab: a rule stays superuser-only until one is typed, and
// becomes public only through its own button. Each result is read back through
// the API.
import { afterAll, beforeAll, expect, test } from "bun:test";

import { Browser, installAndLogin, startFixture } from "@test/browser/support";
import type { Fixture } from "@test/browser/support";

let fx: Fixture;
let browser: Browser;

beforeAll(async () => {
  browser = new Browser();
  fx = await startFixture();
  await installAndLogin(fx, browser);
}, 60_000);

afterAll(async () => {
  await browser?.close();
  await fx?.stop();
});

const field = ".rule-field[name=listRule]";

async function listRule(): Promise<string | null> {
  const res = await fx.api("/api/collections/posts");
  return ((await res.json()) as { listRule: string | null }).listRule;
}

async function openRules(collection = "posts"): Promise<void> {
  await browser.open("about:blank");
  await browser.open(`${fx.server.url}/_/#/collections?collection=${collection}`);
  await browser.run("wait", ".btn-collection-settings");
  await browser.run("eval", "document.querySelector('.btn-collection-settings').click()");
  await browser.click("button", "API rules");
  await browser.run("wait", field);
}

async function save(): Promise<void> {
  await browser.click("button", "Save changes");
  await browser.waitForText("Successfully updated collection");
}

test("unlocking a rule does not make it public", async () => {
  const created = await fx.api("/api/collections", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ name: "posts", type: "base" }),
  });
  expect(created.status).toBe(200);

  await openRules();
  await browser.run("click", `${field} .unlock-overlay`);
  await browser.run("click", `${field} .code-editor-content`);
  await browser.run("keyboard", "type", "id = 1");
  await save();
  expect(await listRule()).toBe("id = 1");

  // a cleared editor is superuser-only, not public
  await openRules();
  await browser.run("click", `${field} .code-editor-content`);
  await browser.run("press", "Control+a");
  await browser.run("press", "Backspace");
  await save();
  expect(await listRule()).toBeNull();

  await openRules();
  await browser.run("click", `${field} .unlock-overlay`);
  await browser.run("click", `${field} .public-toggle`);
  await browser.waitForText("(Public: anyone, without signing in)");
  await save();
  expect(await listRule()).toBe("");
}, 120_000);

test("a duplicate of a collection with public rules is superuser-only", async () => {
  const opened = await fx.api("/api/collections/posts", {
    method: "PATCH",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ listRule: "", createRule: "" }),
  });
  expect(opened.status).toBe(200);
  await openRules();
  await browser.run(
    "eval",
    "[...document.querySelectorAll('.collection-upsert-modal button')].find((b) => b.textContent.trim() === 'Duplicate').click()",
  );
  await browser.waitForText("Create");
  await browser.click("button", "Create");
  await browser.waitForText("Successfully created collection");
  const get = async (name: string) => (await fx.api(`/api/collections/${name}`)).json();
  const others = { viewRule: null, updateRule: null, deleteRule: null };
  expect(await get("posts_duplicate")).toMatchObject({
    ...others,
    listRule: null,
    createRule: null,
  });
  expect(await get("posts")).toMatchObject({ ...others, listRule: "", createRule: "" });
}, 60_000);

test("the manage rule offers no public choice", async () => {
  await openRules("users");
  await browser.click("button", "Additional auth collection rules");
  const manage = ".rule-field[name=manageRule]";
  await browser.run("wait", manage);
  await browser.run("eval", `document.querySelector("${manage} .unlock-overlay").click()`);
  await browser.run("wait", `${manage} .superuser-toggle`);
  const hidden = await browser.run(
    "eval",
    `document.querySelector("${manage} .public-toggle").hidden`,
  );
  expect(hidden.trim()).toBe("true");
}, 60_000);
