# <img src="ui/public/images/logo.svg" width="36" height="36" align="center" alt=""> iglo.base

**A self-hosted backend in one file: database, auth, file storage, realtime and an admin dashboard. Built on Bun and SQLite, compatible with the data format of [PocketBase](https://pocketbase.io) v0.44.0.**

Existing PocketBase SDKs and `pb_data` work with iglo.base. The [private backend guide](docs/backend-first.md) covers deployment and common application patterns. Before moving to v2, review [app-owned auth links, CORS and the new defaults](docs/operations.md#upgrade). Before upgrading OAuth2, review [server-managed sign-in and the new defaults for client signup fields and unverified accounts](docs/oauth2.md). If you change your mind, PocketBase opens the same data again.

[Download](https://github.com/iglo-tech/iglo.base/releases/latest) · [Docker image](#docker) · [Operations guide](docs/operations.md) · [Move from PocketBase](docs/cutover.md) · [Differences](docs/differences.md) · [Why iglo.base?](docs/why-iglo-base.md)

[Signed webhooks](docs/design/15-webhooks.md) let operators require approval before selected requests and deliver notifications after commit. They are disabled by default. A separate queue outside `pb_data` stages write notifications before commit and holds uncertain outcomes for operator reconciliation.

## Quick start

1. Download the archive for your platform from the [latest release](https://github.com/iglo-tech/iglo.base/releases/latest) and unzip it.
2. Start the server:

   ```sh
   ./iglo-base serve
   ```

3. Open the installer link the server prints, create your first superuser, and you land in the dashboard at http://127.0.0.1:8090/_/.

For a service, a reverse proxy with TLS, backups and upgrades, see the [operations guide](docs/operations.md).

Your API is at http://127.0.0.1:8090/api/. All data goes into `pb_data/`: next to the executable when you start it with a path (`./iglo-base`), in the working directory when you start it by name through `PATH`. Pass `--dir` to choose (see the [operations guide](docs/operations.md#flags)).

Use any PocketBase client. The JavaScript SDK is published to npm as [`@iglo.tech/iglo.base`](sdk/README.md) (`npm install @iglo.tech/iglo.base`); it is a fork of the [PocketBase JavaScript SDK](https://ganigeorgiev.com/pocketbase/js-sdk) v0.30.0 that keeps the `pocketbase` package's API, ships ES modules only (no `./cjs`, `./umd` or script-tag build); the upstream `pocketbase` package works too:

```js
import PocketBase from "@iglo.tech/iglo.base"; // or "pocketbase"

const pb = new PocketBase("http://127.0.0.1:8090");
const posts = await pb.collection("posts").getList(1, 20);
```

### Platforms

| Platform | Archive |
|---|---|
| Linux x64 | `iglo-base_<version>_linux_amd64.zip` |
| Linux arm64 | `iglo-base_<version>_linux_arm64.zip` |

Only Linux is supported; on other systems, run from source with Bun. Check the archive with `sha256sum -c SHA256SUMS`.

### Docker

```sh
docker run -d --name iglo -p 127.0.0.1:8090:8090 -v iglo-data:/pb_data ghcr.io/iglo-tech/iglo.base:2.0.0
docker exec iglo /iglo-base superuser upsert admin@example.com 'a long password'
```

The image holds only the release executable. Data lives in `/pb_data`, migrations in `/pb_migrations`, static files in `/pb_public`. The process runs as uid 65532. To reuse a directory from PocketBase's image, see [Image](docs/releasing.md#image).

## What you get

- **Collections**: base, auth and view collections, 14 field types, indexes and API rules with PocketBase's filter language.
- **Records API**: list, filter, sort, expand relations, pick fields, batch requests.
- **Realtime**: subscriptions over server-sent events.
- **Auth**: password, one-time codes, MFA, OAuth2 with the same 30+ providers, impersonation and new-login alerts.
- **Files**: local disk or S3, thumbnails, protected files.
- **Email**: SMTP or `sendmail`, with editable templates.
- **Operations**: backups to disk or S3, request logs, rate limits, scheduled maintenance jobs.
- **Admin dashboard** at `/_/`: PocketBase's dashboard, branded as iglo.base.
- **Migrations**: JavaScript files in `pb_migrations`, `migrate` and `--automigrate`, as in PocketBase.
- **Schema as code**: an `iglo.schema.json` file in your repository, applied at startup with `serve --schema`, with TypeScript types for the SDK and typed migrations. Development and production modes ([docs/schema.md](docs/schema.md)).

## Performance

With one client, common requests take 0.5 ms to 3.1 ms, and lists are more than twice as fast as on PocketBase. With many clients at once, PocketBase answers simple requests faster, because it uses all CPU cores and iglo.base handles requests on one. Both servers were measured on the same 6-core machine with the same data: iglo.base compiled ahead of time with Bun 1.5.0, and PocketBase v0.42.3.

**Median response time** (lower is better; the faster server in bold):

| Request | 1 client: iglo.base | 1 client: PocketBase | 10 clients: iglo.base | 10 clients: PocketBase | 50 clients: iglo.base | 50 clients: PocketBase |
|---|---|---|---|---|---|---|
| Filter and sort | **3.14 ms** | 8.05 ms | **6.08 ms** | 11.49 ms | **31.26 ms** | 63.71 ms |
| List 30 records | **0.93 ms** | 2.08 ms | 3.11 ms | **3.03 ms** | 18.00 ms | **10.39 ms** |
| Expand a relation | **1.86 ms** | 4.21 ms | 9.51 ms | **5.45 ms** | 51.40 ms | **20.66 ms** |
| View one record | 0.53 ms | **0.42 ms** | 1.30 ms | **0.55 ms** | 6.71 ms | **2.16 ms** |
| Create a record | **0.55 ms** | 0.73 ms | 3.41 ms | **1.53 ms** | 18.70 ms | **7.08 ms** |

**Slowest 5% of requests with 50 clients** (the 95th percentile; lower is better):

| Request | iglo.base | PocketBase |
|---|---|---|
| Filter and sort | **39.08 ms** | 84.45 ms |
| List 30 records | **22.12 ms** | 50.51 ms |
| Expand a relation | **67.97 ms** | 72.53 ms |
| View one record | 10.29 ms | **7.49 ms** |
| Create a record | **29.84 ms** | 42.56 ms |

- **Filtered and sorted lists are about twice as fast at every load**, and serve 1,559 requests/s against 763 with 50 clients.
- **PocketBase handles more simple requests under heavy load.** With 50 clients it serves 16,416 views/s and 4,248 creates/s; iglo.base serves 7,262 and 2,505.
- **iglo.base's response times are steadier.** With 50 clients, the slowest 5% finish sooner than on PocketBase for every request type except viewing one record.
- **It starts in about 60 ms** on a database with 10,500 records (PocketBase: 41 ms to 60 ms).

**Memory** (RSS, lower is better):

| Situation | iglo.base | PocketBase |
|---|---|---|
| Just started, idle | 56 MiB | **30 MiB** |
| After the benchmark above | **130 MiB to 139 MiB** | 707 MiB to 795 MiB |
| Per open realtime connection (1,000 connections) | **18 KiB** | 56 KiB |
| Peak in a run with a 60 s request burst, request logs on | **175 MiB** | 5,294 MiB |

iglo.base starts with more memory, for the Bun runtime and its four database read workers, and then grows less under load. PocketBase also served more requests in the benchmark and in the burst run, about 2.4 times as many in the latter.

The method, the limits and every measurement are in [docs/perf/aot.md](docs/perf/aot.md).

## Moving from PocketBase

1. Stop PocketBase and back up the whole `pb_data` and `pb_migrations` directories.
2. Start iglo.base with the same flags on the same directories.
3. Clients keep the same URLs.

To go back, stop iglo.base and start PocketBase v0.44.0 on the same directory. The full checklist, with the flags that carry over and the checks to run, is in the [cutover runbook](docs/cutover.md). Data from PocketBase v0.40.x through v0.43.x works too.

## How it differs from PocketBase

iglo.base runs the same product with no extension surface. It does not have:

- JavaScript hooks (`pb_hooks`), custom routes or Go framework mode. See the [event matrix](docs/design/webhook-events.md) for what can move to a signed webhook receiver.
- Dashboard extensions.
- The `update` command. Download a new release, or pull a new image.
- Built-in HTTPS (`--https`, `serve example.com`). Put a reverse proxy such as Caddy or nginx in front for TLS.

A few edge cases behave slightly differently, such as error texts for malformed requests and the timing of query timeouts. Each one is listed in [Differences from PocketBase](docs/differences.md). Every other API response is checked against PocketBase v0.44.0 by a differential test suite.

## Status

The Linux server and its four workers are compiled ahead of time with Bun. Release 2.1.0 moves the baseline from PocketBase v0.42.3 to v0.44.0. iglo.base is maintained by [iglo-tech](https://github.com/iglo-tech) for its own projects and published as is: there is no support promise and no release schedule. It is not an official PocketBase project.

## For developers

You need [Bun](https://bun.sh) 1.4 or newer.

```sh
bun install
bun run build    # builds dist/iglo-base
bun run check    # lint, format, typecheck, tests, build
```

[AGENTS.md](AGENTS.md) lists every command and the project rules. The design is in [docs/design](docs/design/README.md), and releases are described in [docs/releasing.md](docs/releasing.md).

## License

MIT, the same license as PocketBase, from which iglo.base is derived. PocketBase's copyright notice is kept in [LICENSE](LICENSE).
