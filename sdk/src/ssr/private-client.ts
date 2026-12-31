// docs/design/13-ssr.md ("Private backends")
import Client from "@sdk/Client";
import { ClientResponseError } from "@sdk/ClientResponseError";
import { BaseAuthStore } from "@sdk/stores/BaseAuthStore";
import { getTokenPayload } from "@sdk/tools/jwt";
import type { RecordAuthResponse } from "@sdk/services/RecordService";
import type { SendOptions } from "@sdk/tools/options";
import type { Loose } from "@sdk/tools/loose";
import { noStoreFetch } from "@sdk/ssr/no-store-fetch";
import type { FetchFunction } from "@sdk/ssr/no-store-fetch";

interface PrivateOptions {
  url: string;
  /** A trusted collection name or ID from the app's configuration. */
  collection: string;
  lang?: string;
  fetch?: FetchFunction;
}

export interface CreateBearerClientOptions extends PrivateOptions {
  request: Request;
}

export interface CreateServiceClientOptions extends PrivateOptions {
  identity: string;
  password: string;
  /** Seconds before expiry, limited to half the session lifetime. Defaults to 60. */
  autoRefreshThreshold?: number;
  clock?: () => number;
}

class PrivateClient extends Client {
  readonly #fetch: FetchFunction | undefined;

  constructor(options: PrivateOptions) {
    super(options.url, new BaseAuthStore(), options.lang);
    const collection = options.collection.toLowerCase();
    if (
      !collection ||
      this.collection(collection).isSuperusers ||
      collection === "pbc_3142635823"
    ) {
      throw new TypeError("An ordinary auth collection is required.");
    }
    this.#fetch = options.fetch;
    this.autoCancellation(false);
    this.autoAuthRefresh(false);
  }

  override send<T = Loose>(path: string, options: SendOptions): Promise<T> {
    return super.send<T>(path, { ...options, fetch: noStoreFetch(options.fetch ?? this.#fetch) });
  }
}

function checkIdentity(auth: RecordAuthResponse, collection: string): void {
  const { record, token } = auth;
  if (
    !token ||
    !record.id ||
    record.collectionName === "_superusers" ||
    (record.collectionName !== collection && record.collectionId !== collection)
  ) {
    throw new ClientResponseError({ status: 401, data: { message: "Unexpected auth identity." } });
  }
}

/** Validates this request's bearer credential with the configured collection. Never reads cookies. */
export async function createBearerClient(options: CreateBearerClientOptions): Promise<Client> {
  const token = /^Bearer[ \t]+([^\s,]+)$/i.exec(
    options.request.headers.get("authorization") ?? "",
  )?.[1];
  if (!token) {
    throw new ClientResponseError({
      status: 401,
      data: { message: "A bearer token is required." },
    });
  }
  const client = new PrivateClient(options);
  const auth = await client
    .collection(options.collection)
    .authRefresh({ headers: { Authorization: token } });
  checkIdentity(auth, options.collection);
  return client;
}

class ServiceClient extends PrivateClient {
  readonly #options: CreateServiceClientOptions;
  readonly #clock: () => number;
  #refreshAt = 0;
  #expiresAt = 0;
  #pending?: Promise<void>;
  #generation = 0;

  constructor(options: CreateServiceClientOptions) {
    super(options);
    if (!options.identity || !options.password) {
      throw new TypeError("Service identity and password are required.");
    }
    const threshold = options.autoRefreshThreshold ?? 60;
    if (!Number.isFinite(threshold) || threshold < 0) {
      throw new TypeError("autoRefreshThreshold must be non-negative.");
    }
    this.#options = { ...options };
    this.#clock = options.clock ?? Date.now;
    this.autoClearAuthStore(false);
  }

  /** A cleared store is not a guest here: the next request signs in again, as the same worker. */
  protected override syncRealtimeAuth(): void {
    if (this.authStore.token) {
      super.syncRealtimeAuth();
    }
  }

  async #authorize(): Promise<void> {
    const { collection, identity, password, fetch, autoRefreshThreshold = 60 } = this.#options;
    // Keep renewal independent of send() and never put a stale bearer on a password login.
    const auth = new PrivateClient(this.#options).collection(collection);
    let serverTime = this.#clock();
    const transport = noStoreFetch(fetch, (response) => {
      const date = Date.parse(response.headers.get("date") ?? "");
      if (Number.isFinite(date)) {
        serverTime = date;
      }
    });
    let result: RecordAuthResponse | undefined;
    if (this.authStore.token && this.#clock() < this.#expiresAt) {
      try {
        result = await auth.authRefresh({
          fetch: transport,
          headers: { Authorization: this.authStore.token },
        });
      } catch (error) {
        if (!(error instanceof ClientResponseError) || error.status !== 401) {
          throw error;
        }
      }
    }
    result ??= await auth.authWithPassword(identity, password, { fetch: transport });
    checkIdentity(result, collection);
    const exp: unknown = getTokenPayload(result.token).exp;
    if (typeof exp !== "number" || !Number.isFinite(exp) || exp * 1000 <= serverTime) {
      throw new ClientResponseError({
        status: 401,
        data: { message: "Invalid service token expiry." },
      });
    }
    const lifetime = exp * 1000 - serverTime;
    this.#expiresAt = this.#clock() + lifetime;
    this.#refreshAt = this.#expiresAt - Math.min(autoRefreshThreshold * 1000, lifetime / 2);
    this.#generation++;
    this.authStore.save(result.token, result.record);
  }

  ensureSession(): Promise<void> {
    if (!this.#pending && (!this.authStore.token || this.#clock() >= this.#refreshAt)) {
      this.#pending = this.#authorize().finally(() => {
        this.#pending = undefined;
      });
    }
    return this.#pending ?? Promise.resolve();
  }

  override async send<T = Loose>(path: string, options: SendOptions): Promise<T> {
    await this.ensureSession();
    const generation = this.#generation;
    try {
      return await super.send<T>(path, options);
    } catch (error) {
      if (
        !(error instanceof ClientResponseError) ||
        error.status !== 401 ||
        Object.keys(options.headers ?? {}).some((key) => key.toLowerCase() === "authorization")
      ) {
        throw error;
      }
      // A late 401 must never clear a newer session. Only reads can be replayed.
      if (generation === this.#generation) {
        this.authStore.clear();
      }
      if (!["GET", "HEAD"].includes((options.method ?? "GET").toUpperCase())) {
        throw error;
      }
      await this.ensureSession();
      return super.send<T>(path, options);
    }
  }
}

/** One memory-only client for a restricted worker identity. Never share it with end users. */
export async function createServiceClient(options: CreateServiceClientOptions): Promise<Client> {
  const client = new ServiceClient(options);
  await client.ensureSession();
  return client;
}
