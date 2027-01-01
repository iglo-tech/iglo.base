// js-sdk v0.28.1 src/Client.ts
import type { Loose, LooseObject } from "@sdk/tools/loose";
import { ClientResponseError } from "@sdk/ClientResponseError";
import { BaseAuthStore } from "@sdk/stores/BaseAuthStore";
import { LocalAuthStore } from "@sdk/stores/LocalAuthStore";
import { SettingsService } from "@sdk/services/SettingsService";
import { RecordService } from "@sdk/services/RecordService";
import { CollectionService } from "@sdk/services/CollectionService";
import { LogService } from "@sdk/services/LogService";
import { RealtimeService } from "@sdk/services/RealtimeService";
import { HealthService } from "@sdk/services/HealthService";
import { FileService } from "@sdk/services/FileService";
import { BackupService } from "@sdk/services/BackupService";
import { CronService } from "@sdk/services/CronService";
import { SQLService } from "@sdk/services/SQLService";
import { BatchService } from "@sdk/services/BatchService";
import type { RecordModel } from "@sdk/tools/dtos";
import { normalizeUnknownQueryParams, serializeQueryParams } from "@sdk/tools/options";
import type { SendOptions, FileOptions, RecordOptions } from "@sdk/tools/options";
import { unrefTimer } from "@sdk/tools/timers";
import { isFormData, convertToFormDataIfNeeded } from "@sdk/tools/formdata";

// @todo remove after upgrading the Node.js dev setup
type ErrorLike = { name?: string; message?: string };
type RegExpWithEscape = { escape?: (str: string) => string };
if (!(RegExp as RegExpWithEscape).escape) {
  // https://stackoverflow.com/questions/3561493/is-there-a-regexp-escape-function-in-javascript#answer-3561711
  (RegExp as RegExpWithEscape).escape = function (str: string): string {
    return str.replaceAll(/[/\-\\^$*+?.()|[\]{}]/g, String.raw`\$&`);
  };
}

export interface BeforeSendResult {
  [key: string]: Loose; // for backward compatibility
  url?: string;
  options?: LooseObject;
}

/** The longest delay `setTimeout` takes (2^31 - 1 ms, about 24.8 days). */
const MAX_TIMER_MS = 2_147_483_647;
/** How long before its expiry the auth token is refreshed. */
const AUTH_REFRESH_BEFORE_EXPIRY_MS = 6000;
/**
 * Auto refreshes are at least this far apart, for a device clock that is ahead of the server's.
 * It is below the shortest token lifetime that the server accepts (10s).
 */
const MIN_AUTH_REFRESH_INTERVAL_MS = 5000;

/**
 * PocketBase JS Client.
 */
export default class Client {
  /**
   * The base PocketBase backend url address (eg. 'http://127.0.0.1.8090').
   */
  baseURL: string;

  /**
   * Legacy getter alias for baseURL.
   * @deprecated Please replace with baseURL.
   */
  get baseUrl(): string {
    console.warn("Deprecated: replace pb.baseUrl with pb.baseURL");
    return this.baseURL;
  }

  /**
   * Legacy setter alias for baseURL.
   * @deprecated Please replace with baseURL.
   */
  set baseUrl(v: string) {
    console.warn("Deprecated: replace pb.baseUrl with pb.baseURL");
    this.baseURL = v;
  }

  /**
   * Hook that get triggered right before sending the fetch request,
   * allowing you to inspect and modify the url and request options.
   *
   * For list of the possible options check https://developer.mozilla.org/en-US/docs/Web/API/fetch#options
   *
   * You can return a non-empty result object `{ url, options }` to replace the url and request options entirely.
   *
   * Example:
   * ```js
   * const pb = new PocketBase("https://example.com")
   *
   * pb.beforeSend = function (url, options) {
   *     options.headers = Object.assign({}, options.headers, {
   *         'X-Custom-Header': 'example',
   *     })
   *
   *     return { url, options }
   * }
   *
   * // use the created client as usual...
   * ```
   */
  beforeSend?: (url: string, options: SendOptions) => BeforeSendResult | Promise<BeforeSendResult>;

  /**
   * Hook that get triggered after successfully sending the fetch request,
   * allowing you to inspect/modify the response object and its parsed data.
   *
   * Returns the new Promise resolved `data` that will be returned to the client.
   *
   * Example:
   * ```js
   * const pb = new PocketBase("https://example.com")
   *
   * pb.afterSend = function (response, data, options) {
   *     if (response.status != 200) {
   *         throw new ClientResponseError({
   *             url:      response.url,
   *             status:   response.status,
   *             response: { ... },
   *         })
   *     }
   *
   *     return data;
   * }
   *
   * // use the created client as usual...
   * ```
   */
  afterSend?: ((response: Response, data: Loose) => Loose) &
    ((response: Response, data: Loose, options: SendOptions) => Loose);

