// js-sdk v0.28.1 tests/stores/LocalAuthStore.spec.ts
import { describe, test } from "bun:test";
import { assert } from "@sdk-test/assert";
import { LocalAuthStore } from "@sdk/stores/LocalAuthStore";

describe("LocalAuthStore", () => {
  describe("save()", () => {
    test("Should store auth data", () => {
      const store = new LocalAuthStore();

      store.save("test1", { id: "id1" } as any);
      assert.equal(store.token, "test1");
      assert.deepEqual(store.record, { id: "id1" });

      // update
      store.save("test2", { id: "id2" } as any);
      assert.equal(store.token, "test2");
      assert.deepEqual(store.record, { id: "id2" });
    });
  });

  describe("clear()", () => {
    test("Should remove all stored auth data", () => {
      const store = new LocalAuthStore();

      store.save("test", { id: "id1" } as any);
      assert.equal(store.token, "test");
      assert.deepEqual(store.record, { id: "id1" });

      store.clear();
      assert.equal(store.token, "");
      assert.deepEqual(store.record, null);
    });
  });

  describe("get token()", () => {
    test("Should extract the stored token value", () => {
      const store = new LocalAuthStore();

      assert.equal(store.token, "");
      store.save("test", { id: "1" } as any);
      assert.equal(store.token, "test");
    });
  });

  describe("get record()", () => {
    test("Should extract the stored record value", () => {
      const store = new LocalAuthStore();

      assert.deepEqual(store.record, null);
      store.save("test", { id: "1" } as any);
      assert.deepEqual(store.record, { id: "1" });
    });
  });

  describe("get isValid()", () => {
    test("Should validate the stored token value", () => {
      const store = new LocalAuthStore();

      assert.isFalse(store.isValid, "empty token string (initial)");

      store.save("test");
      assert.isFalse(store.isValid, "invalid token string");

      store.save(
        "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJ0ZXN0IjoxMjMsImV4cCI6MTYyNDc4ODAwMH0.WOzXh8TQh6fBXJJlOvHktBuv7D8eSyrYx4_IBj2Deyo",
      );
      assert.isFalse(store.isValid, "expired token");

      store.save(
        "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJ0ZXN0IjoxMjMsImV4cCI6MTkwODc4NDgwMH0.vVbRVx-Bs7pusxfU8TTTOEtNcUEYSzmJUboC68PB5iE",
      );
      assert.isTrue(store.isValid, "valid token");
    });
  });

  describe("get tokenPayload()", () => {
    test("Should expose decoded JWT payload and return an empty object without a token", () => {
      const store = new LocalAuthStore();
      assert.deepEqual(store.tokenPayload, {});

      store.save(
        "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJ0ZXN0IjoxMjMsImV4cCI6MTYyNDc4ODAwMH0.WOzXh8TQh6fBXJJlOvHktBuv7D8eSyrYx4_IBj2Deyo",
      );
      assert.equal(store.tokenPayload.test, 123);
    });
  });

  // @deprecated
  describe("get isAdmin()", () => {
    test("Should checks if the stored token is for admin", () => {
      const store = new LocalAuthStore();

      assert.isFalse(store.isAdmin, "empty token (initial)");

      // non-superuser token
      store.save(
        "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJjb2xsZWN0aW9uSWQiOiJwYmNfMTIzIiwiZXhwIjoxNzMyOTY4MDA1LCJpZCI6IktUNDViek5BMzQwWGE3TCIsInJlZnJlc2hhYmxlIjp0cnVlLCJ0eXBlIjoiYXV0aCJ9.mxHqwy4zaukvc9HRhKB_LA84UelQjo37rhTAykryV80",
      );

      assert.isFalse(store.isAdmin, "non-superuser token");

      // superuser token
      store.save(
        "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJjb2xsZWN0aW9uSWQiOiJwYmNfMzE0MjYzNTgyMyIsImV4cCI6MTczMjk2ODAwNSwiaWQiOiJLVDQ1YnpOQTM0MFhhN0wiLCJyZWZyZXNoYWJsZSI6dHJ1ZSwidHlwZSI6ImF1dGgifQ.k73nw7y3RFBm-_S0RcmJrGQ_imJPgbUZk6VT0kW0igc",
      );

      assert.isTrue(store.isAdmin, "superuser token");
    });
  });

  // @deprecated
  describe("get isAuthRecord()", () => {
    test("Should checks if the stored token is for regular auth record", () => {
      const store = new LocalAuthStore();

      assert.isFalse(store.isAuthRecord, "empty token (initial)");

      // non-superuser token
      store.save(
        "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJjb2xsZWN0aW9uSWQiOiJwYmNfMTIzIiwiZXhwIjoxNzMyOTY4MDA1LCJpZCI6IktUNDViek5BMzQwWGE3TCIsInJlZnJlc2hhYmxlIjp0cnVlLCJ0eXBlIjoiYXV0aCJ9.mxHqwy4zaukvc9HRhKB_LA84UelQjo37rhTAykryV80",
      );

      assert.isTrue(store.isAuthRecord, "non-superuser token");

      // superuser token
      store.save(
        "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJjb2xsZWN0aW9uSWQiOiJwYmNfMzE0MjYzNTgyMyIsImV4cCI6MTczMjk2ODAwNSwiaWQiOiJLVDQ1YnpOQTM0MFhhN0wiLCJyZWZyZXNoYWJsZSI6dHJ1ZSwidHlwZSI6ImF1dGgifQ.k73nw7y3RFBm-_S0RcmJrGQ_imJPgbUZk6VT0kW0igc",
      );

      assert.isFalse(store.isAuthRecord, "superuser token");
    });
  });

  describe("get isSuperuser()", () => {
    test("Should checks if the stored token is for superuser", () => {
      const store = new LocalAuthStore();

      assert.isFalse(store.isSuperuser, "empty token (initial)");

      // non-superuser token
      store.save(
        "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJjb2xsZWN0aW9uSWQiOiJwYmNfMTIzIiwiZXhwIjoxNzMyOTY4MDA1LCJpZCI6IktUNDViek5BMzQwWGE3TCIsInJlZnJlc2hhYmxlIjp0cnVlLCJ0eXBlIjoiYXV0aCJ9.mxHqwy4zaukvc9HRhKB_LA84UelQjo37rhTAykryV80",
      );
      assert.isFalse(store.isSuperuser, "non-superuser token");

      // superuser token
      store.save(
        "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJjb2xsZWN0aW9uSWQiOiJwYmNfMzE0MjYzNTgyMyIsImV4cCI6MTczMjk2ODAwNSwiaWQiOiJLVDQ1YnpOQTM0MFhhN0wiLCJyZWZyZXNoYWJsZSI6dHJ1ZSwidHlwZSI6ImF1dGgifQ.k73nw7y3RFBm-_S0RcmJrGQ_imJPgbUZk6VT0kW0igc",
      );
      assert.isTrue(store.isSuperuser, "superuser token");

      // non-superuser record
      store.save(
        "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJjb2xsZWN0aW9uSWQiOiJwYmNfMTIzIiwiZXhwIjoxNzMyOTY4MDA1LCJpZCI6IktUNDViek5BMzQwWGE3TCIsInJlZnJlc2hhYmxlIjp0cnVlLCJ0eXBlIjoiYXV0aCJ9.mxHqwy4zaukvc9HRhKB_LA84UelQjo37rhTAykryV80",
        { id: "abc", collectionId: "abc", collectionName: "abc" },
      );
      assert.isFalse(store.isSuperuser, "non-superuser record");

      // superuser record
      store.save(
        "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJjb2xsZWN0aW9uSWQiOiJwYmNfMTIzIiwiZXhwIjoxNzMyOTY4MDA1LCJpZCI6IktUNDViek5BMzQwWGE3TCIsInJlZnJlc2hhYmxlIjp0cnVlLCJ0eXBlIjoiYXV0aCJ9.mxHqwy4zaukvc9HRhKB_LA84UelQjo37rhTAykryV80",
        { id: "abc", collectionId: "abc", collectionName: "_superusers" },
      );
      assert.isTrue(store.isSuperuser, "superuser record");
    });
  });

  describe("loadFromCookie()", () => {
    test("Should populate the store with the parsed cookie data", () => {
      const store = new LocalAuthStore();

      const data = {
        token: "test_token",
        record: { id: 123 },
      };

      store.loadFromCookie("pb_auth=" + JSON.stringify(data));

      assert.equal(store.token, data.token);
      assert.deepEqual((store.record as any).id, data.record?.id);
    });

    test("Should not throw on pb_auth=null cookie value (upstream bug)", () => {
      const store = new LocalAuthStore();
      store.save("test_token", { id: "123" } as any);
      store.loadFromCookie("pb_auth=null");
      assert.equal(store.token, "");
      assert.equal(store.record, null);
    });
  });

  describe("exportToCookie()", () => {
    test("Should generate a cookie from the store data (with default options)", () => {
      const store = new LocalAuthStore();
      store.save(
        "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJ0ZXN0IjoxMjMsImV4cCI6MTkwODc4NDgwMH0.vVbRVx-Bs7pusxfU8TTTOEtNcUEYSzmJUboC68PB5iE",
        { id: "1" } as any,
      );

      const result = store.exportToCookie();

      assert.equal(
        result,
        "pb_auth=%7B%22token%22%3A%22eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJ0ZXN0IjoxMjMsImV4cCI6MTkwODc4NDgwMH0.vVbRVx-Bs7pusxfU8TTTOEtNcUEYSzmJUboC68PB5iE%22%2C%22record%22%3A%7B%22id%22%3A%221%22%7D%7D; Path=/; Expires=Thu, 27 Jun 2030 10:00:00 GMT; HttpOnly; Secure; SameSite=Strict",
      );
    });

    test("Should generate a cookie from the store data (with custom options)", () => {
      const store = new LocalAuthStore();
      store.save(
        "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJ0ZXN0IjoxMjMsImV4cCI6MTkwODc4NDgwMH0.vVbRVx-Bs7pusxfU8TTTOEtNcUEYSzmJUboC68PB5iE",
        {
          id: "1",
          email: "test@example.com",
          collectionId: "test_collection_id",
          verified: true,
          name: "test",
        } as any,
      );

      const result = store.exportToCookie(
        {
          path: "/a/b/c",
          expires: new Date("2022-01-01"),
          httpOnly: true,
        },
        "custom_key",
      );

      assert.equal(
        result,
        "custom_key=%7B%22token%22%3A%22eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJ0ZXN0IjoxMjMsImV4cCI6MTkwODc4NDgwMH0.vVbRVx-Bs7pusxfU8TTTOEtNcUEYSzmJUboC68PB5iE%22%2C%22record%22%3A%7B%22id%22%3A%221%22%2C%22email%22%3A%22test%40example.com%22%2C%22collectionId%22%3A%22test_collection_id%22%2C%22verified%22%3Atrue%2C%22name%22%3A%22test%22%7D%7D; Path=/a/b/c; Expires=Sat, 01 Jan 2022 00:00:00 GMT; HttpOnly; Secure; SameSite=Strict",
      );
    });

    test("Should strip the record data in the generated cookie if exceed 4096", () => {
      const store = new LocalAuthStore();
      store.save(
        "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJ0ZXN0IjoxMjMsImV4cCI6MTkwODc4NDgwMH0.vVbRVx-Bs7pusxfU8TTTOEtNcUEYSzmJUboC68PB5iE",
        {
          id: "1",
          email: "test@example.com",
          collectionId: "test_collection_id",
          verified: true,
          name: "a".repeat(4000),
        } as any,
      );

      const result = store.exportToCookie({
        path: "/a/b/c",
        expires: new Date("2022-01-01"),
        httpOnly: true,
      });

      assert.equal(
        result,
        "pb_auth=%7B%22token%22%3A%22eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJ0ZXN0IjoxMjMsImV4cCI6MTkwODc4NDgwMH0.vVbRVx-Bs7pusxfU8TTTOEtNcUEYSzmJUboC68PB5iE%22%2C%22record%22%3A%7B%22id%22%3A%221%22%2C%22email%22%3A%22test%40example.com%22%2C%22collectionId%22%3A%22test_collection_id%22%2C%22verified%22%3Atrue%7D%7D; Path=/a/b/c; Expires=Sat, 01 Jan 2022 00:00:00 GMT; HttpOnly; Secure; SameSite=Strict",
      );
    });
  });

  describe("onChange()", () => {
    test("Should trigger the onChange() callbacks", () => {
      const store = new LocalAuthStore();

      let callback1Calls = 0;
      let callback2Calls = 0;

      const removal1 = store.onChange(() => {
        callback1Calls++;
      }, true);

      const removal2 = store.onChange(() => {
        callback2Calls++;
      });

      // trigger save() change
      store.save("test");
      assert.equal(callback1Calls, 2); // +1 because of the immediate invocation
      assert.equal(callback2Calls, 1);

      // trigger clear() change
      store.clear();
      assert.equal(callback1Calls, 3);
      assert.equal(callback2Calls, 2);

      // remove the second listener (aka. callback1Calls shouldn't be called anymore)
      removal1();

      store.save("test");
      assert.equal(callback1Calls, 3);
      assert.equal(callback2Calls, 3);

      // remove the second listener (aka. callback2Calls shouldn't be called anymore)
      removal2();

      store.save("test");
      assert.equal(callback1Calls, 3);
      assert.equal(callback2Calls, 3);
    });
  });
});
