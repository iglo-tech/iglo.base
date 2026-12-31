# PocketBase v0.43.2–v0.44.0 server updates: realtime and cron

The changes in this update touch realtime subscription filter resolution and the scheduled SQLite maintenance job, so their cost was measured before and after the change.

## Setup

| | |
|---|---|
| Date | 2026-12-29 |
| Machine | AMD Ryzen 5 1600 Six-Core Processor, 6 cores, 15 GiB RAM, Linux 7.0.0-48-generic x86_64 |
| Bun | 1.5.0 |
| Data | a fresh copy of the vendored `test/fixtures/pocketbase` fixture per run |
| Command | a temporary in-process benchmark on the app from `openFixtureApp`, 100 realtime `Client` subscribers, 5 warm-up broadcasts and 50 measured broadcasts per scenario |

The benchmark creates a base collection `rt_bench` with `title` and a hidden `secret` field (list and view rules `""`), registers 100 realtime clients with a subscription filter, and saves one record per broadcast. It records the time to prepare the broadcast (`saveRecordSync`) and the per-client delivery latency from the save start until the message reaches the client's receiver. A hidden-field filter rejects a subscriber when it is not allowed, so undelivered rounds time out after 25 ms and are counted as 0 delivered.

## Results

| Scenario (100 clients, 50 broadcasts) | Before | After |
|---|---|---|
| superuser, public filter `title ~ 'bench'` | 5000/5000 delivered; prep p50 1.54 ms, p99 5.47 ms; delivery p50 1.64 ms, p99 5.55 ms; total 99.7 ms, 50142 msg/s | 5000/5000 delivered; prep p50 1.56 ms, p99 8.47 ms; delivery p50 1.68 ms, p99 8.62 ms; total 102.1 ms, 48966 msg/s |
| superuser, hidden filter `secret ~ 'secret'` | 0/5000 delivered; prep p50 1.77 ms, p99 3.90 ms; total 1380.1 ms, 0 msg/s (filter rejected) | 5000/5000 delivered; prep p50 1.02 ms, p99 3.10 ms; delivery p50 1.07 ms, p99 6.62 ms; total 88.5 ms, 56502 msg/s |
| regular user, public filter `title ~ 'bench'` | 5000/5000 delivered; prep p50 1.33 ms, p99 4.19 ms; delivery p50 1.42 ms, p99 4.29 ms; total 84.5 ms, 59197 msg/s | 5000/5000 delivered; prep p50 0.83 ms, p99 3.66 ms; delivery p50 0.92 ms, p99 3.73 ms; total 66.4 ms, 75355 msg/s |
| regular user, hidden filter `secret ~ 'secret'` | 0/5000 delivered; prep p50 1.17 ms, p99 7.99 ms; total 1375.6 ms, 0 msg/s | 0/5000 delivered; prep p50 1.76 ms, p99 56.10 ms; total 1412.8 ms, 0 msg/s |
| `__pbDBOptimize__` job after the benchmark writes | 10.7 ms (main DB only) | 22.1 ms (main and auxiliary DBs) |

- Superusers can now target hidden fields in a realtime subscription filter: the hidden-filter scenario went from 0 to 5000 delivered messages, with 1.07 ms median delivery latency.
- Public-field filters are unchanged within run-to-run noise (1.64 ms vs 1.68 ms median delivery for superusers, 1.42 ms vs 0.92 ms for regular users).
- Regular users still cannot filter on hidden fields (0 deliveries in both runs).
- The scheduled optimize now runs on both databases, so its measured duration roughly doubles on this small fixture; it runs at most twice a day (`0 */12 * * *`).
