// Compares upstream's and iglo.base's responses to the same scenario request
// after normalization. The normalization rules are code, below; a later task
// that needs a new rule adds a key to `generatedKeys`, a function to `rules`
// or `unorderedObjects`, or a header to `comparedHeaders` in this file.
//
// What is compared:
//
// - the status code;
// - the headers in `comparedHeaders`, by value (or both absent);
// - the body, byte for byte, after generated values are replaced and the
//   members of unordered objects sorted (both below). iglo.base must
//   produce byte-identical JSON: member order, whitespace, string escaping,
//   number text and the text of `json` field values are part of the API
//   contract, whatever `fields` projects. When the bodies differ, a
//   structural diff reports where (see compareJson).
//
// Only API JSON responses are normalized: upstream's content-type is
// application/json and the request is not a file download (/api/files/...,
// whose bytes are the stored file's, whatever it contains). Every other body
// is compared byte for byte as it is.
//
// Generated values: a value upstream generates while serving the request
// (a new record's id, its created and updated timestamps, an auth token)
// differs from run to run, so it is compared by format only. When both
// bodies are JSON, a string is a generated value when
//
// - it sits at a key in `generatedKeys` (or one a function in `rules`
//   picks), has that key's format, is not in the starting data and is not
//   sent by the scenario in its URL or body; iglo.base's value at the same
//   place must have the same format and not be in the starting data or the
//   request either. Within one scenario the pairing must be consistent: an
//   upstream value always pairs with the same iglo.base value and the other
//   way around, so that equal values stay equal and different ones stay
//   different. Timestamps pair per key and record (the upstream object's
//   id) instead: upstream reads the clock once per autodate field, so a
//   new record's created and updated may be equal on one side and not on
//   the other, but each of them keeps its pairing across the responses
//   compared with the same Pairing (a write and its read-back), and an
//   `updated` must advance exactly where upstream's does (never move back). In the SDK suite (`new Pairing({ history: true })`) a step's value may also show an `updated` pair seen together before, as a realtime event or a batch's first item shows its record at an earlier moment. The one exception:
//   a record's `updated` that appears a second time in one response (a
//   batch's create and update of it) may pair again when the two writes
//   landed in the same millisecond on one server only, that is one side
//   repeats its previous value and the other side's is the same or a later
//   millisecond, at most 100 ms after its previous (one server saving a file between the two writes takes tens of ms) (`sameMillisecond`).
// - or it equals, as a whole JSON string, a value paired that way anywhere
//   in the scenario's responses (a relation to a new record's id).
//
// A token (key `token`) is the exception to pairing by value: it is decoded
// on both sides (`compareTokens`). The header and every claim except `exp`
// must be equal, `id` and `collectionId` paired like generated ids, `exp`
// within `tokenExpSlack` seconds (of the clock offset, if the two answer at different times); the signature is not compared. A `secret`
// (an ECDSA-signed Apple client secret) pairs by value like other values.
//
// Each paired value is replaced by the same placeholder on both sides
// before the byte comparison. Everything else compares exactly: ordinary
// request data (a title that looks like an id), values from the starting
// data (fixture IDs, stored timestamps) and values the scenario sends.
//
// Unordered objects: upstream encodes a Go map with json/v2 and, unless it
// asks for json.Deterministic, the member order changes from response to
// response. The objects a function in `unorderedObjects` picks have their
// members sorted by name on both sides before the byte comparison; each
// member keeps its bytes (and the whitespace around it).

import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

import { parseJson } from "@test/scenarios/json";
import type { JsonNode } from "@test/scenarios/json";
import type { ScenarioResponse } from "@test/scenarios/request";
import type { Scenario } from "@test/scenarios/scenario";
import type { JsonObject } from "@test/support/json";

// content-type and upstream's securityHeaders (apis/middlewares.go)
export const comparedHeaders = [
  "content-type",
  "x-xss-protection",
  "x-content-type-options",
  "x-frame-options",
  "cross-origin-opener-policy",
];

// What both servers start from: the scenario's prepared fixture copy.
export interface StartingData {
  // whether the text occurs in the starting databases
  contains(text: string): boolean;
}

// Reads the starting data from a pb_data directory that no server uses.
export function readStartingData(dataDir: string): StartingData {
  const bytes = Buffer.concat(
    ["data.db", "data.db-wal", "auxiliary.db", "auxiliary.db-wal"].flatMap((name) => {
      const path = join(dataDir, name);
      return existsSync(path) ? [readFileSync(path)] : [];
    }),
  );
  return { contains: (value) => bytes.indexOf(value) !== -1 };
}

