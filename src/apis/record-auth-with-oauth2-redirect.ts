// Upstream: apis/record_auth_with_oauth2_redirect.go
//
// The confirmation page is in oauth2-redirect-confirm-page.ts. The realtime
// part is findOAuth2RedirectClient and sendOAuth2Redirect in
// src/realtime/realtime.ts, which also logs the client lookup's failures.
//
// Deliberate difference (docs/design/04-api-compatibility.md): success and
// failure redirect to the consumer app instead of answering with HTML.

import {
  oauth2ConfirmationCSP,
  renderOAuth2RedirectConfirm,
} from "@/apis/oauth2-redirect-confirm-page";
import { requestEventKeySkipSuccessActivityLog } from "@/middlewares/activity-logger";
import type { RequestEvent } from "@/app/event-request";
import { CollectionTypeAuth } from "@/collections/collection-model";
import { findAllCollections } from "@/collections/collection-query";
import { checkRateLimit } from "@/middlewares/rate-limit";
import {
  findOAuth2RedirectClient,
  oauth2RequireConfirmationStoreKey,
  oauth2SubscriptionTopic,
  sendOAuth2Redirect,
} from "@/realtime/realtime";
import { RealtimeClientIPKey } from "@/realtime/realtime-events";
import type { HandlerResult } from "@/server/handler";
import { structOf } from "@/server/unmarshal-request-data";
import { decryptSync, encryptSync } from "@/tools/security/encrypt";
import { randomString } from "@/tools/security/random";
import type { Client } from "@/tools/subscriptions/client";
import {
  anyType,
  mapOf,
  marshal,
  textToBytes,
  bytesToText,
  unmarshal,
} from "@/tools/types/go-json";

export const oauth2RedirectAppleNameStoreKeyPrefix = "@redirect_name_";

// how long the Apple user's name stays in the app store
const appleNameLifetimeMs = 60_000;

const encoder = new TextEncoder();

const oauth2RedirectDataType = structOf([
  { name: "State", type: "string", tags: { form: "state", json: "state" } },
  { name: "Code", type: "string", tags: { form: "code", json: "code" } },
  { name: "Error", type: "string", tags: { form: "error", json: "error" } },
  // returned by Apple only
  { name: "AppleUser", type: "string", tags: { form: "user", json: "-" } },
]);

type OAuth2RedirectData = {
  State: string;
  Code: string;
  Error: string;
  AppleUser: string;
};

// The client store key of the secret that seals the client's held codes.
const confirmSecretStoreKey = "@oauth2ConfirmSecret";

// Deliberate difference (docs/design/04-api-compatibility.md): upstream keeps
// every held redirect in the client store until the client disconnects, with
// no limit. Here the confirmation key is the code itself, encrypted with a
// secret of the client, so any number of redirects costs one secret and none
// can displace another. A key is valid as long as upstream's: while the client
// is connected.
function sealCode(client: Client, code: string): string {
  const stored = client.get(confirmSecretStoreKey);
  const secret = typeof stored === "string" ? stored : randomString(32);
  client.set(confirmSecretStoreKey, secret);
  return encryptSync(textToBytes(code), secret);
}

// the code of a confirmation key, "" for a key the client was not given
function openCode(client: Client, key: string): string {
  const secret = client.get(confirmSecretStoreKey);
  if (typeof secret !== "string") {
    return "";
  }
  try {
    return bytesToText(decryptSync(key, secret));
  } catch {
    return "";
  }
}

const confirmDataType = structOf([
  { name: "State", type: "string", tags: { form: "state", json: "state" } },
  // should be empty if "cancelled"
  { name: "Key", type: "string", tags: { form: "key", json: "key" } },
]);

// 3 requests in 180 seconds per state and client IP
const confirmRateLimit = { Label: "", Audience: "", Duration: 180, MaxRequests: 3 };

// managed: the collections of IGLO_OAUTH2. Their flow has its own callback, so
// the relay answers only while another collection still uses the ordinary flow.
function isRelayOff(e: RequestEvent, managed: ReadonlyMap<string, unknown>): boolean {
  const off =
    managed.size > 0 &&
    !findAllCollections(e.app, CollectionTypeAuth).some(
      (c) => c.oauth2.enabled && !managed.has(c.id),
    );
  if (off) {
    e.app.logger.warn("The OAuth2 popup redirect is off: every OAuth2 collection is managed");
  }
  return off;
}

