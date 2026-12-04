// The scenario shards (test/scenarios/suites.ts) together hold every
// scenario of every suite exactly once, in suite order, and each shard has
// its test file in both modes.

import { expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { join, resolve } from "node:path";

import { scenarioShards, suites, suitesOfShard } from "@test/scenarios/suites";

test("every scenario is in exactly one shard", () => {
  const all = suites.flatMap((suite) => suite.scenarios);
  const sharded = Array.from({ length: scenarioShards }, (_, i) =>
    suitesOfShard(i + 1).flatMap((suite) => suite.scenarios),
  ).flat();
  expect(sharded.length).toBe(all.length);
  expect(new Set(sharded).size).toBe(all.length);
  for (const scenario of all) {
    expect(sharded).toContain(scenario);
  }
});

test("a shard keeps its suites' order and names", () => {
  for (let shard = 1; shard <= scenarioShards; shard++) {
    const names = suitesOfShard(shard).map((suite) => `${suite.file} ${suite.func}`);
    const order = suites.map((suite) => `${suite.file} ${suite.func}`);
    expect(names).toEqual(order.filter((name) => names.includes(name)));
  }
});

test("there is no shard 0 or past the last", () => {
  expect(() => suitesOfShard(0)).toThrow();
  expect(() => suitesOfShard(scenarioShards + 1)).toThrow();
});

test("each shard has its test file in both modes, and there are no others", () => {
  const repoRoot = resolve(import.meta.dir, "../..");
  for (const dir of ["test/scenarios", "test/differential"]) {
    for (let shard = 1; shard <= scenarioShards + 1; shard++) {
      const file = join(repoRoot, dir, `scenarios-${shard}.test.ts`);
      expect([file, existsSync(file)]).toEqual([file, shard <= scenarioShards]);
    }
  }
});
