// Exercise the real HTTP adapter and queue. Replace only the pinned public
// TLS connection with a loopback POST so the fixture never reaches the Internet.
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { newRouter } from "@/apis/base";
import { handleRequest } from "@/server/serve";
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
  const receiver = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    maxRequestBodySize: 16_384,
    async fetch(request) {
      const body = (await request.clone().json()) as { id: string };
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
      policy: [],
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
        return { body: await response.bytes() };
      },
    );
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
    attempts,
    registrations: inbox.registrations,
    drain: () => hooks.drain(),
    async recover() {
      await hooks.close();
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