export interface Format {
  name: string;
  pattern: RegExp;
  // values pair per slot (the key and the upstream record id of the
  // object holding them) instead of across the whole format: one slot's
  // upstream value always pairs with the same iglo.base value and back,
  // while values of different slots may be equal on one side and not on
  // the other
  perSlot?: boolean;
  // an auth or file token (a JWT upstream signs with HS256): the values are
  // not paired, the decoded tokens are compared instead (`compareTokens`)
  jwt?: boolean;
}

// formats of generated values
const id: Format = { name: "id", pattern: /^[a-z0-9]{15}$/ }; // core.GenerateDefaultRandomId
const jwtPattern = /^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/;
const token: Format = { name: "token", pattern: jwtPattern, jwt: true }; // JWT
// an Apple client secret: a JWT signed with ECDSA, so it differs per signing
// and pairs like any other generated value
const secret: Format = { name: "secret", pattern: jwtPattern };
// types.DateTime's JSON form. Paired per slot: upstream reads the clock
// once per autodate field, so a new record's created and updated can
// differ by a millisecond or more on either side, but a record's created
// (or updated) must stay the same across its write response and read-back.
const timestamp: Format = {
  name: "timestamp",
  pattern: /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}\.\d{3}Z$/,
  perSlot: true,
};
const random = (length: number): Format => ({
  name: `random${length}`,
  pattern: new RegExp(`^[A-Za-z0-9]{${length}}$`),
}); // security.RandomString
const challenge: Format = { name: "challenge", pattern: /^[A-Za-z0-9_-]{43}$/ }; // security.S256Challenge
// the fixture's auth username fields: a text field's autogeneratePattern
// such as `users[0-9]{5}` (core/field_text.go)
const autogeneratedUsername: Format = { name: "username", pattern: /^[a-z]+[0-9]{5}$/ };

// Keys whose values upstream generates, with their format.
export const generatedKeys = new Map<string, Format>([
  // records (core/record_model.go: id, autodate fields named as in new
  // collections), collections (core/collection_model.go), logs
  // (core/log_model.go)
  ["id", id],
  ["created", timestamp],
  ["updated", timestamp],
  // auth records of the fixture (a text field's autogeneratePattern)
  ["username", autogeneratedUsername],
  // auth responses (apis/record_helpers.go), file tokens (apis/file.go)
  ["token", token],
  // forms/apple_client_secret_create.go: a signed client secret (ECDSA, so
  // its signature differs per signing; its claims are checked by
  // test/differential/auth/oauth2-providers.test.ts)
  ["secret", secret],
  // apis/record_auth_with_oauth2.go: an access token's expiry in meta
  ["expiry", timestamp],
  // apis/record_auth_otp_request.go, apis/record_helpers.go (mfa)
  ["otpId", id],
  ["mfaId", id],
  // apis/record_auth_methods.go
  ["state", random(30)],
  ["codeVerifier", random(43)],
  ["codeChallenge", challenge],
  // apis/realtime.go (tools/subscriptions/client.go)
  ["clientId", random(40)],
]);

// What a rule sees of the scenario.
export interface Context {
  start: StartingData;
  // the scenario's request
  request: Pick<Scenario, "url" | "body" | "headers">;
}

// where a value is in a body
export interface Location {
  // e.g. ["items", 0, "id"]
  path: Array<string | number>;
  // the objects that contain it, innermost last
  parents: Array<Extract<JsonNode, { kind: "object" }>>;
  context: Context;
  // upstream's status code
  status: number;
}

// The format of a generated value expected at this location, if any.
export type Rule = (upstream: JsonNode, at: Location) => Format | undefined;

const atGeneratedKey: Rule = (_upstream, at) => {
  const key = at.path.at(-1);
  return typeof key === "string" ? generatedKeys.get(key) : undefined;
};

// apis/record_auth_methods.go: a provider's authURL (and its deprecated
// copy authUrl) carries the generated state and PKCE code challenge as
// query values. The URL is a generated value whose format is upstream's
// URL with exactly those two values left open, so everything else in it
// (the provider endpoint, client_id, scope, the parameter order) must
// match byte for byte.
const authMethodsURL: Rule = (upstream, at) => {
  const key = at.path.at(-1);
  if ((key !== "authURL" && key !== "authUrl") || upstream.kind !== "string") {
    return undefined;
  }
  const source = upstream.value
    .replaceAll(/[\\^$.*+?()[\]{}|/]/g, String.raw`\$&`)
    .replace(/((?:\\\?|&)state=)[A-Za-z0-9]{30}(?=&|$)/, "$1[A-Za-z0-9]{30}")
    .replace(/((?:\\\?|&)code_challenge=)[A-Za-z0-9_-]{43}(?=&|$)/, "$1[A-Za-z0-9_-]{43}");
  return { name: "authURL", pattern: new RegExp(`^${source}$`) };
};

