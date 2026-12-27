import type { SendOptions } from "@sdk/tools/options";

/** The subset of EventSource used by RealtimeService. The service owns reconnection. */
export interface RealtimeEventSource {
  onerror: ((event: Event) => void) | null;
  addEventListener(type: string, listener: EventListener): void;
  removeEventListener(type: string, listener: EventListener): void;
  close(): void;
}

/** One fetch-based connection, for runtimes without a native EventSource. */
export class FetchEventSource implements RealtimeEventSource {
  onerror: ((event: Event) => void) | null = null;
  readonly #events = new EventTarget();
  readonly #abort = new AbortController();
  #reader?: ReadableStreamDefaultReader<Uint8Array>;
  #event = "";
  #id = "";
  #data: Array<string> = [];

  constructor(url: string, fetch: NonNullable<SendOptions["fetch"]> = globalThis.fetch) {
    const ended = () => {
      if (!this.#abort.signal.aborted) {
        this.onerror?.(new Event("error"));
      }
    };
    void this.#read(url, fetch).then(ended, ended);
  }

  addEventListener(type: string, listener: EventListener): void {
    this.#events.addEventListener(type, listener);
  }

  removeEventListener(type: string, listener: EventListener): void {
    this.#events.removeEventListener(type, listener);
  }

  close(): void {
    this.#abort.abort();
    void this.#reader?.cancel().catch(() => {});
  }

  async #read(url: string, fetch: NonNullable<SendOptions["fetch"]>): Promise<void> {
    const signal = this.#abort.signal;
    const response = await fetch(url, {
      signal,
      cache: "no-store",
      headers: { Accept: "text/event-stream" },
    });
    const mime = response.headers.get("content-type")?.split(";")[0]?.trim().toLowerCase();
    if (
      signal.aborted ||
      response.status !== 200 ||
      !response.body ||
      mime !== "text/event-stream"
    ) {
      await response.body?.cancel();
      return;
    }
    const reader = response.body.getReader();
    this.#reader = reader;
    const decoder = new TextDecoder();
    let partial = "";
    let afterCR = false;
    try {
      while (!signal.aborted) {
        const { done, value } = await reader.read();
        if (done) {
          break;
        }
        const text = decoder.decode(value, { stream: true });
        let start = 0;
        for (let i = 0; i < text.length && !signal.aborted; i++) {
          const char = text[i];
          if (char === "\n" && afterCR) {
            start = i + 1;
          } else if (char === "\r" || char === "\n") {
            this.#line(partial + text.slice(start, i));
            partial = "";
            start = i + 1;
          }
          afterCR = char === "\r";
        }
        partial += text.slice(start);
      }
    } finally {
      this.#reader = undefined;
      reader.releaseLock();
    }
  }

  #line(line: string): void {
    if (!line) {
      if (this.#data.length) {
        this.#events.dispatchEvent(
          new MessageEvent(this.#event || "message", {
            data: this.#data.join("\n"),
            lastEventId: this.#id,
          }),
        );
      }
      this.#event = "";
      this.#data = [];
      return;
    }
    const colon = line.indexOf(":");
    const field = colon < 0 ? line : line.slice(0, colon);
    const value = colon < 0 ? "" : line.slice(colon + (line[colon + 1] === " " ? 2 : 1));
    switch (field) {
      case "data":
        this.#data.push(value);
        break;
      case "event":
        this.#event = value;
        break;
      case "id":
        if (!value.includes("\0")) {
          this.#id = value;
        }
        break;
    }
  }
}
