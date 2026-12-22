# Bun 1.5.0 and ahead-of-time compilation

What the move from Bun 1.4.5 bytecode to Bun 1.5.0 AOT executables changed, and how the result compares with PocketBase v0.42.3. This report replaces the earlier one, which measured a 1.5.0 canary.

## Result

- **Start-up halved**: 110–114 ms to 57–62 ms on a 10,500-record database. PocketBase takes 41–60 ms.
- **Memory fell**: 80 to 56 MiB idle, 217 to 132 MiB after the HTTP benchmark.
- **Throughput rose 10% to 31%** over Bun 1.4.5 on every record workload with 50 clients. That gain comes from Bun 1.5.0, not from AOT: bytecode and AOT builds made with 1.5.0 are within 4% of each other there.
- **AOT costs nothing measurable on record requests.** On `/api/health`, which does almost no work, it is 11% slower than bytecode (14,828 against 16,671 req/s with 50 clients).
- **The [performance bar](../design/02-architecture.md#performance-bar) is not met for p50.** With 50 clients p50 is 1.73× PocketBase's for list, 3.11× for view and 2.64× for create; the bar is 1.5×. p95 meets it everywhere (0.44×, 1.37×, 0.70×). Earlier reports ran on a busier host, which slowed PocketBase (it uses every core) more than iglo.base and made the gap look smaller.

## Setup

| | |
|---|---|
| Date | 2026-12-22 |
| Host | AMD Ryzen 5 1600, 6 logical CPUs, Linux 7.0, 15 GiB RAM, shared with other agents |
| Sources | `c57c26a3`, the same for all three iglo.base builds |
| Bun 1.4.5 bytecode | `@oven/bun-linux-x64@1.4.5` (1.4.5+a7733435c), `--compile --bytecode` |
| Bun 1.5.0 bytecode | the pinned compiler (1.5.0+9749a871a), `--compile --bytecode` |
| Bun 1.5.0 AOT | the pinned compiler, the production command in `scripts/compile.ts` |
| PocketBase | v0.42.3 release binary from `bun run upstream:prepare` |

Only linux-x64 was measured, not linux-arm64.

## HTTP requests

`test/perf/compare/bench.ts`: 3,000 posts, 200 members, 20 teams; keep-alive clients in a separate process; 1.5 s warm-up, then 4 s measured per cell; a fresh server and a fresh copy of the data per run; one server at a time.

**Outside load.** A first session of five runs per server was discarded: other work on the host moved single cells by more than a factor of four and made AOT look slower than bytecode. The numbers below come from a second session with a rule fixed beforehand: a run counts only if processes outside the benchmark used at most 0.5 CPU cores on average (total CPU time from `/proc/stat` minus the benchmark's own cgroup). 23 of 37 runs were rejected. The target was five runs per server; the first pass hit its two-hour limit, so the target for the iglo.base builds was lowered to three, the count earlier reports used. The tables show medians of the accepted runs: five for PocketBase, three for each iglo.base build. The spread of req/s between accepted runs (maximum minus minimum, over the median) is at most 12% for the AOT build and at most 28% for PocketBase with 10 and 50 clients; with one client PocketBase's reaches 64%. No request failed.

Requests per second (higher is better):

| Workload | Clients | 1.4.5 bytecode | 1.5.0 bytecode | 1.5.0 AOT | PocketBase |
|---|---:|---:|---:|---:|---:|
| list 30 | 1 | 877 | 931 | 991 | 504 |
| list 30 | 10 | 2320 | 2897 | 2861 | 3054 |
| list 30 | 50 | 2228 | 2787 | 2690 | 3213 |
| filter + sort | 1 | 256 | 311 | 302 | 125 |
| filter + sort | 10 | 1411 | 1473 | 1569 | 851 |
| filter + sort | 50 | 1421 | 1546 | 1559 | 763 |
| expand author | 1 | 415 | 486 | 463 | 238 |
| expand author | 10 | 857 | 1025 | 965 | 1716 |
| expand author | 50 | 814 | 954 | 951 | 1817 |
| view | 1 | 1524 | 1779 | 1753 | 2011 |
| view | 10 | 5777 | 7135 | 6783 | 14941 |
| view | 50 | 6116 | 7438 | 7262 | 16416 |
| create | 1 | 1219 | 1427 | 1444 | 1150 |
| create | 10 | 1909 | 2445 | 2422 | 4862 |
| create | 50 | 1917 | 2487 | 2505 | 4248 |
| `/api/health` | 1 | 3225 | 3610 | 3156 | 4346 |
| `/api/health` | 10 | 14493 | 16123 | 14216 | 31661 |
| `/api/health` | 50 | 15047 | 16671 | 14828 | 42924 |

Latency, p50 / p95 in ms (lower is better):

| Workload | Clients | 1.4.5 bytecode | 1.5.0 bytecode | 1.5.0 AOT | PocketBase |
|---|---:|---:|---:|---:|---:|
| list 30 | 1 | 1.01 / 1.86 | 0.99 / 1.63 | 0.93 / 1.58 | 2.08 / 3.07 |
| list 30 | 10 | 3.63 / 8.08 | 2.89 / 6.44 | 3.11 / 6.20 | 3.03 / 5.94 |
| list 30 | 50 | 22.08 / 29.84 | 17.57 / 24.24 | 18.00 / 22.12 | 10.39 / 50.51 |
| filter + sort | 1 | 3.46 / 6.10 | 2.83 / 5.22 | 3.14 / 5.29 | 8.05 / 10.34 |
| filter + sort | 10 | 6.83 / 9.80 | 6.21 / 9.72 | 6.08 / 8.70 | 11.49 / 15.86 |
| filter + sort | 50 | 34.49 / 41.59 | 32.07 / 39.43 | 31.26 / 39.08 | 63.71 / 84.45 |
| expand author | 1 | 2.05 / 3.89 | 1.80 / 3.32 | 1.86 / 3.48 | 4.21 / 6.02 |
| expand author | 10 | 10.47 / 20.90 | 8.91 / 17.66 | 9.51 / 16.34 | 5.45 / 9.83 |
| expand author | 50 | 59.23 / 82.60 | 51.13 / 70.58 | 51.40 / 67.97 | 20.66 / 72.53 |
| view | 1 | 0.65 / 0.94 | 0.52 / 0.86 | 0.53 / 0.88 | 0.42 / 0.86 |
| view | 10 | 1.45 / 3.52 | 1.19 / 2.90 | 1.30 / 2.61 | 0.55 / 1.39 |
| view | 50 | 7.51 / 14.41 | 6.10 / 12.17 | 6.71 / 10.29 | 2.16 / 7.49 |
| create | 1 | 0.61 / 1.56 | 0.55 / 1.26 | 0.55 / 1.30 | 0.73 / 1.41 |
| create | 10 | 3.86 / 10.81 | 2.99 / 8.47 | 3.41 / 7.30 | 1.53 / 5.07 |
| create | 50 | 22.27 / 43.52 | 17.15 / 36.59 | 18.70 / 29.84 | 7.08 / 42.56 |
| `/api/health` | 1 | 0.28 / 0.48 | 0.24 / 0.44 | 0.29 / 0.47 | 0.20 / 0.35 |
| `/api/health` | 10 | 0.53 / 1.86 | 0.49 / 1.57 | 0.58 / 1.39 | 0.27 / 0.60 |
| `/api/health` | 50 | 2.82 / 5.43 | 2.58 / 5.12 | 3.10 / 4.91 | 1.01 / 2.45 |

RSS in the same accepted runs, MiB:

| | 1.4.5 bytecode | 1.5.0 bytecode | 1.5.0 AOT | PocketBase |
|---|---:|---:|---:|---:|
| Idle, 3 s after start (median) | 80 | 68 | 56 | 30 |
| After all workloads (range) | 215–219 | 192–193 | 130–139 | 707–795 |

PocketBase served more requests in that time, so it also wrote more request logs.

## The other measurements

These come from the first session and were **not** filtered for outside load; the host's load average was 2 to 5.

**Start-up** to the first `/api/health` 200, on 20 collections and 10,500 records (`startup-db.ts`, `startup-time.ts`), 15 starts per round, three rounds:

| | 1.4.5 bytecode | 1.5.0 bytecode | 1.5.0 AOT | PocketBase |
|---|---:|---:|---:|---:|
| Median of each round, ms | 110, 114, 114 | 113, 111, 110 | 58, 57, 62 | 41, 60, 52 |
| Minimum–maximum, ms | 86–141 | 87–147 | 37–88 | 28–65 |
| Process CPU, median of each round, ms | 276, 270, 296 | 304, 301, 281 | 96, 90, 108 | 42, 72, 67 |

**Realtime**, 1,000 connections (`test/perf/realtime/measure.ts`), median of three runs:

| | 1.5.0 AOT | PocketBase |
|---|---:|---:|
| RSS per connection, KiB | 18.0 | 56.4 |
| RSS with 1,000 subscribed connections, MiB | 78.8 | 85.2 |
| 64 B message, per client p50 / p99, ms | 22.4 / 42.5 | 15.3 / 35.0 |
| 16 KiB message, per client p50 / p99, ms | 39.3 / 63.5 | 54.2 / 73.0 |
| 64 B message with an auth rule, per client p50 / p99, ms | 23.9 / 42.8 | 36.0 / 65.2 |
| Messages missed | 0 | 0 |

**Request logs**, 32 clients (`test/perf/logs/measure.ts`), one run per server:

| | 1.5.0 AOT | PocketBase |
|---|---:|---:|
| List route, req/s; p99 ms | 5,205; 11.19 | 9,156; 35.47 |
| `/api/health`, req/s; p99 ms | 14,876; 4.85 | 40,536; 3.83 |
| 60 s burst on `/api/health`, req/s | 14,246 | 34,642 |
| Peak RSS, MiB | 175 | 5,294 |
| Rows in `_logs` after shutdown | 1,756,937 | 1,713,140 |

PocketBase answered about 4.3 million requests in the whole run, 2.4 times as many as iglo.base, so the peaks do not compare equal work. Its log holds fewer than half of its requests; the cause was not investigated.

## Compilation modes with one client

`test/perf/aot.ts`: three builds per variant, then twelve starts per variant, each on a fresh copy of the test fixture, with 100 warm-up and 1,000 timed sequential GETs of a three-record list. One extra build and one extra start per variant are discarded. Medians; the latencies pool all 12,000 requests. Also from the first session.

| Metric | 1.4.5 bytecode | 1.5.0 bytecode | 1.5.0 AOT |
|---|---:|---:|---:|
| Compile wall time (ms) | 1,451 | 1,213 | 2,983 |
| Executable (bytes) | 122,210,480 | 174,197,264 | 94,329,808 |
| Spawn to healthy (ms) | 119.0 | 112.8 | 53.0 |
| List p50 (ms) | 0.706 | 0.655 | 0.556 |
| List p95 (ms) | 1.457 | 1.324 | 1.107 |
| Requests/s | 1,216 | 1,328 | 1,549 |
| Process CPU (ms) | 1,945 | 1,822 | 803 |
| Idle RSS (KiB) | 92,538 | 76,630 | 59,130 |
| Peak RSS (KiB) | 130,206 | 114,754 | 77,524 |

AOT leads here because each run is short and includes the JIT's warm-up. The longer runs above show that the lead in throughput does not last.

The compiler warns about dynamic worker URLs and regular expressions; all four workers are explicit entry points. Cross-compilation is unsupported.

## Reproduce

One command at a time, on a quiet host with a disk-backed `TMPDIR` and free loopback port 19876:

```sh
bun install --frozen-lockfile && bun run upstream:prepare && bun run build
(cd "$TMPDIR" && npm pack @oven/bun-linux-x64@1.4.5 && tar xzf oven-bun-linux-x64-1.4.5.tgz)
bun test/perf/aot.ts "$TMPDIR/package/bin/bun" > "$TMPDIR/aot.jsonl"
nice -n 10 bun test/perf/compare/bench.ts --clients 1,10,50 \
  --workloads list,list-filter,list-expand1,view,create,health   # --exe picks another build
bun test/perf/compare/startup-db.ts "$TMPDIR/startup/pb_data"
bun test/perf/compare/startup-time.ts "$TMPDIR/startup/pb_data" --repeat 15   # --upstream for PocketBase
nice -n 10 bun test/perf/realtime/measure.ts
bun test/perf/logs/measure.ts iglo=dist/iglo-base upstream=.upstream/bin/pocketbase
```

The scripts do not reject runs with outside load; watch the host's CPU use while they run.
