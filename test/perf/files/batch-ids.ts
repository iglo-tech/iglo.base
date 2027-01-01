// The time of a batch create with a 1 MiB file on S3 (versitygw), by whether
// its custom id exists, for docs/perf/batch-upload-ids.md. Run by hand:
//
//   bun run build
//   bun test/perf/files/batch-ids.ts <work dir> <executable> [runs]

import { cpSync, mkdirSync } from "node:fs";
import { join, resolve } from "node:path";

import { superuserToken } from "@test/scenarios/record-crud";
import { freePort } from "@test/support/executable";
import { startVersitygw, testS3Credentials } from "@test/support/versitygw";

const root = resolve(process.argv[2] ?? ".");
const executable = resolve(process.argv[3] ?? "dist/iglo-base");
const runs = Number(process.argv[4] ?? 100);
const takenId = "existingrecord1";
const content = new Uint8Array(1 << 20).fill(120);

const dataDir = join(root, "pb_data");
mkdirSync(root, { recursive: true });
cpSync(resolve(import.meta.dir, "../../fixtures/pocketbase"), dataDir, { recursive: true });
const s3 = await startVersitygw("perf");
const port = await freePort();
const url = `http://127.0.0.1:${port}`;
const server = Bun.spawn(
  [executable, "serve", "--http", `127.0.0.1:${port}`, "--dir", dataDir, "--automigrate=false"],
  { stdout: "ignore", stderr: "inherit", cwd: root },
);

async function healthy(): Promise<boolean> {
  try {
    return (await fetch(`${url}/api/health`)).ok;
  } catch {
    return false;
  }
}

async function setup(method: string, path: string, body: unknown): Promise<void> {
  const res = await fetch(url + path, {
    method,
    headers: { Authorization: superuserToken, "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  if (!res.ok) {
    throw new Error(`${path}: ${await res.text()}`);
  }
}

async function create(collection: string, id: string, token: string, status: number) {
  const body = new FormData();
  const item = { method: "POST", url: `/api/collections/${collection}/records`, body: { id } };
  body.set("@jsonPayload", JSON.stringify({ requests: [item] }));
  body.set("requests.0.doc", new File([content], "file.txt"));
  const headers = new Headers();
  if (token !== "") {
    headers.set("Authorization", token);
  }
  const start = performance.now();
  const res = await fetch(`${url}/api/batch`, { method: "POST", headers, body });
  const text = await res.text();
  const time = performance.now() - start;
  if (res.status !== status) {
    throw new Error(`${collection} ${id}: ${res.status} ${text}`);
  }
  return time;
}

const freeId = (): string => crypto.randomUUID().replaceAll("-", "").slice(0, 15);

const cases = [
  { name: "refused guest, existing id", send: () => create("closed", takenId, "", 400) },
  { name: "refused guest, free id", send: () => create("closed", freeId(), "", 400) },
  { name: "allowed guest, existing id", send: () => create("open", takenId, "", 400) },
  { name: "allowed guest, free id", send: () => create("open", freeId(), "", 200) },
  { name: "superuser, existing id", send: () => create("closed", takenId, superuserToken, 400) },
  { name: "superuser, free id", send: () => create("closed", freeId(), superuserToken, 200) },
].map((c) => ({ ...c, times: new Array<number>() }));

try {
  while (!(await healthy())) {
    await Bun.sleep(50);
  }
  await setup("PATCH", "/api/settings", {
    batch: { enabled: true, maxRequests: 50, timeout: 3 },
    rateLimits: { enabled: false },
    s3: {
      enabled: true,
      bucket: s3.bucket,
      region: testS3Credentials.region,
      endpoint: s3.endpoint,
      accessKey: testS3Credentials.accessKeyId,
      secret: testS3Credentials.secretAccessKey,
      forcePathStyle: true,
    },
  });
  for (const [name, createRule] of [
    ["closed", "@request.auth.id != ''"],
    ["open", ""],
  ] as const) {
    await setup("POST", "/api/collections", {
      name,
      type: "base",
      createRule,
      fields: [{ name: "doc", type: "file", maxSelect: 1, maxSize: 2 << 20 }],
    });
    await setup("POST", `/api/collections/${name}/records`, { id: takenId });
  }

  // the cases take turns, so that the host's load reaches all of them
  for (let i = -5; i < runs; i++) {
    for (const c of cases) {
      const time = await c.send();
      if (i >= 0) {
        c.times.push(time);
      }
    }
  }

  for (const { name, times } of cases) {
    const sorted = times.toSorted((a, b) => a - b);
    const at = (p: number) => (sorted[Math.floor((sorted.length - 1) * p)] as number).toFixed(1);
    console.log(`${name}: p10 ${at(0.1)} ms, p50 ${at(0.5)} ms, p90 ${at(0.9)} ms`);
  }
} finally {
  server.kill();
  await server.exited;
  await s3.stop();
}
