# SDK realtime in Bun

Bun 1.5.0 on Linux x64, using the packaged ESM bundle and a loopback `Bun.serve` SSE endpoint. The server sent `PB_CONNECT` and acknowledged the subscription POST, then sent 10,000 JSON events in order (578,890 bytes). The callback checked the sequence number. Each run opened a new client and closed the last subscription. These are medians of five runs after one warm-up.

| Client | Connect through POST | Deliver 10,000 events |
|---|---:|---:|
| Before, `fd2ce5c7` with the test EventSource shim | 0.920 ms | 24.049 ms |
| After, built-in streaming fetch with no DOM globals | 0.762 ms | 21.686 ms |

Before the change a bare Bun process could not establish the connection without a global EventSource. The shim gives a working baseline. The timings cover local stream parsing and SDK dispatch. They exclude database work, a real network and the reconnect backoff. Individual dispatch times varied from 17.2 to 41.2 ms in the new run, so small timing differences are inconclusive.