export async function oauth2RedirectHandler(
  e: RequestEvent,
  managed: ReadonlyMap<string, unknown>,
): Promise<HandlerResult> {
  // SkipSuccessActivityLog
  e.set(requestEventKeySkipSuccessActivityLog, true);

  if (isRelayOff(e, managed)) {
    return failureRedirect(e);
  }

  const userIP = e.realIP();
  const data: OAuth2RedirectData = { State: "", Code: "", Error: "", AppleUser: "" };

  if (e.request.method === "POST") {
    const bindErr = await e.bindBody(data, oauth2RedirectDataType);
    if (bindErr) {
      e.app.logger.warn("Failed to read OAuth2 redirect data", { error: bindErr, userIP });
      return failureRedirect(e);
    }
  } else {
    const query = e.request.query();
    data.State = query.get("state")?.[0] ?? "";
    data.Code = query.get("code")?.[0] ?? "";
    data.Error = query.get("error")?.[0] ?? "";
  }

  if (data.State === "") {
    e.app.logger.warn("Missing OAuth2 state parameter", { userIP });
    return failureRedirect(e);
  }

  const client = findOAuth2RedirectClient(e.app, data.State, { userIP });
  if (client === undefined) {
    return failureRedirect(e);
  }

  if (data.Code !== "" && data.Error === "") {
    // temporary store the Apple user's name so that it can be later retrieved with the authWithOAuth2 call
    // (see https://ganigeorgiev.com/pocketbase/discussions/7090)
    if (data.AppleUser !== "") {
      try {
        parseAndStoreAppleRedirectName(
          e,
          oauth2RedirectAppleNameStoreKeyPrefix + data.Code,
          data.AppleUser,
        );
      } catch (error) {
        // non-critical error
        e.app.logger.warn("Failed to parse and load Apple Redirect name data", { error, userIP });
      }
    }

    // ask for manual confirmation to minimize the risk of XSRF attack vectors
    //
    // note: custom registered clients (aka. those without RealtimeClientIPKey in the store)
    // are excluded from the check for backward compatibility
    const storedIP = client.get(RealtimeClientIPKey);
    const connectionIP = typeof storedIP === "string" ? storedIP : "";
    if (
      client.get(oauth2RequireConfirmationStoreKey) === true ||
      (connectionIP !== "" && userIP !== connectionIP)
    ) {
      const key = sealCode(client, data.Code);
      return confirmationPage(e, data.State, key, connectionIP, userIP);
    }
  }

  return endOAuth2RedirectClient(e, client, data);
}

// The form of the confirmation page: "key" confirms, no key cancels.
export async function oauth2RedirectConfirmHandler(
  e: RequestEvent,
  managed: ReadonlyMap<string, unknown>,
): Promise<HandlerResult> {
  if (isRelayOff(e, managed)) {
    return failureRedirect(e);
  }

  const reqData = { State: "", Key: "" };
  const bindErr = await e.bindBody(reqData, confirmDataType);
  if (bindErr) {
    e.app.logger.warn("Failed to read OAuth2 redirect confirm data", { error: bindErr });
    return failureRedirect(e);
  }

  const client = findOAuth2RedirectClient(e.app, reqData.State);
  if (client === undefined) {
    return failureRedirect(e);
  }

  const failed: OAuth2RedirectData = { State: reqData.State, Code: "", Error: "", AppleUser: "" };

  if (checkRateLimit(e, "@pb_oauth2_confirm_" + reqData.State, confirmRateLimit) !== undefined) {
    failed.Error = "Too many attempts, please try again later.";
    e.app.logger.warn("OAuth2 redirect confirm - internal rate limit reached", {
      clientId: reqData.State,
      userIP: e.realIP(),
    });
    return endOAuth2RedirectClient(e, client, failed);
  }

  if (reqData.Key === "") {
    failed.Error = "Cancelled authentication.";
    return endOAuth2RedirectClient(e, client, failed);
  }

  const code = openCode(client, reqData.Key);
  if (code !== "") {
    return endOAuth2RedirectClient(e, client, { ...failed, Code: code });
  }

  failed.Error = "Missing or invalid OAuth2 client data.";
  return endOAuth2RedirectClient(e, client, failed);
}