// a literal text in a regular expression
function escapeRegExp(s: string): string {
  return s.replaceAll(/[\\^$.*+?()[\]{}|/]/g, String.raw`\$&`);
}

// tools/filesystem/file.go normalizeName: an uploaded file's stored name
// is its cleaned base name, "_", 10 random characters and its extension
// (a base name shorter than 3 characters gets 10 more random characters).
// The format is upstream's name with exactly those random parts left open,
// so the sanitized base, the extension and the length must match.
const generatedFileName: Rule = (upstream) => {
  if (upstream.kind !== "string") {
    return undefined;
  }
  const m = /^(.*)_[a-z0-9]{10}((?:\.[^/]*)?)$/.exec(upstream.value);
  if (m === null || (m[1] as string).includes("/")) {
    return undefined;
  }
  let base = escapeRegExp(m[1] as string);
  if (/^[a-z0-9]{10,12}$/.test(m[1] as string)) {
    // a short base name with its own random part
    base = escapeRegExp((m[1] as string).slice(0, -10)) + "[a-z0-9]{10}";
  }
  return {
    name: "file name",
    pattern: new RegExp(`^${base}_[a-z0-9]{10}${escapeRegExp(m[2] as string)}$`),
  };
};

// apis/batch.go: a file of a batch item is uploaded again under its
// normalized name, so the name holds two random parts.
const batchFileName: Rule = (upstream) => {
  if (upstream.kind !== "string") {
    return undefined;
  }
  const m = /^(.*)_[a-z0-9]{10}_[a-z0-9]{10}((?:\.[^/]*)?)$/.exec(upstream.value);
  if (m === null || (m[1] as string).includes("/")) {
    return undefined;
  }
  return {
    name: "batch file name",
    pattern: new RegExp(
      `^${escapeRegExp(m[1] as string)}_[a-z0-9]{10}_[a-z0-9]{10}${escapeRegExp(m[2] as string)}$`,
    ),
  };
};

// core/view.go: a view field cloned from a collection field gets the id
// "_clone_" + 4 random characters (security.PseudorandomString).
const viewCloneId: Rule = (upstream, at) =>
  at.path.at(-1) === "id" &&
  upstream.kind === "string" &&
  /^_clone_[A-Za-z0-9]{4}$/.test(upstream.value)
    ? { name: "view clone id", pattern: /^_clone_[A-Za-z0-9]{4}$/ }
    : undefined;

// core/view.go DryRunView: the temporary view collection is named
// "temp_view_" + 5 random characters, which shows in the sample records'
// collectionName and in the failed query of an error message. The format
// is upstream's text with exactly those parts left open.
const tempViewName: Rule = (upstream) => {
  if (upstream.kind !== "string" || !/temp_view_[A-Za-z0-9]{5}/.test(upstream.value)) {
    return undefined;
  }
  const source = escapeRegExp(upstream.value).replaceAll(
    /temp_view_[A-Za-z0-9]{5}/g,
    "temp_view_[A-Za-z0-9]{5}",
  );
  return { name: "temp view name", pattern: new RegExp(`^${source}$`) };
};

// ... and the temporary collection's id is "pbc_" + the crc32 checksum of
// that name (core/collection_model.go initDefaultId).
const tempViewId: Rule = (upstream, at) =>
  at.path.at(-1) === "collectionId" &&
  requestUrl(at.context)?.pathname === "/api/collections/meta/dry-run-view"
    ? { name: "temp view id", pattern: /^pbc_[0-9]+$/ }
    : undefined;

// apis/collection.go collectionScaffolds: the scaffolds' default index
// names end with a random collection id (core.DefaultIdAlphabet, 10
// characters). The format is upstream's index with that part left open.
const scaffoldIndex: Rule = (upstream, at) => {
  if (
    upstream.kind !== "string" ||
    requestUrl(at.context)?.pathname !== "/api/collections/meta/scaffolds" ||
    at.path.at(-2) !== "indexes"
  ) {
    return undefined;
  }
  const source = escapeRegExp(upstream.value).replaceAll(
    /(idx_[A-Za-z0-9_]+?_)[a-z0-9]{10}`/g,
    "$1[a-z0-9]{10}`",
  );
  return { name: "scaffold index", pattern: new RegExp(`^${source}$`) };
};

export const rules: Array<Rule> = [
  viewCloneId,
  tempViewName,
  tempViewId,
  scaffoldIndex,
  atGeneratedKey,
  authMethodsURL,
  batchFileName,
  generatedFileName,
];

// Whether upstream writes the object's members in a random order.
export type OrderRule = (object: JsonNode, at: Location) => boolean;

// `fields` on a successful response (tools/router/event.go JSON): picker.Pick
// decodes the whole response into map[string]any, so every object, the
// values of `json` fields included, is a map. Errors are written with
// json.Deterministic (tools/router/router.go) and never picked.
const pickedFields: OrderRule = (_object, at) =>
  at.status >= 200 && at.status <= 299 && !!requestUrl(at.context)?.searchParams.get("fields");

