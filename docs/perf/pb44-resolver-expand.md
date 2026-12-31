# PB 0.43 resolver aliases and expand callback

## Setup

| | |
|---|---|
| Date | 2026-12-30 |
| Machine | AMD Ryzen 5 1600 (6 cores), 16 GiB RAM, Linux 7.0.0-48-generic |
| Bun | 1.5.0 |
| Before | Worktree HEAD, before the resolver alias change |
| After | Same worktree with hyphenated resolver aliases |

## Method

Ran `bun test ./test/resolver/bench.ts` once before and once after the alias change. Resolve + build figures are medians of 2,000 runs after 200 warm-up runs. Operations per second are `1000 / median milliseconds`. The benchmark resolves the filter, updates the record query with joins and multi-match subqueries, and builds SQL; it does not execute the query.

The multi-join case is `self_rel_one.self_rel_one.self_rel_one.title = 'test'` on `demo4`. The back-relation case is `demo4_via_rel_one_cascade.title ?= 'test'` on `demo3`. Rule runs allow hidden fields; guest filter runs do not.

## Results

| Filter | Mode | Before (ms) | Before (ops/s) | After (ms) | After (ops/s) |
|---|---|---:|---:|---:|---:|
| 3-level relation join | Rule | 0.051 | 19,608 | 0.052 | 19,231 |
| 3-level relation join | Guest filter | 0.044 | 22,727 | 0.046 | 21,739 |
| Back-relation join | Rule | 0.192 | 5,208 | 0.195 | 5,128 |
| Back-relation join | Guest filter | 0.190 | 5,263 | 0.196 | 5,102 |

Each result is a single benchmark run. The alias delimiter change has a small measurement spread in these samples; the benchmark does not show a material resolution cost change.
