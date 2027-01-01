// The field validators a migration file can call. PocketBase v0.44.0 dropped
// their context argument (upstream core/field.go).

import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { registerMigrations } from "@/migrations/jsvm";
import { up } from "@/migrations/migrations-runner";

import { openFixtureApp } from "@test/app/app";

const clock = { now: () => new Date(Date.UTC(2027, 0, 1)) };

const migration = `migrate((app) => {
  const c = new Collection({ name: "demo", type: "base", fields: [{ type: "text", name: "title" }] });
  const record = new Record(c);
  const field = new TextField({ id: "title", name: "title", required: true });
  const t = (call) => {
    try {
      console.log(String(call() ?? "ok"));
    } catch (err) {
      console.log(String(err));
    }
  };
  t(() => field.validateValue(null, app, record));
  t(() => field.validateValue({}, app, record));
  t(() => field.validateSettings(null, app, c));
  t(() => field.validateValue(app, record));
  t(() => field.validateValue(app, record, record));
  t(() => field.validateSettings(app, c));
  record.set("title", "x");
  t(() => field.validateValue(app, record));
});`;

const removed = (method: string, call: string) =>
  `TypeError: ${method} no longer takes a context argument (removed in PocketBase v0.44.0): call ${call} instead`;

describe("field validators in a JS migration file", () => {
  test("a call with the removed context argument says how to call now", async () => {
    const root = mkdtempSync(join(tmpdir(), "iglo-base-validators-"));
    const migrationsDir = join(root, "pb_migrations");
    mkdirSync(migrationsDir);
    writeFileSync(join(migrationsDir, "1700000000_validators.js"), migration);

    const logs: Array<string> = [];
    const migrations = registerMigrations({
      migrationsDir,
      hooksDir: join(root, "pb_hooks"),
      cwd: root,
      argv: ["iglo-base"],
      environ: {},
      getenv: () => "",
      exit: () => {
        throw new Error("exit");
      },
      clock,
      log: (line) => logs.push(line),
    });

    const app = await openFixtureApp({ clock });
    try {
      up(app, migrations);
      const oldValue = removed("validateValue", "field.validateValue(app, record)");
      expect(logs).toEqual([
        oldValue,
        oldValue,
        removed("validateSettings", "field.validateSettings(app, collection)"),
        expect.stringContaining("cannot be blank"),
        expect.stringContaining("cannot be blank"),
        "ok",
        "ok",
      ]);
    } finally {
      await app.cleanup();
      rmSync(root, { recursive: true, force: true });
    }
  });
});
