// Example receiver behind an HTTPS reverse proxy. The inbox insert is
// the effect. Do any additional local work in that same transaction.
import { Database } from "bun:sqlite";
import { authentic, sign } from "@/webhooks/wire";
const key = Bun.env["WEBHOOK_KEY"] ?? "";
const brand = Bun.env["APP_ID"];
const collection = Bun.env["COLLECTION_ID"];
const inbox = Bun.env["INBOX_DB"];
if (key.length < 32 || !brand || !collection || !inbox) {
  throw new Error("Set WEBHOOK_KEY, APP_ID, COLLECTION_ID and INBOX_DB");
}
const db = new Database(inbox, { create: true, strict: true });
db.exec(
  "CREATE TABLE IF NOT EXISTS inbox(app TEXT,id TEXT,event TEXT,record TEXT,PRIMARY KEY(app,id))",
);
const insert = db.query("INSERT OR IGNORE INTO inbox VALUES(?,?,?,?)");
interface Message {
  id: string;
  timestamp: number;
  appId: string;
  event: string;
  data: { collectionId: string; recordId?: string };
}
Bun.serve({
  hostname: "127.0.0.1",
  port: 8099,
  maxRequestBodySize: 131_072,
  async fetch(req) {
    const raw = await req.bytes();
    if (req.method !== "POST" || !authentic(key, raw, req.headers.get("X-Iglo-Signature"))) {
      return new Response(null, { status: 403 });
    }
    let m: Message;
    try {
      m = JSON.parse(new TextDecoder().decode(raw)) as Message;
    } catch {
      return new Response(null, { status: 400 });
    }
    if (
      m?.appId !== brand ||
      m.data?.collectionId !== collection ||
      !Number.isSafeInteger(m.timestamp) ||
      Math.abs(m.timestamp - Date.now() / 1000) > 60 ||
      typeof m.id !== "string" ||
      !m.id
    ) {
      return new Response(null, { status: 403 });
    }
    if (m.event === "onRecordAfterCreateSuccess" && typeof m.data.recordId === "string") {
      insert.run(brand, m.id, m.event, m.data.recordId);
      return new Response(null, { status: 204 });
    }
    if (m.event === "onRecordCreateRequest") {
      const first = insert.run(brand, m.id, m.event, null).changes === 1;
      const body = JSON.stringify({ id: m.id, allow: first });
      return new Response(body, {
        headers: { "Content-Type": "application/json", "X-Iglo-Signature": sign(key, body) },
      });
    }
    return new Response(null, { status: 400 });
  },
});
