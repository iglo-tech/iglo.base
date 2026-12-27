# File defaults and activity logging

On Linux x64 with Bun 1.5.0, start the source server on loopback with an isolated copy of the upstream fixture. Use the same stored settings and file flags on both runs. Read the full response body of each GET and check its size and 200 status. For the protected download, obtain a superuser file token before timing. Use 10 warmup requests and take the median elapsed time of five groups of 100 sequential requests per file.

| Fixture | Before (`d22ef074`) | With file defaults and redaction |
| --- | ---: | ---: |
| Public users avatar, 1,132 bytes | 130.34 ms / 100, 767 req/s | 101.55 ms / 100, 985 req/s |
| Protected demo1.file_one, 5 bytes | 161.40 ms / 100, 620 req/s | 124.32 ms / 100, 804 req/s |

The public timing ranges overlap. This is a check for a large regression on small, cached files. Host load varies, and the measurements do not establish a speedup. They exclude upload, token issuance and thumbnail generation. The protection default changes how new fields are created. Existing public files take the same download path, and protected queries now pass through log redaction.
