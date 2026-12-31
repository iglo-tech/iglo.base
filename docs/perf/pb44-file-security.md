# File security fix benchmark

Measured on the local test app with local storage, creating 24 new `demo1`
records serially. Each record uploaded one 1 MiB file; the reported latency is
the median of the 24 `saveRecord` calls. The baseline used the checked-out
`src/fields/file.ts`; the patched run used the file handling validation added
for this change. The same test process and fixture were used for each run.

| Version | Payload per create | Median create latency | Slowest create |
| --- | ---: | ---: | ---: |
| Baseline | 1 MiB | 4.32 ms | 15.02 ms |
| Patched | 1 MiB | 4.78 ms | 12.89 ms |

This small local run adds 0.46 ms to the median. The measurement includes the
record save and local file write, and excludes app startup. It does not measure
S3 latency.
