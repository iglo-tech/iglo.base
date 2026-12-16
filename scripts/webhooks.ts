// Local operator controls. Never print payloads, endpoints or keys.
import { Database } from "bun:sqlite";
import { join } from "node:path";
const [directory, action, id] = Bun.argv.slice(2);
if (
  !directory ||
  !["status", "replay", "confirm", "discard"].includes(action ?? "") ||
  (action !== "status" && !id)
) {
  throw new Error("Usage: bun scripts/webhooks.ts DIR status | DIR replay|confirm|discard ID");
}
const db = new Database(join(directory, "queue.db"), {
  readonly: action === "status",
  create: false,
  readwrite: action !== "status",
  strict: true,
});
try {
  if (action === "status") {
    console.log(
      JSON.stringify(
        {
          uncertain: db
            .query(
              "SELECT id,event,created,json_extract(data,'$.collectionId') AS collectionId,json_extract(data,'$.recordId') AS recordId FROM pending ORDER BY created LIMIT 100",
            )
            .all(),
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
  } else if (action === "confirm" || action === "discard") {
    db.transaction(() => {
      if (action === "confirm") {
        db.run("INSERT INTO jobs SELECT id,event,data,0,0 FROM pending WHERE id=?", [id ?? ""]);
      }
      if (db.run("DELETE FROM pending WHERE id=?", [id ?? ""]).changes !== 1) {
        throw new Error("Expected an uncertain event ID");
      }
    })();
  } else if (
    db.run("UPDATE jobs SET attempts=0,due=0 WHERE id=? AND due IS NULL", [id ?? ""]).changes !== 1
  ) {
    throw new Error("Expected an exhausted event ID");
  }
} finally {
  db.close();
}