// `fields` in a batch item's URL (apis/batch.go): the item's body is picked.
const batchItemFields: OrderRule = (_object, at) => {
  const index = at.path[0];
  const { body } = at.context.request;
  if (
    at.status !== 200 ||
    typeof index !== "number" ||
    typeof body !== "string" ||
    requestUrl(at.context)?.pathname !== "/api/batch"
  ) {
    return false;
  }
  const item = (JSON.parse(body) as { requests?: Array<{ url?: string }> }).requests?.[index];
  return !!item?.url && new URL(item.url, "http://example.com").searchParams.has("fields");
};

// apis/health.go: `data` is a map[string]any.
const healthData: OrderRule = (_object, at) =>
  requestUrl(at.context)?.pathname === "/api/health" && at.path.join(".") === "data";

// apis/collection.go collectionScaffolds: the response is a
// map[string]*core.Collection.
const scaffolds: OrderRule = (_object, at) =>
  requestUrl(at.context)?.pathname === "/api/collections/meta/scaffolds" &&
  at.path.length === 0 &&
  at.status === 200;

// apis/record_auth_with_oauth2.go: the response's meta is a map[string]any,
// with the provider's raw user data in it
const oauth2Meta: OrderRule = (_object, at) =>
  (requestUrl(at.context)?.pathname.endsWith("/auth-with-oauth2") ?? false) &&
  at.path[0] === "meta";

export const unorderedObjects: Array<OrderRule> = [
  pickedFields,
  batchItemFields,
  healthData,
  scaffolds,
  oauth2Meta,
];

function requestUrl({ request }: Context): URL | undefined {
  try {
    return new URL(request.url, "http://example.com");
  } catch {
    return undefined;
  }
}

// Generated values paired so far in one scenario.
export class Pairing {
  // by format and value, the other side's value
  private readonly forward = new Map<string, string>();
  private readonly backward = new Map<string, string>();
  // by JSON string literal, the placeholder, per side
  readonly upstream = new Map<string, string>();
  readonly igloBase = new Map<string, string>();

  // slots seen in the response being compared, and for each slot the
  // latest pair, to tell a record written twice in one response
  private readonly seen = new Set<string>();
  private readonly last = new Map<string, { up: string; ig: string }>();

  readonly clockOffset: number;

  // every `updated` pair seen so far, by slot, if the Pairing keeps them
  private readonly history: Map<string, Array<{ up: string; ig: string }>> | undefined;

  // history: for the SDK suite, whose step values show records as they were
  // at an earlier moment (a realtime event, a batch's first item) after
  // later writes were paired. Such a value is accepted when exactly that
  // pair of `updated` values was seen together before; a new pair is checked
  // as any other. Everyone else keeps the strict rule.
  // clockOffset: whole seconds iglo.base's response is later than upstream's
  // (0 when the two answer the same request together; the round-trip suite
  // runs its legs one after the other); a token's `exp` is checked against it
  constructor(options: { history?: boolean; clockOffset?: number } = {}) {
    this.history = options.history === true ? new Map() : undefined;
    this.clockOffset = options.clockOffset ?? 0;
  }

  // called before the values of a new response are paired
  beginResponse(): void {
    this.seen.clear();
  }

  // false if either value is already paired with another one; slot is
  // where the value is, for a perSlot format
  // draws: the value is a record's `updated`, which a second write of the
  // record in the same response may draw again (see `sameMillisecond`)
  pair(format: Format, upstream: string, igloBase: string, slot = "", draws = false): boolean {
    const scope = format.perSlot === true ? `${format.name}:${slot}` : format.name;
    const up = `${scope}:${upstream}`;
    const ig = `${scope}:${igloBase}`;
    const previous = this.last.get(scope);
    if (
      draws &&
      this.history?.get(scope)?.some((p) => p.up === upstream && p.ig === igloBase) === true
    ) {
      return true;
    }
    const again = this.seen.has(scope);
    this.seen.add(scope);
    if (draws && again && previous && sameMillisecond(previous, upstream, igloBase)) {
      const oldIg = this.forward.get(up);
      if (oldIg !== undefined) {
        this.backward.delete(oldIg);
      }
      const oldUp = this.backward.get(ig);
      if (oldUp !== undefined) {
        this.forward.delete(oldUp);
      }
      this.forward.delete(up);
      this.backward.delete(ig);
    }
    // an `updated` never moves back on either side
    if (
      draws &&
      previous &&
      (movesBack(previous.up, upstream) || movesBack(previous.ig, igloBase))
    ) {
      return false;
    }
    const ok = this.pairNew(format, upstream, igloBase, up, ig);
    if (ok) {
      if (draws && this.history) {
        const list = this.history.get(scope) ?? [];
        list.push({ up: upstream, ig: igloBase });
        this.history.set(scope, list);
      }
      this.last.set(scope, { up: upstream, ig: igloBase });
    }
    return ok;
  }

