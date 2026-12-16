// Exercise the real HTTP adapter and queue. Replace only the pinned public
// TLS connection with a loopback POST so the fixture never reaches the Internet.
import { Database } from "bun:sqlite";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { newRouter } from "@/apis/base";
import { handleRequest } from "@/server/serve";
import { sign, authentic } from "@/webhooks/wire";
import { Webhooks } from "@/webhooks/delivery";
import { openFixtureApp } from "@test/app/app";
import { registrationReceiver } from "@test/migration/registration";
import { tempDir } from "@test/support/executable";

export async function combinedServer(
  dataDir: string,
  port: number,
  env: Record<string, string>,
  collectionId: string,
) {
  const app = await openFixtureApp({ dataDir, getenv: (name) => env[name] ?? "" });
  const directory = tempDir();
  const key = crypto.randomUUID();
  let time = Date.now();
  const inbox = registrationReceiver(join(directory, "inbox.db"), collectionId, key, () =>
    Math.floor(time / 1000),
  );
  const attempts: Array<string> = [];
  const projections: Array<object> = [];
  const decisions = new Set<string>();
  let veto = "";
  const policy = ["onRecordAuthRequest", "onRecordAuthWithOAuth2Request", "onRecordCreateRequest"];
  const receiver = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    maxRequestBodySize: 16_384,
    async fetch(request) {
      const raw = await request.clone().bytes();
      if (!authentic(key, raw, request.headers.get("X-Iglo-Signature"))) {
        return new Response(null, { status: 403 });
      }
      const body = JSON.parse(new TextDecoder().decode(raw)) as {
        id: string;
        event: string;
        appId: string;
        timestamp: number;
        data: { collectionId: string; fields?: object };
      };
      if (
        body.appId !== "YCD" ||
        body.data.collectionId !== collectionId ||
        !Number.isSafeInteger(body.timestamp) ||
        Math.abs(time / 1000 - body.timestamp) > 60
      ) {
        return new Response(null, { status: 403 });
      }
      if (body.data.fields) {
        projections.push(body.data.fields);
      }
      if (policy.includes(body.event)) {
        if (decisions.has(body.id)) {
          return new Response(null, { status: 403 });
        }
        decisions.add(body.id);
        const reply = JSON.stringify({ id: body.id, allow: veto !== body.event });
        return new Response(reply, { headers: { "X-Iglo-Signature": sign(key, reply) } });
      }
      const response = await inbox.receive(request);
      if (!response.ok) {
        return response;
      }
      attempts.push(body.id);
      // The first acknowledgement is lost after the consumer commits.
      return attempts.length === 1 ? new Response(null, { status: 503 }) : response;
    },
  });
  writeFileSync(
    join(directory, "config.json"),
    JSON.stringify({
      appId: "YCD",
      collectionId,
      ip: "93.184.216.34",
      url: "https://hooks.example.invalid/events",
      secretEnv: "SIGNING_KEY",
      fields: ["tier", "grantAddress", "grantSubject"],
      policy,
      notify: ["onRecordAfterCreateSuccess"],
    }),
  );
  function open() {
    const hooks = Webhooks.open(
      directory,
      dataDir,
      () => key,
      { now: () => new Date(time) },
      (message) => app.logger.error(message),
      async (_url, _ip, body, signature) => {
        const response = await fetch(receiver.url, {
          method: "POST",
          body,
          headers: { "X-Iglo-Signature": signature },
        });
        if (!response.ok) {
          throw new Error("Unacknowledged");
        }
        return {
          body: await response.bytes(),
          signature: response.headers.get("X-Iglo-Signature") ?? undefined,
        };
      },
    );
    hooks.recoverSignups(app);
    app.databases.webhooks = hooks;
    return hooks;
  }
  let hooks = open();
  const mux = newRouter(app).buildMux();
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port,
    fetch: (request, listener) => handleRequest(app, mux, request, listener.requestIP(request)),
  });
  return {
    veto(event: string) {
      veto = event;
    },
    directory,
    failPromotion() {
      const db = new Database(join(directory, "queue.db"));
      db.exec(
        "CREATE TRIGGER interrupt BEFORE INSERT ON jobs BEGIN SELECT RAISE(ABORT,'promotion unavailable'); END",
      );
      db.close();
      return () => {
        const queue = new Database(join(directory, "queue.db"));
        try {
          queue.exec("DROP TRIGGER interrupt");
          return queue.query<{ id: string }, []>("SELECT id FROM signup_intents").get()?.id;
        } finally {
          queue.close();
        }
      };
    },
    attempts,
    projections,
    registrations: inbox.registrations,
    drain: () => hooks.drain(),
    async recover(offline?: () => void) {
      await hooks.close();
      offline?.();
      time += 86_400_000;
      hooks = open();
      await hooks.drain();
    },
    async stop() {
      await server.stop(true);
      await hooks.close();
      await receiver.stop(true);
      inbox.close();
      await app.cleanup();
    },
  };
}
