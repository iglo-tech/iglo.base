// The release and executable tests must embed the same workers and runtime.
import { existsSync } from "node:fs";
import { resolve } from "node:path";

export function compileCommand(outfile: string, version = "", target = ""): Array<string> {
  const host = `bun-${process.platform}-${process.arch}`;
  if (host !== "bun-linux-x64" && host !== "bun-linux-arm64") {
    throw new Error("AOT builds require a Linux x64 or arm64 host (D35)");
  }
  if (target && target !== host) {
    throw new Error(
      `AOT cannot cross-compile from ${host} to ${target}. Build on the target platform.`,
    );
  }

  // Platform packages avoid putting the compiler's bun and bunx on PATH.
  const arch = process.arch === "arm64" ? "aarch64" : "x64";
  const compiler = resolve(import.meta.dir, `../node_modules/@oven/bun-linux-${arch}/bin/bun`);
  if (!existsSync(compiler)) {
    throw new Error(
      "Missing AOT compiler. Run bun install --frozen-lockfile with optional dependencies on glibc Linux.",
    );
  }
  return [
    compiler,
    "build",
    "--compile",
    "--aot",
    // Schema migrations load dynamically at runtime.
    "--aot-allow-code-from-disk",
    "--format=esm",
    ...(version === "" ? [] : ["--define", `IGLO_VERSION=${JSON.stringify(version)}`]),
    "src/main.ts",
    "src/db/read-worker.ts",
    "src/files/thumb-worker.ts",
    "src/backups/backup-worker.ts",
    "src/logs/log-worker.ts",
    "--outfile",
    outfile,
  ];
}