  private pairNew(format: Format, upstream: string, igloBase: string, up: string, ig: string) {
    const known = this.forward.get(up);
    if (known !== undefined || this.backward.has(ig)) {
      return known === ig;
    }
    this.forward.set(up, ig);
    this.backward.set(ig, up);
    if (format.perSlot === true) {
      // one placeholder for the format: values of different slots may be
      // equal on one side only
      const placeholder = JSON.stringify(`<generated ${format.name}>`);
      this.upstream.set(JSON.stringify(upstream), placeholder);
      this.igloBase.set(JSON.stringify(igloBase), placeholder);
      return true;
    }
    const placeholder = JSON.stringify(`<generated ${format.name} ${this.forward.size}>`);
    this.upstream.set(JSON.stringify(upstream), placeholder);
    this.igloBase.set(JSON.stringify(igloBase), placeholder);
    return true;
  }
}

// The differences between the two responses, one line each.
export function compareResponses(
  upstream: ScenarioResponse,
  igloBase: ScenarioResponse,
  context: Context,
  pairing = new Pairing(),
): Array<string> {
  const differences: Array<string> = [];
  pairing.beginResponse();
  if (upstream.status !== igloBase.status) {
    differences.push(`status: upstream ${upstream.status}, iglo.base ${igloBase.status}`);
  }
  for (const name of comparedHeaders) {
    const up = upstream.headers.get(name);
    const ig = igloBase.headers.get(name);
    if (up !== ig) {
      differences.push(`header ${name}: upstream ${show(up)}, iglo.base ${show(ig)}`);
    }
  }

  if (!isApiJson(upstream, context)) {
    if (!Buffer.from(upstream.body).equals(Buffer.from(igloBase.body))) {
      differences.push(
        `body: upstream ${show(text(upstream.body))}, iglo.base ${show(text(igloBase.body))}`,
      );
    }
    return differences;
  }

  // New collection defaults differ. Existing fixture collections keep their legacy templates.
  const normalizeTemplates = (body: Uint8Array) => {
    const raw = utf8Text(body);
    return context.request.url.startsWith("/api/collections")
      ? raw?.replaceAll("{APP_URL}/_/#/auth/confirm-", "{APP_URL}/auth/confirm-")
      : raw;
  };
  const upText = normalizeTemplates(upstream.body);
  const igText = normalizeTemplates(igloBase.body);
  const upJson = upText === undefined ? undefined : tryParse(upText);
  const igJson = igText === undefined ? undefined : tryParse(igText);
  if (upJson && igJson) {
    const root: Location = { path: [], parents: [], context, status: upstream.status };
    pairGenerated(upJson, igJson, root, pairing, differences);
    const upNormal = normalizeBody(upJson, upText as string, root, pairing.upstream);
    const igNormal = normalizeBody(igJson, igText as string, root, pairing.igloBase);
    if (upNormal !== igNormal) {
      const before = differences.length;
      compareJson(parseJson(upNormal), parseJson(igNormal), [], differences);
      if (differences.length === before) {
        differences.push(formattingDifference(upNormal, igNormal));
      }
    }
  } else if (upJson || igJson) {
    differences.push(
      `body: upstream ${upJson ? "is" : "is not"} JSON, iglo.base ${igJson ? "is" : "is not"}`,
    );
  } else if (!Buffer.from(upstream.body).equals(Buffer.from(igloBase.body))) {
    differences.push(
      `body: upstream ${show(text(upstream.body))}, iglo.base ${show(text(igloBase.body))}`,
    );
  }
  return differences;
}

