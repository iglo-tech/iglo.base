import { copyFixture } from "@test/differential/db/fixture";
import { openFixtureApp } from "@test/app/app";
import { Webhooks } from "@/webhooks/delivery";
import { findCollectionByNameOrId } from "@/collections/collection-query";
import { newRecord } from "@/records/record-model";
import { saveRecordSync, deleteRecordSync } from "@/records/record-save";
import { test, expect } from "bun:test";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { events } from "@/webhooks/events";
import { runUpstream } from "@test/differential/db/fixture";

test("the complete reflected pb_hooks inventory matches the webhook subscriptions", async () => {
  const root = mkdtempSync(join(tmpdir(), "hook-parity-"));
  try {
    const hooks = join(root, "hooks");
    mkdirSync(hooks);
    writeFileSync(
      join(hooks, "probe.pb.js"),
      'console.log("PB_EVENTS="+JSON.stringify(Object.keys(globalThis).filter(function(k){return /^on[A-Z]/.test(k)}).sort()))',
    );
    const result = await runUpstream(
      [
        "migrate",
        "up",
        "--dir",
        join(root, "data"),
        "--hooksDir",
        hooks,
        "--migrationsDir",
        join(root, "migrations"),
      ],
      root,
    );
    expect(result.exitCode).toBe(0);
    expect(events.size).toBe(83);
    expect(result.output).toContain("PB_EVENTS=" + JSON.stringify([...events].toSorted()));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("record dispatch agrees with live pb_hooks on validation, writes and rejection", async () => {
  const fixture = copyFixture();
  const app = await openFixtureApp();
  const root = fixture.root;
  try {
    const names = [...events].filter(
      (n) => n.startsWith("onRecord") && !n.endsWith("Request") && n !== "onRecordEnrich",
    );
    const hooks = join(root, "hooks");
    const migrations = join(root, "migrations");
    mkdirSync(hooks);
    mkdirSync(migrations);
    writeFileSync(
      join(hooks, "probe.pb.js"),
      names
        .map((n) => n + '(function(e){console.log("FIRED=' + n + '"); e.next()}, "demo2")')
        .join("\n"),
    );
    writeFileSync(
      join(migrations, "1999999999_probe.js"),
      `migrate(function(app){
 const c=app.findCollectionByNameOrId("demo2");
 try{app.save(new Record(c))}catch(e){}
 const r=new Record(c);
 r.set("title","created");
 app.save(r);
 r.set("title","updated");
 app.save(r);
 app.delete(r);
 })`,
    );
    const result = await runUpstream(
      [
        "migrate",
        "up",
        "--dir",
        fixture.dataDir,
        "--hooksDir",
        hooks,
        "--migrationsDir",
        migrations,
      ],
      root,
    );
    expect(result.exitCode).toBe(0);
    const upstream = [...result.output.matchAll(/FIRED=(on\w+)/g)]
      .map((m) => m[1] ?? "")
      .toSorted();
    expect(upstream).toContain("onRecordAfterCreateError");
    expect(upstream).toContain("onRecordAfterDeleteSuccess");
    const directory = join(root, "queue");
    mkdirSync(directory, { mode: 0o700 });
    writeFileSync(
      join(directory, "config.json"),
      JSON.stringify({
        appId: "test",
        ip: "93.184.216.34",
        url: "https://hooks.example.invalid/events",
        secretEnv: "KEY",
        policy: [],
        notify: names,
      }),
    );
    const seen: Array<string> = [];
    const key = crypto.randomUUID();
    const delivery = Webhooks.open(
      directory,
      app.dataDir,
      () => key,
      app.clock,
      () => {},
      async (_url, _ip, body) => {
        seen.push((JSON.parse(body) as { event: string }).event);
        return { body: Buffer.alloc(0) };
      },
    );
    app.databases.webhooks = delivery;
    const c = findCollectionByNameOrId(app, "demo2");
    expect(() => saveRecordSync(app, newRecord(c))).toThrow();
    const row = newRecord(c);
    row.set("title", "created");
    saveRecordSync(app, row);
    row.set("title", "updated");
    saveRecordSync(app, row);
    deleteRecordSync(app, row);
    await delivery.drain();
    expect(seen.toSorted()).toEqual(upstream);
  } finally {
    await app.databases.webhooks?.close();
    await app.cleanup();
    fixture.remove();
  }
});
