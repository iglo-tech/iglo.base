import type { RequestEvent } from "@/app/event-request";
import { findCachedCollectionByNameOrId } from "@/collections/collection-query";
import type { Handler } from "@/server/handler";
import { routes } from "@/webhooks/events";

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
      if (!(await hooks.allow(event, data))) {
        return e.forbiddenError("", null);
      }
      const result = await e.next();
      hooks.notify(event, { ...data, success: !result && e.response.status() < 400 });
      return result;
    },
  };
}
