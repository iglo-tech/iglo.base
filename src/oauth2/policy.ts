// iglo.base addition. Secrets and signup authority live outside pb_data.
import { createHmac, timingSafeEqual } from "node:crypto";
import type { App } from "@/app/app";

type Value = string | boolean | number | null | Array<Value> | { [key: string]: Value };
export type Setup = Record<string, Value>;

export interface OAuthPolicy {
  collectionId: string;
  provider: string;
  appId: string;
  origin: string;
  returnPath: string;
  signup: boolean;
  linkVerifiedEmail?: boolean;
  presets: Setup;
  writable: Array<string>;
  requiredChanges?: Array<string>;
  endpoint: string;
  secretEnv: string;
  timeoutMs?: number;
}

export function endpoint(value: string): URL {
  const url = new URL(value);
  if (
    url.username ||
    url.password ||
    url.hash ||
    !(url.protocol === "https:" || (url.protocol === "http:" && url.hostname === "127.0.0.1"))
  ) {
    throw new Error("OAuth2 requires HTTPS or IPv4 loopback");
  }
  return url;
}

function object(value: unknown): value is Setup {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

// Managed collections accept record writes only from superusers, whatever
// their stored rules say. Startup has already validated the configuration;
// an unreadable value throws here and refuses the write.
export function isManagedCollection(app: App, collectionId: string): boolean {
  const raw = app.getenv("IGLO_OAUTH2");
  if (!raw) {
    return false;
  }
  const entries: unknown = JSON.parse(raw);
  if (!Array.isArray(entries)) {
    throw new Error("Invalid IGLO_OAUTH2");
  }
  return entries.some((p) => object(p) && p["collectionId"] === collectionId);
}

export function oauthPolicies(app: App): Map<string, OAuthPolicy> {
  const policies = new Map<string, OAuthPolicy>();
  const entries: unknown = JSON.parse(app.getenv("IGLO_OAUTH2") || "[]");
  if (!Array.isArray(entries)) {
    throw new Error("Invalid IGLO_OAUTH2");
  }
  for (const p of entries as Array<OAuthPolicy>) {
    const timeout = p.timeoutMs ?? 3000;
    if (
      !/^[\w-]+$/.test(p.collectionId) ||
      typeof p.collectionId !== "string" ||
      policies.has(p.collectionId) ||
      !["google", "oidc", "oidc2", "oidc3"].includes(p.provider) ||
      typeof p.appId !== "string" ||
      !p.appId.trim() ||
      typeof p.signup !== "boolean" ||
      (p.linkVerifiedEmail !== undefined && typeof p.linkVerifiedEmail !== "boolean") ||
      endpoint(p.origin).origin !== p.origin ||
      !p.returnPath.startsWith("/") ||
      new URL(p.returnPath, p.origin).origin !== p.origin ||
      !object(p.presets) ||
      !Array.isArray(p.writable) ||
      !p.writable.every((k) => typeof k === "string") ||
      (p.requiredChanges !== undefined &&
        (!Array.isArray(p.requiredChanges) ||
          !p.requiredChanges.every((k) => p.writable.includes(k)))) ||
      !Number.isInteger(timeout) ||
      timeout < 1 ||
      timeout > 10_000 ||
      typeof p.secretEnv !== "string" ||
      app.getenv(p.secretEnv).length < 32
    ) {
      throw new Error("Invalid IGLO_OAUTH2 policy");
    }
    endpoint(p.endpoint);
    policies.set(p.collectionId, p);
  }
  return policies;
}

export async function readJSONBytes(response: Response): Promise<Buffer> {
  if (!response.ok || !response.body) {
    throw new Error("Bad OAuth2 upstream response");
  }
  const chunks: Array<Uint8Array> = [];
  let size = 0;
  const reader: Pick<
    ReadableStreamDefaultReader<Uint8Array>,
    "read" | "cancel"
  > = response.body.getReader();
  for (;;) {
    const { value: chunk, done } = await reader.read();
    if (done) {
      break;
    }
    size += chunk.length;
    if (size > 65_536) {
      await reader.cancel();
      throw new Error("OAuth2 upstream response too large");
    }
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

export async function decide(
  policy: OAuthPolicy,
  app: App,
  signal: AbortSignal,
  identity: { email: string; sub: string },
  recordId?: string,
): Promise<Setup> {
  const id = crypto.randomUUID();
  const event = recordId ? "oauth2.login" : "oauth2.signup";
  const body = JSON.stringify({
    id,
    event,
    timestamp: Math.floor(app.clock.now().getTime() / 1000),
    appId: policy.appId,
    data: {
      collectionId: policy.collectionId,
      provider: policy.provider,
      ...identity,
      recordId,
      presets: recordId ? undefined : policy.presets,
    },
  });
  const secret = app.getenv(policy.secretEnv);
  if (secret.length < 32) {
    throw new Error("Missing OAuth2 policy secret");
  }
  const sign = (raw: string | Buffer) => createHmac("sha256", secret).update(raw).digest("hex");
  const response = await fetch(policy.endpoint, {
    method: "POST",
    body,
    redirect: "error",
    signal: AbortSignal.any([signal, AbortSignal.timeout(policy.timeoutMs ?? 3000)]),
    headers: { "Content-Type": "application/json", "X-Iglo-Signature": sign(body) },
  });
  const raw = await readJSONBytes(response);
  const mac = response.headers.get("X-Iglo-Signature") ?? "";
  if (!/^[a-f0-9]{64}$/.test(mac) || !timingSafeEqual(Buffer.from(mac), Buffer.from(sign(raw)))) {
    throw new Error("Invalid OAuth2 policy signature");
  }
  const result: unknown = JSON.parse(raw.toString());
  if (
    !object(result) ||
    result["id"] !== id ||
    result["allow"] !== true ||
    Object.keys(result).some((k) => !["id", "allow", "changes"].includes(k))
  ) {
    throw new Error("OAuth2 denied");
  }
  const changes = result["changes"] === undefined ? {} : result["changes"];
  if (
    !object(changes) ||
    (!recordId && policy.requiredChanges?.some((k) => !Object.hasOwn(changes, k))) ||
    Object.keys(changes).some((k) => recordId || !policy.writable.includes(k))
  ) {
    throw new Error("Invalid OAuth2 policy changes");
  }
  return changes;
}
