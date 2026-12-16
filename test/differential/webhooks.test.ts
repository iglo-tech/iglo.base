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