// sends the result to the client, removes its "@oauth2" subscription and
// redirects the popup to the app
function endOAuth2RedirectClient(
  e: RequestEvent,
  client: Client,
  data: OAuth2RedirectData,
): HandlerResult {
  let encodedData: string;
  try {
    // in the struct's field order (marshal sorts a plain object's members)
    encodedData = `{"state":${marshal(data.State)},"code":${marshal(data.Code)}`;
    if (data.Error !== "") {
      encodedData += `,"error":${marshal(data.Error)}`;
    }
    encodedData += "}";
  } catch (error) {
    e.app.logger.warn("Failed to marshalize OAuth2 redirect data", {
      error,
      clientId: data.State,
    });
    client.unsubscribe(oauth2SubscriptionTopic);
    return failureRedirect(e);
  }

  sendOAuth2Redirect(client, encoder.encode(encodedData));

  if (data.Error !== "" || data.Code === "") {
    e.app.logger.warn("Failed OAuth2 redirect due to an error or missing code parameter", {
      error: data.Error,
      clientId: data.State,
    });
    return failureRedirect(e);
  }

  return resultRedirect(e, "success");
}

function confirmationPage(
  e: RequestEvent,
  state: string,
  key: string,
  connectionIP: string,
  redirectIP: string,
): HandlerResult {
  const { header } = e.response;
  // the page's own URL holds the code
  header.set("Referrer-Policy", "no-referrer");
  header.set("Cache-Control", "no-store");
  header.set("Content-Security-Policy", oauth2ConfirmationCSP);
  header.set("X-Frame-Options", "DENY");
  return e.html(200, renderOAuth2RedirectConfirm({ state, key, connectionIP, redirectIP }));
}

function failureRedirect(e: RequestEvent): HandlerResult {
  return resultRedirect(e, "failure");
}

function resultRedirect(e: RequestEvent, result: "success" | "failure"): HandlerResult {
  const appURL = e.app.settings.Meta.AppURL.replace(/\/+$/, "");
  e.response.header.set("Referrer-Policy", "no-referrer");
  e.response.header.set("Cache-Control", "no-store");
  return e.redirect(
    e.request.method === "GET" ? 307 : 303,
    `${appURL}/auth/oauth2-redirect-${result}`,
  );
}

function appleNamePart(value: unknown): string {
  if (value !== undefined && value !== null && typeof value !== "string") {
    throw new Error("json: cannot unmarshal into Go string");
  }
  return value ?? "";
}

// parseAndStoreAppleRedirectName extracts the first and last name
// from serializedNameData and temporary store them in the app.Store.
//
// This is hacky workaround to forward safely and seamlessly the Apple
// redirect user's name back to the OAuth2 auth handler.
//
// Note that currently Apple is the only provider that behaves like this and
// for now it is unnecessary to check whether the redirect is coming from Apple or not.
//
// Ideally this shouldn't be needed and will be removed in the future
// once Apple adds a dedicated userinfo endpoint.
function parseAndStoreAppleRedirectName(
  e: RequestEvent,
  nameKey: string,
  serializedNameData: string,
): void {
  // just in case to prevent storing large strings in memory
  if (textToBytes(nameKey).length > 1000) {
    throw new Error("nameKey is too large");
  }

  // https://developer.apple.com/documentation/signinwithapple/incorporating-sign-in-with-apple-into-other-platforms#Handle-the-response
  const extracted = unmarshal(serializedNameData, mapOf(anyType)) as
    // oxlint-disable-next-line quality/no-unsafe-dictionary-type -- Go map[string]any from the Apple name document: its members are JSON values of any kind
    { [key: string]: unknown } | undefined;
  const name = extracted?.["name"];
  if (name !== undefined && name !== null && (typeof name !== "object" || Array.isArray(name))) {
    throw new Error("json: cannot unmarshal into Go struct");
  }
  // oxlint-disable-next-line quality/no-unsafe-dictionary-type -- Go map[string]any: the name object of Apple's document, read by key (its members are JSON values of any kind)
  const parts = (name ?? {}) as { [key: string]: unknown };

  const fullName = appleNamePart(parts["firstName"]) + " " + appleNamePart(parts["lastName"]);

  // truncate just in case to prevent storing large strings in memory
  const trimmed = bytesToText(textToBytes(fullName).subarray(0, 150)).trim();
  if (trimmed === "") {
    return;
  }

  // store (and remove)
  const store = e.app.store;
  store.set(nameKey, trimmed);
  setTimeout(() => store.remove(nameKey), appleNameLifetimeMs).unref();
}