// Finds the generated values in upstream's body and pairs each with
// iglo.base's value at the same place.
function pairGenerated(
  up: JsonNode,
  ig: JsonNode,
  at: Location,
  pairing: Pairing,
  differences: Array<string>,
): void {
  if (up.kind === "string") {
    const format = rules.reduce<Format | undefined>(
      (found, rule) => found ?? rule(up, at),
      undefined,
    );
    if (!format || !isGenerated(format, up.value, at.context)) {
      return;
    }
    const differ = (detail: string) =>
      differences.push(`${where(at.path)}: ${detail}: upstream ${up.raw}, iglo.base ${ig.raw}`);
    if (format.jwt === true && ig.kind === "string" && format.pattern.test(ig.value)) {
      const problem = compareTokens(up.value, ig.value, pairing, at.context);
      if (problem) {
        differ(problem);
      } else {
        const placeholder = JSON.stringify(`<generated ${format.name}>`);
        pairing.upstream.set(up.raw, placeholder);
        pairing.igloBase.set(ig.raw, placeholder);
      }
    } else if (ig.kind !== "string" || !format.pattern.test(ig.value)) {
      differ(`not both ${format.name}s`);
    } else if (!isGenerated(format, ig.value, at.context)) {
      differ(`generated ${format.name} expected, iglo.base's is in the starting data or request`);
    } else if (
      !pairing.pair(
        format,
        up.value,
        ig.value,
        slotOf(at),
        format === timestamp && at.path.at(-1) === "updated",
      )
    ) {
      differ(`${format.name}s not paired consistently`);
    }
  } else if (up.kind === "array" && ig.kind === "array") {
    up.items.forEach((item, i) => {
      const other = ig.items[i];
      if (other) {
        pairGenerated(item, other, { ...at, path: [...at.path, i] }, pairing, differences);
      }
    });
  } else if (up.kind === "object" && ig.kind === "object") {
    for (const [name, value] of up.entries) {
      const other = ig.entries.find(([n]) => n === name)?.[1];
      if (other) {
        pairGenerated(value, other, member(at, up, name), pairing, differences);
      }
    }
  }
}

// Upstream's token `exp` is whole seconds of the clock: two sign-ins in one
// second get equal tokens there and not here, and the other way round. The two
// servers also answer one request a moment apart, so the clock second can
// change between them. `exp` may therefore differ by at most this many
// seconds (the second boundary, plus the latency between the two requests).
export const tokenExpSlack = 3;

function decodeToken(value: string): { header: unknown; claims: JsonObject } | undefined {
  try {
    const [header, claims] = value
      .split(".")
      .slice(0, 2)
      .map((part) => {
        const json = Buffer.from(part, "base64url").toString("utf8");
        return JSON.parse(json) as unknown;
      });
    if (typeof claims !== "object" || claims === null || Array.isArray(claims)) {
      return undefined;
    }
    return { header, claims: claims as JsonObject };
  } catch {
    return undefined;
  }
}

// A token upstream issues varies in `exp` only: its header and its other
// claims (id, type, collectionId, refreshable) are fixed for a request. The
// header and every claim except `exp` must be equal; `id` and `collectionId`
// may differ only as a generated id paired with the other side's. The
// signature is not compared. Returns the difference, if any.
function compareTokens(
  upstream: string,
  igloBase: string,
  pairing: Pairing,
  context: Context,
): string | undefined {
  const up = decodeToken(upstream);
  const ig = decodeToken(igloBase);
  if (!up || !ig) {
    return "token is not a decodable JWT";
  }
  if (JSON.stringify(up.header) !== JSON.stringify(ig.header)) {
    return `token header differs: upstream ${JSON.stringify(up.header)}, iglo.base ${JSON.stringify(ig.header)}`;
  }
  const names = new Set([...Object.keys(up.claims), ...Object.keys(ig.claims)]);
  for (const name of names) {
    const a = up.claims[name];
    const b = ig.claims[name];
    if (name === "exp") {
      if (
        typeof a !== "number" ||
        typeof b !== "number" ||
        !Number.isInteger(a) ||
        !Number.isInteger(b) ||
        Math.abs(b - a - pairing.clockOffset) > tokenExpSlack
      ) {
        return `token claim exp differs by more than ${tokenExpSlack} s: upstream ${JSON.stringify(a)}, iglo.base ${JSON.stringify(b)}`;
      }
    } else if (JSON.stringify(a) === JSON.stringify(b)) {
      continue;
    } else if (
      (name === "id" || name === "collectionId") &&
      typeof a === "string" &&
      typeof b === "string" &&
      isGenerated(id, a, context) &&
      isGenerated(id, b, context)
    ) {
      if (!pairing.pair(id, a, b)) {
        return `token claim ${name} not paired consistently: upstream ${JSON.stringify(a)}, iglo.base ${JSON.stringify(b)}`;
      }
    } else {
      return `token claim ${name} differs: upstream ${JSON.stringify(a)}, iglo.base ${JSON.stringify(b)}`;
    }
  }
  return undefined;
}

// Two writes of one record (a batch's create and update of it) can land in
// the same millisecond. Then upstream's two `updated` values are equal and
// iglo.base's differ, or the other way around, as upstream itself varies
// between runs. A record's `updated` that appears a second time in one
// response is paired again only then: one side repeats its previous value
// and the other side's value is the same millisecond or at most
// `sameMillisecondSlack` later. A value that is earlier, further apart or
// differs on both sides stays bound to its earlier pairing.
const sameMillisecondSlack = 100;

function ms(value: string): number {
  return Date.parse(value.replace(" ", "T"));
}

function movesBack(before: string, after: string): boolean {
  return ms(after) < ms(before);
}

