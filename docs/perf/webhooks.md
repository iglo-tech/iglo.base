# Webhook integration measurements

Linux x64, Ryzen 5 1600, Bun 1.4.5, 2026-12-16. Baseline `9cafc093`. Measurements cover the default service with webhooks disabled. A configured policy adds receiver latency, and each matching notification adds a synchronous SQLite queue insert on persistent storage. These numbers do not estimate receiver throughput.

## Record writes

A local Bun probe opened a fresh fixture app, selected demo2 and ran five consecutive groups of 500 synchronous inserts with `newRecord`, a random UUID title and `saveRecordNoValidateSync`. Durations include ID creation and SQLite writes. The database grew between groups. Timings in milliseconds, in run order.

| Revision | Group 1 | Group 2 | Group 3 | Group 4 | Group 5 |
|---|---:|---:|---:|---:|---:|
| Baseline | 127.8 | 113.3 | 67.9 | 73.8 | 55.4 |
| With webhook integration | 112.8 | 93.7 | 84.2 | 94.4 | 63.0 |

The median moved from 73.8 to 93.7 ms. The ranges overlap and the machine was shared. This small sample does not isolate a causal change.

## Realtime

`bun test/perf/realtime/measure.ts --target iglo-base --connections 20`, compiled executable. Client latency in milliseconds. Each public and authenticated 64-byte run sends 20 broadcasts. The 16 KiB run sends five.

| Broadcast | Baseline p50 | Baseline p99 | Updated p50 | Updated p99 |
|---|---:|---:|---:|---:|
| Public 64 B | 2.5 | 4.4 | 2.4 | 4.2 |
| Public 16 KiB | 5.4 | 8.0 | 5.1 | 7.1 |
| Authenticated 64 B | 2.9 | 4.8 | 3.1 | 6.6 |

No missed messages in either run. Peak RSS was 63.6 MiB before and 63.5 MiB after. The authenticated p99 increased by 1.8 ms in this sample.
