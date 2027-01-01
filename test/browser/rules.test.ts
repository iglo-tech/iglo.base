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
  const created = await fx.api("/api/collections", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      name: "posts",
      type: "base",
      fields: [{ type: "file", name: "logo", protected: false }],
    }),
  });
  expect(created.status).toBe(200);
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

async function openFields(collection = "posts"): Promise<void> {
  await browser.open("about:blank");
  await browser.open(`${fx.server.url}/_/#/collections?collection=${collection}`);
  await browser.run("wait", ".btn-collection-settings");
  await browser.run("eval", "document.querySelector('.btn-collection-settings').click()");
  await browser.waitForText("New field");
}

async function openRules(collection = "posts"): Promise<void> {
  await openFields(collection);
  await browser.click("button", "API rules");
  await browser.run("wait", field);
}

async function save(): Promise<void> {
  await browser.click("button", "Save changes");
  await browser.waitForText("Successfully updated collection");
}

test("unlocking a rule does not make it public", async () => {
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
  // "Create" as a text also matches the "created" field of the editor
  await browser.run(
    "wait",
    "--fn",
    `[...document.querySelectorAll('.collection-upsert-modal[data-modal-state="open"] button')].some((b) => b.textContent.trim() === "Create" && !b.disabled)`,
  );
  await browser.click("button", "Create");
  await browser.waitForText("Successfully created collection");
  const get = async (name: string) => (await fx.api(`/api/collections/${name}`)).json();
  const others = { viewRule: null, updateRule: null, deleteRule: null };
  expect(await get("posts_duplicate")).toMatchObject({
    ...others,
    listRule: null,
    createRule: null,
    fields: expect.arrayContaining([expect.objectContaining({ name: "logo", protected: true })]),
  });
  expect(await get("posts")).toMatchObject({
    ...others,
    listRule: "",
    createRule: "",
    fields: expect.arrayContaining([expect.objectContaining({ name: "logo", protected: false })]),
  });
}, 60_000);

test("a new file starts protected without changing an existing public field", async () => {
  await openFields();
  await browser.addField("File");
  const flags = await browser.run(
    "eval",
    `[...document.querySelectorAll('.field-type-file input[name$=".protected"]')].map((el) => el.checked)`,
  );
  expect(JSON.parse(flags)).toEqual([false, true]);
  await save();
  const result = await fx.api("/api/collections/posts");
  expect(await result.json()).toMatchObject({
    fields: expect.arrayContaining([
      expect.objectContaining({ name: "logo", protected: false }),
      expect.objectContaining({ name: "file", protected: true }),
    ]),
  });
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
