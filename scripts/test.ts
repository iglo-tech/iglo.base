// Runs `bun test` with the test files spread over parallel worker processes
// (`--parallel`, one worker per CPU core unless the arguments give a count)
// and the 120 s per-test timeout. `bun run test` and `bun run test:reference`
// call it; any other arguments go to `bun test` unchanged.
//
// Per-file durations in test/timings.json make the slowest files start
// first, so that no long file is left to run alone at the end. The order only
// changes when files start, never what runs; a missing or old entry is fine.
// `bun run test --update-timings` and `bun run test:reference
// --update-timings` refresh the entries of the files they ran.
//
// It creates one directory shared by every worker of the run
// (IGLO_TEST_SHARED_DIR) so that the compiled executable is built once per
// run (test/support/executable.ts), and deletes it when the run ends. Each
// test file still gets its own temporary root (test/support/temp-root.ts).
//
// Headless: DISPLAY is removed and BROWSER=true, so nothing a test starts
// can open a window or a browser.

import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const args = Bun.argv.slice(2);
const parallel = args.some((a) => a === "--parallel" || a.startsWith("--parallel="))
  ? []
  : ["--parallel"];
const timeout = args.some((a) => a === "--timeout" || a.startsWith("--timeout="))
  ? []
  : ["--timeout", "120000"];

const timingsFile = "test/timings.json";
const timings =
  args.some((a) => a === "--timings" || a.startsWith("--timings=")) || !existsSync(timingsFile)
    ? []
    : ["--timings", timingsFile];

const sharedDir = mkdtempSync(join(tmpdir(), "iglo-base-shared-"));
const env = {
  ...process.env,
  IGLO_TEST_SHARED_DIR: sharedDir,
  BROWSER: "true",
  // an undefined value leaves the variable out of the child's environment
  DISPLAY: undefined,
};

const proc = Bun.spawn([process.execPath, "test", ...parallel, ...timeout, ...timings, ...args], {
  stdio: ["inherit", "inherit", "inherit"],
  env,
});
for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"] as const) {
  process.on(signal, () => proc.kill(signal));
}
const code = await proc.exited;
rmSync(sharedDir, { recursive: true, force: true });
process.exit(code);
