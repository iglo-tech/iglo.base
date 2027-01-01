// js-sdk v0.28.1 src/services/RealtimeService.ts
import type { Loose } from "@sdk/tools/loose";
import { ClientResponseError } from "@sdk/ClientResponseError";
import { FetchEventSource } from "@sdk/services/FetchEventSource";
import type { RealtimeEventSource } from "@sdk/services/FetchEventSource";
import { BaseService } from "@sdk/services/BaseService";
import { getTokenPayload } from "@sdk/tools/jwt";
import { normalizeUnknownQueryParams } from "@sdk/tools/options";
import type { SendOptions } from "@sdk/tools/options";

interface promiseCallbacks {
  resolve: (value?: void) => void;
  reject: (reason?: unknown) => void;
}

type Subscriptions = { [key: string]: Array<EventListener> };

/**
 * Whether both tokens are for the same auth record, as the server compares them for a live
 * connection (`isSameAuth` in apis/realtime.go).
 */
function isSameAuth(a: string, b: string): boolean {
  const from = getTokenPayload(a);
  const to = getTokenPayload(b);
  return !!from.id && from.id === to.id && from.collectionId === to.collectionId;
}

export type UnsubscribeFunc = () => Promise<void>;

export class RealtimeService extends BaseService {
  clientId: string = "";

  /** Override before subscribing to inject a transport. Called again on every reconnect. */
  eventSourceFactory?: (url: string) => RealtimeEventSource;

  private eventSource: RealtimeEventSource | null = null;
  private subscriptionRequest?: AbortController;
  private subscriptions: Subscriptions = {};
  private lastSentSubscriptions: Array<string> = [];
  private connectTimeoutId?: ReturnType<typeof setTimeout>;
  private maxConnectTimeout: number = 15_000;
  private reconnectTimeoutId?: ReturnType<typeof setTimeout>;
  private reconnectAttempts: number = 0;
  private maxReconnectAttempts: number = Infinity;
  private predefinedReconnectIntervals: Array<number> = [200, 300, 500, 1000, 1200, 1500, 2000];
  private pendingConnects: Array<promiseCallbacks> = [];
  private pendingSubmits: Array<promiseCallbacks> = [];
  private isProcessingPendingSubmits: boolean = false;
  // Bumped by every close. A continuation of a connection captures the value when the connection
  // opens and does nothing once it differs: the connection was closed, or replaced by a new one
  // (a `reconnect()` while the subscriptions are being sent, for example).
  private connectionGeneration: number = 0;
  // The auth store token that this connection's subscriptions were last sent with ("" for a guest,
  // undefined before the first submit). The server keeps the connection's authorization from it.
  private submittedToken?: string;
  // Set by `reconnect()` until the new connection is up: a failed attempt is then retried in the
  // background, as after a dropped connection, instead of ending the subscriptions.
  private isReplacingConnection: boolean = false;
  // Ends the wait before a cancelled subscriptions request is sent again (see `sendSubscriptions`).
  private endResendWait?: () => void;

  /**
   * Returns whether the realtime connection has been established.
   */
  get isConnected(): boolean {
    return !!this.eventSource && !!this.clientId && !this.pendingConnects.length;
  }

  /**
   * An optional hook that is invoked when the realtime client disconnects
   * either when unsubscribing from all subscriptions or when the
   * connection was interrupted or closed by the server.
   *
   * The received argument could be used to determine whether the disconnect
   * is a result from unsubscribing (`activeSubscriptions.length == 0`)
   * or because of network/server error (`activeSubscriptions.length > 0`).
   *
   * If you want to listen for the opposite, aka. when the client connection is established,
   * subscribe to the `PB_CONNECT` event.
   */
  onDisconnect?: (activeSubscriptions: Array<string>) => void;

