// Builds the test executable (test/support/executable.ts) as its own short-lived
// process, so that the build lock belongs to the build and not to a test
// process. `bun test --parallel` reuses a worker process across files: a
// file that times out while it waits for the build is dropped, but its worker
// lives on, and a lock held by that worker would never be released or taken
// over. This process ends when the build does, whatever happens to the test
// that started it.
//
//   bun test/support/build-executable.ts <shared dir>
//
// builds <shared dir>/build/iglo-base once (the first of several concurrent
// calls builds, the others wait for it). A failed build is recorded in
// <shared dir>/build/error.txt; later calls print it and fail without
// building again.

import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";

import { withFileLock } from "@scripts/file-lock";

const repoRoot = resolve(import.meta.dir, "../..");

export async function compile(outfile: string): Promise<void> {
  // the dashboard pack src/main.ts embeds
  const ui = Bun.spawn([process.execPath, "scripts/ui/build.ts"], {
    cwd: repoRoot,
    stdout: "pipe",
    stderr: "pipe",
  });
  if ((await ui.exited) !== 0) {
    throw new Error(`dashboard build failed:\n${await new Response(ui.stderr).text()}`);
  }
  const proc = Bun.spawn(
    [
      process.execPath,
      "build",
      "--compile",
      // the same flags as scripts/build.ts
      "--bytecode",
      "--format=esm",
      "src/main.ts",
      "src/db/read-worker.ts",
      "src/files/thumb-worker.ts",
      "src/backups/backup-worker.ts",
      "src/logs/log-worker.ts",
      "--outfile",
      outfile,
    ],
    { cwd: repoRoot, stdout: "pipe", stderr: "pipe" },
  );
  if ((await proc.exited) !== 0) {
    throw new Error(
      `build failed:\n${await new Response(proc.stderr).text()}${await new Response(proc.stdout).text()}`,
    );
  }
}

export function sharedBuildPaths(sharedDir: string) {
  return {
    outfile: join(sharedDir, "build", "iglo-base"),
    failure: join(sharedDir, "build", "error.txt"),
  };
}

async function sharedBuild(sharedDir: string): Promise<void> {
  const { outfile, failure } = sharedBuildPaths(sharedDir);
  mkdirSync(join(sharedDir, "build"), { recursive: true });
  await withFileLock(join(sharedDir, "build.lock"), async () => {
    if (existsSync(outfile) || existsSync(failure)) {
      return;
    }
    try {
      // renamed into place only when complete
      await compile(`${outfile}.partial`);
      renameSync(`${outfile}.partial`, outfile);
    } catch (error) {
      writeFileSync(failure, (error as Error).message);
    }
  });
}

if (import.meta.main) {
  const sharedDir = Bun.argv[2];
  if (!sharedDir) {
    process.stderr.write("usage: bun test/support/build-executable.ts <shared dir>\n");
    process.exit(2);
  }
  await sharedBuild(sharedDir);
  const { failure } = sharedBuildPaths(sharedDir);
  if (existsSync(failure)) {
    process.stderr.write(readFileSync(failure, "utf8"));
    process.exit(1);
  }
}