function later(before: string, after: string): boolean {
  const gap = ms(after) - ms(before);
  return gap >= 0 && gap <= sameMillisecondSlack;
}

function sameMillisecond(previous: { up: string; ig: string }, up: string, ig: string): boolean {
  return (
    (up === previous.up && ig !== previous.ig && later(previous.ig, ig)) ||
    (ig === previous.ig && up !== previous.up && later(previous.up, up))
  );
}

// the key of a value and the id of the upstream object holding it (the
// record it belongs to), if it has one
function slotOf(at: Location): string {
  const parent = at.parents.at(-1);
  const recordId = parent?.entries.find(([name]) => name === "id")?.[1];
  return JSON.stringify([at.path.at(-1), recordId?.kind === "string" ? recordId.value : null]);
}

function isGenerated(format: Format, value: string, context: Context): boolean {
  return format.pattern.test(value) && !context.start.contains(value) && !sent(value, context);
}

// POST /api/sql: its `execTime` is how long the query took in milliseconds,
// an int64 (apis/sql.go: time.Since(now).Milliseconds()) that differs between
// two runs of one server too, so a non-negative integer compares as any other
// one; a fraction, a negative number or a string stays a difference
function isMillisecondCount(value: JsonNode): boolean {
  return value.kind === "number" && /^\d+$/.test(value.raw);
}

function isSqlRun(context: Context): boolean {
  return requestUrl(context)?.pathname === "/api/sql";
}

// whether upstream's response is API JSON that may carry generated values
function isApiJson(upstream: ScenarioResponse, context: Context): boolean {
  const type = upstream.headers.get("content-type") ?? "";
  if (!/^application\/json\b/i.test(type)) {
    return false;
  }
  return !isFileDownload(context);
}

// GET/HEAD /api/files/{collection}/{record}/{filename} (apis/file.go); the
// file token endpoint, POST /api/files/token, answers API JSON
function isFileDownload(context: Context): boolean {
  const path = requestUrl(context)?.pathname ?? "";
  return /^\/api\/files\/[^/]+\/[^/]+\/[^/]+$/.test(path);
}

// whether the scenario's request carries the value: in the URL (raw or
// percent-decoded) or the raw body, or decoded from the body as upstream
// reads it (tools/router/unmarshal_request_data.go): a JSON string, a
// urlencoded form name or value, or a multipart part's text, including the
// strings of a JSON part such as @jsonPayload
function sent(value: string, { request }: Context): boolean {
  let url = request.url;
  try {
    url += `\n${decodeURIComponent(request.url)}`;
  } catch {
    // not percent-decodable: the raw URL is enough
  }
  const body =
    typeof request.body === "string" ? request.body : new TextDecoder().decode(request.body);
  return url.includes(value) || body.includes(value) || bodyStrings(body, request).has(value);
}

function bodyStrings(body: string, request: Context["request"]): Set<string> {
  const found = jsonStrings(body);
  const type = requestHeader(request, "content-type") ?? "";
  if (/^application\/x-www-form-urlencoded\b/i.test(type)) {
    for (const [name, v] of new URLSearchParams(body)) {
      found.add(name);
      found.add(v);
    }
  }
  const boundary = /^multipart\/form-data\b.*?;\s*boundary="?([^";]+)"?/i.exec(type)?.[1];
  if (boundary) {
    for (const part of body.split(`--${boundary}`)) {
      const split = part.indexOf("\r\n\r\n");
      if (split === -1) {
        continue;
      }
      const name = /\bname="([^"]*)"/.exec(part.slice(0, split))?.[1];
      const content = part.slice(split + 4).replace(/\r\n$/, "");
      if (name !== undefined) {
        found.add(name);
      }
      found.add(content);
      for (const s of jsonStrings(content)) {
        found.add(s);
      }
    }
  }
  return found;
}

function requestHeader(request: Context["request"], name: string): string | undefined {
  const entry = Object.entries(request.headers ?? {}).find(([key]) => key.toLowerCase() === name);
  return entry?.[1];
}

// the decoded string values (and member names) of a JSON text, if it is JSON
function jsonStrings(json: string): Set<string> {
  const found = new Set<string>();
  const node = json === "" ? undefined : tryParse(json);
  const walk = (n: JsonNode): void => {
    if (n.kind === "string") {
      found.add(n.value);
    } else if (n.kind === "array") {
      n.items.forEach(walk);
    } else if (n.kind === "object") {
      for (const [name, v] of n.entries) {
        found.add(name);
        walk(v);
      }
    }
  };
  if (node) {
    walk(node);
  }
  return found;
}

function member(at: Location, object: JsonNode & { kind: "object" }, name: string): Location {
  return { ...at, path: [...at.path, name], parents: [...at.parents, object] };
}