  /**
   * Register the subscription listener.
   *
   * You can subscribe multiple times to the same topic.
   *
   * If the SSE connection is not started yet,
   * this method will also initialize it.
   */
  async subscribe(
    topic: string,
    callback: (data: Loose) => void,
    options?: SendOptions,
  ): Promise<UnsubscribeFunc> {
    if (!topic) {
      throw new Error("topic must be set.");
    }

    let key = topic;

    // serialize and append the topic options (if any)
    if (options) {
      options = Object.assign({}, options); // shallow copy
      normalizeUnknownQueryParams(options);
      const serialized =
        "options=" +
        encodeURIComponent(JSON.stringify({ query: options.query, headers: options.headers }));
      key += (key.includes("?") ? "&" : "?") + serialized;
    }

    const listener = function (e: Event) {
      const msgEvent = e as MessageEvent;

      let data: unknown;
      try {
        data = JSON.parse(msgEvent?.data as string);
      } catch {
        // not JSON: the callback gets an empty object
      }

      callback(data || {});
    };

    // store the listener
    if (!this.subscriptions[key]) {
      this.subscriptions[key] = [];
    }
    (this.subscriptions[key] as Array<EventListener>).push(listener);

    if (!this.isConnected) {
      // initialize sse connection
      await this.connect();
    } else if ((this.subscriptions[key] as Array<EventListener>).length === 1) {
      // send the updated subscriptions (if it is the first for the key)
      await this.submitSubscriptions();
    } else {
      // only register the listener
      this.eventSource?.addEventListener(key, listener);

      // the topic may still be on its way to the server, or be sent again with a new authorization
      if (this.isProcessingPendingSubmits || this.pendingSubmits.length) {
        await this.submitSubscriptions();
      }
    }

    // an auth change replaced the connection while the subscriptions were being sent
    if (this.pendingConnects.length && !this.reconnectAttempts) {
      await this.connect();
    }

    return async (): Promise<void> => {
      return this.unsubscribeByTopicAndListener(topic, listener);
    };
  }

  /**
   * Sends the current subscriptions again, with the client's current authorization. Upstream
   * keeps a subscription's auth state on the server, so a new token for the same record is
   * accepted and replaces it (docs/design/13-ssr.md, "Browser client and realtime"). A no-op
   * when the connection is not established or there are no subscriptions.
   */
  resubmit(): Promise<void> {
    if (!this.clientId || !this.hasSubscriptionListeners()) {
      return Promise.resolve();
    }
    this.lastSentSubscriptions = [];
    return this.submitSubscriptions();
  }

  /**
   * Closes the SSE connection and opens a new one with the same subscriptions, after an intended
   * change of authorization. The new connection gets its own client ID, and the subscriptions are
   * sent on it with the client's current authorization. Upstream keeps a connection's
   * authorization on the server and only accepts a change to the same record (a guest may then
   * sign in), so a different user or a sign-out needs a new connection
   * (docs/design/13-ssr.md, "Browser client and realtime").
   *
   * The new connection is opened at once, and a `subscribe()` made in the meantime resolves when
   * the server has its subscription. A failed attempt retries in the background with the backoff
   * of a dropped connection (`connectErrorHandler`). Unlike a dropped connection, it does not call
   * `onDisconnect`, since nothing went wrong on the network or the server. The returned promise
   * resolves when the reconnect has started, not when the new connection is up. A no-op without
   * subscriptions.
   */
  reconnect(): Promise<void> {
    if (!this.hasSubscriptionListeners()) {
      this.disconnect(false, false);
      return Promise.resolve();
    }
    this.disconnect(true, false);
    this.reconnectAttempts = 0;
    this.isReplacingConnection = true;
    // a pending connect makes `subscribe()` wait for this connection
    this.pendingConnects.push({ resolve: () => {}, reject: () => {} });
    const generation = this.connectionGeneration;
    queueMicrotask(() => {
      if (generation === this.connectionGeneration) {
        this.initConnect();
      }
    });
    return Promise.resolve();
  }

  /**
   * Brings the connection's authorization in line with the auth store. Called by the client after
   * each change of the store.
   *
   * The server accepts a sign-in on a guest's connection and a new token for the same record, so
   * these send the subscriptions again on the same connection and no event is lost. A different
   * record or a sign-out needs a new connection.
   */
  syncAuth(): void {
    const token = this.client.authStore.token;
    if (
      // the first submit of a connection reads the auth store itself
      this.submittedToken === undefined ||
      // a record change without a new token: the server updates the connection's record itself
      this.submittedToken === token
    ) {
      return;
    }

    if (this.submittedToken && !isSameAuth(this.submittedToken, token)) {
      void this.reconnect();
      return;
    }

    const generation = this.connectionGeneration;
    this.resubmit().catch(() => {
      // refused or failed: the connection still has the old authorization
      if (generation === this.connectionGeneration) {
        void this.reconnect();
      }
    });
  }

