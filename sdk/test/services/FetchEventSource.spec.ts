import { expect, test } from "bun:test";
import Client, { FetchEventSource } from "@sdk/index";

const url = "https://api.example.com/api/realtime";
const headers = { "content-type": "text/event-stream; charset=utf-8" };

test("SSE framing spans UTF-8 bytes and CRLF boundaries and preserves ids and multiline data", async () => {
  const bytes = new TextEncoder().encode(
    "\uFEFF: comment\r\nid: first\r\nevent: update\r\ndata: 🌻\rdata:  line two\r\n\r\n" +
      "id: bad\0id\ndata:\n\nid\ndata: last\n\ndata: incomplete",
  );
  const ended = Promise.withResolvers<void>();
  const source = new FetchEventSource(url, async (input, config) => {
    expect(String(input)).toBe(url);
    expect(new Headers(config?.headers).get("accept")).toBe("text/event-stream");
    expect(config?.cache).toBe("no-store");
    return new Response(
      new ReadableStream<Uint8Array>({
        start(controller) {
          for (const byte of bytes) {
            controller.enqueue(Uint8Array.of(byte));
          }
          controller.close();
        },
      }),
      { headers },
    );
  });
  const events: Array<[string, string, string]> = [];
  const receive = (e: Event) => {
    const message = e as MessageEvent<string>;
    events.push([e.type, message.lastEventId, message.data]);
  };
  source.addEventListener("message", receive);
  source.addEventListener("update", receive);
  source.onerror = () => ended.resolve();
  await ended.promise;
  expect(events).toEqual([
    ["update", "first", "🌻\n line two"],
    ["message", "first", ""],
    ["message", "", "last"],
  ]);
  source.close();
});

test("injected source is cancelled on unsubscribe during a handshake and delivers no late messages", async () => {
  const client = new Client("https://api.example.com");
  const started = Promise.withResolvers<void>();
  const closed = Promise.withResolvers<void>();
  let signal: AbortSignal | undefined;
  client.realtime.eventSourceFactory = (endpoint) =>
    new FetchEventSource(endpoint, async (input, init) => {
      expect(String(input)).toBe(url);
      signal = init?.signal ?? undefined;
      started.resolve();
      return new Response(new ReadableStream({ cancel: () => closed.resolve() }), { headers });
    });
  const received: Array<unknown> = [];
  const subscribed = client.realtime.subscribe("updates", (item: unknown) => received.push(item));
  await started.promise;
  await client.realtime.unsubscribe();
  await closed.promise;
  await subscribed;
  expect(signal?.aborted).toBe(true);
  expect(client.realtime.isConnected).toBe(false);
  expect(received).toEqual([]);
});

test("unsubscribing cancels a pending subscription POST even with auto cancellation off", async () => {
  const client = new Client("https://api.example.com").autoCancellation(false);
  const started = Promise.withResolvers<void>();
  const cancelled = Promise.withResolvers<void>();
  client.realtime.eventSourceFactory = (endpoint) =>
    new FetchEventSource(
      endpoint,
      async () =>
        new Response(
          new ReadableStream({
            start(controller) {
              controller.enqueue(
                new TextEncoder().encode("event:PB_CONNECT\nid: one\ndata:{}\n\n"),
              );
            },
          }),
          { headers },
        ),
    );
  client.beforeSend = (input, options) => {
    options.fetch = (_, init) =>
      new Promise<Response>((_, reject) => {
        init?.signal?.addEventListener("abort", () => {
          cancelled.resolve();
          reject(new DOMException("Aborted", "AbortError"));
        });
        started.resolve();
      });
    return { url: input, options };
  };
  const subscribed = client.realtime.subscribe("updates", () => {});
  await started.promise;
  await client.realtime.unsubscribe();
  await cancelled.promise;
  await subscribed;
  expect(client.realtime.isConnected).toBe(false);
});

test("a failed factory, HTTP error, wrong MIME or dropped handshake rejects instead of hanging", async () => {
  for (const factory of [
    () => {
      throw new Error("transport failed");
    },
    () =>
      new FetchEventSource(url, async () => new Response("unavailable", { status: 503, headers })),
    () => new FetchEventSource(url, async () => new Response("unexpected")),
    () => new FetchEventSource(url, async () => new Response("id: partial", { headers })),
  ]) {
    const client = new Client("https://api.example.com");
    client.realtime.eventSourceFactory = factory;
    await Promise.resolve(
      expect(client.realtime.subscribe("update", () => {})).rejects.toBeInstanceOf(Error),
    );
    expect(client.realtime.isConnected).toBe(false);
    await client.realtime.unsubscribe();
  }
});

test("SSE EOF reopens with a fresh client ID and resubmits the current subscriptions", async () => {
  const client = new Client("https://api.example.com");
  const sources: Array<ReadableStreamDefaultController<Uint8Array>> = [];
  const requests: Array<{ clientId: string; subscriptions: Array<string> }> = [];
  const encoder = new TextEncoder();
  const resumed = Promise.withResolvers<void>();
  const closed = Promise.withResolvers<void>();
  client.realtime.eventSourceFactory = (endpoint) =>
    new FetchEventSource(
      endpoint,
      async () =>
        new Response(
          new ReadableStream<Uint8Array>({
            start(controller) {
              sources.push(controller);
              controller.enqueue(
                encoder.encode("event:PB_CONNECT\nid:" + sources.length + "\ndata:{}\n\n"),
              );
            },
            cancel() {
              closed.resolve();
            },
          }),
          { headers },
        ),
    );
  client.beforeSend = (input, options) => {
    options.fetch = async (_, init) => {
      requests.push(
        JSON.parse(String(init?.body)) as { clientId: string; subscriptions: Array<string> },
      );
      return new Response(null, { status: 204 });
    };
    return { url: input, options };
  };
  try {
    await Promise.all([
      client.realtime.subscribe("updates", () => {}),
      client.realtime.subscribe("PB_CONNECT", () => {
        if (sources.length === 2) {
          resumed.resolve();
        }
      }),
    ]);
    sources[0]?.close();
    await resumed.promise;
    expect(requests.map((r) => r.clientId)).toEqual(["1", "2"]);
    expect(requests[1]?.subscriptions).toEqual(["updates", "PB_CONNECT"]);
  } finally {
    await client.realtime.unsubscribe();
  }
  await closed.promise;
  expect(client.realtime.isConnected).toBe(false);
});
