// Local operator controls. Never print payloads, endpoints or keys.
import { Database } from "bun:sqlite";
import { join } from "node:path";
const [directory, action, id] = Bun.argv.slice(2);
if (!directory || !["status", "replay"].includes(action ?? "") || (action === "replay" && !id)) {
  throw new Error("Usage: bun scripts/webhooks.ts DIR status | DIR replay ID");
}
const db = new Database(join(directory, "queue.db"), {
  readonly: action === "status",
  create: false,
  readwrite: action === "replay",
  strict: true,
});
try {
  if (action === "status") {
    console.log(
      JSON.stringify(
        {
          counts: db
            .query(
              "SELECT event, due IS NULL AS exhausted, count(*) AS total FROM jobs GROUP BY event, exhausted",
            )
            .all(),
          failed: db
            .query(
              "SELECT id,event,attempts,due FROM jobs WHERE attempts>0 ORDER BY due,rowid LIMIT 100",
            )
            .all(),
        },
        null,
        2,
      ),
    );
  } else if (
    db.run("UPDATE jobs SET attempts=0,due=0 WHERE id=? AND due IS NULL", [id ?? ""]).changes !== 1
  ) {
    throw new Error("Expected an exhausted event ID");
  }
} finally {
  db.close();
}