  /**
   * Unsubscribe from all subscription listeners with the specified topic.
   *
   * If `topic` is not provided, then this method will unsubscribe
   * from all active subscriptions.
   *
   * This method is no-op if there are no active subscriptions.
   *
   * The related sse connection will be autoclosed if after the
   * unsubscribe operation there are no active subscriptions left.
   */
  async unsubscribe(topic?: string): Promise<void> {
    if (!topic) {
      this.removeAllSubscriptionListeners();
      this.subscriptions = {};
    } else {
      // remove all listeners related to the topic
      const subs = this.getSubscriptionsByTopic(topic);
      for (const key in subs) {
        if (!this.hasSubscriptionListeners(key)) {
          continue; // already unsubscribed
        }

        for (const listener of this.subscriptions[key] as Array<EventListener>) {
          this.eventSource?.removeEventListener(key, listener);
        }
        delete this.subscriptions[key];
      }
    }

    await this.submitSubscriptions();
  }

  /**
   * Unsubscribe from all subscription listeners starting with the specified topic prefix.
   *
   * This method is no-op if there are no active subscriptions with the specified topic prefix.
   *
   * The related sse connection will be autoclosed if after the
   * unsubscribe operation there are no active subscriptions left.
   */
  async unsubscribeByPrefix(keyPrefix: string): Promise<void> {
    let hasAtleastOneTopic = false;
    for (const key in this.subscriptions) {
      // "?" so that it can be used as end delimiter for the prefix
      if (!(key + "?").startsWith(keyPrefix)) {
        continue;
      }

      hasAtleastOneTopic = true;
      for (const listener of this.subscriptions[key] as Array<EventListener>) {
        this.eventSource?.removeEventListener(key, listener);
      }
      delete this.subscriptions[key];
    }

    if (!hasAtleastOneTopic) {
      return; // nothing to unsubscribe from
    }

    await this.submitSubscriptions();
  }

  /**
   * Unsubscribe from all subscriptions matching the specified topic and listener function.
   *
   * This method is no-op if there are no active subscription with
   * the specified topic and listener.
   *
   * The related sse connection will be autoclosed if after the
   * unsubscribe operation there are no active subscriptions left.
   */
  async unsubscribeByTopicAndListener(topic: string, listener: EventListener): Promise<void> {
    const subs = this.getSubscriptionsByTopic(topic);
    for (const key in subs) {
      if (!Array.isArray(this.subscriptions[key]) || !this.subscriptions[key].length) {
        continue; // already unsubscribed
      }

      let exist = false;
      for (let i = this.subscriptions[key].length - 1; i >= 0; i--) {
        if (this.subscriptions[key][i] !== listener) {
          continue;
        }

        exist = true; // has at least one matching listener
        this.subscriptions[key].splice(i, 1); // removes the function reference and reindexes the array
        this.eventSource?.removeEventListener(key, listener);
      }
      if (!exist) {
        continue;
      }

      // remove the key from the subscriptions list if there are no other listeners
      if (!this.subscriptions[key].length) {
        delete this.subscriptions[key];
      }
    }

    await this.submitSubscriptions();
  }

  private hasSubscriptionListeners(keyToCheck?: string): boolean {
    this.subscriptions = this.subscriptions || {};

    // check the specified key
    if (keyToCheck) {
      return !!this.subscriptions[keyToCheck]?.length;
    }

    // check for at least one non-empty subscription
    for (const key in this.subscriptions) {
      if (this.subscriptions[key]?.length) {
        return true;
      }
    }

    return false;
  }