function end(node: JsonNode): number {
  return node.start + node.raw.length;
}

// The whole body text, normalized: the bytes before and after the root value
// stay as they are.
function normalizeBody(
  root: JsonNode,
  json: string,
  at: Location,
  replace: Map<string, string>,
): string {
  return json.slice(0, root.start) + normalize(root, json, at, replace) + json.slice(end(root));
}

// The body text with paired generated values replaced by their placeholder
// (`replace`, by JSON string literal) and the members of unordered objects
// sorted by name. Every other byte, whitespace included, stays.
function normalize(
  node: JsonNode,
  json: string,
  at: Location,
  replace: Map<string, string>,
): string {
  if (node.kind === "string") {
    return replace.get(node.raw) ?? node.raw;
  }
  if (node.kind === "array") {
    let out = "";
    let pos = node.start;
    node.items.forEach((item, i) => {
      out +=
        json.slice(pos, item.start) +
        normalize(item, json, { ...at, path: [...at.path, i] }, replace);
      pos = end(item);
    });
    return out + json.slice(pos, end(node));
  }
  if (node.kind !== "object" || node.entries.length === 0) {
    return node.raw;
  }
  // each member from just after the `{` or `,` before it to the end of its
  // value, and the separators between members
  const members: Array<{ name: string; text: string }> = [];
  const separators: Array<string> = [];
  let pos = node.start + 1;
  for (const [name, value] of node.entries) {
    if (members.length > 0) {
      const next = json.indexOf(",", pos) + 1;
      separators.push(json.slice(pos, next));
      pos = next;
    }
    const inner =
      name === "execTime" && isMillisecondCount(value) && isSqlRun(at.context)
        ? "0"
        : normalize(value, json, member(at, node, name), replace);
    members.push({ name, text: json.slice(pos, value.start) + inner });
    pos = end(value);
  }
  if (unorderedObjects.some((rule) => rule(node, at))) {
    members.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  }
  const body = members.map((m, i) => (i === 0 ? "" : separators[i - 1]) + m.text).join("");
  return `{${body}${json.slice(pos, end(node))}`;
}

// Reports where two JSON values differ: kinds; literals and numbers by
// their exact text; strings by their decoded value; arrays item by item;
// objects by their member names, in order, then member by member.
export function compareJson(
  up: JsonNode,
  ig: JsonNode,
  path: Array<string | number>,
  differences: Array<string>,
): void {
  const differ = (detail: string) =>
    differences.push(`${where(path)}: ${detail}: upstream ${up.raw}, iglo.base ${ig.raw}`);
  if (up.kind !== ig.kind) {
    differ("different kinds");
  } else if (up.kind === "string" && ig.kind === "string") {
    if (up.value !== ig.value) {
      differ("different strings");
    }
  } else if (up.kind === "array" && ig.kind === "array") {
    if (up.items.length !== ig.items.length) {
      differ(`${up.items.length} items vs ${ig.items.length}`);
      return;
    }
    up.items.forEach((item, i) => {
      compareJson(item, ig.items[i] as JsonNode, [...path, i], differences);
    });
  } else if (up.kind === "object" && ig.kind === "object") {
    const upNames = up.entries.map(([name]) => name);
    const igNames = ig.entries.map(([name]) => name);
    if (upNames.join("\0") !== igNames.join("\0")) {
      differ(`members [${upNames.join(", ")}] vs [${igNames.join(", ")}]`);
      return;
    }
    up.entries.forEach(([name, value], i) => {
      compareJson(value, (ig.entries[i] as [string, JsonNode])[1], [...path, name], differences);
    });
  } else if (up.raw !== ig.raw) {
    differ("different values");
  }
}

// The same JSON value written differently (whitespace, string escaping):
// the first differing place in the normalized bodies.
function formattingDifference(up: string, ig: string): string {
  let i = 0;
  while (i < up.length && up[i] === ig[i]) {
    i++;
  }
  const from = Math.max(0, i - 20);
  return (
    `body: same JSON, different bytes at character ${i}: ` +
    `upstream ${show(up.slice(from, i + 20))}, iglo.base ${show(ig.slice(from, i + 20))}`
  );
}

function where(path: Array<string | number>): string {
  return path.length === 0 ? "body" : `body ${path.join(".")}`;
}

const utf8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

function utf8Text(body: Uint8Array): string | undefined {
  try {
    return utf8.decode(body);
  } catch {
    return undefined;
  }
}

function tryParse(json: string): JsonNode | undefined {
  try {
    return parseJson(json);
  } catch {
    return undefined;
  }
}

function text(body: Uint8Array): string {
  return new TextDecoder().decode(body);
}

function show(value: string | null): string {
  return value === null ? "(absent)" : JSON.stringify(value);
}
