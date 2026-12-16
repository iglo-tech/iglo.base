# Linux x64 executable compilation

Measured on Ubuntu 26.04.1, AMD Ryzen 5 1600, six logical CPUs. Server sources and bytecode flags match commit `72c41d637c3b04c608651f06f6808c10a71736c0`. The AOT column uses the production command in `scripts/compile.ts` in this change. The stable binary uses Bun 1.4.5+a7733435c. Both canary columns use npm 1.4.5-canary.20261215.1 (reports 1.5.0-canary.1+835db4a3f). Comparing against stable includes the runtime upgrade. Comparing against canary bytecode isolates the compilation mode.

| Metric | Stable bytecode | Canary bytecode | Canary AOT | AOT vs stable | AOT vs canary bytecode |
|---|---:|---:|---:|---:|---:|
| Compile wall time (ms) | 1325.3 | 1221.4 | 2851.3 | +115.1% | +133.4% |
| Executable (bytes) | 122022064 | 172337616 | 92871568 | −23.9% | −46.1% |
| Spawn to healthy (ms) | 113.15 | 132.75 | 55.79 | −50.7% | −58.0% |
| List p50 (ms) | 0.7588 | 0.6994 | 0.6185 | −18.5% | −11.6% |
| List p95 (ms) | 1.5180 | 1.4634 | 1.1916 | −21.5% | −18.6% |
| Requests/s | 1126.4 | 1220.1 | 1411.8 | +25.3% | +15.7% |
| Process CPU (ms) | 1958.0 | 1846.5 | 849.9 | −56.6% | −54.0% |
| Idle RSS (KiB) | 93460 | 77442 | 60236 | −35.5% | −22.2% |
| Peak RSS (KiB) | 131790 | 112688 | 78762 | −40.2% | −30.1% |

## Reproduce

Use the repository Bun pin, a disk-backed TMPDIR and free loopback port 19876.

```sh
bun install --frozen-lockfile
IGLO_VERSION=1.3.0-aot bun run build
bun test/perf/aot.ts > "$TMPDIR/iglo-base-aot.jsonl"
```

The benchmark rebuilds the executable for each mode with the same versioned dashboard pack. Compile time excludes the common dashboard and SDK builds. It rotates the first variant each round and runs one server at a time. Discard one build and one server run per variant, then take medians over three builds and twelve independent starts per variant. Each start uses a fresh copy of the synthetic PocketBase test fixture. Poll health at 2 ms intervals, read VmRSS 100 ms after health, then issue 100 warmup and 1000 timed sequential loopback GETs to `/api/collections/demo2/records?sort=id&fields=id,title`. All variants returned the same three records byte for byte and exited cleanly on SIGTERM. Pool the 12,000 timed latencies per variant for the median and nearest-rank p95. Rates include body verification. VmHWM is read before shutdown. CPU includes startup, warmup, all requests and shutdown, excluding the client.

This is a short, warm-cache, single-client workload on a shared host with other processes active. It includes JIT warmup costs and does not predict sustained load. The compiler warns about dynamic worker URLs and regexes. All four workers are explicit entries. Local x64 checks covered CLI and migrations, files, backups, logs and the distroless image (version, health and clean stop). Linux arm64 requires its native runner and was not measured here. Cross-compilation is unsupported.
