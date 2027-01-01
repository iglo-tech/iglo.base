// Upstream: apis/batch.go, with core/event_request_batch.go (InternalRequest)
//
// A batch has two phases (D28). Everything asynchronous runs first: reading
// and binding the body, the uploaded files' first bytes (the form spills to
// temporary files, D27, removed by the router when the request ends), each
// item's request and RequestInfo, and with S3 enabled the upload of the files
// (src/files/pre-upload.ts). Then one transaction runs the items
// synchronously on its app, through the record handlers' single implementation
// (src/apis/record-crud.ts) with txRecordIO. Once it ended the files no record
// refers to are deleted, and the file steps that follow the commit are waited
// for, as upstream's runAfterFuncs run before the response. A failure of those
// steps fails the request, as it does upstream; the commit stands.
//
// The OnBatchRequest hook is not ported (no extension surface): its default
// action runs directly. The rate limit rules (`<collection>:<action>`) are
// checked by the record handlers; an item's request has no mux pattern, so
// its limiters are not the routes'.
//
// Upstream runs the items recursively (each in the previous one's
// optFinalizer) and in a goroutine that the timeout abandons. Here they run
// in a loop:
//   - an error that is not an ApiError passes through the previous item's
//     optFinalizer upstream, which makes it a 500, so only the first item
//     gets ToApiError's 400 (failItem);
//   - the deadline is checked after each item, so a batch past it rolls back
//     with upstream's error, but late; a client that goes away is not noticed
//     while the batch runs (04-api-compatibility.md, Deliberate differences);
//   - a Go panic inside an item ends its goroutine and upstream answers with
//     the timeout error once the deadline passes; a throw here answers
//     the same at once.
//
// Each item is sent through a multipart request upstream, with its regular
// fields as `@jsonPayload` and the outer files as new parts. The result is
// kept without the bytes: the payload text is still marshaled and bound as
// the form value it is (with the URL's query values, as Request.Form holds
// them), and a file is named again from its normalized name. A key of a file
// replaces the same key in the regular fields.

import type { App } from "@/app/app";
import type { Collection } from "@/collections/collection-model";
import {
  RequestEvent,
  RequestEventKeyInfoContext,
  RequestInfoContextBatch,
  snakecase,
} from "@/app/event-request";
import type { RequestInfo } from "@/app/event-request";
import {
  collectResult,
  recordCreate,
  recordDelete,
  recordUpdate,
  txRecordIO,
} from "@/apis/record-crud";
import type { HandlerStep, RecordIO } from "@/apis/record-crud";
import { firstApiError } from "@/apis/record-helpers";
import { findCachedCollectionByNameOrId } from "@/collections/collection-query";
import { joinErrors } from "@/collections/view";
import { runInTransaction } from "@/db/tx";
import type { FileField } from "@/fields/file";
import { FieldTypeFile } from "@/fields/file";
import { preUploadFiles, resolveIdModifier } from "@/files/pre-upload";
import type { UploadTarget } from "@/files/pre-upload";
import { checkRecordRateLimit, recordAdmissionKey } from "@/middlewares/rate-limit";
import { applyBodyLimit } from "@/middlewares/body-limit";
import { DefaultBodyLimitMiddlewareId } from "@/middlewares/middlewares";
import { findRecordById } from "@/records/record-query";
import { runSync } from "@/records/record-save";
import { newInternalServerError, toApiError } from "@/server/error";
import type { ApiError, SafeErrorData } from "@/server/error";
import type { RouterGroup } from "@/server/group";
import type { HandlerResult } from "@/server/handler";
import { setOwn } from "@/server/json-decode";
import { Form } from "@/server/multipart";
import { HttpRequest } from "@/server/request";
import type { Values } from "@/server/request";
import { bytesReader, RereadableReadCloser } from "@/server/rereadable-read-closer";
import { ResponseWriter } from "@/server/router";
import {
  JSONPayloadKey,
  pointerTo,
  sliceOf,
  structOf,
  unmarshalRequestData,
} from "@/server/unmarshal-request-data";
import type { MapRef, StructField } from "@/server/unmarshal-request-data";
import { NewFileFromMultipart } from "@/tools/filesystem/file";
import type { File } from "@/tools/filesystem/file";
import { pseudorandomString } from "@/tools/security/random";
import { toString } from "@/tools/types/cast";
import { marshal } from "@/tools/types/go-json";
import type { JSONMarshaler } from "@/tools/types/go-json";
import { Errors } from "@/validation/error";
import { In } from "@/validation/in";
import { Length } from "@/validation/length";
import { Required } from "@/validation/required";
import { Field as ValidatedField, ValidateStruct } from "@/validation/struct";

