// Upstream: plugins/jsvm/binds_test.go (TestBindInflectorBinds) through a
// migration file loaded by registerMigrations and applied by up.

import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { registerMigrations } from "@/migrations/jsvm";
import { up } from "@/migrations/migrations-runner";

import { openFixtureApp } from "@test/app/app";

const fixedTime = new Date(Date.UTC(2026, 11, 30, 10, 11, 12, 345));
const clock = { now: () => fixedTime };

describe("$inflector migration bindings", () => {
  test("all six helpers work in a JS migration file", async () => {
    const root = mkdtempSync(join(tmpdir(), "iglo-base-inflector-"));
    const migrationsDir = join(root, "pb_migrations");
    mkdirSync(migrationsDir);
    writeFileSync(
      join(migrationsDir, "1700000000_inflector.js"),
      `migrate((app) => {
  console.log(JSON.stringify([
    $inflector.ucFirst("abc"),
    $inflector.sentenize(" hello world"),
    $inflector.snakecase("myTestDB"),
    $inflector.camelize("send_email"),
    $inflector.slugify("Здравей свят!", "."),
    $inflector.singularize("people"),
  ]));
});`,
    );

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
      expect(up(app, migrations)).toEqual(["1700000000_inflector.js"]);
      expect(logs).toEqual([
        JSON.stringify([
          "Abc",
          "Hello world.",
          "my_test_db",
          "SendEmail",
          "zdravei.svqt",
          "person",
        ]),
      ]);
    } finally {
      await app.cleanup();
      rmSync(root, { recursive: true, force: true });
    }
  });
});
