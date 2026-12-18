// One subscription per inbox. Persist any other local effects in the same transaction.
import { Database } from "bun:sqlite";
import { authentic, sign } from "@/webhooks/wire";
const key = Bun.env["WEBHOOK_KEY"] ?? "";
const responseKey = Bun.env["WEBHOOK_RESPONSE_KEY"] ?? "";
const subscription = Bun.env["SUBSCRIPTION_ID"];
const brand = Bun.env["APP_ID"];
const collection = Bun.env["COLLECTION_ID"];
const inbox = Bun.env["INBOX_DB"];
if (
  key.length < 32 ||
  responseKey.length < 32 ||
  responseKey === key ||
  !subscription ||
  !brand ||
  !collection ||
  !inbox
) {
  throw new Error(
    "Set distinct WEBHOOK_KEY and WEBHOOK_RESPONSE_KEY, SUBSCRIPTION_ID, APP_ID, COLLECTION_ID and INBOX_DB",
  );
}
const db = new Database(inbox, { create: true, strict: true });
db.exec(
  "CREATE TABLE IF NOT EXISTS inbox(app TEXT,id TEXT,event TEXT,record TEXT,PRIMARY KEY(app,id))",
);
const insert = db.query("INSERT OR IGNORE INTO inbox VALUES(?,?,?,?)");
interface Message {
  id: string;
  nonce: string;
  mode: string;
  subscription: string;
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
      m = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(raw)) as Message;
    } catch {
      return new Response(null, { status: 400 });
    }
    if (
      m?.appId !== brand ||
      m.subscription !== subscription ||
      m.data?.collectionId !== collection ||
      !Number.isSafeInteger(m.timestamp) ||
      Math.abs(m.timestamp - Date.now() / 1000) > 60 ||
      typeof m.nonce !== "string" ||
      !m.nonce ||
      typeof m.id !== "string" ||
      !m.id
    ) {
      return new Response(null, { status: 403 });
    }
    const { id, nonce } = m;
    let body: string;
    if (
      m.mode === "notify" &&
      m.event === "onRecordAfterCreateSuccess" &&
      typeof m.data.recordId === "string"
    ) {
      insert.run(brand, id, m.event, m.data.recordId);
      body = JSON.stringify({ id, nonce, ack: true });
    } else if (m.mode === "policy" && m.event === "onRecordCreateRequest") {
      const first = insert.run(brand, id, m.event, null).changes === 1;
      body = JSON.stringify({ id, nonce, allow: first });
    } else {
      return new Response(null, { status: 400 });
    }
    return new Response(body, {
      headers: { "Content-Type": "application/json", "X-Iglo-Signature": sign(responseKey, body) },
    });
  },
});
