import { test, expect } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { openFixtureApp } from "@test/app/app";
import { tempDir } from "@test/support/executable";
import { copyDataDir, fixtureDir } from "@test/scenarios/fixture";
import { queryRows } from "@test/scenarios/record-checks";
import { Webhooks } from "@/webhooks/delivery";

for (const point of ["before", "after"]) {
  test("managed registration recovers after exit " + point + " account commit", async () => {
    const dataDir = tempDir();
    const directory = tempDir();
    copyDataDir(fixtureDir, dataDir);
    writeFileSync(
      join(directory, "config.json"),
      JSON.stringify({
        appId: "YCD",
        collectionId: "_pb_users_auth_",
        url: "https://hooks.example.invalid/events",
        ip: "93.184.216.34",
        secretEnv: "SIGNING_KEY",
        notify: ["onRecordAfterCreateSuccess", "onModelAfterCreateSuccess"],
        policy: [],
      }),
    );
    const child = Bun.spawn(
      [process.execPath, join(import.meta.dir, "interrupt-signup.ts"), dataDir, directory, point],
      { stderr: "inherit" },
    );
    expect(await child.exited).toBe(point === "before" ? 81 : 82);
    const app = await openFixtureApp({ dataDir });
    const messages: Array<{ event: string; data: { recordId: string } }> = [];
    try {
      for (let restart = 0; restart < 2; restart++) {
        const hooks = Webhooks.open(
          directory,
          dataDir,
          () => "x".repeat(32),
          app.clock,
          () => {},
          async (_url, _ip, body) => {
            messages.push(JSON.parse(body) as (typeof messages)[number]);
            return { body: Buffer.alloc(0) };
          },
        );
        try {
          hooks.recoverSignups(app);
          await hooks.drain();
        } finally {
          await hooks.close();
        }
      }
      const accounts = queryRows(
        dataDir,
        "SELECT id FROM users WHERE email=?",
        "interrupted@example.com",
      );
      if (point === "before") {
        expect(accounts).toHaveLength(0);
        expect(messages).toEqual([]);
      } else {
        expect(accounts).toHaveLength(1);
        expect(messages.map((m) => m.event).sort()).toEqual([
          "onModelAfterCreateSuccess",
          "onRecordAfterCreateSuccess",
        ]);
        for (const message of messages) {
          expect(accounts).toEqual([{ id: message.data.recordId }]);
        }
      }
    } finally {
      await app.cleanup();
    }
  });
}
