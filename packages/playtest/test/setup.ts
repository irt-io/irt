// The tests run irt dev, which needs the room host from @irtio/room's build, and load
// irt.config.ts, which imports @irtio/cli's build; CI runs the tests before the build. The
// built-package test needs this package's own build.
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { sweepStale } from "./docker.js";

export default function setup(): void {
  sweepStale();
  const repo = fileURLToPath(new URL("../../../", import.meta.url));
  const tsc = join(repo, "node_modules", "typescript", "bin", "tsc");
  for (const p of ["protocol", "room", "client", "testing", "cli", "playtest"]) {
    const build = join(repo, "packages", p, "tsconfig.build.json");
    execFileSync(process.execPath, [tsc, "-p", existsSync(build) ? build : join(repo, "packages", p, "tsconfig.json")], { stdio: "inherit" });
  }
}
