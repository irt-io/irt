import { execFileSync, spawn } from "node:child_process";
import { expect, it } from "vitest";
import { IMAGE, LABEL, sweepStale } from "./docker.js";

function hasImage(): boolean {
  try {
    execFileSync("docker", ["image", "inspect", IMAGE], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
}

const exists = (id: string) => execFileSync("docker", ["ps", "-aq", "--no-trunc", "--filter", `id=${id}`], { encoding: "utf8" }).trim() !== "";

it.skipIf(!hasImage())("sweeps only the voice test's containers whose run has ended", async () => {
  const dead = spawn("true");
  await new Promise((r) => dead.on("exit", r));
  const create = (pid: number) => execFileSync("docker", ["create", "--label", LABEL, "--label", `${LABEL}-pid=${pid}`, IMAGE], { encoding: "utf8" }).trim();
  const live = create(process.pid);
  const stale = create(dead.pid!);
  try {
    sweepStale();
    expect(exists(live)).toBe(true);
    expect(exists(stale)).toBe(false);
  } finally {
    execFileSync("docker", ["rm", "-f", live, stale], { stdio: "ignore" });
  }
  // Each docker call writes to disks the CI runners share, and under load six of them have taken
  // over a minute.
}, 180_000);