  private async submitSubscriptions(): Promise<void> {
    // Includes cancellation during the handshake and during reconnect backoff.
    if (!this.hasSubscriptionListeners()) {
      this.disconnect();
      return;
    }
    return new Promise((resolve, reject) => {
      this.pendingSubmits.push({ resolve, reject });

      if (this.pendingSubmits.length == 1) {
        queueMicrotask(() => {
          void this.finalizePendingSubscriptions();
        });
      }
    });
  }

  private async finalizePendingSubscriptions() {
    if (this.isProcessingPendingSubmits || !this.pendingSubmits.length) {
      return;
    }

    // clone and reset the list to allow next items to queue
    const pending = this.pendingSubmits.slice();
    this.pendingSubmits = [];

    this.isProcessingPendingSubmits = true;

    try {
      await this.sendSubscriptions();

      for (const p of pending) {
        p.resolve();
      }
    } catch (error) {
      for (const p of pending) {
        // oxlint-disable-next-line no-unused-expressions -- upstream ternary dispatch for promise resolution
        error ? p.reject(error) : p.resolve();
      }
    } finally {
      this.isProcessingPendingSubmits = false;

      // another request came in while awaiting above
      if (this.pendingSubmits.length > 0) {
        await this.finalizePendingSubscriptions();
      }
    }
  }

  private getSubscriptionsCancelKey(): string {
    return "realtime_" + this.clientId;
  }

  private getSubscriptionsByTopic(topic: string) {
    const result: Subscriptions = {};

    // "?" so that it can be used as end delimiter for the topic
    topic = topic.includes("?") ? topic : topic + "?";

    for (const key in this.subscriptions) {
      if ((key + "?").startsWith(topic)) {
        result[key] = this.subscriptions[key] as Array<EventListener>;
      }
    }

    return result;
  }

  private getNonEmptySubscriptionKeys(): Array<string> {
    const result: Array<string> = [];

    for (const key in this.subscriptions) {
      if ((this.subscriptions[key] as Array<EventListener>).length) {
        result.push(key);
      }
    }

    return result;
  }

  private hasUnsentSubscriptions(): boolean {
    const latestTopics = this.getNonEmptySubscriptionKeys();
    if (latestTopics.length != this.lastSentSubscriptions.length) {
      return true;
    }

    for (const t of latestTopics) {
      if (!this.lastSentSubscriptions.includes(t)) {
        return true;
      }
    }

    return false;
  }

  /**
   * Sends the subscriptions if the server does not have them yet. When the app cancels the request
   * (`cancelAllRequests()`), the connection still needs it: it is sent again, at once the first
   * time and then after the backoff steps of a reconnect, so an app that keeps cancelling does not
   * cause a loop. Closing the connection ends this.
   */
  private async sendSubscriptions(): Promise<void> {
    const generation = this.connectionGeneration;
    let isCancelled = await this.postSubscriptions();
    for (let resends = 0; isCancelled; resends++) {
      if (resends > 0 && generation === this.connectionGeneration) {
        await this.waitToResend(this.getBackoffDelay(resends - 1));
      }
      isCancelled = generation === this.connectionGeneration && (await this.postSubscriptions());
    }
  }

  private waitToResend(ms: number): Promise<void> {
    return new Promise((resolve) => {
      const timeoutId = setTimeout(resolve, ms);
      this.endResendWait = () => {
        clearTimeout(timeoutId);
        resolve();
      };
    });
  }

  /** Returns whether the request was cancelled while its connection is still the current one. */
  private async postSubscriptions(): Promise<boolean> {
    // not initialized yet or connection closed
    if (!this.clientId) {
      return false;
    }

    // no change
    if (!this.hasUnsentSubscriptions()) {
      return false;
    }

    const generation = this.connectionGeneration;

    // optimistic update
    this.addAllSubscriptionListeners();
    this.lastSentSubscriptions = this.getNonEmptySubscriptionKeys();
    this.submittedToken = this.client.authStore.token;
    this.subscriptionRequest = new AbortController();

    return (
      this.client
        .send<void>("/api/realtime", {
          method: "POST",
          body: {
            clientId: this.clientId,
            subscriptions: this.lastSentSubscriptions,
          },
          requestKey: this.getSubscriptionsCancelKey(),
          signal: this.subscriptionRequest.signal,
        })
        .then(() => false)
        // oxlint-disable-next-line typescript/use-unknown-in-catch-callback-variable -- the rejection value is read as an Error or ClientResponseError; unknown needs a cast that the rule forbids
        .catch((error) => {
          if ((error as { isAbort?: boolean } | null | undefined)?.isAbort) {
            if (generation !== this.connectionGeneration) {
              return false; // cancelled by closing the connection
            }
            this.lastSentSubscriptions = [];
            return true;
          }
          this.lastSentSubscriptions = []; // not accepted: the next submit sends them again
          throw error;
        })
    );
  }

