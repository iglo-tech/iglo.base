import type { RequestEvent } from "@/app/event-request";
import { findCachedCollectionByNameOrId } from "@/collections/collection-query";
import type { Handler } from "@/server/handler";
import { checkRecordRateLimit } from "@/middlewares/rate-limit";
import { routes } from "@/webhooks/events";

const actions = new Map([
  ["onRecordsListRequest", "list"],
  ["onRecordViewRequest", "view"],
  ["onRecordCreateRequest", "create"],
  ["onRecordUpdateRequest", "update"],
  ["onRecordDeleteRequest", "delete"],
]);
export function webhookRequest(): Handler<RequestEvent> {
  return {
    priority: 10_000,
    func: async (e) => {
      const hooks = e.app.databases.webhooks;
      if (!hooks) {
        return e.next();
      }
      if (e.request.headers.has("X-Iglo-Signature")) {
        return e.forbiddenError("", null);
      }
      const event = routes.get(e.request.pattern);
      if (!event) {
        return e.next();
      }
      if (event === "onBatchRequest" && hooks.blocksBatch()) {
        return e.forbiddenError("", null);
      }
      const name = e.request.pathValue("collection");
      let collection;
      if (name) {
        try {
          collection = findCachedCollectionByNameOrId(e.app, name);
        } catch {
          return e.next();
        }
      }
      const action = actions.get(event);
      if (collection && action) {
        const error = checkRecordRateLimit(e, collection, action);
        if (error) {
          return error;
        }
      }
      let data: Parameters<typeof hooks.allow>[1] = collection
        ? { collectionId: collection.id }
        : {};
      if (
        collection &&
        (event === "onRecordCreateRequest" || event === "onRecordUpdateRequest") &&
        hooks.needsFields(event, collection.id)
      ) {
        const info = await e.requestInfo();
        if (info instanceof Error) {
          return e.badRequestError("", info);
        }
        data = hooks.projection(collection, info.body);
      }
      const target = e.request.pathValue("id") || e.request.pathValue("recordId");
      if (target) {
        if (!/^\w{1,100}$/.test(target)) {
          return e.notFoundError("", null);
        }
        data.recordId = target;
      }
      if (event !== "onBatchRequest" && !(await hooks.allow(event, data))) {
        return e.forbiddenError("", null);
      }
      if (collection && findCachedCollectionByNameOrId(e.app, name).id !== collection.id) {
        return e.forbiddenError("", null);
      }
      const result = await e.next();
      hooks.notify(event, { ...data, success: !result && e.response.status() < 400 });
      return result;
    },
  };
}