  /**
   * Optional language code (default to `en-US`) that will be sent
   * with the requests to the server as `Accept-Language` header.
   */
  lang: string;

  /**
   * A replaceable instance of the local auth store service.
   */
  private _authStore!: BaseAuthStore;

  get authStore(): BaseAuthStore {
    return this._authStore;
  }

  set authStore(store: BaseAuthStore) {
    this._authStore = store;

    if (store.token && !store.isValid) {
      store.clear();
    }

    this.autoAuthRefreshOnChangeRemoveFunc?.();
    this.autoAuthRefreshOnChangeRemoveFunc = store.onChange(() => {
      this.scheduleAuthRefresh();
      this.syncRealtimeAuth();
    }, true);
  }

  /**
   * An instance of the service that handles the **Settings APIs**.
   */
  readonly settings: SettingsService;

  /**
   * An instance of the service that handles the **Collection APIs**.
   */
  readonly collections: CollectionService;

  /**
   * An instance of the service that handles the **File APIs**.
   */
  readonly files: FileService;

  /**
   * An instance of the service that handles the **Log APIs**.
   */
  readonly logs: LogService;

  /**
   * An instance of the service that handles the **Realtime APIs**.
   */
  readonly realtime: RealtimeService;

  /**
   * An instance of the service that handles the **Health APIs**.
   */
  readonly health: HealthService;

  /**
   * An instance of the service that handles the **Backup APIs**.
   */
  readonly backups: BackupService;

  /**
   * An instance of the service that handles the **Cron APIs**.
   */
  readonly crons: CronService;

  /**
   * An instance of the service that handles the **SQL APIs**.
   */
  readonly sql: SQLService;

  private cancelControllers: { [key: string]: AbortController } = {};
  private recordServices: { [key: string]: RecordService } = {};
  private enableAutoCancellation: boolean = true;
  private enableAutoClearAuthStore: boolean = true;
  private enableAutoAuthRefresh: boolean = true;
  private autoAuthRefreshTimeoutId?: ReturnType<typeof setTimeout>;
  private autoAuthRefreshOptions: RecordOptions = {};
  private lastAutoAuthRefreshAt: number = -Infinity;
  private autoAuthRefreshOnChangeRemoveFunc?: () => void;

  constructor(baseURL = "/", authStore?: BaseAuthStore | null, lang = "en-US") {
    this.baseURL = baseURL;
    this.lang = lang;

    if (authStore) {
      this.authStore = authStore;
    } else if (typeof window != "undefined" && !!(window as { Deno?: unknown }).Deno) {
      // note: to avoid common security issues we fallback to runtime/memory store in case the code is running in Deno env
      this.authStore = new BaseAuthStore();
    } else {
      this.authStore = new LocalAuthStore();
    }

    // common services
    this.collections = new CollectionService(this);
    this.files = new FileService(this);
    this.logs = new LogService(this);
    this.settings = new SettingsService(this);
    this.realtime = new RealtimeService(this);
    this.health = new HealthService(this);
    this.backups = new BackupService(this);
    this.crons = new CronService(this);
    this.sql = new SQLService(this);
  }

  /**
   * @deprecated
   * With PocketBase v0.23.0 admins are converted to a regular auth
   * collection named "_superusers", aka. you can use directly collection("_superusers").
   */
  get admins(): RecordService {
    console.warn("Deprecated: replace pb.admins with pb.collection('_superusers')");
    return this.collection("_superusers");
  }

  /**
   * Creates a new batch handler for sending multiple transactional
   * create/update/upsert/delete collection requests in one network call.
   *
   * Example:
   * ```js
   * const batch = pb.createBatch();
   *
   * batch.collection("example1").create({ ... })
   * batch.collection("example2").update("RECORD_ID", { ... })
   * batch.collection("example3").delete("RECORD_ID")
   * batch.collection("example4").upsert({ ... })
   *
   * await batch.send()
   * ```
   */
  createBatch(): BatchService {
    return new BatchService(this);
  }

  /**
   * Returns the RecordService associated to the specified collection.
   */
  collection<M = RecordModel>(idOrName: string): RecordService<M> {
    if (!this.recordServices[idOrName]) {
      this.recordServices[idOrName] = new RecordService(this, idOrName);
    }

    return this.recordServices[idOrName];
  }

