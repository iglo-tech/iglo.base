import { expect, test } from "bun:test";
import { createPrivateApp } from "@examples/bun/server";
import { Browser } from "@test/browser/support";

test("the Bun confirmation form preserves Origin for CSRF without forwarding the token in Referer", async () => {
  const submitted: Array<{ path: string; token: string }> = [];
  const backend = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      const { token } = (await request.json()) as { token: string };
      submitted.push({ path: new URL(request.url).pathname, token });
      return new Response(null, { status: 204 });
    },
  });
  const browser = new Browser();
  const posts: Array<{ origin: string | null; referer: string | null }> = [];
  const app = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(request, server) {
      if (request.method === "POST") {
        posts.push({
          origin: request.headers.get("origin"),
          referer: request.headers.get("referer"),
        });
      }
      return createPrivateApp(backend.url.origin, server.url.origin)(request);
    },
  });
  try {
    await browser.open(app.url.origin + "/auth/confirm-verification/test-action");
    expect(submitted).toEqual([]);
    await browser.run("click", "button");
    await browser.waitForText("true");
    expect(posts).toEqual([{ origin: app.url.origin, referer: app.url.origin + "/" }]);
    expect(submitted).toEqual([
      { path: "/api/collections/users/confirm-verification", token: "test-action" },
    ]);
  } finally {
    await browser.close();
    await app.stop(true);
    await backend.stop(true);
  }
}, 30_000);