export function bindBatchApi(_app: App, rg: RouterGroup<RequestEvent>): void {
  const sub = rg.group("/batch");
  sub.POST("", batchTransaction).unbind(DefaultBodyLimitMiddlewareId); // the body limit is inlined
}

// a JSON value as the request's JSON gives it, and a JSON object (Go's map[string]any)
type JsonValue = string | number | boolean | null | Array<JsonValue> | JsonObject;
type JsonObject = { [key: string]: JsonValue };

// the batch form as bindBody fills it
type BatchForm = { Requests?: Array<JsonObject | null> };

function isPlainObject(value: unknown): value is JsonObject {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

const tags = (name: string) => ({ form: name, json: name });

const internalRequestFields: Array<StructField> = [
  // map[string]any and map[string]string, checked by internalRequestOf
  { name: "Body", type: "any", tags: tags("body") },
  { name: "Headers", type: "any", tags: tags("headers") },
  { name: "Method", type: "string", tags: tags("method") },
  { name: "URL", type: "string", tags: tags("url") },
];

const batchRequestsFormType = structOf([
  {
    name: "Requests",
    type: sliceOf(pointerTo(structOf(internalRequestFields))),
    tags: tags("requests"),
  },
]);

// core.InternalRequest
export class InternalRequest {
  // the files uploaded for this item, by their key
  readonly files = new Map<string, Array<File>>();

  constructor(
    // oxlint-disable-next-line quality/no-unsafe-dictionary-type -- the item's body is a Go map[string]any: the request's JSON, or (setItemBody) an OAuth2 record payload; both are passed to marshal and the record handlers as they are
    public body: Record<string, unknown>,
    readonly headers: Record<string, string>,
    readonly method: string,
    readonly url: string,
  ) {}

  validate(): Error | null {
    return ValidateStruct(
      ValidatedField("method", this.method, Required, In("GET", "POST", "PUT", "PATCH", "DELETE")),
      ValidatedField("url", this.url, Required, Length(0, 2000)),
    );
  }
}

// the struct bound from JSON as InternalRequest, or an error for what its
// map fields cannot hold
function internalRequestOf(raw: JsonObject): InternalRequest {
  const body = raw["Body"] ?? {};
  if (!isPlainObject(body)) {
    throw new Error("json: cannot unmarshal into Go map[string]any");
  }

  const headers: Record<string, string> = {};
  const rawHeaders = raw["Headers"] ?? {};
  if (!isPlainObject(rawHeaders)) {
    throw new Error("json: cannot unmarshal into Go map[string]string");
  }
  for (const [k, v] of Object.entries(rawHeaders)) {
    if (v !== null && typeof v !== "string") {
      throw new Error("json: cannot unmarshal into Go string");
    }
    setOwn(headers, k, v ?? "");
  }

  return new InternalRequest(body, headers, toString(raw["Method"]), toString(raw["URL"]));
}

// a file key of an item: "requests.N.field" or "requests[N].field"
const fileKeyRegex = /^requests(?:\.(0|[1-9][0-9]*)|\[(0|[1-9][0-9]*)\])\.([^]*)$/;

async function loadUploadedFiles(
  e: RequestEvent,
  requests: ReadonlyArray<InternalRequest | null>,
): Promise<void> {
  for (const [key, headers] of e.request.multipartForm?.file ?? []) {
    const match = fileKeyRegex.exec(key);
    const ir = match === null ? undefined : requests[Number(match[1] ?? match[2])];
    if (match === null || ir === undefined || ir === null) {
      continue;
    }

    const resultKey = match[3] as string;
    delete ir.body[resultKey];

    const files = ir.files.get(resultKey) ?? [];
    ir.files.set(resultKey, files);
    for (const fh of headers) {
      // the item's part is named after the normalized name of the outer one
      const outer = await NewFileFromMultipart(fh);
      files.push(
        await NewFileFromMultipart({
          filename: outer.name,
          size: fh.size,
          content: fh.content,
          tmpfile: fh.tmpfile,
          tmpoff: fh.tmpoff,
        }),
      );
    }
  }
}

// NB! When the request is submitted as multipart/form-data,
// the regular fields data is expected to be submitted as serialized
// json under the @jsonPayload field and file keys need to follow the
// pattern "requests.N.fileField" or  requests[N].fileField.
async function batchTransaction(e: RequestEvent): Promise<HandlerResult> {
  const settings = e.app.settings.Batch;
  const maxRequests = Number(settings.MaxRequests);
  if (!settings.Enabled || maxRequests <= 0) {
    return e.forbiddenError("Batch requests are not allowed.", null);
  }

  let txTimeoutSeconds = Number(settings.Timeout);
  if (txTimeoutSeconds <= 0) {
    txTimeoutSeconds = 3; // for now always limit
  }

  let maxBodySize = BigInt(settings.MaxBodySize);
  if (maxBodySize <= 0) {
    maxBodySize = 128n << 20n;
  }

  const limitErr = applyBodyLimit(e, maxBodySize);
  if (limitErr) {
    return limitErr;
  }

  // load base requests data
  const form: BatchForm = {};
  const bindErr = await e.bindBody(form, batchRequestsFormType);
  if (bindErr) {
    return e.badRequestError("Failed to read the submitted batch data.", bindErr);
  }

  let requests: Array<InternalRequest | null>;
  try {
    requests = (form["Requests"] ?? []).map((raw) =>
      raw === null ? null : internalRequestOf(raw),
    );
  } catch (error) {
    return e.badRequestError("Failed to read the submitted batch data.", error);
  }

  // load uploaded files into each request item
  // note: expects the files to be under "requests.N.fileField" or "requests[N].fileField" format
  // 		 (the other regular fields must be put under `@jsonPayload` as serialized json)
  if ((e.request.headers.get("Content-Type") ?? "").startsWith("multipart/form-data")) {
    try {
      await loadUploadedFiles(e, requests);
    } catch (error) {
      return e.badRequestError("Failed to read the submitted batch files data.", error);
    }
  }

  // a null item: Go's nil pointer panic in the form validation
  if (requests.length <= maxRequests && requests.includes(null)) {
    return e.internalServerError("", new Error("batch request item is null"));
  }

  // validate batch request form
  const validationErr = ValidateStruct(
    ValidatedField("requests", requests, Required, Length(0, maxRequests)),
  );
  if (validationErr !== null) {
    return e.badRequestError("Invalid batch request data.", validationErr);
  }

  if (e.app.databases.webhooks && !(await e.app.databases.webhooks.allow("onBatchRequest"))) {
    return e.forbiddenError("", null);
  }
  const items: Array<PreparedItem> = [];
  for (const ir of requests) {
    items.push(await prepareItem(e, ir as InternalRequest));
  }

  if (e.app.databases.webhooks) {
    for (const item of items) {
      const error = await preflight(e, item);
      if (error) {
        return error;
      }
    }
  }

  // S3 may take longer than the server's idle timeout to answer
  if (e.app.settings.S3.Enabled) {
    e.response.disableTimeout();
  }

  const uploads = await preUploadFiles(e.app, uploadTargets(e, items));
  const afterTransaction: Array<Promise<void>> = [];

  let results: BatchResults;
  try {
    results = processBatch({ ...e.app, afterTransaction }, e, items, txTimeoutSeconds);
  } catch (error) {
    await Promise.allSettled(afterTransaction);
    await uploads.finish(false);
    return firstApiError(error, e.badRequestError("Batch transaction failed.", error));
  }

  await uploads.finish(true);

  const failures = (await Promise.allSettled(afterTransaction)).flatMap((r) =>
    r.status === "rejected" ? [r.reason as unknown] : [],
  );
  if (failures.length > 0) {
    const err = joinErrors(failures);
    return firstApiError(err, e.badRequestError("Batch transaction failed.", err));
  }

  return e.json(200, results);
}

// the files a batch stores before its transaction opens
function uploadTargets(e: RequestEvent, items: ReadonlyArray<PreparedItem>): Array<UploadTarget> {
  const targets: Array<UploadTarget> = [];
  let afterDelete = false;

  for (const item of items) {
    const { action, ir, request, requestInfo } = item;
    if (action?.handler === recordDelete) {
      afterDelete = true;
    }
    if (
      action === null ||
      action.handler === recordDelete ||
      ir.files.size === 0 ||
      request === null ||
      requestInfo instanceof Error
    ) {
      continue;
    }

    let collection: Collection;
    try {
      collection = findCachedCollectionByNameOrId(e.app, action.collection);
    } catch {
      continue; // the item fails
    }
    if (collection.isView()) {
      continue; // the item fails
    }

    // an item only superusers may run
    const rules = action.upsert
      ? [collection.createRule, collection.updateRule]
      : action.handler === recordUpdate
        ? [collection.updateRule]
        : [collection.createRule];
    if (!requestInfo.hasSuperuserAuth() && rules.every((rule) => rule === null)) {
      continue;
    }

    const files: Array<File> = [];
    for (const field of collection.fields) {
      if (field.type() !== FieldTypeFile) {
        continue;
      }
      const name = field.getName();
      for (const key of [name, "+" + name, name + "+"]) {
        for (const file of ir.files.get(key) ?? []) {
          if ((field as FileField).allowsSize(file.size)) {
            files.push(file);
          }
        }
      }
    }

    let recordId = action.id;
    if (action.handler === recordCreate && requestInfo.body !== null) {
      requestInfo.body = resolveIdModifier(collection, requestInfo.body);
      recordId = toString(requestInfo.body["id"]);
    }

    // A PUT looks for a record to update only under "id", and an earlier
    // delete, or its cascade, may free the id.
    const mustBeNew =
      action.handler === recordCreate && !afterDelete && !(action.upsert && upsertId(ir) !== "");
    targets.push({
      collection,
      recordId,
      mustBeNew,
      superuser: requestInfo.hasSuperuserAuth(),
      files,
    });
  }

  return targets;
}

// -------------------------------------------------------------------
// phase 1: an item's request

type HandlerFactory = (e: RequestEvent, io: RecordIO) => HandlerStep;

// a valid batch action
interface BatchAction {
  upsert: boolean;
  handler: HandlerFactory;
  collection: string;
  id: string;
  query: string;
}

// ValidBatchActions: Go's `.` is every character but "\n"
//
// Note: when adding new routes make sure that their middlewares are inlined!
const validBatchActions: ReadonlyArray<[RegExp, boolean, HandlerFactory]> = [
  // "upsert" handler
  [
    /^PUT \/api\/collections\/(?<collection>[^/?]+)\/records(?<query>\?[^\n]*)?$/,
    true,
    recordCreate,
  ],
  [/^POST \/api\/collections\/(?<collection>[^/?]+)\/records(\?[^\n]*)?$/, false, recordCreate],
  [
    /^PATCH \/api\/collections\/(?<collection>[^/?]+)\/records\/(?<id>[^/?]+)(\?[^\n]*)?$/,
    false,
    recordUpdate,
  ],
  [
    /^DELETE \/api\/collections\/(?<collection>[^/?]+)\/records\/(?<id>[^/?]+)(\?[^\n]*)?$/,
    false,
    recordDelete,
  ],
];

function findBatchAction(ir: InternalRequest): BatchAction | null {
  const full = ir.method.toUpperCase() + " " + ir.url;

  for (const [re, upsert, handler] of validBatchActions) {
    const groups = re.exec(full)?.groups;
    if (groups !== undefined) {
      return {
        upsert,
        handler,
        collection: groups["collection"] as string,
        id: groups["id"] ?? "",
        query: groups["query"] ?? "",
      };
    }
  }

  return null;
}

const invalidEscapeRegex = /%(?![0-9a-fA-F]{2})/;

// the query of a batch item's URL, as http.NewRequest parses it: fails for
// control characters and for bad escapes outside of the query
function parseItemURL(url: string): { escapedPath: string; rawQuery: string } | Error {
  // oxlint-disable-next-line no-control-regex
  if (/[\x00-\x1f\x7f]/.test(url)) {
    return new Error("net/url: invalid control character in URL");
  }

  const hash = url.indexOf("#");
  const fragment = hash < 0 ? "" : url.slice(hash + 1);
  const rest = hash < 0 ? url : url.slice(0, hash);

  const q = rest.indexOf("?");
  const escapedPath = q < 0 ? rest : rest.slice(0, q);

  if (invalidEscapeRegex.test(escapedPath) || invalidEscapeRegex.test(fragment)) {
    return new Error("invalid URL escape");
  }

  return { escapedPath, rawQuery: q < 0 ? "" : rest.slice(q + 1) };
}

export interface PreparedItem {
  approval?: { collectionId: string; name: string; id: string };
  ir: InternalRequest;
  action: BatchAction | null;
  // the RequestInfo context of the item's event
  infoContext: string;
  // the failure of building the item's request (http.NewRequest, the
  // payload's json.Marshal)
  requestErr: Error | null;
  request: HttpRequest | null;
  requestInfo: RequestInfo | Error;
}

export async function prepareItem(
  base: RequestEvent,
  ir: InternalRequest,
  infoContext: string = RequestInfoContextBatch,
): Promise<PreparedItem> {
  const action = findBatchAction(ir);
  const noRequest = new Error("the batch item has no request");

  if (action === null) {
    return { ir, action, infoContext, requestErr: null, request: null, requestInfo: noRequest };
  }

  const url = parseItemURL(ir.url);
  if (url instanceof Error) {
    return { ir, action, infoContext, requestErr: url, request: null, requestInfo: noRequest };
  }

  // the base headers, then the item's. Authorization has no effect: the auth
  // state comes from the base event. Content-Type is the generated one below,
  // whatever the item sent: rules read it.
  const headers = new Headers(base.request.headers);
  const itemHeaders = Object.entries(ir.headers).filter(([k]) => {
    const key = k.toLowerCase();
    return key !== "authorization" && snakecase(key) !== "content_type";
  });
  for (const [k, v] of itemHeaders) {
    try {
      headers.set(k, v);
    } catch {
      // not a value Headers can hold: Go's can, so it stays in the RequestInfo below
    }
  }
  headers.set("Content-Type", "multipart/form-data; boundary=" + pseudorandomString(60));

  let payload: string;
  try {
    payload = marshal(ir.body);
  } catch (error) {
    const requestErr = error instanceof Error ? error : new Error(String(error));
    return { ir, action, infoContext, requestErr, request: null, requestInfo: noRequest };
  }

  const request = new HttpRequest({
    method: ir.method.toUpperCase(),
    host: base.request.host,
    escapedPath: url.escapedPath,
    rawQuery: url.rawQuery,
    headers,
    body: new RereadableReadCloser(bytesReader("")),
    contentLength: payload.length,
    remoteAddr: base.request.remoteAddr,
    tls: base.request.tls,
  });

  request.setPathValue("collection", action.collection);
  if (action.id !== "") {
    request.setPathValue("id", action.id);
  }

  // Request.Form: the query values, then the multipart ones
  const parseErr = await request.parseForm();
  appendFormValue(request.form as Values, JSONPayloadKey, payload);
  request.multipartForm = new Form();

  // the event of this phase only reads the request; the item runs on one
  // with the transaction's app
  const event = newItemEvent(base.app, base, request, infoContext);
  const requestInfo = parseErr ?? (await event.requestInfo());
  if (!(requestInfo instanceof Error)) {
    for (const [k, v] of itemHeaders) {
      setOwn(requestInfo.headers, snakecase(k.toLowerCase()), v);
    }
  }

  return { ir, action, infoContext, requestErr: null, request, requestInfo };
}

// Replaces the regular fields of a prepared item, for a body that is known
// only inside the transaction (sendOAuth2RecordCreateRequest): the same
// result as preparing the item with this body, without an await.
// oxlint-disable-next-line quality/no-unsafe-dictionary-type -- the body is a JSON object of arbitrary provider values when it is an OAuth2 record payload (record-auth-with-oauth2.ts), so it stays unknown-valued; it is stored in ir.body and marshaled as it is
export function setItemBody(item: PreparedItem, body: Record<string, unknown>): void {
  const { ir, request, requestInfo } = item;
  if (request === null || requestInfo instanceof Error) {
    return;
  }

  ir.body = body;
  try {
    (request.form as Values).set(JSONPayloadKey, [marshal(body)]);
    const data: MapRef = { map: {} };
    unmarshalRequestData(request.form, data);
    requestInfo.body = data.map;
  } catch (error) {
    item.requestErr = error instanceof Error ? error : new Error(String(error));
  }
}

function appendFormValue(form: Values, key: string, value: string): void {
  const values = form.get(key);
  if (values !== undefined) {
    values.push(value);
  } else {
    form.set(key, [value]);
  }
}

export function checkSignupRate(base: RequestEvent, item: PreparedItem, collection: Collection) {
  if (!item.request) {
    return base.badRequestError("", null);
  }
  const event = newItemEvent(base.app, base, item.request, item.infoContext);
  const error = checkRecordRateLimit(event, collection, "create");
  if (!error) {
    base.set(recordAdmissionKey(collection.id, "create"), item.request);
  }
  return error;
}
function newItemEvent(
  app: App,
  base: RequestEvent,
  request: HttpRequest,
  infoContext: string,
): RequestEvent {
  const event = new RequestEvent(app, new ItemResponseWriter(), request);
  event.auth = base.auth;
  event.setAll(base.getAll());
  event.set(RequestEventKeyInfoContext, infoContext);
  return event;
}

// httptest.ResponseRecorder: the body as the text the handler wrote
class ItemResponseWriter extends ResponseWriter {
  body = "";

  override write(data: Uint8Array | string): Error | undefined {
    if (!this.written()) {
      this.writeHeader(200);
    }
    this.body += typeof data === "string" ? data : new TextDecoder().decode(data);
    return undefined;
  }
}

// -------------------------------------------------------------------
// phase 2: the transaction

// BatchRequestResult: {"body", "status"}, with the body as the item wrote it
interface BatchRequestResult {
  body: string;
  status: number;
}

// the value a handler's result is collected into (collectResult sets it)
interface ItemOutcome {
  value?: HandlerResult;
}

class BatchResults implements JSONMarshaler {
  constructor(readonly results: ReadonlyArray<BatchRequestResult>) {}

  marshalJSON(): string {
    const items = this.results.map(
      (result) => `{"body":${result.body === "" ? "null" : result.body},"status":${result.status}}`,
    );
    return `[${items.join(",")}]`;
  }
}

// note: we don't return 408 Reques Timeout error because
// some browsers perform automatic retry behind the scenes
// which are hard to debug and unnecessary
const errBatchTimeout = new Error("batch transaction timeout");

function processBatch(
  app: App,
  e: RequestEvent,
  items: ReadonlyArray<PreparedItem>,
  timeoutSeconds: number,
): BatchResults {
  const results: Array<BatchRequestResult> = [];

  runInTransaction(app.databases, (txDatabases) => {
    const txApp: App = { ...app, databases: txDatabases };
    const deadline = e.app.clock.now().getTime() + timeoutSeconds * 1000;

    for (const [i, item] of items.entries()) {
      let result: BatchRequestResult | Error;
      try {
        result = processInternalRequest(txApp, e, item);
      } catch (error) {
        e.app.logger.error("Batch item failed unexpectedly", { error });
        result = errBatchTimeout;
      }
      if (result === errBatchTimeout) {
        throw result;
      }
      if (result instanceof Error) {
        throw failItem(i, result);
      }

      results.push(result);

      if (e.app.clock.now().getTime() >= deadline) {
        throw errBatchTimeout;
      }
    }
  });

  return new BatchResults(results);
}

// the error of the batch for a failed item. Upstream's failing index is the
// failed item's: failedIndex stays 0 for the first item and is set once for
// a later one.
function failItem(index: number, err: Error): Errors {
  return new Errors({
    requests: new Errors({
      [String(index)]: new BatchResponseError(
        // the previous item's optFinalizer error
        index === 0 ? toApiError(err) : firstApiError(err, newInternalServerError("", err)),
      ),
    }),
  });
}

function findCollectionId(app: App, name: string) {
  try {
    return findCachedCollectionByNameOrId(app, name).id;
  } catch {
    return "";
  }
}
function writeEvent(handler: HandlerFactory) {
  return handler === recordCreate
    ? "onRecordCreateRequest"
    : handler === recordUpdate
      ? "onRecordUpdateRequest"
      : "onRecordDeleteRequest";
}
function operation(handler: HandlerFactory) {
  return handler === recordCreate ? "create" : handler === recordUpdate ? "update" : "delete";
}
async function preflight(base: RequestEvent, item: PreparedItem) {
  const hooks = base.app.databases.webhooks;
  const { action, request, requestInfo, ir } = item;
  if (!hooks || !action || !request || requestInfo instanceof Error) {
    return;
  }
  let collection: Collection;
  try {
    collection = findCachedCollectionByNameOrId(base.app, action.collection);
  } catch {
    return;
  }
  if (
    !hooks.hasPolicy(writeEvent(action.handler), collection.id) &&
    !(action.upsert && hooks.hasPolicy("onRecordUpdateRequest", collection.id))
  ) {
    return;
  }
  const handler = resolveHandler(base.app, action, ir, request, requestInfo);
  const name = writeEvent(handler);
  if (!hooks.hasPolicy(name, collection.id)) {
    return;
  }
  const event = newItemEvent(base.app, base, request, item.infoContext);
  const error = checkRecordRateLimit(event, collection, operation(handler));
  if (error) {
    return error;
  }
  const id = request.pathValue("id");
  const data = hooks.projection(collection, handler === recordDelete ? null : requestInfo.body);
  if (id) {
    data.recordId = id;
  }
  // Sequential policy calls may outlast the HTTP idle timeout. Each call has its own deadline.
  base.response.disableTimeout();
  if (!(await hooks.allow(name, data))) {
    return base.forbiddenError("", null);
  }
  item.approval = { collectionId: collection.id, name, id };
}
// wrapIO takes the place of upstream's optFinalizer: it sees the handler's reads and writes
export function processInternalRequest(
  txApp: App,
  base: RequestEvent,
  item: PreparedItem,
  wrapIO: (io: RecordIO) => RecordIO = (io) => io,
): BatchRequestResult | Error {
  const { action, infoContext, ir, request, requestInfo, requestErr } = item;
  if (action === null) {
    return new Error("unknown batch request action");
  }
  if (requestErr !== null || request === null) {
    return requestErr ?? new Error("the batch item has no request");
  }

  const handler = resolveHandler(txApp, action, ir, request, requestInfo);

  const event = newItemEvent(txApp, base, request, infoContext);

  const hooks = txApp.databases.webhooks;
  const collectionId = hooks ? findCollectionId(txApp, action.collection) : "";
  const name = writeEvent(handler);
  const admission = recordAdmissionKey(collectionId, operation(handler));
  // Earlier writes can flip a PUT between create and update. Never spend
  // an approval on another operation or a newly matching collection.
  if (
    hooks &&
    infoContext === RequestInfoContextBatch &&
    (item.approval || hooks.hasPolicy(name, collectionId))
  ) {
    const approved = item.approval;
    if (
      !approved ||
      approved.name !== name ||
      approved.collectionId !== collectionId ||
      approved.id !== request.pathValue("id")
    ) {
      return event.forbiddenError("", null);
    }
    event.set(admission, request);
  }
  const projection =
    hooks &&
    collectionId &&
    handler !== recordDelete &&
    !(requestInfo instanceof Error) &&
    hooks.needsFields(name, collectionId)
      ? hooks.projection(findCachedCollectionByNameOrId(txApp, action.collection), requestInfo.body)
      : { collectionId };
  const out: ItemOutcome = {};
  runSync(collectResult(handler(event, wrapIO(txRecordIO(requestInfo, ir.files))), out));
  if (hooks) {
    if (event.get(admission) === request) {
      hooks.synthetic(txApp.databases, name, {
        ...projection,
        recordId: request.pathValue("id") || undefined,
        success: !(out.value instanceof Error) && event.response.status() < 400,
      });
    }
  }
  if (out.value instanceof Error) {
    return out.value;
  }

  const response = event.response as ItemResponseWriter;
  return { body: response.body, status: response.status() || 200 };
}

// the id of the record an "upsert" action updates when it exists
function upsertId(ir: InternalRequest): string {
  return toString(Object.hasOwn(ir.body, "id") ? ir.body["id"] : "");
}

// the "upsert" action decides here, with what the earlier items wrote
function resolveHandler(
  txApp: App,
  action: BatchAction,
  ir: InternalRequest,
  request: HttpRequest,
  requestInfo: RequestInfo | Error,
): HandlerFactory {
  if (!action.upsert) {
    return action.handler;
  }

  const setMethod = (method: string): void => {
    request.method = method;
    if (!(requestInfo instanceof Error)) {
      requestInfo.method = method;
    }
  };

  const id = upsertId(ir);
  if (id !== "") {
    try {
      findRecordById(txApp, action.collection, id);
      // update
      request.setPathValue("id", id); // required for the path value
      setMethod("PATCH");
      return recordUpdate;
    } catch {
      // not found: create
    }
  }

  request.setPathValue("id", "");
  setMethod("POST");
  return recordCreate;
}

// -------------------------------------------------------------------

export class BatchResponseError extends Error {
  constructor(readonly err: ApiError) {
    super("Batch request failed.");
    this.name = "BatchResponseError";
  }

  code(): string {
    return "batch_request_failed";
  }

  resolve(errData: SafeErrorData): SafeErrorData {
    errData["response"] = this.err;
    return errData;
  }

  // upstream's map has no fixed order; this is its sorted one
  marshalJSON(): string {
    return `{"code":${JSON.stringify(this.code())},"message":${JSON.stringify(this.message)},"response":${JSON.stringify(this.err)}}`;
  }
}
