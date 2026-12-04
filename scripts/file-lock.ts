// A cross-process lock on a directory, for build steps that test files share
// when `bun test --parallel` runs them in several processes at once (the
// dashboard pack in scripts/ui/build.ts, the test executable in
// test/support/executable.ts). mkdir is atomic: the process that creates the
// lock directory holds the lock. A lock whose holder is gone (killed in the
// middle of a build) is taken over: it is first renamed to a name of the
// taker's own (of several takers only one can rename it), and the taker checks
// that what it renamed was the dead holder's lock. The holder should be a
// process that ends when its work does (a `bun test --parallel` worker
// outlives a timed-out test file: see test/support/build-executable.ts).

import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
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
      takeOver(lockDir, pid);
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
    // only our own lock: one taken over (wrongly, as stale) is not removed
    if (holder(lockDir) === process.pid) {
      rmSync(lockDir, { recursive: true, force: true });
    }
  }
}

// Removes the stale lock of the dead holder pid (0: one that never got a pid
// file). If what was renamed away turns out to be a live lock that another
// taker had just created, it is put back.
function takeOver(lockDir: string, pid: number): void {
  const aside = `${lockDir}.stale.${process.pid}.${Math.random().toString(36).slice(2)}`;
  try {
    renameSync(lockDir, aside);
  } catch {
    // another taker renamed it first, or its holder released it
    return;
  }
  const renamed = holder(aside);
  if (renamed !== pid && renamed !== 0 && pidAlive(renamed) && !existsSync(lockDir)) {
    try {
      renameSync(aside, lockDir);
      return;
    } catch {
      // a new lock exists by now; the one renamed away is lost either way
    }
  }
  rmSync(aside, { recursive: true, force: true });
}
