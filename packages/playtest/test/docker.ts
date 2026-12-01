import { execFileSync } from "node:child_process";

export const IMAGE = "livekit/livekit-server:v1.9.1";
export const LABEL = "irt-playtest-test";

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === "EPERM";
  }
}

/**
 * Removes the LiveKit containers the voice test left behind: those whose test process has ended,
 * named by a label, and any without one more than an hour old. A run going on beside, such as
 * another CI job's on the same machine, keeps its own.
 */
export function sweepStale(): void {
  let lines: string[];
  try {
    lines = execFileSync("docker", ["ps", "-a", "--filter", `label=${LABEL}`, "--format", `{{.ID}} {{.Label "${LABEL}-pid"}} {{.CreatedAt}}`], { encoding: "utf8" }).split("\n").filter(Boolean);
  } catch {
    // No Docker: the voice test skips itself.
    return;
  }
  const stale = lines.flatMap((line) => {
    const [id, pid, ...created] = line.split(" ");
    const old = Date.now() - Date.parse(created.slice(0, 2).join("T") + "Z") > 3_600_000;
    return (pid ? !alive(Number(pid)) : old) ? [id!] : [];
  });
  if (stale.length) execFileSync("docker", ["rm", "-f", ...stale], { stdio: "ignore" });
}
