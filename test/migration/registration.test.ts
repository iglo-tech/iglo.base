import { expect, test } from "bun:test";
import { createHmac, randomBytes } from "node:crypto";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { registrationReceiver } from "@test/migration/registration";

test("YCD registration survives a lost acknowledgement, restart and late redelivery", async () => {
  const path = join(mkdtempSync(join(tmpdir(), "receiver-")), "consumer.db");
  const key = randomBytes(32).toString("hex");
  let time = 1_700_000_000;
  const open = () => registrationReceiver(path, "accounts", key, () => time);
  let receiver = open();
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    maxRequestBodySize: 16_384,
    fetch: (request) => receiver.receive(request),
  });
  const event = {
    id: "first",
    timestamp: time,
    appId: "YCD",
    event: "onRecordAfterCreateSuccess",
    data: { collectionId: "accounts", recordId: "paid" },
  };
  async function send(overrides: Partial<typeof event> = {}, secret = key) {
    const body = JSON.stringify({ ...event, ...overrides });
    const signature = createHmac("sha256", secret).update(body).digest("hex");
    const response = await fetch(server.url, {
      method: "POST",
      body,
      headers: { "X-Iglo-Signature": signature },
    });
    return response.status;
  }
  try {
    expect(await send({}, "other-app-key")).toBe(401);
    expect(await send({ appId: "ct" })).toBe(403);
    expect(await send({ data: { ...event.data, collectionId: "other" } })).toBe(403);
    expect(await send({ event: "onRecordAfterCreateError" })).toBe(403);
    expect(receiver.registrations()).toEqual([]);
    expect(await Promise.all([send(), send()])).toEqual([204, 204]);
    receiver.close();
    time += 86_400;
    receiver = open();
    expect(await send()).toBe(403);
    expect(await send({ timestamp: time })).toBe(204);
    expect(await send({ timestamp: time, id: "second" })).toBe(204);
    expect(receiver.registrations()).toEqual([{ eventId: "first", recordId: "paid" }]);
  } finally {
    await server.stop(true);
    receiver.close();
  }
});