  /**
   * Globally enable or disable auto cancellation for pending duplicated requests.
   */
  autoCancellation(enable: boolean): Client {
    this.enableAutoCancellation = !!enable;

    return this;
  }

  /**
   * Enable or disable the auto authentication refresh requests that
   * are sent 6s before the current auth store token expires.
   *
   * Note that the auto auth refresh works only if the loaded auth
   * store token is not expired and it is normal refreshable token
   * (aka. it is not impersonate token).
   */
  autoAuthRefresh(enable = true): Client {
    this.enableAutoAuthRefresh = !!enable;
    this.scheduleAuthRefresh();

    return this;
  }

  /**
   * Enable or disable auto auth store cleanup in case of expired
   * or invalidated token (e.g. after 401 response; true by default).
   */
  autoClearAuthStore(enable: boolean): Client {
    this.enableAutoClearAuthStore = !!enable;

    return this;
  }

  /**
   * Cancels single request by its cancellation key.
   */
  cancelRequest(requestKey: string): Client {
    if (this.cancelControllers[requestKey]) {
      this.cancelControllers[requestKey].abort();
      delete this.cancelControllers[requestKey];
    }

    return this;
  }

  /**
   * Cancels all pending requests.
   */
  cancelAllRequests(): Client {
    for (const k in this.cancelControllers) {
      this.cancelControllers[k]?.abort();
    }

    this.cancelControllers = {};

    return this;
  }

  /**
   * Constructs a filter expression with placeholders populated from a parameters object.
   *
   * Placeholder parameters are defined with the `{:paramName}` notation.
   *
   * The following parameter values are supported:
   *
   * - `string`
   * - `number`
   * - `boolean`
   * - `null`
   * - `undefined` (stringified as "null")
   * - `Date` object (_stringified into the PocketBase datetime format_)
   * - everything else is converted to a string using `JSON.stringify()`
   *
   * Example:
   *
   * ```js
   * pb.collection("example").getFirstListItem(pb.filter(
   *    'title ~ {:title} && created >= {:created}',
   *    { title: "example", created: new Date()}
   * ))
   * ```
   */
  filter(raw: string, params?: LooseObject): string {
    if (!params) {
      return raw;
    }

    // oxlint-disable-next-line quality/no-unsafe-dictionary-type -- values are the caller's filter parameters, arbitrary JS values that stringify() takes unchanged
    const paramsWithPlaceholders: Record<string, unknown> = {};
    for (const k in params) {
      paramsWithPlaceholders["{:" + k + "}"] = params[k];
    }

    const pattern = Object.keys(paramsWithPlaceholders)
      .map((k) => ((RegExp as RegExpWithEscape).escape as (str: string) => string)(k))
      .join("|");
    if (!pattern) {
      return raw; // no params to replace
    }

    // oxlint-disable-next-line unicorn/consistent-function-scoping -- keeps stringify scoped inside filter
    function stringify(val: unknown): string {
      switch (typeof val) {
        case "boolean":
        case "number":
          return "" + val;
        case "string":
          return JSON.stringify(val);
        default: {
          if (val == null) {
            return "null";
          }

          if (val instanceof Date) {
            return JSON.stringify(val.toISOString().replace("T", " "));
          }

          const stringified = JSON.stringify(val);

          // wrap in double quotes in case of regular array, object, etc.
          if (stringified.startsWith("[") || stringified.startsWith("{")) {
            return JSON.stringify(stringified);
          }

          return stringified;
        }
      }
    }

    return raw.replaceAll(new RegExp(pattern, "g"), (match) =>
      stringify(paramsWithPlaceholders[match]),
    );
  }

  /**
   * @deprecated Please use `pb.files.getURL()`.
   */
  getFileUrl(record: LooseObject, filename: string, queryParams: FileOptions = {}): string {
    console.warn("Please replace pb.getFileUrl() with pb.files.getURL()");
    return this.files.getURL(record, filename, queryParams);
  }

  /**
   * @deprecated Please use `pb.buildURL()`.
   */
  buildUrl(path: string): string {
    console.warn("Please replace pb.buildUrl() with pb.buildURL()");
    return this.buildURL(path);
  }