  private addAllSubscriptionListeners(): void {
    if (!this.eventSource) {
      return;
    }

    this.removeAllSubscriptionListeners();

    for (const key in this.subscriptions) {
      for (const listener of this.subscriptions[key] as Array<EventListener>) {
        this.eventSource.addEventListener(key, listener);
      }
    }
  }

  private removeAllSubscriptionListeners(): void {
    if (!this.eventSource) {
      return;
    }

    for (const key in this.subscriptions) {
      for (const listener of this.subscriptions[key] as Array<EventListener>) {
        this.eventSource.removeEventListener(key, listener);
      }
    }
  }

  private async connect(): Promise<void> {
    if (this.reconnectAttempts > 0) {
      // immediately resolve the promise to avoid indefinitely
      // blocking the client during reconnection
      return;
    }

    return new Promise((resolve, reject) => {
      this.pendingConnects.push({ resolve, reject });

      if (this.pendingConnects.length == 1) {
        queueMicrotask(() => this.initConnect());
      }
    });
  }

  private initConnect() {
    if (!this.hasSubscriptionListeners()) {
      this.disconnect();
      return;
    }
    this.disconnect(true);

    // Every continuation of this connection (its timeout, its error handlers and its PB_CONNECT
    // work) checks this before it touches the client's state. A closed or replaced connection
    // must not resolve the pending connects, reset the attempts or cancel the next reconnect:
    // those belong to the connection that is current now.
    const generation = this.connectionGeneration;
    const isCurrent = () => generation === this.connectionGeneration;

    // wait up to 15s for connect
    clearTimeout(this.connectTimeoutId);
    this.connectTimeoutId = setTimeout(() => {
      if (isCurrent()) {
        this.connectErrorHandler(new Error("EventSource connect took too long."));
      }
    }, this.maxConnectTimeout);

    const url = this.client.buildURL("/api/realtime");
    try {
      this.eventSource = this.eventSourceFactory
        ? this.eventSourceFactory(url)
        : typeof globalThis.EventSource === "function"
          ? new globalThis.EventSource(url)
          : new FetchEventSource(url);
    } catch (error) {
      this.connectErrorHandler(error);
      return;
    }

    this.eventSource.onerror = () => {
      if (isCurrent()) {
        this.connectErrorHandler(new Error("Failed to establish realtime connection."));
      }
    };

    this.eventSource.addEventListener("PB_CONNECT", (e) => {
      if (!isCurrent()) {
        return;
      }
      this.clientId = (e as MessageEvent).lastEventId;
      this.lastSentSubscriptions = [];

      this.submitSubscriptions()
        .then(async () => {
          // This is in case new topics were being added while
          // the initial `submitSubscriptions()` was still pending
          //
          // It is a best effort attempt to try to submit
          // all topics before too eagerly resolving their promise.
          //
          // Or in other words, when there is no SSE established yet
          // and the user calls something like:
          // ```js
          // const p1 = pb.collection("col").subscribe("topic2")
          // queueMicrotask(() => {
          //   const p2 = pb.collection("col").subscribe("topic2")
          // })
          // ```
          // We want both p1 and p2 to complete AFTER their subscribe
          // (SSE connect + submit subscription) calls complete.
          let maxResubmit = 3;
          while (isCurrent() && this.hasUnsentSubscriptions() && maxResubmit > 0) {
            maxResubmit--;
            await this.submitSubscriptions();
          }

          // the subscriptions may have been sent while the connection was closed or replaced
          if (!isCurrent()) {
            return;
          }

          // resolve connect promises
          for (const p of this.pendingConnects) {
            p.resolve();
          }

          // reset connect meta
          this.pendingConnects = [];
          this.reconnectAttempts = 0;
          this.isReplacingConnection = false;
          clearTimeout(this.reconnectTimeoutId);
          clearTimeout(this.connectTimeoutId);

          // propagate the PB_CONNECT event
          const connectSubs = this.getSubscriptionsByTopic("PB_CONNECT");
          for (const key in connectSubs) {
            for (const listener of connectSubs[key] as Array<EventListener>) {
              listener(e);
            }
          }

          // just as a last resort in case the 3 retries from above weren't enough,
          // check for unset subscriptions after the pendingConnects has been resolved
          // (aka. subscribe in that case is no longer "blocked" because isConnected would be true)
          if (isCurrent() && this.hasUnsentSubscriptions()) {
            await this.submitSubscriptions();
          }
        })
        .catch((error: unknown) => {
          if (!isCurrent()) {
            return; // a closed connection's failure is not the current one's
          }
          this.clientId = "";
          this.lastSentSubscriptions = [];
          this.connectErrorHandler(error);
        });
    });
  }

