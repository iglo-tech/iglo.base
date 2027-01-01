# Files, mail, backups, jobs and logs

## Files

Ported from upstream `tools/filesystem` (about 5,100 lines, which include a vendored S3 client and a gocloud-derived local blob store) and `core/field_file.go`.

### Storage backends

| Backend | Upstream | iglo.base |
|---|---|---|
| Local | `fileblob` under `pb_data/storage`, with `.attrs` sidecars and bucket-escape checks | Same layout and sidecars ([Data compatibility](03-data-compatibility.md#the-pb_data-directory)), written atomically (temp file in the same directory, then rename) |
| S3 | in-house S3 client, settings `s3.enabled`, `bucket`, `region`, `endpoint`, `accessKey`, `secret`, `forcePathStyle` | Upstream's client ported on `fetch` (`src/tools/filesystem/internal/s3blob/`, M5.4a), with the same settings, keys, object metadata and raw errors. `Bun.S3Client` cannot return the raw error body API responses show. Backups, file storage and the test endpoint use it (`S3System`, `src/tools/filesystem/s3-system.ts`, asynchronous, beside the synchronous `System`). `newFilesystem()` reads the settings on each call, so turning `s3.enabled` on or off takes effect at once |

`POST /api/settings/test/s3` tests storage or backups S3 the same way.

### Uploads

- Multipart field names and the `+`/`-` modifiers for multi-file fields, `maxSelect`, `maxSize`, `mimeTypes` (sniffed, not trusted from the client), and `protected`.
- File names: sanitized base name, `_`, 10 random characters, original extension, as upstream.
- Upload, record save and old-file deletion order follows upstream: new files are written before the record commits; files replaced or removed in a save are deleted by the file field after commit; a failed save removes the files it wrote. After a record or collection delete, its storage directory is removed by a bounded background worker (`PB_FILES_DELETE_MAX_WORKERS`).
- On the local storage the file field stores and deletes synchronously, inside a write transaction when there is one. On S3 no network call runs in a transaction. A route's save reaches its upload outside of any transaction, after the validation, as upstream's does, and awaits it. A batch and an OAuth2 sign-up run in one transaction, so they upload first (`src/files/pre-upload.ts`): each file goes to its record's key, under the id the request gave or one reserved for the new record. An `id:autogenerate` modifier is resolved at this point, so the save takes the same id. When the id of a create belongs to a record already, nothing goes under it: a superuser's files are not sent, and anyone else's go under a random id and are deleted after the transaction. The rules run only in the transaction, so skipping the upload would show a caller they refuse, by the response time, that the record exists ([measurements](../perf/batch-upload-ids.md)). The upload's failure stays on the file and the save reports it where upstream's upload would fail, so an earlier validation error still answers first. When the transaction ends, the files no committed record refers to are deleted, except under an id that belongs to a record by then (the check of upstream's #8384 fix), and the response waits for that and for the deletes that follow the commit. A file above 6 MiB goes to S3 in parts from its D27 spill, at most five parts in memory. Measurements: `docs/perf/M5.4b-s3-files.md`.
- Multipart bodies are read by a port of Go's `mime/multipart` (`src/server/multipart.ts`, M3.1), which streams the body with Go's part, header and memory limits and quoted-printable decoding. As in Go's `ReadForm`, file part bytes past 16 MiB per request go to a temporary file in the OS temp directory, and the temporary files are removed when the request ends (D27, M3.2; [measurements](../perf/M3.2-files.md)).

### Serving

`GET /api/files/{collection}/{recordId}/{filename}` (M5.2) as upstream's `apis/file.go` and `System.Serve`: new files default to protected. The collection's view rule sees the identity from a valid file token (`?token=`, from `POST /api/files/token`) or a guest. Superuser file tokens obey `superuserIPs`. `Content-Disposition` is `inline` only for upstream's inline-safe types and `attachment` with `download=1`; `.svg`, `.css`, `.js`, `.mjs`, `.xlsx`, `.docx` and `.pptx` get upstream's fixed content types; `Content-Security-Policy` and `Cache-Control` as upstream, `X-Frame-Options` removed. Ranges, `If-*` preconditions and `Last-Modified` follow Go's `http.ServeContent`. The file is streamed from storage, not read into memory; a multipart/byteranges body is put together in memory up to 16 MiB, and a longer one is copied in pieces to a file in `pb_data/.pb_temp_to_delete` and sent from it, so that it keeps upstream's `Content-Length` (Bun sends a streamed body chunked); the file is unlinked once the response has opened it.

### Thumbnails

Behavior copied from upstream's `CreateThumb`:

| Size | Meaning |
|---|---|
| `WxH` | fill and crop from the center |
| `WxHt` | fill and crop from the top |
| `WxHb` | fill and crop from the bottom |
| `WxHf` | fit inside without cropping |
| `0xH`, `Wx0` | resize keeping the aspect ratio |

- Linear resampling: imaging v1.6.2's `Linear` filter, whose support grows with the reduction. `Fill` crops before it resizes for sources of at least 100×100 px and after it for smaller ones, as imaging does.
- Input: only originals stored as `image/png`, `image/jpg`, `image/jpeg`, `image/gif` (first frame) or `image/webp` are thumbed (upstream's `imageContentTypes`); others, TIFF and BMP included, serve the original. The JPEG EXIF orientation is applied as imaging v1.6.2 reads it: from the first APP1 segment only, so an Exif segment after an XMP one is ignored.
- Output format by the original's content type: JPEG (quality 95) and GIF (Plan 9 palette, Floyd–Steinberg dithering) stay in their format; everything else, including WebP, becomes PNG with `Content-Type: image/png`. (`createThumb` also keeps TIFF and BMP, which the API never reaches.)
- Only sizes listed in the field's `thumbs` option, plus the default `100x100`, are generated; others serve the original.
- Generated once, stored under `thumbs_<filename>/<size>_<filename>` with the content type above and no metadata (the same `.attrs` as upstream's), then served from storage. A thumb either server stored is served by the other (`test/differential/files/serve.test.ts`).
- Limits from upstream: `PB_THUMBS_MAX_SOURCE_PIXELS` (default 104,857,600 pixels, `100 << 20`, since v0.41.0), checked before the decode on the size Go's `image.DecodeConfig` reads (for a GIF the logical screen, not the first frame), read from the stored file through a bounded buffer before the original is read whole; `PB_THUMBS_MAX_WORKERS` (default NumCPU + 2) thumbs at once, one per thumb path; `PB_THUMBS_MAX_WAIT` (default 60 s) to start. Over the limit, on a damaged image or any other error, the original is served.
- Library ([D10](10-decisions.md#d10-thumbnails-without-native-addons-bunimage-and-upstreams-geometry), [measurements](../perf/M0.7-thumbnails.md)): `Bun.Image` decodes and encodes JPEG and PNG. The header is read by a port of `image.DecodeConfig` (JPEG, PNG, GIF, WebP), not by `Bun.Image`'s `metadata()`. `Bun.Image` decodes with `autoOrient: false`, and the port of imaging's `readOrientation` picks the `rotate`/`flip`/`flop` it applies; the geometry is planned on that turned size, and for a GIF on the first frame's size. The resize and crop are a port of imaging's, and GIF output a port of Go's `gif.Encode`. A walk to the JPEG EOI marker makes cut JPEGs fail as upstream's decoder does. Originals over 16 megapixels are first reduced by `Bun.Image` to at least 4 source pixels per thumb pixel; smaller ones take the exact path. The work runs in the app's thumb pool (`src/files/thumb-pool.ts`): Bun Workers started lazily, at most `PB_THUMBS_MAX_WORKERS`, an idle one stopped after 30 s, so a large image cannot stall requests. The original is read and the thumb stored on the main thread through the storage `System`, outside any database transaction ([measurements](../perf/M5.2-files.md)).
- A failed thumb falls back to the original and writes a warning to the app logs, as upstream does.
- The acceptance test compares output dimensions, format and the mean absolute error per channel against upstream's thumbnails, not bytes. The decoders differ: about 1/255 for JPEG and up to about 8/255 for lossy WebP (libwebp against x/image/webp).

## Mail

- **Transport:** `nodemailer`'s SMTP transport when `smtp.enabled` (`host`, `port`, `username`, `password`, `authMethod` `PLAIN` (default) or `LOGIN`, `tls`, `localName`), sending the message as upstream's mailyak writes it (`src/mail/mailyak.ts`), so headers, MIME structure and encodings match upstream's apart from the random boundaries and `Message-ID`. `tls` means implicit TLS; otherwise STARTTLS is used when the server offers it. Credentials are only sent over TLS or to `localhost`, `127.0.0.1` or `::1`, as Go's `net/smtp`. Otherwise the `sendmail` binary (`/usr/sbin/sendmail`, `/usr/bin/sendmail`, then `PATH`) with `-i -t`, as upstream. Since v0.41.0 an empty HTML body is not sent as an HTML part; `sendmail` messages without HTML are `text/plain`, carry custom headers and get a random `Message-ID`.
- **Client:** a new client per send from the current settings (`app.newMailClient()`), as upstream's `NewMailClient`. Upstream's dev-mode console print of each sent mail is an `OnMailerSend` hook default and is not ported (D5, no informational output).
- **Sender:** `meta.senderName` and `meta.senderAddress`.
- **Messages:** verification, password reset, email change confirmation, OTP, login alert, and the settings test email (all five templates for a test record), with upstream's subjects, bodies and placeholders ([Auth](06-auth.md#email-templates)). The login alert is sent before the auth response, with upstream's 15 s wait; a failure is logged and the new origin is not stored. The OTP email goes out in the background after the `_otps` row is written and does not hold up the response; a successful send sets the row's `sentTo`, a failed one is logged and removes the row (M4.2). The verification and password reset emails also go out in the background after the response is decided; a failed send is logged and changes nothing the client sees. The email change email is sent before the response, and a failed send is a 400 (M4.3). `registerSuperuserHooks`' mailer check is in the password reset send: no email to the installer superuser.
- **Tests** read messages from Mailpit and compare the raw messages to upstream's (`test/differential/mail/`).

## Backups

- `POST /api/backups` creates `<name>.zip` (default name generated from the `pb_backup_` prefix as upstream) with upstream's procedure: copy `data.db` and `auxiliary.db` with `VACUUM INTO`, then the rest of `pb_data`, excluding `backups/`, `.pb_temp_to_delete/` and files created after the backup started.
- One backup or restore at a time, as upstream (400 with upstream's "Try again later" error otherwise).
- Backup and restore suspend the log writer (D31) first: its queued batches are written and its `auxiliary.db` connection closed (it waits at most 60 s; a writer that does not finish by then is terminated and the batches it still holds are dropped and reported as an error) before the files are copied or replaced, and logs made meanwhile wait in the queue. It resumes when the zip is written or the restore fails; after a successful restore the restarted app starts a new writer.
- The VACUUM INTO copies, the compression and the zip reads and writes run in a worker of their own (`src/backups/backup-worker.ts`), started for each backup or restore. The walk over `pb_data` and the excluded list stay on the main thread, where file deletes and creates are synchronous, so what goes in the zip has no race between threads. A file deleted during a backup is kept with a hard link in the temp directory, or when `pb_data/storage` is on a mount of its own by a copy up to 64 KiB and an open descriptor above that, and zipped at the end. This goes on until the walk ends, where upstream stops at step 3 and a delete during step 6 fails the backup. Measurements: `docs/perf/M5.3-backups.md`.
- Restore extracts in the worker, refuses a zip whose `data.db` or `auxiliary.db` the app could not open before anything moves (upstream restarts on it and does not come back), moves the directories and restarts with `process.execve` (`app.restart`, `src/cli/serve.ts`: server stopped, `clearBootstrap`, execve). If execve fails, `pb_data` is reverted on closed databases and the same process bootstraps and serves again; upstream's server stays down and the process exits. Beyond upstream, the restore records its step in a marker file in `.pb_temp_to_delete`, `restore_phase.<step>` (`src/backups/restore-phase.ts`), and a step changes by renaming the marker, which is atomic and needs no free space, so the record is never empty or half written. Steps: `moving-old` (the old content is moving aside), `moving-new` (the old content is all aside, the extracted content is moving in), `swapped` (both moves done) and `reverted` (pb_data is the old data again). A start that finds the restore unfinished (a kill between two renames) rolls back before anything looks at `pb_data` (before the older-data check and before the databases open): `moving-new` moves what is in `pb_data` back to the extracted dir and becomes `moving-old`; `moving-old` moves the old content back and becomes `reverted`. Each step can be re-run, so a roll back killed at any point, or a start that fails after it, converges on the old data when it runs again. A kill therefore leaves the old data or the restored data and never a mix or an empty `pb_data`; upstream opens the half-moved directory and deletes the old content with the temp directory (M5.9). The invariant is that no code path deletes or moves over the only copy: the old dir is removed only when the marker is `swapped` or `reverted` (the bootstrap does it after a successful start, the record last), and a failed move or a failed marker rename between the two moves rolls back before anything is removed. A marker that exists but is empty, unknown or doubled while an old dir with content exists is not read as "no restore": the start is refused with a message naming where the old data is. No marker at all is upstream's own finished restore (iglo.base writes its marker before the first move): the start goes on, on the restored data, and clears the temp directory, as upstream's does. The marker lives in the temp directory that both servers clear at start, so it is no `pb_data` state either can see.
- Storage: `pb_data/backups` or S3 (`backups.s3`). A zip goes to S3 from its temp file, in 6 MiB parts above that size. A download first spools the requested bytes to `.pb_temp_to_delete`, as Bun sends a stream without its `Content-Length`. Measurements: `docs/perf/M5.4a-s3-backups.md`.
- Scheduled backups: `backups.cron` and `backups.cronMaxKeep`, as a built-in job.
- Restore: download or open the zip, extract into a temp directory, check it contains `data.db`, swap it with `pb_data` (keeping the old one until the restart succeeds, as upstream), then re-execute the process.
- Download uses a superuser file token, as upstream.
- Zip writing and reading are in-house (store and deflate only), unless a small dependency is justified in [Decisions](10-decisions.md).

## Jobs

Built-in jobs only, with upstream IDs and schedules, because `/api/crons` exposes them and the dashboard can run them:

| ID | Schedule | Work |
|---|---|---|
| `__pbLogsCleanup__` | `0 */6 * * *` | delete logs older than `logs.maxDays` |
| `__pbDBOptimize__` | `0 */12 * * *` | `PRAGMA wal_checkpoint(TRUNCATE)` on both files, `PRAGMA optimize=0x1fffe` on both files |
| `__pbMFACleanup__` | `0 * * * *` | delete expired `_mfas` rows |
| `__pbOTPCleanup__` | `0 * * * *` | delete expired `_otps` rows |
| `__pbRateLimitersCleanup__` | `2 * * * *` | prune in-memory rate-limit buckets |
| `__pbAutoBackup__` | `backups.cron` | scheduled backup named `@auto_pb_backup_…`, keeping `cronMaxKeep` auto backups |

The cron expression parser and scheduler are ported from upstream `tools/cron` (about 500 lines), with an injected clock. Only `serve` starts the ticker. On shutdown it stops before the databases close, and running jobs get 5 seconds to finish; a job that takes longer fails on the closed databases, into the log.

## Logs

- Request and app logs are rows in `auxiliary.db` `_logs`, with upstream's `level`, `message` and `data` shapes (`type`, `url`, `method`, `status`, `execTime`, `remoteIP`, `userIP`, `referer`, `userAgent`, `auth`, `error`, `details`).
- Settings: `logs.maxDays`, `minLevel`, `logIP`, `logAuthId`, `maxDataSize`.
- Writes are buffered as upstream's batch handler does: at 200 queued logs, 3 seconds after the last log, and when the app stops or restarts (`clearBootstrap`). Each batch is posted to the log worker (`src/logs/log-worker.ts`, D31), which inserts it in one transaction on its own `auxiliary.db` connection with upstream's pragmas, so a write never joins a request's transaction and a rolled back request still logs. When the main thread holds the auxiliary lock (log cleanup, `VACUUM`) the worker waits and retries, up to 12 times (about two minutes), and then drops the batch; any other write failure drops it at once. Stopping the app waits until the worker has written every queued log. A failed write goes to stderr with `log.Println`, as upstream's, and never back to the logger.
- `data` is stored as upstream's json/v2 writes it: sorted keys, its number format, and the `__pb_truncated__` form past `logs.maxDataSize`, with what its stream decoder keeps at the cut.
- A settings reload applies `logs.minLevel` and clears logs past `maxDays` or below `minLevel`, as upstream's does; with `maxDays` 0 it also runs `VACUUM`. Every bootstrap reloads the settings, so `superuser` and `migrate` clear old logs too.
- `GET /api/logs`, `/api/logs/stats` (hourly buckets) and `/api/logs/{id}` use the same filter language as records, over the log fields.
- `--dev` prints logs and SQL statements to the console, as upstream. Otherwise the app logs reach only `_logs`; the console shows the `serve` banner, command output and what upstream writes to stderr (a recovered job panic, a failed `_logs` write).
