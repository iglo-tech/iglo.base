// A cross-process lock on a directory, for build steps that test files share
// when `bun test --parallel` runs them in several processes at once (the
// dashboard pack in scripts/ui/build.ts, the test executable in
// test/support/executable.ts). mkdir is atomic: the process that creates the
// lock directory holds the lock. A lock whose holder is gone (killed in the
// middle of a build) is taken over.

import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

function holder(lockDir: string): number {
  try {
    return Number(readFileSync(join(lockDir, "pid"), "utf8"));
  } catch {
    return 0;
  }
}

// Runs fn while holding the lock at lockDir (created, and removed after).
export async function withFileLock<T>(
  lockDir: string,
  fn: () => Promise<T>,
  timeoutMs = 15 * 60_000,
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  // a lock directory without a pid file is one being created right now;
  // after this long its creator is taken to be gone
  let pidless = 0;
  for (;;) {
    try {
      mkdirSync(lockDir);
      writeFileSync(join(lockDir, "pid"), String(process.pid));
      break;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") {
        throw error;
      }
    }
    const pid = holder(lockDir);
    pidless = pid === 0 ? pidless + 1 : 0;
    if ((pid !== 0 && !pidAlive(pid)) || pidless > 50) {
      rmSync(lockDir, { recursive: true, force: true });
      pidless = 0;
      continue;
    }
    if (Date.now() > deadline) {
      throw new Error(`timed out waiting for the lock ${lockDir} (held by pid ${pid})`);
    }
    await Bun.sleep(100);
  }
  try {
    return await fn();
  } finally {
    rmSync(lockDir, { recursive: true, force: true });
  }
}
