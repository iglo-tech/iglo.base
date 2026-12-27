import { ClientResponseError } from "@iglo.tech/iglo.base";
import {
  createBearerClient,
  createRequestCookieAdapter,
  createServerClient,
  createSessionCache,
  SSR_NO_CACHE_HEADERS,
  type ServerClient,
} from "@iglo.tech/iglo.base/ssr";

const privateHeaders = {
  ...SSR_NO_CACHE_HEADERS,
  "Referrer-Policy": "no-referrer",
  "Content-Security-Policy": "default-src 'none'; form-action 'self'; frame-ancestors 'none'",
};

function json(body: object, status = 200): Response {
  return Response.json(body, { status, headers: privateHeaders });
}

function failure(error: unknown): Response {
  if (error instanceof ClientResponseError) {
    const mfaId = error.response["mfaId"];
    if (error.status === 401 && typeof mfaId === "string") {
      return json({ mfaId }, 401);
    }
    const status = error.status >= 400 && error.status < 500 ? error.status : 502;
    return json({ error: "Request failed" }, status);
  }
  return json({ error: "Service unavailable" }, 503);
}

type FormFields = Awaited<ReturnType<Request["formData"]>>;

function required(form: FormFields, key: string): string {
  const value = form.get(key);
  if (typeof value !== "string" || !value) {
    throw new ClientResponseError({ status: 400 });
  }
  return value;
}

function account(pb: ServerClient): Response {
  const user = pb.authStore.record;
  return user?.collectionName === "users" ? json({ id: user.id }) : json({ error: "Sign in" }, 401);
}

async function action(path: string, form: FormFields, pb: ServerClient): Promise<Response> {
  const users = pb.collection("users");
  const challenge = form.get("mfaId");
  const mfa = typeof challenge === "string" && challenge ? { mfaId: challenge } : {};
  const email = () => required(form, "email");
  const password = () => required(form, "password");
  const token = path.split("/")[3] ?? "";
  switch (path) {
    case "/login": {
      const identity = email();
      const secret = password();
      await users.authWithPassword(identity, secret, { body: { identity, password: secret, ...mfa } });
      return account(pb);
    }
    case "/request-otp": {
      const { otpId } = await users.requestOTP(email());
      return json({ otpId });
    }
    case "/otp": {
      const otpId = required(form, "otpId");
      const code = required(form, "code");
      await users.authWithOTP(otpId, code, { body: { otpId, password: code, ...mfa } });
      return account(pb);
    }
    case "/logout":
      pb.authStore.clear();
      break;
    case "/refresh":
      await pb.auth.verify();
      return account(pb);
    case "/request-password-reset":
      await users.requestPasswordReset(email());
      break;
    case "/request-verification":
      await users.requestVerification(email());
      break;
    case "/request-email-change":
      await users.requestEmailChange(email());
      break;
    case "/auth/confirm-verification/" + token:
      await users.confirmVerification(token);
      break;
    case "/auth/confirm-password-reset/" + token:
      await users.confirmPasswordReset(token, password(), required(form, "passwordConfirm"));
      pb.authStore.clear();
      break;
    case "/auth/confirm-email-change/" + token:
      await users.confirmEmailChange(token, password());
      pb.authStore.clear();
      break;
    default:
      return json({ error: "Unknown route" }, 404);
  }
  return json({ ok: true });
}

// A mail scanner's GET must never consume the action. The form posts back to the same URL.
function confirmationForm(kind: string): Response {
  const fields = [];
  if (kind !== "verification") {
    fields.push('<label>Password <input type="password" name="password" required></label>');
  }
  if (kind === "password-reset") {
    fields.push('<label>Repeat password <input type="password" name="passwordConfirm" required></label>');
  }
  return new Response(
    '<!doctype html><title>Confirm account action</title><form method="post">' +
      fields.join(" ") + '<button>Confirm</button></form>',
    // no-referrer would also suppress the Origin needed by the form POST.
    { headers: { ...privateHeaders, "Referrer-Policy": "strict-origin", "Content-Type": "text/html; charset=utf-8" } },
  );
}

export function createPrivateApp(url: string, appOrigin: string) {
  const { origin, protocol, hostname } = new URL(appOrigin);
  const local = ["127.0.0.1", "localhost", "[::1]"].includes(hostname);
  if (protocol !== "https:" && !(local && protocol === "http:")) {
    throw new TypeError("APP_ORIGIN requires HTTPS outside loopback");
  }
  const sessionCache = createSessionCache();
  return async (request: Request): Promise<Response> => {
    const path = new URL(request.url).pathname;
    if (request.method === "GET" && path === "/api/me") {
      try {
        const pb = await createBearerClient({ request, url, collection: "users" });
        return json({ id: pb.authStore.record?.id });
      } catch (error) {
        return failure(error);
      }
    }
    if (request.method === "GET") {
      const kind = /^\/auth\/confirm-(verification|password-reset|email-change)\/[^/]+$/.exec(path)?.[1];
      if (kind) {
        return confirmationForm(kind);
      }
      if (path !== "/me") {
        return json({ error: "Unknown route" }, 404);
      }
    } else if (request.method !== "POST") {
      return json({ error: "Method not allowed" }, 405);
    } else if (request.headers.get("origin") !== origin) {
      return json({ error: "Invalid origin" }, 403);
    }
    const cookies = createRequestCookieAdapter(request, { secure: protocol === "https:" });
    try {
      const pb = await createServerClient({ url, cookies, sessionCache, requireVerifiedSession: true });
      if (pb.authStore.record && pb.authStore.record.collectionName !== "users") {
        pb.authStore.clear();
        return cookies.applyToResponse(json({ error: "Sign in" }, 401));
      }
      if (request.method === "GET") {
        return cookies.applyToResponse(account(pb));
      }
      const form = await request.formData().catch(() => null);
      const response = form ? await action(path, form, pb) : json({ error: "Expected form data" }, 400);
      return cookies.applyToResponse(response);
    } catch (error) {
      return cookies.applyToResponse(failure(error));
    }
  };
}

if (import.meta.main) {
  const { PB_URL, APP_ORIGIN, PORT } = Bun.env;
  if (!PB_URL || !APP_ORIGIN) {
    throw new Error("Set PB_URL and APP_ORIGIN");
  }
  Bun.serve({
    hostname: "127.0.0.1",
    port: Number(PORT ?? 3000),
    fetch: createPrivateApp(PB_URL, APP_ORIGIN),
  });
}
