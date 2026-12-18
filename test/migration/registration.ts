// Example consumer code. Its database belongs to the application, outside pb_data.
// The durable insert represents scheduling ycd-register. Never call a remote
// service inside this transaction. Use the same key downstream on retries.
import { Database } from "bun:sqlite";
import { createHmac, timingSafeEqual } from "node:crypto";
import type { JsonObject } from "@test/support/json";

export function registrationReceiver(
  path: string,
  collectionId: string,
  key: string,
  now: () => number,
) {
  const db = new Database(path, { create: true, strict: true });
  db.run(`CREATE TABLE IF NOT EXISTS registrations (
    eventId TEXT PRIMARY KEY, recordId TEXT NOT NULL UNIQUE
  )`);
  const insert = db.query("INSERT INTO registrations VALUES (?, ?) ON CONFLICT DO NOTHING");
  return {
    close: () => db.close(),
    registrations: () =>
      db.query("SELECT eventId, recordId FROM registrations ORDER BY eventId").all(),
    async receive(request: Request): Promise<Response> {
      const signature = request.headers.get("X-Iglo-Signature") ?? "";
      if (request.method !== "POST" || !/^[0-9a-f]{64}$/.test(signature)) {
        return new Response(null, { status: 401 });
      }
      const bytes = await request.bytes();
      const mac = createHmac("sha256", key).update(bytes).digest();
      if (!timingSafeEqual(mac, Buffer.from(signature, "hex"))) {
        return new Response(null, { status: 401 });
      }
      let payload: unknown;
      try {
        payload = JSON.parse(new TextDecoder().decode(bytes));
      } catch {
        return new Response(null, { status: 400 });
      }
      if (
        !object(payload) ||
        payload.appId !== "YCD" ||
        payload.event !== "onRecordAfterCreateSuccess" ||
        typeof payload.timestamp !== "number" ||
        !Number.isSafeInteger(payload.timestamp) ||
        Math.abs(now() - payload.timestamp) > 60 ||
        typeof payload.id !== "string" ||
        !payload.id ||
        !object(payload.data) ||
        payload.data.collectionId !== collectionId ||
        typeof payload.data.recordId !== "string" ||
        !payload.data.recordId
      ) {
        return new Response(null, { status: 403 });
      }
      insert.run(payload.id, payload.data.recordId);
      return new Response(null, { status: 204 });
    },
  };
}

function object(value: unknown): value is JsonObject {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
