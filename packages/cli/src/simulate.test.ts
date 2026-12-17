import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { beforeAll, describe, expect, it } from "vitest";
import type { Io } from "./api.js";
import { run } from "./main.js";

const repo = fileURLToPath(new URL("../../../", import.meta.url));

function io(cwd: string): Io & { lines: string[]; errors: string[] } {
  const lines: string[] = [];
  const errors: string[] = [];
  return { cwd, env: {}, out: (l) => lines.push(l), err: (l) => errors.push(l), lines, errors };
}

/** Runs the built CLI, as `npx irt` would, since the simulation imports the bundled room into its own process. */
function irt(cwd: string, args: string[]): { code: number | null; lines: string[]; errors: string[] } {
  const r = spawnSync(process.execPath, [join(repo, "packages", "cli", "dist", "bin.js"), ...args], { cwd, encoding: "utf8" });
  const split = (s: string) => s.split("\n").filter((l) => l !== "");
  return { code: r.status, lines: split(r.stdout), errors: split(r.stderr) };
}

function trace(path: string): Record<string, unknown>[] {
  return readFileSync(path, "utf8")
    .trimEnd()
    .split("\n")
    .map((l) => JSON.parse(l));
}

describe("irt simulate", () => {
  let project: string;

  beforeAll(async () => {
    // The scaffolded room and the script API are bundled from the packages' published entry points.
    const tsc = join(repo, "node_modules", "typescript", "bin", "tsc");
    for (const p of ["protocol", "room", "client", "testing", "cli"]) {
      const build = join(repo, "packages", p, "tsconfig.build.json");
      execFileSync(process.execPath, [tsc, "-p", existsSync(build) ? build : join(repo, "packages", p, "tsconfig.json")], { stdio: "inherit" });
    }
    project = join(mkdtempSync(join(tmpdir(), "irt-sim-")), "sim-game");
    expect(await run(["init", project], io(tmpdir()))).toBe(0);
    // A junction, which Windows lets any user make; elsewhere the type is ignored.
    symlinkSync(join(repo, "node_modules"), join(project, "node_modules"), "junction");
  }, 120_000);

  it("drives walking players against the scaffolded room with no script", async () => {
    const t = irt(project, ["simulate", "--players", "4", "--seconds", "3", "--behaviour", "walk,chat", "--cheaters", "1", "--max-tick-bytes", "100000"]);
    expect(t.errors).toEqual([]);
    expect(t.code).toBe(0);
    expect(t.lines[0]).toMatch(/^4 players, 60 steps of 50 ms \(3\.0 s; the room has no ticks\), seed 1, in \d+\.\d s$/);
    expect(t.lines).toContain("  skip  visibility    the room has no interest or restricted fields, so every client is sent every entity whole");
    expect(t.lines.some((l) => /^ {2}pass {2}room-errors {3}0 errors logged by the room$/.test(l))).toBe(true);
    expect(t.lines.some((l) => /^ {2}pass {2}bandwidth {5}at most \d+ bytes sent to one connection in a tick \(allowed 100000\)$/.test(l))).toBe(true);
    expect(t.lines.some((l) => /^ {2}skip {2}cheats {8}/.test(l))).toBe(true);
    expect(t.lines.at(-1)).toBe(`trace: ${join(".irt", "simulate", "trace.jsonl")}`);
    const lines = trace(join(project, ".irt", "simulate", "trace.jsonl"));
    expect(lines[0]).toMatchObject({ type: "start", players: 4, ticks: 60, behaviours: ["walk", "chat"] });
    expect(lines.at(-1)).toMatchObject({ type: "end", passed: true });
  }, 60_000);

  it("runs irt.sim.ts and exits 1 with the first failure when an invariant fails", async () => {
    writeFileSync(
      join(project, "irt.sim.ts"),
      `import { defineSimulation, walk } from "@irtio/testing/simulate";
import room from "./src/room.js";

export default defineSimulation(room, {
  players: 3,
  ticks: 100,
  behaviour: walk(),
  invariants: {
    "under 20 moves": ({ room }) => room.state.moves < 20 || \`\${room.state.moves} moves\`,
  },
});
`,
    );
    const t = irt(project, ["simulate", "--seed", "3", "--trace", "out/trace.jsonl"]);
    expect(t.code).toBe(1);
    expect(t.errors).toEqual(["irt: 1 invariant failed: under 20 moves"]);
    // The trace's path is printed with the platform's separator.
    const [where, ...rest] = t.lines.at(-1)!.split("; ");
    expect(where).toBe(`trace: ${join("out", "trace.jsonl")}`);
    expect(rest.join("; ")).toMatch(/^the first failure is under 20 moves at tick \d+$/);
    const failure = trace(join(project, "out", "trace.jsonl")).find((l) => l.type === "failure");
    expect(readdirSync(join(project, ".irt", "simulate")).filter((f) => f.endsWith(".mjs"))).toHaveLength(1);
    expect(failure).toMatchObject({ invariant: "under 20 moves", message: expect.stringMatching(/^2\d moves$/), players: [] });
  }, 60_000);

  it("runs a script for its seconds, and refuses a field defineSimulation() doesn't have", async () => {
    const script = (fields: string) =>
      writeFileSync(
        join(project, "irt.sim.ts"),
        `import { defineSimulation } from "@irtio/testing/simulate";\nimport room from "./src/room.js";\n\nexport default defineSimulation(room, { players: 2, ${fields} });\n`,
      );
    const tsc = join(repo, "node_modules", "typescript", "bin", "tsc");
    try {
      script("seconds: 2, tick: 5");
      expect(irt(project, ["simulate"]).errors).toEqual([
        'irt: irt.sim.ts: defineSimulation() has no field "tick"; its fields are players, ticks, seconds, roomId, joinCode, seed, network, behaviour, drops, maxMispredictions, maxRoomState, cheaters, maxTickBytes, run, invariants',
      ]);
      // The scaffold's tsconfig takes in irt.sim.ts, so the typecheck finds the same mistake.
      const typecheck = spawnSync(process.execPath, [tsc, "-p", project], { cwd: project, encoding: "utf8" });
      expect(typecheck.status).not.toBe(0);
      expect(typecheck.stdout).toMatch(/irt\.sim\.ts\(\d+,\d+\): error TS(2353|2561): .*'tick'/);
      script("seconds: 2, ticks: 5");
      expect(irt(project, ["simulate"]).errors).toEqual(["irt: irt.sim.ts: defineSimulation() takes ticks or seconds, not both"]);
      script("seconds: 2");
      expect(irt(project, ["simulate"]).lines[0]).toMatch(/^2 players, 40 steps of 50 ms \(2\.0 s; the room has no ticks\)/);
      expect(irt(project, ["simulate", "--ticks", "5"]).lines[0]).toMatch(/^2 players, 5 steps of 50 ms/);
    } finally {
      rmSync(join(project, "irt.sim.ts"), { force: true });
    }
  }, 120_000);

  it("rejects bad flags in one line", async () => {
    const t = io(project);
    expect(await run(["simulate", "--players", "many"], t)).toBe(1);
    expect(await run(["simulate", "--behaviour", "dance"], t)).toBe(1);
    expect(await run(["simulate", "--ticks", "5", "--seconds", "1"], t)).toBe(1);
    expect(await run(["simulate", "--cheaters", "1.5"], t)).toBe(1);
    expect(await run(["simulate", "--max-tick-bytes", "0"], t)).toBe(1);
    expect(await run(["simulate", "--room", "a/b"], t)).toBe(1);
    expect(t.errors).toEqual([
      "irt: --players many isn't a whole number",
      "irt: --behaviour dance isn't one; use idle, walk, chat, or several joined by commas",
      "irt: give --ticks or --seconds, not both",
      "irt: --cheaters 1.5 isn't a whole number",
      "irt: --max-tick-bytes 0 isn't a whole number of bytes",
      'irt: --room is "a/b"; give 1 to 64 characters of A-Z, a-z, 0-9, _ and -',
    ]);
  }, 60_000);

  it("runs the room by the ID --room gives, created with a join code by --join-code", async () => {
    rmSync(join(project, "irt.sim.ts"), { force: true });
    const t = irt(project, ["simulate", "--players", "2", "--ticks", "5", "--room", "table-1", "--join-code"]);
    expect(t.errors).toEqual([]);
    expect(t.code).toBe(0);
    expect(trace(join(project, ".irt", "simulate", "trace.jsonl"))[0]).toMatchObject({ type: "start", room: "table-1", joinCode: true });

    const path = join(project, "irt.config.ts");
    const good = readFileSync(path, "utf8");
    writeFileSync(path, good.replace('rooms: { default: "src/room.ts" },', 'rooms: { default: "src/room.ts" },\n  settings: { players: { createRooms: false } },'));
    try {
      const refused = irt(project, ["simulate", "--ticks", "5", "--join-code"]);
      expect(refused.code).toBe(1);
      expect(refused.errors).toEqual([expect.stringMatching(/^irt: simulate creates room sim with a join code as a client's createRoom\(\) does, which failed: /)]);
    } finally {
      writeFileSync(path, good);
    }
  }, 60_000);

  it("simulates the room type --type names, and refuses one with no room code", async () => {
    const path = join(project, "irt.config.ts");
    const good = readFileSync(path, "utf8");
    writeFileSync(path, good.replace('rooms: { default: "src/room.ts" },', 'rooms: { match: "src/room.ts", chat: { party: { maxPlayers: 4, to: { type: "match" } } } },'));
    rmSync(join(project, "irt.sim.ts"), { force: true });
    try {
      expect(irt(project, ["simulate", "--type", "match", "--ticks", "5"]).code).toBe(0);
      expect(irt(project, ["simulate", "--ticks", "5"]).errors).toEqual(["irt: irt.config.ts has no room type named default; pick one with --type: match, chat"]);
      expect(irt(project, ["simulate", "--type", "chat"]).errors).toEqual(["irt: room type chat is a lobby or party, with no room code to simulate"]);
      expect(irt(project, ["simulate", "--type", "duel"]).errors).toEqual(["irt: irt.config.ts has no room type duel; its types are match, chat"]);
    } finally {
      writeFileSync(path, good);
    }
  }, 60_000);

  it("simulates a room with ticks at its tick rate", async () => {
    const path = join(project, "src", "room.ts");
    const good = readFileSync(path, "utf8");
    const ticked = good.replace("  schema,\n", "  schema,\n  tickRate: 20,\n");
    expect(ticked).not.toBe(good);
    writeFileSync(path, ticked);
    rmSync(join(project, "irt.sim.ts"), { force: true });
    try {
      const t = irt(project, ["simulate", "--players", "3", "--seconds", "2", "--drops", "1"]);
      expect(t.errors).toEqual([]);
      expect(t.code).toBe(0);
      expect(t.lines[0]).toMatch(/^3 players, 40 ticks \(2\.0 s at 20 Hz\), seed 1, in \d+\.\d s$/);
      expect(t.lines.some((l) => /^ {2}pass {2}convergence {3}3 bots held what the room sent them at the end$/.test(l))).toBe(true);
      expect(trace(join(project, ".irt", "simulate", "trace.jsonl"))[0]).toMatchObject({ type: "start", tickRate: 20, ticks: 40 });
    } finally {
      writeFileSync(path, good);
    }
  }, 60_000);
});
