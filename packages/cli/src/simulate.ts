import { existsSync, mkdirSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join, relative, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { projectEnv } from "@irtio/room/host";
import type { Behaviour, Simulation } from "@irtio/testing/simulate";
import { build as esbuild } from "esbuild";
import { CliError, type Io } from "./api.js";
import { CONFIG, loadConfig } from "./build.js";
import { roomTypes } from "./config.js";

export const SCRIPT = "irt.sim.ts";

const OPTIONS = {
  players: { type: "string" },
  ticks: { type: "string" },
  seconds: { type: "string" },
  seed: { type: "string" },
  script: { type: "string" },
  behaviour: { type: "string" },
  rtt: { type: "string" },
  jitter: { type: "string" },
  loss: { type: "string" },
  drops: { type: "string" },
  cheaters: { type: "string" },
  "max-tick-bytes": { type: "string" },
  trace: { type: "string" },
  type: { type: "string" },
  room: { type: "string" },
  "join-code": { type: "boolean" },
} as const;

function number(flag: string, v: string | undefined, ok: (n: number) => boolean, want: string): number | undefined {
  if (v === undefined) return undefined;
  const n = Number(v);
  if (!ok(n)) throw new CliError(`--${flag} ${v} isn't ${want}`);
  return n;
}

const whole = (n: number) => Number.isInteger(n) && n >= 0;

/**
 * Runs the project's room in process with simulated players, checks invariants after every
 * tick, prints a summary and writes a trace of JSON lines. Throws when an invariant failed.
 */
export async function simulateCommand(io: Io, args: string[]): Promise<void> {
  let flags;
  try {
    flags = parseArgs({ args, options: OPTIONS, strict: true }).values;
  } catch (e) {
    throw new CliError(`${(e as Error).message}; see \`irt help\``);
  }
  const { BEHAVIOURS, simulate, SimulationError, specProblem, summarize } = await import("@irtio/testing/simulate");
  const players = number("players", flags.players, whole, "a whole number");
  if (flags.ticks !== undefined && flags.seconds !== undefined) throw new CliError("give --ticks or --seconds, not both");
  const ticks = number("ticks", flags.ticks, (n) => whole(n) && n > 0, "a whole number of ticks");
  const seconds = number("seconds", flags.seconds, (n) => n > 0 && Number.isFinite(n), "a number of seconds");
  const seed = number("seed", flags.seed, Number.isInteger, "an integer");
  const drops = number("drops", flags.drops, whole, "a whole number");
  const cheaters = number("cheaters", flags.cheaters, whole, "a whole number");
  const maxTickBytes = number("max-tick-bytes", flags["max-tick-bytes"], (n) => whole(n) && n > 0, "a whole number of bytes");
  const behaviour = flags.behaviour?.split(",").map((name): Behaviour => {
    const make = BEHAVIOURS[name.trim()];
    if (!make) throw new CliError(`--behaviour ${name} isn't one; use ${Object.keys(BEHAVIOURS).join(", ")}, or several joined by commas`);
    return make();
  });
  const rtt = number("rtt", flags.rtt, (n) => n >= 0, "a number of milliseconds");
  const jitter = number("jitter", flags.jitter, (n) => n >= 0, "a number of milliseconds");
  const loss = number("loss", flags.loss, (n) => n >= 0 && n <= 1, "a fraction from 0 to 1");
  const roomProblem = flags.room === undefined ? undefined : specProblem({ roomId: flags.room });
  if (roomProblem) throw new CliError(roomProblem.replace(/^roomId/, "--room"));

  const { root, config } = await loadConfig(io.cwd);
  const script = flags.script ? resolve(io.cwd, flags.script) : existsSync(join(root, SCRIPT)) ? join(root, SCRIPT) : undefined;
  if (flags.script && !existsSync(script!)) throw new CliError(`--script ${flags.script} doesn't exist`);
  const types = roomTypes(config);
  const names = Object.keys(types).join(", ");
  // A script names its own room; --type, or default when the config has it, still gives the room
  // its type's size, maxPlayers and retention, as irt dev and a deploy do.
  const typeName = flags.type ?? (script && !types.default ? undefined : "default");
  if (typeName !== undefined && !types[typeName]) {
    throw new CliError(flags.type === undefined ? `${CONFIG} has no room type named default; pick one with --type: ${names}` : `${CONFIG} has no room type ${typeName}; its types are ${names}`);
  }
  let entry = script;
  if (!entry) {
    const type = types[typeName!]!;
    if (type.room === undefined) throw new CliError(`room type ${typeName} is a lobby or party, with no room code to simulate`);
    entry = join(root, type.room);
    if (!existsSync(entry)) throw new CliError(`${CONFIG} names room ${type.room}, which doesn't exist`);
  }

  const work = join(root, ".irt", "simulate");
  // Imported in this process so the simulation can call into the room. A new name each run
  // keeps a process that simulates twice from getting the first bundle from its module cache.
  mkdirSync(work, { recursive: true });
  for (const f of readdirSync(work)) if (/^sim-.*\.mjs(\.map)?$/.test(f)) rmSync(join(work, f));
  const bundled = join(work, `sim-${Date.now().toString(36)}.mjs`);
  await bundleScript(entry, bundled);
  const mod = (await import(pathToFileURL(bundled).href)) as { default?: unknown };
  const exported = mod.default as Record<string, unknown> | undefined;
  if (!exported || typeof exported !== "object") {
    throw new CliError(script ? `${relative(root, script)} has no default export; export defineSimulation(room, {...}) as default` : "the room module has no default export");
  }
  const sim = { ...(script ? exported : { room: exported }) } as unknown as Simulation<any, any, any, any>;
  if (script && (!sim.room || typeof sim.room !== "object")) throw new CliError(`${relative(root, script)}'s default export isn't defineSimulation(room, {...})`);
  const problem = script && specProblem(sim);
  if (problem) throw new CliError(`${relative(root, script)}: ${problem}`);
  if (players !== undefined) sim.players = players;
  // A flag replaces the script's length, whether the script gives ticks or seconds.
  if (ticks !== undefined) {
    sim.ticks = ticks;
    delete sim.seconds;
  }
  if (seconds !== undefined) {
    sim.seconds = seconds;
    delete sim.ticks;
  }
  if (seed !== undefined) sim.seed = seed;
  if (drops !== undefined) sim.drops = drops;
  if (cheaters !== undefined) sim.cheaters = cheaters;
  if (maxTickBytes !== undefined) sim.maxTickBytes = maxTickBytes;
  if (behaviour) sim.behaviour = behaviour;
  if (flags.room !== undefined) sim.roomId = flags.room;
  if (flags["join-code"]) sim.joinCode = true;
  if (rtt !== undefined || jitter !== undefined || loss !== undefined) {
    sim.network = { rttMs: rtt ?? sim.network?.rttMs ?? 0, jitterMs: jitter ?? sim.network?.jitterMs, loss: loss ?? sim.network?.loss };
  }

  const tracePath = flags.trace ? resolve(io.cwd, flags.trace) : join(work, "trace.jsonl");
  const lines: string[] = [];
  let result;
  try {
    result = await simulate(sim, {
      project: config.project,
      config: { settings: config.settings, rooms: config.rooms },
      type: typeName,
      // The shell's environment less the names IRT reserves, as irt dev gives room code.
      env: projectEnv(process.env) as Record<string, string>,
      trace: (l) => lines.push(JSON.stringify(l)),
    });
  } catch (e) {
    if (e instanceof SimulationError) throw new CliError(e.message);
    throw e;
  } finally {
    mkdirSync(dirname(tracePath), { recursive: true });
    writeFileSync(tracePath, lines.length ? `${lines.join("\n")}\n` : "");
  }
  for (const line of summarize(result)) io.out(line);
  const shown = relative(io.cwd, tracePath) || tracePath;
  const first = result.firstFailure;
  io.out(first ? `trace: ${shown}; the first failure is ${first.invariant} at tick ${first.tick}` : `trace: ${shown}`);
  if (!result.passed) {
    const failed = result.invariants.filter((i) => i.status === "fail").map((i) => i.name);
    throw new CliError(`${failed.length} ${failed.length === 1 ? "invariant" : "invariants"} failed: ${failed.join(", ")}`);
  }
}

/**
 * Bundles the script, or the room when there's no script, into one module, so the script and
 * the room share one copy of the schema. `@irtio/testing/simulate` resolves to the CLI's own copy of its
 * script API, which has no runtime imports, so a project needn't install @irtio/testing.
 */
async function bundleScript(entry: string, outfile: string): Promise<void> {
  const own = createRequire(import.meta.url).resolve("@irtio/testing/simulate").replace(/index\.([jt]s)$/, "script.$1");
  try {
    await esbuild({
      entryPoints: [entry],
      outfile,
      platform: "node",
      target: "node24",
      bundle: true,
      format: "esm",
      sourcemap: true,
      logLevel: "silent",
      plugins: [{ name: "irt-simulate", setup: (b) => b.onResolve({ filter: /^@irtio\/testing\/simulate$/ }, () => ({ path: own })) }],
    });
  } catch (e) {
    const first = (e as { errors?: { text: string; location?: { file: string; line: number } }[] }).errors?.[0];
    if (!first) throw e;
    throw new CliError(`bundling failed: ${first.location ? `${first.location.file}:${first.location.line}: ` : ""}${first.text}`);
  }
}
