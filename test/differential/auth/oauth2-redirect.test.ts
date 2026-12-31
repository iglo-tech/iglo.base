// The OAuth2 redirect endpoint (src/apis/record-auth-with-oauth2-redirect.ts)
// against the reference PocketBase v0.42.3 binary: each scenario of
// test/scenarios/record-auth-oauth2-redirect.ts runs on its own copy of the
// fixture per server, both must meet the expectations, and the two
// observations (status, Location, body, every SSE message) must be equal
// once client ids and the app-owned result destinations are normalized.
// Scenarios newer than the pinned binary (`since`) are skipped until the
// baseline moves. Not part of `bun test`: run `bun run test:reference`.

import { describe, expect, test } from "bun:test";

import { observe } from "@test/realtime/run";
import { normalize } from "@test/realtime/scenario";
import type { Observation } from "@test/realtime/scenario";
import {
  oauth2RedirectScenarios,
  upstreamObservation,
} from "@test/scenarios/record-auth-oauth2-redirect";
import { startServer } from "@test/support/executable";
import { readLock } from "@test/support/reference-tools";
import { startUpstream } from "@test/support/upstream";

const pinned = readLock().upstream.tag.slice(1);

describe("apis/record_auth_with_oauth2_redirect_test.go", () => {
  for (const scenario of oauth2RedirectScenarios) {
    const tooNew =
      scenario.since !== undefined && Bun.semver.order(pinned, scenario.since.slice(1)) < 0;
    test.skipIf(tooNew)(
      `${scenario.func} ${scenario.name}`,
      async () => {
        const [upstream, igloBase] = await Promise.all([
          observe(scenario, (dataDir) => startUpstream({ dataDir })),
          observe(scenario, (dataDir) => startServer([], dataDir)),
        ]);
        const expected = upstreamObservation(upstream) as Observation;
        scenario.check?.(expected);
        scenario.check?.(igloBase);
        expect(normalize(igloBase, false)).toBe(normalize(expected, false));
      },
      60_000,
    );
  }
});
