// Runs the two servers' `migrate` commands and servers on separate sites and
// normalizes what differs by nature. Not part of `bun test`: run
// `bun run test:reference`.

import { Database } from "bun:sqlite";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { RunResult as ServerRunResult } from "@test/support/executable";
import { executable, startServer } from "@test/support/executable";
import { defaultLayout, requireTool } from "@test/support/reference-tools";
import { startUpstream } from "@test/support/upstream";

export type Kind = "upstream" | "iglo.base";
export const kinds: ReadonlyArray<Kind> = ["upstream", "iglo.base"];

export interface Site {
  kind: Kind;
  root: string;
  dataDir: string;
  migrationsDir: string;
}

export function newSite(kind: Kind, parent?: string): Site {
  const root = mkdtempSync(join(parent ?? tmpdir(), "iglo-base-migrations-"));
  return {
    kind,
    root,
    dataDir: join(root, "pb_data"),
    migrationsDir: join(root, "pb_migrations"),
  };
}

export async function binaryOf(kind: Kind): Promise<string> {
  return kind === "upstream" ? requireTool("pocketbase", defaultLayout) : executable();
}

export interface RunResult {
  exitCode: number;
  stdout: string;
  stderr: string;
}

// A fresh `users` is superuser-only in iglo.base (D48, checked by
// fresh-install.test.ts). Give both sites the same initial rules and mail
// templates so the snapshots still expose differences introduced by migrations.
async function withUpstreamDefaults(site: Site): Promise<void> {
  if (site.kind === "upstream" || existsSync(site.dataDir)) {
    return;
  }
  // without the site's own migrations
  const empty = mkdtempSync(join(tmpdir(), "iglo-base-migrations-fresh-"));
  const args = ["migrate", "up", "--dir", site.dataDir, "--migrationsDir", empty];
  const created = Bun.spawn([await binaryOf(site.kind), ...args], {
    cwd: empty,
    stdin: "ignore",
    stdout: "ignore",
    stderr: "pipe",
  });
  if ((await created.exited) !== 0) {
    throw new Error(`fresh pb_data failed: ${await new Response(created.stderr).text()}`);
  }
  rmSync(empty, { recursive: true });
  const db = new Database(join(site.dataDir, "data.db"));
  try {
    db.query(
      "UPDATE _collections SET options=replace(options, '{APP_URL}/auth/', '{APP_URL}/_/#/auth/') WHERE type='auth'",
    ).run();
    const owner = "id = @request.auth.id";
    db.query(
      "UPDATE _collections SET listRule=?, viewRule=?, createRule='', updateRule=?, deleteRule=? WHERE name='users'",
    ).run(owner, owner, owner, owner);
  } finally {
    db.close();
  }
}

// Runs the binary in the site's root, with stdin given or closed.
export async function runIn(site: Site, args: Array<string>, stdin?: string): Promise<RunResult> {
  await withUpstreamDefaults(site);
  const proc = Bun.spawn([await binaryOf(site.kind), ...args, "--dir", site.dataDir], {
    cwd: site.root,
    stdin: stdin === undefined ? "ignore" : new TextEncoder().encode(stdin),
    stdout: "pipe",
    stderr: "pipe",
    env: { ...process.env, NO_COLOR: "1" },
    timeout: 30_000,
  });
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  return { exitCode, stdout, stderr };
}

export function writeMigrations(site: Site, files: Record<string, string>): void {
  mkdirSync(site.migrationsDir, { recursive: true });
  for (const [name, text] of Object.entries(files)) {
    writeFileSync(join(site.migrationsDir, name), text);
  }
}

export function readMigrations(site: Site) {
  const files: Record<string, string> = {};
  for (const name of readdirSync(site.migrationsDir).toSorted()) {
    files[name] = readFileSync(join(site.migrationsDir, name), "utf8");
  }
  return files;
}

// What differs by nature: the log time, the site's path, a file's unix time,
// and in an error goja's script position.
export function normalizeOutput(text: string, site: Site): string {
  return text
    .replaceAll(/^\d{4}\/\d{2}\/\d{2} \d{2}:\d{2}:\d{2} /gm, "")
    .replaceAll(site.root, "ROOT")
    .replaceAll(/\d{10}_/g, "TIME_")
    .replaceAll(/ at [^ ]*pb\.js:\d+:\d+(\(\d+\))?/g, "");
}

export const superuser = { identity: "admin@example.com", password: "1234567890" };

export interface Server {
  url: string;
  token: string;
  stop(): Promise<ServerRunResult | void>;
}

// Starts the site's server with automigrate on, with a superuser.
export async function serveSite(site: Site, args: Array<string> = []): Promise<Server> {
  const upsert = await runIn(site, ["superuser", "upsert", superuser.identity, superuser.password]);
  if (upsert.exitCode !== 0) {
    throw new Error(`superuser upsert failed: ${upsert.stderr}`);
  }

  const serverArgs = ["--automigrate=true", "--migrationsDir", site.migrationsDir, ...args];
  const server =
    site.kind === "upstream"
      ? await startUpstream({ dataDir: site.dataDir, args: serverArgs })
      : await startServer(serverArgs, site.dataDir);

  const res = await fetch(`${server.url}/api/collections/_superusers/auth-with-password`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(superuser),
  });
  const { token } = (await res.json()) as { token: string };
  return { url: server.url, token, stop: () => server.stop() };
}

export async function api(
  server: Server,
  method: string,
  path: string,
  body?: unknown,
): Promise<Response> {
  const init: RequestInit = {
    method,
    headers: { authorization: server.token, "content-type": "application/json" },
  };
  if (body !== undefined) {
    init.body = JSON.stringify(body);
  }
  return fetch(`${server.url}${path}`, init);
}
