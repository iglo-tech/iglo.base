import PocketBase, { ClientResponseError, FetchEventSource } from "@iglo.tech/iglo.base";
import type {
  RecordModel,
  ListResult,
  BeforeSendResult,
  BaseAuthStore,
} from "@iglo.tech/iglo.base";
type Post = { id: string; title: string };
const pb = new PocketBase("http://127.0.0.1:1");
pb.realtime.eventSourceFactory = (url) => new FetchEventSource(url, fetch);
const a: Promise<ListResult<Post>> = pb.collection<Post>("posts").getList(1, 2);
const b: Promise<RecordModel> = pb.collection("posts").getOne("x");
// oxlint-disable-next-line typescript/no-unsafe-assignment -- consumer check: the loose SDK shape must assign without a cast
const s: string = pb.authStore.record?.email;
const e = new ClientResponseError({});
const n: number = e.status;
const store: BaseAuthStore = pb.authStore;
const bsr: BeforeSendResult = { url: "http://127.0.0.1:1" };
// @ts-expect-error number is not a string
const bad: string = e.status;

import {
  createBearerClient,
  createServiceClient,
  createServerClient,
  createSuperuserClient,
  createSessionCache,
  createRequestCookieAdapter,
} from "@iglo.tech/iglo.base/ssr";
import type {
  ServerClient,
  SuperuserClient,
  SessionCache,
  RequestCookieAdapter,
} from "@iglo.tech/iglo.base/ssr";
const dummyReq = new Request("https://example.com");
const cookieAdapter: RequestCookieAdapter = createRequestCookieAdapter(dummyReq);
const serverClientPromise: Promise<ServerClient> = createServerClient({
  url: "https://example.com",
  cookies: cookieAdapter,
});
const superuserClientPromise: Promise<SuperuserClient> = createSuperuserClient({
  url: "https://example.com",
  token: "test",
});
const cache: SessionCache = createSessionCache();
export const bearer: Promise<PocketBase> = createBearerClient({
  url: "https://example.com",
  collection: "users",
  request: dummyReq,
});
export const worker: Promise<PocketBase> = createServiceClient({
  url: "https://example.com",
  collection: "workers",
  identity: "worker@example.com",
  password: "example",
});

import { createBrowserClient } from "@iglo.tech/iglo.base/ssr/browser";
import type { BrowserClient } from "@iglo.tech/iglo.base/ssr/browser";
const browserClient: BrowserClient = createBrowserClient({ url: "https://example.com" });
const asPocketBase: PocketBase = browserClient;

export {
  asPocketBase,
  browserClient,
  a,
  b,
  s,
  n,
  store,
  bsr,
  bad,
  cookieAdapter,
  serverClientPromise,
  cache,
  superuserClientPromise,
};
