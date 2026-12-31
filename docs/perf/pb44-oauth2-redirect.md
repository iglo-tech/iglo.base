# OAuth2 redirect confirmation

What the confirmation step of the all-in-one OAuth2 redirect (PocketBase v0.43.0 and v0.44.0) costs on `POST /api/realtime` and `/api/oauth2-redirect`. Before is `d4993e6b`.

2026-12-31, AMD Ryzen 5 1600 (6 cores), Linux 7.0, Bun 1.5.0 from source. `bun test/perf/realtime/oauth2-redirect.ts` sends requests one at a time through the router in-process, without sockets. A run gives the median of 7 rounds of 3,000 requests. The table shows the median and the range of 5 such runs, alternating before and after.

| Request | Before | After |
|---|---:|---:|
| Subscribe to a record topic | 85.0 µs (72.9-93.1) | 89.4 µs (80.1-121.8) |
| Subscribe to `@oauth2` | 76.3 µs (63.4-84.7) | 67.7 µs (50.3-102.5) |
| Redirect from the connection's IP | 27.0 µs (18.3-34.3) | 23.8 µs (18.6-26.5) |
| Redirect from another IP | 16.1 µs (14.9-20.1), refused | 32.1 µs (26.5-65.9), confirmation page |

Other work kept the host at a load average of 24 to 30, so the ranges overlap and differences of a few microseconds mean nothing. The first three rows show no measurable change. Rendering the confirmation page adds about 16 µs to a redirect that was refused before. Message delivery is unchanged and was not measured.