  /**
   * Builds a full client url by safely concatenating the provided path.
   */
  buildURL(path: string): string {
    let url = this.baseURL;

    // construct an absolute base url if in a browser environment
    if (
      typeof window !== "undefined" &&
      !!window.location &&
      !url.startsWith("https://") &&
      !url.startsWith("http://")
    ) {
      url = window.location.origin?.endsWith("/")
        ? window.location.origin.slice(0, -1)
        : window.location.origin || "";

      if (!this.baseURL.startsWith("/")) {
        url += window.location.pathname || "/";
        url += url.endsWith("/") ? "" : "/";
      }

      url += this.baseURL;
    }

    // concatenate the path
    if (path) {
      url += url.endsWith("/") ? "" : "/"; // append trailing slash if missing
      url += path.startsWith("/") ? path.slice(1) : path;
    }

    return url;
  }

  /**
   * Sends an api http request.
   *
   * @throws {ClientResponseError}
   */
  async send<T = Loose>(path: string, options: SendOptions): Promise<T> {
    options = this.initSendOptions(path, options);

    // build url + path
    let url = this.buildURL(path);

    const initialToken = this.authStore.token;

    if (this.beforeSend) {
      const result = Object.assign({}, await this.beforeSend(url, options));
      if (result.url !== undefined || result.options !== undefined) {
        url = result.url || url;
        options = result.options || options;
      } else if (Object.keys(result).length) {
        // legacy behavior
        options = result;
        // oxlint-disable-next-line no-unused-expressions -- upstream short-circuit logging
        console?.warn &&
          console.warn(
            "Deprecated format of beforeSend return: please use `return { url, options }`, instead of `return options`.",
          );
      }
    }

    // serialize the query parameters
    if (options.query !== undefined) {
      const query = serializeQueryParams(options.query);
      if (query) {
        url += (url.includes("?") ? "&" : "?") + query;
      }
      delete options.query;
    }

    // ensures that the json body is serialized
    if (
      this.getHeader(options.headers, "Content-Type") == "application/json" &&
      options.body &&
      typeof options.body !== "string"
    ) {
      options.body = JSON.stringify(options.body);
    }

    // The session that the request belongs to: the server answers for the token that is sent,
    // whatever the auth store held before, during or after an async `beforeSend`. Without the
    // header (an app's proxy may take the token from a cookie), it is the session that started it.
    const sentToken = this.getSentToken(options.headers) ?? initialToken;

    // early throw an abort error in case the request was already cancelled
    const fetchFunc = options.fetch || fetch;

    // send the request
    return (
      fetchFunc(url, options)
        .then(async (response) => {
          // oxlint-disable-next-line quality/no-known-value-widening -- the response body is arbitrary JSON (any shape, or the {} placeholder when it is not JSON) and is passed through unchanged; unknown is the true type
          let data: unknown = {};

          try {
            data = await response.json();
          } catch (error) {
            // @todo map against the response content type
            // all api responses are expected to return json
            // with exception of the realtime events and 204
            if (
              options.signal?.aborted ||
              (error as ErrorLike | undefined)?.name == "AbortError" ||
              (error as ErrorLike | undefined)?.message == "Aborted"
            ) {
              throw error;
            }
          }

          if (this.afterSend) {
            data = await this.afterSend(response, data, options);
          }

          if (response.status >= 400) {
            throw new ClientResponseError({
              url: response.url,
              status: response.status,
              data,
            });
          }

          return data as T;
        })
        .catch((error: unknown) => {
          // wrap to normalize all errors
          throw new ClientResponseError(error);
        })
        // oxlint-disable-next-line typescript/use-unknown-in-catch-callback-variable -- the rejection value is read as an Error or ClientResponseError; unknown needs a cast that the rule forbids
        .catch((error: ClientResponseError) => {
          if (
            this.enableAutoClearAuthStore &&
            error.status == 401 &&
            // a 401 for another token must not end the current session
            this.authStore.token === sentToken
          ) {
            this.authStore.clear();
          }

          throw error;
        })
    );
  }

  /** Brings the realtime connection in line with the auth store after each change of it. */
  protected syncRealtimeAuth(): void {
    // not set yet while the constructor assigns the initial store
    this.realtime?.syncAuth();
  }

