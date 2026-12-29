// js-sdk v0.29.0 tests/Client.spec.ts
import { describe, expect, test, beforeAll, afterAll, afterEach } from "bun:test";
import { assert } from "@sdk-test/assert";
import Client from "@sdk/Client";
import { LocalAuthStore } from "@sdk/stores/LocalAuthStore";
import { RecordService } from "@sdk/services/RecordService";
import { dummyJWT, FetchMock } from "@sdk-test/mocks";
import { BaseAuthStore } from "@sdk/stores/BaseAuthStore";

describe("Client", () => {
  const fetchMock = new FetchMock();

  beforeAll(() => {
    fetchMock.init();
  });

  afterAll(() => {
    fetchMock.restore();
  });

  afterEach(() => {
    fetchMock.clearMocks();

    // restore all window mocks
    global.window = undefined as any;
  });

  describe("constructor()", () => {
    test("Should create a properly configured http client instance", () => {
      const client = new Client("test_base_url", null, "test_language");

      assert.equal(client.baseURL, "test_base_url");
      assert.instanceOf(client.authStore, LocalAuthStore);
      assert.equal(client.lang, "test_language");
    });

    test("Should load all api resources", async () => {
      const client = new Client("test_base_url");

      const baseServices = ["admins", "collections", "logs", "settings", "realtime"];

      for (const service of baseServices) {
        assert.isNotEmpty((client as any)[service]);
      }
    });
  });

  describe("collection()", () => {
    test("Should initialize the related collection record service", () => {
      const client = new Client("test_base_url");

      const service1 = client.collection("test1");
      const service2 = client.collection("test2");
      const service3 = client.collection("test1"); // same as service1

      assert.instanceOf(service1, RecordService);
      assert.instanceOf(service2, RecordService);
      assert.instanceOf(service3, RecordService);
      assert.equal(service1, service3);
      assert.notEqual(service1, service2);
      assert.equal(service1.baseCrudPath, "/api/collections/test1/records");
      assert.equal(service2.baseCrudPath, "/api/collections/test2/records");
      assert.equal(service3.baseCrudPath, "/api/collections/test1/records");
    });
  });

  describe("buildURL()", () => {
    test("Should properly concatenate path to baseURL", () => {
      // with trailing slash
      const client1 = new Client("test_base_url/");
      assert.equal(client1.buildURL("test123"), "test_base_url/test123");
      assert.equal(client1.buildURL("/test123"), "test_base_url/test123");

      // no trailing slash
      const client2 = new Client("test_base_url");
      assert.equal(client2.buildURL("test123"), "test_base_url/test123");
      assert.equal(client2.buildURL("/test123"), "test_base_url/test123");
    });

    test("Should construct an absolute url if window.location is defined", () => {
      global.window = {
        location: {
          origin: "https://example.com/",
          pathname: "/sub",
        },
      } as any;

      // with empty base url
      {
        const client = new Client("");
        assert.equal(client.buildURL("test123"), "https://example.com/sub/test123");
        assert.equal(client.buildURL("/test123"), "https://example.com/sub/test123");
      }

      // relative base url with starting slash
      {
        const client = new Client("/a/b/");
        assert.equal(client.buildURL("test123"), "https://example.com/a/b/test123");
        assert.equal(client.buildURL("/test123"), "https://example.com/a/b/test123");
      }

      // relative base url with parent path traversal
      {
        const client = new Client("../a/b/");
        assert.equal(client.buildURL("test123"), "https://example.com/sub/../a/b/test123");
        assert.equal(client.buildURL("/test123"), "https://example.com/sub/../a/b/test123");
      }

      // relative base url without starting slash
      {
        const client = new Client("a/b/");
        assert.equal(client.buildURL("test123"), "https://example.com/sub/a/b/test123");
        assert.equal(client.buildURL("/test123"), "https://example.com/sub/a/b/test123");
      }

      // with explicit HTTP absolute base url
      {
        const client = new Client("http://example2.com");
        assert.equal(client.buildURL("test123"), "http://example2.com/test123");
        assert.equal(client.buildURL("/test123"), "http://example2.com/test123");
      }

      // with explicit HTTPS absolute base url and trailing slash
      {
        const client = new Client("https://example2.com/");
        assert.equal(client.buildURL("test123"), "https://example2.com/test123");
        assert.equal(client.buildURL("/test123"), "https://example2.com/test123");
      }
    });
  });

  describe("getFileUrl()", () => {
    const client = new Client("test_base_url");

    test("Should return a formatted url", async () => {
      const record = { id: "456", collectionId: "123", collectionName: "789" };
      const result = client.getFileUrl(record, "demo.png");

      assert.deepEqual(result, "test_base_url/api/files/123/456/demo.png");
    });

    test("Should return a formatted url + query params", async () => {
      const record = { id: "456", collectionId: "123", collectionName: "789" };
      const result = client.getFileUrl(record, "demo=", { test: "abc" });

      assert.deepEqual(result, "test_base_url/api/files/123/456/demo%3D?test=abc");
    });
  });

  describe("filter()", () => {
    test("filter expression without params", () => {
      const client = new Client("test_base_url", null, "test_language_A");
      const raw = "a > {:test1} && b = {:test2} || c = {:test2}";

      assert.equal(client.filter(raw), raw);
    });

    test("filter expression with empty params", () => {
      const client = new Client("test_base_url", null, "test_language_A");
      const raw = "a > {:test1} && b = {:test2} || c = {:test2}";

      assert.equal(client.filter(raw, {}), raw);
    });

    test("filter expression with partial params and special regex chars", () => {
      const client = new Client("test_base_url", null, "test_language_A");
      const result = client.filter("a > {:test1} && b = {:test2} || c = {:test2}", {
        test0: "abc", // no such placeholder
        test2: `test$$`, // last chars ensures correct special chars replacement
      });

      assert.equal(result, `a > {:test1} && b = "test$$" || c = "test$$"`);
    });

    test("filter with param values matching the placeholders (regex chaining)", () => {
      const client = new Client("test_base_url", null, "test_language_A");

      const result = client.filter("a > {:test1} && b = {:test2} || c = {:test3}", {
        test1: "{:test2}",
        test2: "{:test1}",
        test3: "{:test3}",
      });

      assert.equal(result, `a > "{:test2}" && b = "{:test1}" || c = "{:test3}"`);
    });

    test("filter expression with all placeholder types", () => {
      const client = new Client("test_base_url", null, "test_language_A");

      class customStringToJSON {
        toJSON() {
          return 'a"b';
        }
      }

      class customNumberToJSON {
        toJSON() {
          return 123;
        }
      }

      class customArrayToJSON {
        toJSON() {
          return [1, 'a"b'];
        }
      }

      class customObjectToJSON {
        toJSON() {
          return { a: 'a"b' };
        }
      }

      const params = {
        test0: undefined,
        test1: "a'b'c'\"\n\\",
        test2: null,
        test3: true,
        test4: false,
        test5: 123,
        test6: -123.45,
        test7: 123.45,
        test8: new Date("2023-10-18 10:11:12+0300"),
        test9: [1, 2, 3, "test'12\"3"],
        test10: { a: "test'123" },
        test11: new customStringToJSON(),
        test12: new customNumberToJSON(),
        test13: new customArrayToJSON(),
        test14: new customObjectToJSON(),
      };

      let raw = "";
      for (const key in params) {
        if (raw) {
          raw += " || ";
        }
        raw += `${key}={:${key}}`;
      }

      assert.equal(
        client.filter(raw, params),
        `test0=null || test1="a'b'c'\\"\\n\\\\" || test2=null || test3=true || test4=false || test5=123 || test6=-123.45 || test7=123.45 || test8="2023-10-18 07:11:12.000Z" || test9="[1,2,3,\\"test'12\\\\\\"3\\"]" || test10="{\\"a\\":\\"test'123\\"}" || test11="a\\"b" || test12=123 || test13="[1,\\"a\\\\\\"b\\"]" || test14="{\\"a\\":\\"a\\\\\\"b\\"}"`,
      );
    });
  });

  describe("send()", () => {
    test("Should build and send http request", async () => {
      const client = new Client("test_base_url", null, "test_language_A");

      fetchMock.on({
        method: "GET",
        url: "test_base_url/123?queryA=456",
        replyCode: 200,
        replyBody: "successGet",
      });

      fetchMock.on({
        method: "POST",
        url: "test_base_url/123?queryA=456",
        additionalMatcher: (_, config: any): boolean => {
          assert.equal(config.body, `{"test":123}`);
          return true;
        },
        replyCode: 200,
        replyBody: "successPost",
      });

      fetchMock.on({
        method: "PUT",
        url: "test_base_url/123?queryA=456",
        additionalMatcher: (_, config: any): boolean => {
          assert.equal(config.body, `{"test":123}`);
          return true;
        },
        replyCode: 200,
        replyBody: "successPut",
      });

      fetchMock.on({
        method: "PATCH",
        url: "test_base_url/123?queryA=456",
        replyCode: 200,
        replyBody: "successPatch",
      });

      fetchMock.on({
        method: "DELETE",
        url: "test_base_url/123?queryA=456",
        replyCode: 200,
        replyBody: "successDelete",
      });

      fetchMock.on({
        method: "GET",
        url: "test_base_url/multipart?queryA=456",
        additionalMatcher: (_, config: any): boolean => {
          // multipart/form-data requests shouldn't have explicitly set Content-Type
          return !config?.headers?.["Content-Type"];
        },
        replyCode: 200,
        replyBody: "successMultipart",
      });

      fetchMock.on({
        method: "GET",
        url: "test_base_url/multipartAuto?queryA=456",
        additionalMatcher: (_, config: any): boolean => {
          if (
            // multipart/form-data requests shouldn't have explicitly set Content-Type
            config?.headers?.["Content-Type"] ||
            // the body should have been converted to FormData
            !(config.body instanceof FormData)
          ) {
            return false;
          }

          // check FormData transformation
          const body: FormData = config.body;
          assert.deepEqual(body.getAll("title"), ["test"]);
          assert.deepEqual(body.getAll("@jsonPayload"), ['{"roles":["a","b"]}', '{"json":null}']);
          assert.equal(body.getAll("files").length, 2);
          assert.equal((body.getAll("files")[0] as Blob).size, 2);
          assert.equal((body.getAll("files")[1] as Blob).size, 1);
          assert.equal(body.has("skip"), false);

          return true;
        },
        replyCode: 200,
        replyBody: "successMultipartAuto",
      });

      const testQueryParams = { queryA: 456, queryB: null, queryC: undefined };

      const testCases = [
        [client.send("/123", Object.assign({ method: "GET" }, testQueryParams)), "successGet"],
        [
          client.send(
            "/123",
            Object.assign({ method: "POST", body: { test: 123 } }, testQueryParams),
          ),
          "successPost",
        ],
        [
          client.send(
            "/123",
            Object.assign(
              {
                method: "PUT",
                body: Object.assign(Object.create(null), { test: 123 }),
              },
              testQueryParams,
            ),
          ),
          "successPut",
        ],
        [client.send("/123", Object.assign({ method: "PATCH" }, testQueryParams)), "successPatch"],
        [
          client.send("/123", Object.assign({ method: "DELETE" }, testQueryParams)),
          "successDelete",
        ],
        [
          client.send(
            "/multipart",
            Object.assign({ method: "GET", body: new FormData() }, testQueryParams),
          ),
          "successMultipart",
        ],
        [
          client.send(
            "/multipartAuto",
            Object.assign(
              {
                method: "GET",
                body: {
                  title: "test",
                  roles: ["a", "b"],
                  json: null,
                  files: [new Blob(["11"]), new Blob(["2"])],
                  skip: undefined,
                },
              },
              testQueryParams,
            ),
          ),
          "successMultipartAuto",
        ],
      ];
      for (const testCase of testCases) {
        const responseData = await testCase[0];
        assert.equal(responseData, testCase[1]);
      }
    });

    test("Should auto add authorization header if missing", async () => {
      const client = new Client("test_base_url", null, "test_language_A");

      // none
      fetchMock.on({
        method: "GET",
        url: "test_base_url/none",
        additionalMatcher: (_, config: any): boolean => {
          return !config?.headers?.Authorization;
        },
        replyCode: 200,
      });
      await client.send("/none", { method: "GET" });

      // admin token
      fetchMock.on({
        method: "GET",
        url: "test_base_url/admin",
        additionalMatcher: (_, config: any): boolean => {
          return config?.headers?.Authorization === "token123";
        },
        replyCode: 200,
      });
      const admin = { id: "test-admin" } as any;
      client.authStore.save("token123", admin);
      await client.send("/admin", { method: "GET" });

      // user token
      fetchMock.on({
        method: "GET",
        url: "test_base_url/user",
        additionalMatcher: (_, config: any): boolean => {
          return config?.headers?.Authorization === "token123";
        },
        replyCode: 200,
      });
      const user = { id: "test-user", collectionId: "test-user" } as any;
      client.authStore.save("token123", user);
      await client.send("/user", { method: "GET" });
    });

    test("Should use a custom fetch function", async () => {
      const client = new Client("test_base_url");

      let called = 0;

      await client.send("/old?q1=123", {
        q1: 123,
        method: "GET",
        fetch: async (): Promise<Response> => {
          called++;
          return {} as Response;
        },
      });

      assert.equal(called, 1);
    });

    test("Should trigger the before hook", async () => {
      const client = new Client("test_base_url");
      const newUrl = "test_base_url/new";

      client.beforeSend = function (_, options) {
        options.headers = Object.assign({}, options.headers, {
          "X-Custom-Header": "456",
        });

        return { url: newUrl, options };
      };

      fetchMock.on({
        method: "GET",
        url: newUrl,
        replyCode: 200,
        replyBody: "123",
        additionalMatcher(url, config) {
          return url == newUrl && config?.headers?.["X-Custom-Header"] == "456";
        },
      });

      const response = await client.send("/old", { method: "GET" });
      assert.equal(response, "123");
    });

    test("Should trigger the async before hook", async () => {
      const client = new Client("test_base_url");
      const newUrl = "test_base_url/new";

      client.beforeSend = function (_, options) {
        options.headers = Object.assign({}, options.headers, {
          "X-Custom-Header": "456",
        });

        return new Promise((resolve) => {
          setTimeout(() => resolve({ url: newUrl, options }), 10);
        });
      };

      fetchMock.on({
        method: "GET",
        url: newUrl,
        replyCode: 200,
        replyBody: "123",
        additionalMatcher(url, config) {
          return url == newUrl && config?.headers?.["X-Custom-Header"] == "456";
        },
      });

      const response = await client.send("/old", { method: "GET" });
      assert.equal(response, "123");
    });

    test("Should trigger the after hook", async () => {
      const client = new Client("test_base_url");

      client.afterSend = function (response) {
        if (response.url === "test_base_url/failure") {
          throw new Error("test_error");
        }

        return "789";
      };

      fetchMock.on({
        method: "GET",
        url: "test_base_url/success",
        replyCode: 200,
        replyBody: "123",
      });

      fetchMock.on({
        method: "GET",
        url: "test_base_url/failure",
        replyCode: 200,
        replyBody: "456",
      });

      // will be replaced with /new
      const responseSuccess = await client.send("/success", { method: "GET" });
      assert.equal(responseSuccess, "789");

      const responseFailure = client.send("/failure", { method: "GET" });
      await Promise.resolve(expect(responseFailure).rejects.toThrow());
    });

    test("Should trigger the async after hook", async () => {
      const client = new Client("test_base_url");

      client.afterSend = async function () {
        await new Promise((_, reject) => {
          // use reject to test whether the timeout is awaited
          setTimeout(
            () => reject(Object.assign(new Error("after_err"), { data: { message: "after_err" } })),
            10,
          );
        });

        return "123";
      };

      fetchMock.on({
        method: "GET",
        url: "test_base_url/async_after",
        replyCode: 200,
        replyBody: "123",
      });

      const response = client.send("/async_after", { method: "GET" });
      await Promise.resolve(expect(response).rejects.toThrow("after_err"));
    });

    test("Should return a wrapped AbortError in case the request is cancelled during the json response resolving", async () => {
      const client = new Client("test_base_url");

      fetchMock.on({
        method: "GET",
        url: "test_base_url/abc",
        replyCode: 200,
        replyBody: () => {
          throw new DOMException("", "AbortError");
        },
      });

      const response = client.send("/abc", { method: "GET" });
      await Promise.resolve(expect(response).rejects.toThrow("request was aborted"));
    });
  });

  describe("cancelRequest()", () => {
    test("Should cancel pending request", async () => {
      const client = new Client("test_base_url");

      fetchMock.on({
        method: "GET",
        url: "test_base_url/123",
        delay: 5,
        replyCode: 200,
      });

      const response = client.send("/123", {
        method: "GET",
        params: { $cancelKey: "testKey" },
      });

      client.cancelRequest("testKey");

      await Promise.resolve(expect(response).rejects.toThrow());
    });
  });

  describe("cancelAllRequests()", () => {
    test("Should cancel all pending requests", async () => {
      const client = new Client("test_base_url");

      fetchMock.on({
        method: "GET",
        url: "test_base_url/123",
        delay: 5,
        replyCode: 200,
      });

      fetchMock.on({
        method: "GET",
        url: "test_base_url/456",
        delay: 5,
        replyCode: 200,
      });

      const requestA = client.send("/123", { method: "GET" });
      const requestB = client.send("/456", { method: "GET" });
      // bun:test flags a rejection as unhandled when no handler is attached yet, and
      // its `rejects` matcher attaches one later than vitest's did.
      requestA.catch(() => {});
      requestB.catch(() => {});

      client.cancelAllRequests();

      await Promise.resolve(expect(requestA).rejects.toThrow());
      await Promise.resolve(expect(requestB).rejects.toThrow());
    });
  });

  describe("auto cancellation", () => {
    test("Should disable auto cancellation", async () => {
      const client = new Client("test_base_url");

      client.autoCancellation(false);

      fetchMock.on({
        method: "GET",
        url: "test_base_url/123",
        delay: 5,
        replyCode: 200,
      });

      const requestA = client.send("/123", { method: "GET" });
      const requestB = client.send("/123", { method: "GET" });

      await Promise.resolve(expect(requestA).resolves.toBeDefined());
      await Promise.resolve(expect(requestB).resolves.toBeDefined());
    });

    test("Should auto cancel duplicated requests with default key", async () => {
      const client = new Client("test_base_url");

      fetchMock.on({
        method: "GET",
        url: "test_base_url/123",
        delay: 5,
        replyCode: 200,
      });

      const requestA = client.send("/123", { method: "GET" });
      const requestB = client.send("/123", { method: "GET" });
      const requestC = client.send("/123", { method: "GET" });
      // bun:test flags a rejection as unhandled when no handler is attached yet, and
      // its `rejects` matcher attaches one later than vitest's did.
      requestA.catch(() => {});
      requestB.catch(() => {});

      await Promise.resolve(expect(requestA).rejects.toThrow());
      await Promise.resolve(expect(requestB).rejects.toThrow());
      await Promise.resolve(expect(requestC).resolves.toBeDefined());
    });

    test("(legacy) Should auto cancel duplicated requests with custom key", async () => {
      const client = new Client("test_base_url");

      fetchMock.on({
        method: "GET",
        url: "test_base_url/123",
        delay: 5,
        replyCode: 200,
      });

      const requestA = client.send("/123", {
        method: "GET",
        params: { $cancelKey: "customKey" },
      });
      const requestB = client.send("/123", { method: "GET" });

      await Promise.resolve(expect(requestA).resolves.toBeDefined());
      await Promise.resolve(expect(requestB).resolves.toBeDefined());
    });

    test("Should auto cancel duplicated requests with custom key", async () => {
      const client = new Client("test_base_url");

      fetchMock.on({
        method: "GET",
        url: "test_base_url/123",
        delay: 5,
        replyCode: 200,
      });

      const requestA = client.send("/123", {
        method: "GET",
        requestKey: "customKey",
      });
      const requestB = client.send("/123", {
        method: "GET",
        requestKey: "customKey",
      });
      const requestC = client.send("/123", { method: "GET" });

      await Promise.resolve(expect(requestA).rejects.toThrow());
      await Promise.resolve(expect(requestB).resolves.toBeDefined());
      await Promise.resolve(expect(requestC).resolves.toBeDefined());
    });

    test("(legacy) Should skip auto cancellation", async () => {
      const client = new Client("test_base_url");

      fetchMock.on({
        method: "GET",
        url: "test_base_url/123",
        delay: 5,
        replyCode: 200,
      });

      const requestA = client.send("/123", {
        method: "GET",
        params: { $autoCancel: false },
      });
      const requestB = client.send("/123", {
        method: "GET",
        params: { $autoCancel: false },
      });
      const requestC = client.send("/123", {
        method: "GET",
        params: { $autoCancel: false },
      });

      await Promise.resolve(expect(requestA).resolves.toBeDefined());
      await Promise.resolve(expect(requestB).resolves.toBeDefined());
      await Promise.resolve(expect(requestC).resolves.toBeDefined());
    });

    test("Should skip auto cancellation", async () => {
      const client = new Client("test_base_url");

      fetchMock.on({
        method: "GET",
        url: "test_base_url/123",
        delay: 5,
        replyCode: 200,
      });

      const requestA = client.send("/123", { method: "GET", requestKey: null });
      const requestB = client.send("/123", { method: "GET", requestKey: null });
      const requestC = client.send("/123", { method: "GET", requestKey: null });

      await Promise.resolve(expect(requestA).resolves.toBeDefined());
      await Promise.resolve(expect(requestB).resolves.toBeDefined());
      await Promise.resolve(expect(requestC).resolves.toBeDefined());
    });
  });

  describe("auto clear authStore", () => {
    // [status, whether the store is cleared by default]
    const statusScenarios: Array<[number, boolean]> = [
      [200, false],
      [400, false],
      [402, false],
      [401, true],
      [403, false],
      [404, false],
      [408, false],
      [429, false],
      [500, false],
      [503, false],
    ];

    for (const [status, clearedByDefault] of statusScenarios) {
      const scenarios: Array<[string, null | boolean, boolean]> = [
        ["default", null, clearedByDefault],
        ["explicitly enabled", true, clearedByDefault],
        ["explicitly disabled", false, false],
      ];

      for (const [label, enable, cleared] of scenarios) {
        test(`${label}: status ${status} ${cleared ? "clears" : "keeps"} the token`, async () => {
          const client = new Client("test_base_url");

          if (enable != null) {
            client.autoClearAuthStore(enable);
          }

          client.authStore.save("test_token");

          assert.equal(client.authStore.token, "test_token");

          try {
            await client.send("/test", {
              method: "GET",
              fetch: async (): Promise<Response> => new Response(null, { status }),
            });
          } catch {
            // the failed request is the point of the scenario
          }

          assert.equal(client.authStore.token, cleared ? "" : "test_token");
        });
      }
    }
  });

  describe("autoAuthRefresh()", () => {
    test("schedules refresh before expiry and cancels it when auth changes or refresh is disabled", () => {
      const originalSetTimeout = globalThis.setTimeout;
      const originalClearTimeout = globalThis.clearTimeout;
      const scheduled: Array<{ delay: number; handle: ReturnType<typeof setTimeout> }> = [];
      const cleared: Array<unknown> = [];
      Object.defineProperty(globalThis, "setTimeout", {
        configurable: true,
        value: (_callback: TimerHandler, delay?: number) => {
          const handle = originalSetTimeout(() => {}, 2_147_483_647);
          scheduled.push({ delay: Number(delay), handle });
          return handle;
        },
      });
      globalThis.clearTimeout = ((handle?: ReturnType<typeof setTimeout>) => {
        cleared.push(handle);
      }) as typeof clearTimeout;

      try {
        const client = new Client("test_base_url", new BaseAuthStore());
        const token = dummyJWT({
          exp: Math.floor(Date.now() / 1000) + 120,
          collectionId: "users",
          refreshable: true,
        });
        client.authStore.save(token);
        assert.equal(scheduled.length, 1);
        assert.isTrue(scheduled[0]!.delay >= 113_000);
        assert.isTrue(scheduled[0]!.delay <= 115_000);

        client.authStore.clear();
        assert.isTrue(cleared.length > 0);

        client.autoAuthRefresh(false);
        client.authStore.save(token);
        assert.equal(scheduled.length, 1);

        client.autoAuthRefresh();
        assert.equal(scheduled.length, 2);
        client.authStore = new BaseAuthStore();
        assert.isTrue(cleared.length > 1);
      } finally {
        for (const timer of scheduled) {
          originalClearTimeout(timer.handle);
        }
        Object.defineProperty(globalThis, "setTimeout", {
          configurable: true,
          value: originalSetTimeout,
        });
        globalThis.clearTimeout = originalClearTimeout;
      }
    });
  });
});
