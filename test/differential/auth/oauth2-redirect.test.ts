// The OAuth2 redirect endpoint (src/apis/record-auth-with-oauth2-redirect.ts)
// against the reference PocketBase v0.42.3 binary: each scenario of
// test/scenarios/record-auth-oauth2-redirect.ts runs on its own copy of the
// fixture per server, both must meet the expectations, and the two
// observations (status, Location, body, every SSE message) must be equal
// once client ids and the app-owned result destinations are normalized. Not part of `bun test`: run
// `bun run test:reference`.

import { describe, expect, test } from "bun:test";

import { observe } from "@test/realtime/run";
import { normalize } from "@test/realtime/scenario";
import { oauth2RedirectScenarios } from "@test/scenarios/record-auth-oauth2-redirect";
import { startServer } from "@test/support/executable";
import { startUpstream } from "@test/support/upstream";

describe("apis/record_auth_with_oauth2_redirect_test.go", () => {
  for (const scenario of oauth2RedirectScenarios) {
    test(`${scenario.func} ${scenario.name}`, async () => {
      const [upstream, igloBase] = await Promise.all([
        observe(scenario, (dataDir) => startUpstream({ dataDir })),
        observe(scenario, (dataDir) => startServer([], dataDir)),
      ]);
      const expected = JSON.parse(
        JSON.stringify(upstream).replaceAll(
          "../_/#/auth/oauth2-redirect-",
          "http://localhost:8090/auth/oauth2-redirect-",
        ),
      ) as typeof upstream;
      scenario.check?.(expected);
      scenario.check?.(igloBase);
      expect(normalize(igloBase, false)).toBe(normalize(expected, false));
    }, 60_000);
  }
});