  /** Replaces the pending auto refresh (if any) with one for the current auth store token. */
  private scheduleAuthRefresh(): void {
    clearTimeout(this.autoAuthRefreshTimeoutId);
    this.autoAuthRefreshTimeoutId = undefined;

    const store = this.authStore;
    const { exp, refreshable, collectionId } = store.tokenPayload;
    if (
      !this.enableAutoAuthRefresh ||
      !store.isValid ||
      typeof exp !== "number" ||
      refreshable === false ||
      typeof collectionId !== "string" ||
      !collectionId
    ) {
      return;
    }

    const now = Date.now();
    const sinceLast = Math.max(0, now - this.lastAutoAuthRefreshAt);
    const delay = Math.max(
      Math.min(exp * 1000 - now, MAX_TIMER_MS) - AUTH_REFRESH_BEFORE_EXPIRY_MS,
      MIN_AUTH_REFRESH_INTERVAL_MS - sinceLast,
      0,
    );
    this.autoAuthRefreshTimeoutId = unrefTimer(
      setTimeout(() => {
        this.lastAutoAuthRefreshAt = Date.now();
        this.collection(collectionId)
          .authRefresh(this.autoAuthRefreshOptions)
          .catch(() => {});
      }, delay),
    );
  }

  /**
   * Shallow copy the provided object and takes care to initialize
   * any options required to preserve the backward compatability.
   *
   * @param  {SendOptions} options
   * @return {SendOptions}
   */
  private initSendOptions(path: string, options: SendOptions): SendOptions {
    options = Object.assign({ method: "GET" } as SendOptions, options);

    // auto convert the body to FormData, if needed
    options.body = convertToFormDataIfNeeded(options.body);

    // move unknown send options as query parameters
    normalizeUnknownQueryParams(options);

    // requestKey normalizations for backward-compatibility
    // ---
    options.query = Object.assign({}, options.params, options.query);
    if (options.requestKey === undefined) {
      if (options.$autoCancel === false || options.query.$autoCancel === false) {
        console.warn("`$autoCancel:false` is deprecated, please replace it with `requestKey:null`");
        options.requestKey = null;
      } else if (options.$cancelKey || options.query.$cancelKey) {
        console.warn("`$cancelKey` is deprecated, please replace it with `requestKey`");
        options.requestKey = options.$cancelKey || (options.query.$cancelKey as string | undefined);
      }
    }
    // remove the deprecated special cancellation params from the other query params
    delete options.$autoCancel;
    delete options.query.$autoCancel;
    delete options.$cancelKey;
    delete options.query.$cancelKey;
    // ---

    // add the json header, if not explicitly set
    // (for FormData body the Content-Type header should be skipped since the boundary is autogenerated)
    if (this.getHeader(options.headers, "Content-Type") === null && !isFormData(options.body)) {
      options.headers = Object.assign({}, options.headers, {
        "Content-Type": "application/json",
      });
    }

    // add Accept-Language header, if not explicitly set
    if (this.getHeader(options.headers, "Accept-Language") === null) {
      options.headers = Object.assign({}, options.headers, {
        "Accept-Language": this.lang,
      });
    }

    // check if Authorization header can be added
    if (
      // has valid token
      this.authStore.token &&
      // auth header is not explicitly set
      this.getHeader(options.headers, "Authorization") === null
    ) {
      options.headers = Object.assign({}, options.headers, {
        Authorization: this.authStore.token,
      });
    }

    // handle auto cancellation for duplicated pending request
    if (this.enableAutoCancellation && options.requestKey !== null) {
      const requestKey = options.requestKey || (options.method || "GET") + path;

      delete options.requestKey;

      // cancel previous pending requests
      this.cancelRequest(requestKey);

      // @todo evaluate if a cleanup after the request is necessary
      // (check also authWithOAuth2 as it currently relies on the controller)
      const controller = new AbortController();
      this.cancelControllers[requestKey] = controller;
      options.signal = controller.signal;
    }

    return options;
  }

  /**
   * The auth token in the headers of a request, or `null` without the header. `beforeSend` may
   * return the headers in any form that `fetch` takes, and the server ignores a "Bearer" prefix.
   */
  private getSentToken(
    headers: SendOptions["headers"] | Headers | Array<[string, string]>,
  ): string | null {
    const value =
      typeof Headers !== "undefined" && headers instanceof Headers
        ? headers.get("Authorization")
        : this.getHeader(
            Array.isArray(headers)
              ? Object.fromEntries(headers)
              : (headers as SendOptions["headers"]),
            "Authorization",
          );
    return value?.replace(/^Bearer /i, "") ?? null;
  }

  /**
   * Extracts the header with the provided name in case-insensitive manner.
   * Returns `null` if no header matching the name is found.
   */
  private getHeader(headers: { [key: string]: string } | undefined, name: string): string | null {
    headers = headers || {};
    name = name.toLowerCase();

    for (const key in headers) {
      if (key.toLowerCase() == name) {
        return headers[key] as string;
      }
    }

    return null;
  }
}
