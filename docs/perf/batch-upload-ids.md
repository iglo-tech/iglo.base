# S3 batch uploads and existing ids

Run on 2027-01-01 on the shared host (6 cores, other work running), with Bun 1.5.0 against a local versitygw. Script: `test/perf/files/batch-ids.ts`. One `POST /api/batch` with one create and a 1 MiB file; 100 requests per case and run, the cases taking turns. Two runs per executable, alternating; each cell gives the medians of both. Before is `f2bcebcc`.

| Caller and custom id | Before, p50 | After, p50 |
|---|---:|---:|
| Refused by the create rule, existing id | 6.6, 8.0 ms | 16.4, 13.9 ms |
| Refused by the create rule, free id | 15.7, 20.3 ms | 16.4, 14.7 ms |
| Allowed guest, existing id (400) | 6.6, 7.9 ms | 16.5, 14.1 ms |
| Allowed guest, free id (200) | 14.6, 17.7 ms | 14.8, 13.6 ms |
| Superuser, existing id (400) | 6.6, 8.6 ms | 7.6, 6.1 ms |
| Superuser, free id (200) | 15.2, 18.4 ms | 15.9, 13.6 ms |

- A refused caller now waits as long for an existing id as for a free one: the medians differ by 0.0 and 0.8 ms, within the noise between runs, against 9.1 and 12.3 ms before.
- The cost is one upload and one delete for a create that fails on an existing id, unless a superuser sends it. Creates that succeed do the same work as before.
