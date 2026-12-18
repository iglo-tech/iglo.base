import { createHmac, timingSafeEqual } from "node:crypto";
import { lookup } from "node:dns/promises";
import { request as http } from "node:http";
import { request as https } from "node:https";
import { isIP } from "node:net";

export function sign(key: string, body: string | Uint8Array): string {
  return createHmac("sha256", key).update(body).digest("hex");
}
export function authentic(key: string, body: Uint8Array, signature: unknown): boolean {
  return (
    typeof signature === "string" &&
    /^[0-9a-f]{64}$/.test(signature) &&
    timingSafeEqual(Buffer.from(signature), Buffer.from(sign(key, body)))
  );
}

export type Post = (
  url: URL,
  ip: string,
  body: string,
  signature: string,
) => Promise<{ body: Uint8Array; signature?: string }>;

export function publicAddress(ip: string): boolean {
  if (isIP(ip) !== 4) {
    return false;
  }
  const [a = 0, b = 0, c = 0] = ip.split(".").map(Number);
  return (
    ip !== "168.63.129.16" &&
    a > 0 &&
    a < 224 &&
    ![10, 127].includes(a) &&
    !(a === 100 && b >= 64 && b <= 127) &&
    !(a === 169 && b === 254) &&
    !(a === 172 && b >= 16 && b <= 31) &&
    !(a === 192 && (b === 168 || (b === 0 && (c === 0 || c === 2)) || (b === 88 && c === 99))) &&
    !(a === 198 && (b === 18 || b === 19 || (b === 51 && c === 100))) &&
    !(a === 203 && b === 0 && c === 113)
  );
}
function permitted(ip: string, tls: boolean) {
  if (isIP(ip) === 4) {
    const [a, b = 0] = ip.split(".").map(Number);
    return (
      a === 10 ||
      a === 127 ||
      (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && b === 168) ||
      (tls && publicAddress(ip))
    );
  }
  if (isIP(ip) !== 6 || ip.includes("%")) {
    return false;
  }
  const host = new URL("http://[" + ip + "]").hostname.slice(1, -1);
  if (host === "fd00:ec2::254") {
    return false;
  }
  return (
    host === "::1" ||
    /^f[cd][0-9a-f]{2}:/.test(host) ||
    (tls &&
      /^[23][a-f0-9]{3}:/.test(host) &&
      !/^(2002:|2001:0?:|2001:db8:|3fff:[0-9a-f]{0,3}:)/.test(host))
  );
}
function hostname(url: URL) {
  return url.hostname.replaceAll(/^\[|\]$/g, "");
}
export function destination(raw: string) {
  const invalid = new Error("Invalid webhook destination");
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw invalid;
  }
  const host = hostname(url);
  if (
    !/^https?:\/\/[^/?#@]+(\/[^?#]*)?$/.test(raw) ||
    /[\s\\]/.test(raw) ||
    url.username ||
    url.password ||
    url.port === "0" ||
    (isIP(host)
      ? !permitted(host, url.protocol === "https:")
      : !/^([a-z0-9_-]+\.)*[a-z0-9_-]+$/.test(host) || /^(metadata|instance-data)(\.|$)/.test(host))
  ) {
    throw invalid;
  }
  return url;
}
// Resolve for every attempt. Dial only the checked numeric address, with
// the original authority for Host and certificate verification.
export const post: Post = async (url, pin, body, signature) => {
  const tls = url.protocol === "https:";
  const host = hostname(url);
  const end = performance.now() + 3000;
  let ip = pin || host;
  if (!isIP(ip)) {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const answers = await Promise.race([
        lookup(host, { all: true }),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new Error("Webhook DNS timeout")), 3000);
        }),
      ]);
      const safe = answers.filter((a) => permitted(a.address, tls));
      ip = (safe.find((a) => a.family === 4) ?? safe[0])?.address ?? "";
    } finally {
      clearTimeout(timer);
    }
  }
  if (!permitted(ip, tls) || performance.now() >= end) {
    throw new Error("Unsafe webhook address");
  }
  const request = tls ? https : http;
  return new Promise((resolve, reject) => {
    const req = request(
      {
        hostname: ip,
        port: Number(url.port || (tls ? 443 : 80)),
        servername: isIP(host) ? undefined : host,
        agent: false,
        method: "POST",
        path: url.pathname,
        rejectUnauthorized: true,
        headers: {
          Host: url.host,
          "Content-Type": "application/json",
          "Content-Length": Buffer.byteLength(body),
          "X-Iglo-Signature": signature,
        },
      },
      (res) => {
        const chunks: Array<Buffer> = [];
        let size = 0;
        res.on("error", reject);
        res.on("data", (chunk: Buffer) => {
          size += chunk.length;
          if (size > 8192) {
            reject(new Error("Oversized webhook response"));
            res.destroy();
            return;
          }
          chunks.push(chunk);
        });
        res.on("end", () => {
          if (!res.complete || !res.statusCode || res.statusCode < 200 || res.statusCode >= 300) {
            reject(new Error("Webhook delivery failed"));
            return;
          }
          const header = res.headers["x-iglo-signature"];
          resolve({
            body: Buffer.concat(chunks),
            signature: typeof header === "string" ? header : undefined,
          });
        });
      },
    );
    const deadline = setTimeout(() => {
      req.destroy();
      reject(new Error("Webhook timeout"));
    }, end - performance.now());
    req.on("error", reject);
    req.on("close", () => {
      clearTimeout(deadline);
      reject(new Error("Webhook connection closed"));
    });
    req.end(body);
  });
};
