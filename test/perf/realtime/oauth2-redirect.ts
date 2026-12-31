// The cost of the all-in-one OAuth2 redirect's steps, in-process (the router
// without sockets) on a copy of the vendored fixture. Not shipped. Report:
// docs/perf/pb44-oauth2-redirect.md.
//
//   bun test/perf/realtime/oauth2-redirect.ts
//
// Per step the median and the range of 7 rounds of 3,000 requests, in
// microseconds per request, after one warm-up round.

import { newRouter } from "@/apis/base";
import { RealtimeClientIPKey } from "@/realtime/realtime-events";
import { Client } from "@/tools/subscriptions/client";

import { openFixtureApp } from "@test/app/app";
import { serveTest } from "@test/support/router";

const rounds = 7;
const requests = 3000;

const app = await openFixtureApp();
const mux = newRouter(app).buildMux();

function register(): Client {
  const client = new Client();
  client.listen({ message: () => {}, discarded: () => {} });
  client.set(RealtimeClientIPKey, "127.0.0.1");
  client.subscribe("@oauth2");
  app.subscriptionsBroker.register(client);
  return client;
}

function subscribe(client: Client, topic: string): Promise<Response> {
  return serveTest(mux, {
    method: "POST",
    target: "/api/realtime",
    headers: { "Content-Type": "application/json", "Sec-Fetch-Site": "same-site" },
    body: JSON.stringify({ clientId: client.id(), subscriptions: [topic] }),
  });
}

function redirect(client: Client, ip: string): Promise<Response> {
  return serveTest(mux, {
    target: `/api/oauth2-redirect?code=123&state=${client.id()}`,
    remoteAddr: `${ip}:1234`,
  });
}

async function measure(
  name: string,
  status: number,
  send: (client: Client) => Promise<Response>,
): Promise<void> {
  const perRequest: Array<number> = [];
  for (let round = 0; round <= rounds; round++) {
    const clients = Array.from({ length: requests }, register);
    const start = Bun.nanoseconds();
    for (const client of clients) {
      const res = await send(client);
      if (res.status !== status) {
        throw new Error(`${name}: ${res.status}`);
      }
    }
    if (round > 0) {
      perRequest.push((Bun.nanoseconds() - start) / requests / 1000);
    }
    for (const client of clients) {
      app.subscriptionsBroker.unregister(client.id());
    }
  }
  perRequest.sort((a, b) => a - b);
  const [min, median, max] = [0, (rounds - 1) / 2, rounds - 1].map((i) =>
    perRequest[i]?.toFixed(1),
  );
  process.stdout.write(`${name}: ${median} µs (${min}-${max})\n`);
}

await measure("subscribe to a record topic", 204, (c) => subscribe(c, "demo2/*"));
await measure("subscribe to @oauth2", 204, (c) => subscribe(c, "@oauth2"));
await measure("redirect, same IP", 307, (c) => redirect(c, "127.0.0.1"));
// a failure redirect before the confirmation page existed
await measure("redirect, other IP", Number(process.argv[2] ?? 200), (c) =>
  redirect(c, "192.0.2.1"),
);
await app.cleanup();
