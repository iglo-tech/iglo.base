# Private Bun backend

The browser talks to this app. Only the server connects to iglo.base. An ordinary `users` auth collection with password login and a test user is enough. Configure SMTP and enable OTP in that collection to exercise the email flows. Set iglo.base's application URL to `APP_ORIGIN` so mail goes to this app.

From a checkout, install the workspace and build the SDK once. For a separate app, install `@iglo.tech/iglo.base` and copy [server.ts](server.ts).

```sh
bun install --frozen-lockfile
bun run sdk:build
PB_URL=http://127.0.0.1:8090 APP_ORIGIN=http://127.0.0.1:3000 bun examples/bun/server.ts
```

The example binds to loopback on `PORT` (default 3000). Use HTTPS for the public origin behind a trusted reverse proxy. Forward the original Origin header unchanged. Keep access logs free of action URLs and query strings. The session cookie is HttpOnly and host-only. Loopback HTTP omits the secure prefix and flag.

Submit URL-encoded or multipart forms. Every POST requires the application's Origin header, including login. All responses are private and non-cacheable.

| Route | Request |
|---|---|
| `POST /login` | `email`, `password`. A 401 containing `mfaId` means a second factor is required. |
| `POST /request-otp` | `email`. Save the returned `otpId` for the next step. |
| `POST /otp` | `otpId`, `code` from the email, and `mfaId` when completing MFA. For OTP first, pass the challenge to `/login` instead. |
| `GET /me` | Session cookie. Returns the current user's ID. |
| `POST /refresh`, `POST /logout` | Send an empty form and the session cookie. |
| `POST /request-password-reset`, `POST /request-verification`, `POST /request-email-change` | `email`. Email change needs a signed-in session and the new address. |
| `GET /auth/confirm-{verification,password-reset,email-change}/{TOKEN}` | Review the form in the app. A POST to the same URL completes the action. |
| `GET /api/me` | A refreshable user token in `Authorization: Bearer …`. Cookies are ignored. |

Use the [SSR guide](../../docs/ssr.md#private-backends) for framework hooks, restricted workers and Bun realtime. The [integration tests](../../test/sdk/backend-first.test.ts) drive this app against an isolated server and local SMTP sink.
