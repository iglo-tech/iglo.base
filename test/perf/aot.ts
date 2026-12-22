// Run from the repository root after bun run build (it packs the dashboard).
// Compares, on the same sources, bytecode built with an older Bun, bytecode
// built with the pinned Bun, and the production AOT build.
// Report: docs/perf/aot.md.
//
//   bun test/perf/aot.ts <path to the older bun>
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { compileCommand } from "@scripts/compile";
import { copyDataDir, fixtureDir } from "@test/scenarios/fixture";

const previousBun = process.argv[2];
if (!previousBun) {
  throw new Error("usage: aot.ts <path to the older bun>");
}
const root = mkdtempSync(join(tmpdir(), "iglo-aot-"));
function order(round: number) {
  const variants = ["previous", "bytecode", "aot"];
  const first = (round + 1) % variants.length;
  return [...variants.slice(first), ...variants.slice(0, first)];
}
const version = "0.0.0-perf";
const address = "127.0.0.1:19876";
const url = `http://${address}/api/collections/demo2/records?sort=id&fields=id,title`;
let expected = "";

function rss(pid: number, key: string): number {
  const status = readFileSync(`/proc/${pid}/status`, "utf8");
  return Number(status.match(new RegExp(`${key}:\\s+(\\d+)`))?.[1]);
}

async function sample(binary: string) {
  const data = join(root, "pb_data");
  copyDataDir(fixtureDir, data);
  const start = performance.now();
  const server = Bun.spawn([binary, "serve", "--http", address, "--dir", data], {
    cwd: root,
    stdout: "ignore",
    stderr: "inherit",
    env: { ...process.env, BROWSER: "true" },
  });
  try {
    for (;;) {
      const response = await fetch(`http://${address}/api/health`).catch(() => undefined);
      if (response?.ok && ((await response.json()) as { code: number }).code === 200) {
        break;
      }
      if (performance.now() - start > 10_000 || server.exitCode !== null) {
        throw new Error("startup failed");
      }
      await Bun.sleep(2);
    }
    const ready = performance.now() - start;
    await Bun.sleep(100);
    const idle = rss(server.pid, "VmRSS");
    const latencies: Array<number> = [];
    let begin = 0;
    for (let i = -100; i < 1000; i++) {
      const t = performance.now();
      if (i === 0) {
        begin = t;
      }
      const response = await fetch(url);
      const body = await response.text();
      if (i >= 0) {
        latencies.push(performance.now() - t);
      }
      if (
        !expected &&
        response.ok &&
        (JSON.parse(body) as { items: Array<unknown> }).items.length === 3
      ) {
        expected = body;
      }
      if (!response.ok || body !== expected || !expected) {
        throw new Error(body);
      }
    }
    const rate = 1e6 / (performance.now() - begin);
    const peak = rss(server.pid, "VmHWM");
    server.kill("SIGTERM");
    if ((await server.exited) !== 0) {
      throw new Error("shutdown failed");
    }
    const cpu = Number(server.resourceUsage()?.cpuTime.total) / 1000;
    return { ready, idle, peak, rate, cpu, latencies };
  } finally {
    if (server.exitCode === null) {
      server.kill();
    }
    await server.exited;
    rmSync(data, { recursive: true, force: true });
  }
}

try {
  for (let round = -1; round < 3; round++) {
    for (const variant of order(round)) {
      mkdirSync(join(root, variant), { recursive: true });
      const binary = join(root, variant, "iglo-base");
      const cmd = compileCommand(binary, version);
      if (variant !== "aot") {
        const index = cmd.indexOf("--aot");
        if (index < 0 || cmd[index + 1] !== "--aot-allow-code-from-disk") {
          throw new Error("Update the bytecode control flags");
        }
        cmd.splice(index, 2, "--bytecode");
      }
      if (variant === "previous") {
        cmd[0] = previousBun;
      }
      const t = performance.now();
      const build = Bun.spawnSync(cmd);
      if (!build.success) {
        throw new Error(build.stderr.toString());
      }
      const ms = performance.now() - t;
      const output = Bun.spawnSync([binary, "--version"]);
      if (!output.success || output.stdout.toString().trim() !== `iglo-base version ${version}`) {
        throw new Error(`${variant} version mismatch: ${output.stdout}`);
      }
      if (round >= 0) {
        console.log(JSON.stringify({ variant, round, ms, bytes: statSync(binary).size }));
      }
    }
  }
  for (let round = -1; round < 12; round++) {
    for (const variant of order(round)) {
      const result = await sample(join(root, variant, "iglo-base"));
      if (round >= 0) {
        console.log(JSON.stringify({ variant, round, ...result }));
      }
    }
  }
  console.error(expected);
} finally {
  rmSync(root, { recursive: true, force: true });
}