  private connectErrorHandler(err: unknown) {
    clearTimeout(this.connectTimeoutId);
    clearTimeout(this.reconnectTimeoutId);

    if (
      // wasn't previously connected -> direct reject
      (!this.clientId && !this.reconnectAttempts && !this.isReplacingConnection) ||
      // was previously connected but the max reconnection limit has been reached
      this.reconnectAttempts > this.maxReconnectAttempts
    ) {
      for (const p of this.pendingConnects) {
        p.reject(new ClientResponseError(err));
      }
      this.pendingConnects = [];
      this.disconnect();
      return;
    }

    // otherwise -> reconnect in the background
    this.disconnect(true);
    this.scheduleReconnect();
  }

  /**
   * Schedules the next connection attempt after the backoff step for the current attempt count,
   * and counts the attempt. Shared by a dropped connection and by a failed `reconnect()`, so both
   * retry the same way.
   */
  private scheduleReconnect(): void {
    const timeout = this.getBackoffDelay(this.reconnectAttempts);
    this.reconnectAttempts++;
    const generation = this.connectionGeneration;
    this.reconnectTimeoutId = setTimeout(() => {
      // disconnect() cancels this timer; the check keeps it from ever opening a connection that
      // was superseded in the meantime
      if (generation === this.connectionGeneration) {
        this.initConnect();
      }
    }, timeout);
  }

  private getBackoffDelay(attempt: number): number {
    const steps = this.predefinedReconnectIntervals;
    return steps[Math.min(attempt, steps.length - 1)] as number;
  }

  /**
   * Closes the connection. `fromReconnect` keeps the reconnect attempts and the pending connects,
   * for a retry. `notify` is false when the close is intended (a `reconnect()`), so the
   * `onDisconnect` hook, which means a network or server error, is not called.
   */
  private disconnect(fromReconnect = false, notify = true): void {
    this.connectionGeneration++;

    if (notify && this.clientId && this.onDisconnect) {
      this.onDisconnect(Object.keys(this.subscriptions));
    }

    clearTimeout(this.connectTimeoutId);
    clearTimeout(this.reconnectTimeoutId);
    this.removeAllSubscriptionListeners();
    this.client.cancelRequest(this.getSubscriptionsCancelKey());
    this.subscriptionRequest?.abort();
    this.subscriptionRequest = undefined;
    this.endResendWait?.();
    this.endResendWait = undefined;
    this.eventSource?.close();
    this.eventSource = null;
    this.clientId = "";
    this.lastSentSubscriptions = [];
    this.submittedToken = undefined;

    if (!fromReconnect) {
      this.reconnectAttempts = 0;
      this.isReplacingConnection = false;

      // resolve any remaining connect promises
      //
      // this is done to avoid unnecessary throwing errors in case
      // unsubscribe is called before the pending connect promises complete
      // (see https://github.com/pocketbase/pocketbase/discussions/2897#discussioncomment-6423818)
      for (const p of this.pendingConnects) {
        p.resolve();
      }
      this.pendingConnects = [];
    }
  }
}
