import { createHmac, timingSafeEqual } from "node:crypto";
import { request } from "node:https";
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

// Only connect to an operator-pinned public IPv4. No resolver, proxy,
// redirects, pool reuse or decompression. Keep TLS and Host bound to the URL.
export function publicAddress(ip: string): boolean {
  if (isIP(ip) !== 4) {
    return false;
  }
  const [a = 0, b = 0] = ip.split(".").map(Number);
  return (
    a > 0 &&
    a < 224 &&
    ![10, 127].includes(a) &&
    !(a === 100 && b >= 64 && b <= 127) &&
    !(a === 169 && b === 254) &&
    !(a === 172 && b >= 16 && b <= 31) &&
    !(a === 192 && [0, 88, 168].includes(b)) &&
    !(a === 198 && [18, 19, 51].includes(b)) &&
    !(a === 203 && b === 0)
  );
}
export const post: Post = (url, ip, body, signature) =>
  new Promise((resolve, reject) => {
    const req = request(
      {
        hostname: ip,
        port: Number(url.port || 443),
        servername: url.hostname,
        agent: false,
        method: "POST",
        path: url.pathname,
        rejectUnauthorized: true,
        headers: {
          Host: url.hostname,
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
    }, 3000);
    req.on("error", reject);
    req.on("close", () => {
      clearTimeout(deadline);
      reject(new Error("Webhook connection closed"));
    });
    req.end(body);
  });
