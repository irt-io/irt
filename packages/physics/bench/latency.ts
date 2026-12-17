// Scores how close a client's predicted view is to the room's state at 20 to 200 ms round trips,
// as one number to compare changes to prediction by. `bench:prediction latency` runs it; see
// prediction.ts. It runs against the built packages:
//
//   npm run build && npm run bench:prediction -w packages/physics latency [scene] [rtt]
//
// Each scene is a small Rapier room at 30 Hz, drawn by the measured client, alice, at 60 frames a
// second with a jitter of a tenth of the round trip; another player, bob, has the same round
// trip. Inputs are scripted by tick and the network's randomness is seeded, so a run gives the
// same numbers every time. Everything alice draws is drawn as prediction draws it: her own body
// by `render()`, every other body by `reckon()`.
//
// Each frame, what's drawn is compared with where the room has it at the tick alice is drawn at:
// prediction draws the scene where the room will have it when her input arrives, so that's the
// state it's right or wrong about. Three classes of body are measured: alice's own (player), the
// bodies she pushes or that bounce on their own (body), and bob's, whose inputs she doesn't know
// (rival). For each class, scene and round trip:
//
// - err: the mean distance from the room's state, and its 95th percentile, in metres, the size
//   of a body.
// - jank: the root mean square of how fast the error changes, in metres a second. A correction
//   drawn in one frame counts far more than the same one eased over many, so the score can't be
//   won by snapping to each correction.
//
// A cell's cost is mean + p95 + JANK_WEIGHT * jank, and the score is the mean cost of every cell
// times 100: lower is better. Interpolation's error at the same time is shown alongside for
// bodies and rivals, as a reference prediction should beat, and is left out of the score.
import { entity, type Entity, type Kind, type Stepper, type World } from "@irtio/protocol";
import { defineRoom, defineSchema } from "@irtio/room";
import { testRoom } from "@irtio/testing";
import { execFileSync } from "node:child_process";
import { writeFileSync } from "node:fs";

export const SCENES = ["drive", "bounce", "push", "rival", "scrum"] as const;
export const RTTS = [20, 50, 100, 150, 200];
const TICKS = Number(process.env.TICKS ?? 1800);
const RATE = 30;
const FPS = 60;
const WARMUP = 90;
/**
 * What a metre a second of jank costs, in metres of error. Chosen so a correction eased over a
 * few tenths of a second costs about as much in error as in jank, while one snapped in a frame
 * costs several times more.
 */
const JANK_WEIGHT = 0.05;
const CONTACTS = (process.env.CONTACTS ?? "accurate") as "accurate" | "fast";
/** HELD=0 leaves the input's fields out of the schema's `held`, so clients don't predict other players' drive. */
const HELD = process.env.HELD !== "0";

type Scene = (typeof SCENES)[number];
type In = { throttle: number; steer: number };
type Class = "player" | "body" | "rival";
type V = [number, number, number];

const F = ["x", "y", "z"] as const;
const Block = entity("block", { x: "f32", y: "f32", z: "f32", w: "f32", h: "f32", d: "f32" });
const Pose = { x: "f32", y: "f32", z: "f32", qx: "f32", qy: "f32", qz: "f32", qw: "f32", vx: "f32", vy: "f32", vz: "f32", wx: "f32", wy: "f32", wz: "f32" } as const;
const Roller = entity("roller", { owner: "string", ...Pose });
const Drive = entity("drive", { throttle: "f32", steer: "angle" });
const Puck = entity("puck", { lively: "u8", ...Pose });

/** A deterministic value in [0, 1) for an integer, for inputs that look unplanned but repeat. */
const hash = (n: number) => {
  let h = Math.imul(n ^ 0x9e3779b9, 0x85ebca6b);
  h = Math.imul(h ^ (h >>> 13), 0xc2b2ae35);
  return ((h ^ (h >>> 16)) >>> 0) / 2 ** 32;
};

/** A seeded uniform random in [0, 1), for the network's jitter. */
const seeded = (seed: number) => {
  let s = seed >>> 0;
  return () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = s;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 2 ** 32;
  };
};

/**
 * Driving in the open: a throttle held or let go and a heading that changes every 0.3 to 1.3 s,
 * turning by up to half a turn.
 */
const roam = (n: number, seed: number): In => {
  let at = 0;
  let k = 0;
  let steer = hash(seed) * 2 * Math.PI;
  while (at + 10 + Math.floor(hash(seed * 7919 + k) * 30) <= n) {
    at += 10 + Math.floor(hash(seed * 7919 + k) * 30);
    k++;
    steer += (hash(seed * 104729 + k) - 0.5) * Math.PI;
  }
  return { throttle: hash(seed * 31 + k) < 0.8 ? 1 : 0, steer };
};

/** Up and down a lane, turning back after 0.8 to 2 s each way, with a little weave. */
const shuttle = (n: number, seed: number, forward: number): In => {
  let at = 0;
  let k = 0;
  for (;;) {
    const len = 25 + Math.floor(hash(seed + k) * 35);
    if (at + len > n) break;
    at += len;
    k++;
  }
  const back = k % 2 === 1;
  return { throttle: 1, steer: forward + (back ? Math.PI : 0) + 0.15 * Math.sin(n / 9 + seed) };
};

const P = await import("@irtio/physics/rapier3d");

function stepper(contacts: "accurate" | "fast") {
  return P.physics<In>({
    gravity: { x: 0, y: -10, z: 0 },
    contacts,
    bodies: [
      P.body(Block, { type: "fixed", colliders: (b) => P.RAPIER.ColliderDesc.cuboid(b.w / 2, b.h / 2, b.d / 2) }),
      P.body(Roller, {
        type: "dynamic",
        colliders: () => P.RAPIER.ColliderDesc.ball(0.5).setDensity(4).setRestitution(0.3),
        body: (d) => d.setLinearDamping(0.6),
        player: (r) => r.owner,
        control({ body }, input) {
          const t = input?.throttle ?? 0;
          const a = input?.steer ?? 0;
          body.applyImpulse({ x: Math.cos(a) * t * 0.6, y: 0, z: Math.sin(a) * t * 0.6 }, true);
        },
      }),
      P.body(Puck, {
        type: "dynamic",
        colliders: () => P.RAPIER.ColliderDesc.ball(0.5).setDensity(1).setRestitution(0.8),
        body: (d) => d.setLinearDamping(0.15),
        // A lively puck that slows down kicks itself off again, in a direction its position picks:
        // driven by its own state alone, so a client can predict it exactly.
        control({ body, entity: e }) {
          if (!e.lively) return;
          const v = body.linvel();
          if (Math.hypot(v.x, v.z) > 2) return;
          const p = body.translation();
          const a = hash(Math.round(p.x * 10) * 1000 + Math.round(p.z * 10)) * 2 * Math.PI;
          body.applyImpulse({ x: Math.cos(a) * 4, y: 0.5, z: Math.sin(a) * 4 }, true);
        },
      }),
    ],
  });
}

interface Setup {
  /** Where each player starts, and the blocks and pucks the room starts with. */
  start: Record<string, V>;
  level(room: { entities: { create(kind: Kind<any>, values: object): unknown } }): void;
  input: Record<string, (n: number) => In>;
  /** The classes the scene measures. */
  classes: Class[];
}

const box = (room: Parameters<Setup["level"]>[0], halfX: number, halfZ: number) => {
  room.entities.create(Block, { y: -0.5, w: 2 * halfX + 2, h: 1, d: 2 * halfZ + 2 });
  for (const s of [-1, 1]) {
    room.entities.create(Block, { x: (halfX + 0.5) * s, y: 2, w: 1, h: 4, d: 2 * halfZ + 2 });
    room.entities.create(Block, { z: (halfZ + 0.5) * s, y: 2, w: 2 * halfX + 2, h: 4, d: 1 });
  }
};

const idle = (): In => ({ throttle: 0, steer: 0 });

function setup(scene: Scene): Setup {
  switch (scene) {
    case "drive":
      return { start: { alice: [0, 0.5, 0], bob: [-11, 0.5, -11] }, level: (r) => box(r, 12, 12), input: { alice: (n) => roam(n, 1), bob: idle }, classes: ["player"] };
    case "bounce":
      return {
        start: { alice: [-11, 0.5, -11], bob: [11, 0.5, 11] },
        level(r) {
          box(r, 12, 12);
          for (let i = 0; i < 4; i++) r.entities.create(Puck, { lively: 1, x: i * 3 - 4.5, y: 0.5, z: (i % 2) * 3 - 1.5, qw: 1 });
        },
        input: { alice: idle, bob: idle },
        classes: ["body"],
      };
    case "push":
      // A lane too narrow to pass in, with a puck she pushes along it and that bounces back off its ends.
      return {
        start: { alice: [-3, 0.5, 0], bob: [0, 0.5, 6] },
        level(r) {
          box(r, 6, 0.65);
          r.entities.create(Block, { x: 0, y: -0.5, z: 6, w: 4, h: 1, d: 4 });
          r.entities.create(Puck, { lively: 0, x: 0, y: 0.5, qw: 1 });
        },
        input: { alice: (n) => shuttle(n, 3, 0), bob: idle },
        classes: ["player", "body"],
      };
    case "rival":
      return { start: { alice: [-11, 0.5, -11], bob: [0, 0.5, 0] }, level: (r) => box(r, 12, 12), input: { alice: idle, bob: (n) => roam(n, 2) }, classes: ["rival"] };
    case "scrum":
      // Both players in one lane, pushing one puck at each other.
      return {
        start: { alice: [-3, 0.5, 0], bob: [3, 0.5, 0] },
        level(r) {
          box(r, 6, 0.65);
          r.entities.create(Puck, { lively: 0, x: 0, y: 0.5, qw: 1 });
        },
        input: { alice: (n) => shuttle(n, 5, 0), bob: (n) => shuttle(n, 11, Math.PI) },
        classes: ["player", "body", "rival"],
      };
  }
}

interface Frame {
  /** The tick alice is drawn at, fractional. */
  at: number;
  /** The tick interpolation draws at. */
  roomAt: number;
  drawn: Map<number, V>;
  interpolated: Map<number, V>;
}

const quantile = (xs: number[], q: number) => {
  if (xs.length === 0) return 0;
  const s = [...xs].sort((a, b) => a - b);
  return s[Math.min(s.length - 1, Math.floor(q * s.length))]!;
};
const mean = (xs: number[]) => xs.reduce((a, b) => a + b, 0) / Math.max(1, xs.length);
const round = (v: number, digits = 3) => +v.toPrecision(digits);
const dist = (a: V, b: V) => Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2]);
const read = (e: Record<string, unknown>): V => F.map((f) => e[f] as number) as V;

export interface Cell {
  scene: Scene;
  rtt: number;
  class: Class;
  /** The room's mean speed of the measured bodies, in metres a second. */
  speed: number;
  mean: number;
  p95: number;
  max: number;
  jank: number;
  cost: number;
  /** Interpolation's mean and 95th percentile error against the same state, for reference. */
  interpMean?: number;
  interpP95?: number;
  misses: number;
}

async function run(scene: Scene, rtt: number): Promise<Cell[]> {
  const s = setup(scene);
  const players = Object.keys(s.start);
  const t = testRoom(
    defineRoom({
      schema: defineSchema({ entities: [Block, Roller, Puck], input: Drive, held: HELD ? ["throttle", "steer"] : [] }),
      tickRate: RATE,
      stepper: stepper("fast"),
      onCreate({ room }) {
        s.level(room);
      },
      onJoin(conn, { room }) {
        const [x, y, z] = s.start[conn.player]!;
        room.entities.create(Roller, { owner: conn.player, x, y, z, qw: 1 });
      },
    }),
  );
  const network = { rttMs: rtt, jitterMs: rtt / 10 };
  const alice = await t.connect({ player: "alice", network, random: seeded(1) });
  const bob = await t.connect({ player: "bob", network, random: seeded(2) });
  const mine = (r: { player: string; entities: { all(k: any): Iterable<Entity> } }) => [...r.entities.all(Roller)].find((b: any) => b.owner === r.player);
  let n = 0;
  let k = 0;
  const me = alice.predict(stepper(CONTACTS), { find: mine as never, sample: () => s.input.alice!(n++) });
  bob.predict(stepper("fast"), { find: mine as never, sample: () => s.input.bob!(k++) });
  const client = alice.client;
  const reckoned = { roller: me.reckon(Roller, F), puck: me.reckon(Puck, F) };
  const interpolated = { roller: client.interpolate(Roller, F), puck: client.interpolate(Puck, F) };
  const classOf = (e: any): Class => (e.kind === Puck ? "body" : e.owner === "alice" ? "player" : "rival");

  /** The room's positions of every body by tick. */
  const truth = new Map<number, Map<number, V>>();
  const record = () => {
    const byId = new Map<number, V>();
    for (const kind of [Roller, Puck]) for (const e of t.live.entities.all(kind) as Iterable<any>) byId.set(e.id, read(e));
    truth.set(t.live.tick, byId);
  };
  const frameMs = 1000 / FPS;
  const frames: Frame[] = [];
  const draw = (keep: boolean) => {
    const drawn = new Map<number, V>();
    const interp = new Map<number, V>();
    for (const e of client.entities.all(Roller) as Iterable<any>) {
      const c = classOf(e);
      if (c === "player") drawn.set(e.id, read(me.render(F)));
      else {
        drawn.set(e.id, read(reckoned.roller.get(e) as never));
        interp.set(e.id, read(interpolated.roller.get(e) as never));
      }
    }
    for (const e of client.entities.all(Puck) as Iterable<any>) {
      drawn.set(e.id, read(reckoned.puck.get(e) as never));
      interp.set(e.id, read(interpolated.puck.get(e) as never));
    }
    const at = (me as unknown as { drawTick(peek: boolean): number | undefined }).drawTick(true);
    if (keep && at !== undefined) frames.push({ at, roomAt: client.drawTick(), drawn, interpolated: interp });
  };
  for (let i = 0; i < (WARMUP * FPS) / RATE; i++) {
    await t.host.advance(frameMs);
    record();
    draw(false);
  }
  const before = me.mispredictions;
  for (let i = 0; i < (TICKS * FPS) / RATE; i++) {
    await t.host.advance(frameMs);
    record();
    draw(true);
  }
  const misses = me.mispredictions - before;
  // Run on until the room has reached every tick drawn, which was ahead of it.
  await t.host.tick(Math.ceil(Math.max(...frames.map((f) => f.at)) - t.live.tick) + 1);
  record();

  const truthAt = (id: number, at: number): V | undefined => {
    const a = truth.get(Math.floor(at))?.get(id);
    const b = truth.get(Math.ceil(at))?.get(id);
    if (!a || !b) return undefined;
    const u = at - Math.floor(at);
    return [a[0] + (b[0] - a[0]) * u, a[1] + (b[1] - a[1]) * u, a[2] + (b[2] - a[2]) * u];
  };
  const kinds = new Map<number, Class>();
  for (const kind of [Roller, Puck]) for (const e of t.live.entities.all(kind) as Iterable<any>) kinds.set(e.id, classOf(e));

  const cells: Cell[] = [];
  for (const c of s.classes) {
    const errors: number[] = [];
    const interpErrors: number[] = [];
    const speeds: number[] = [];
    let jank = 0;
    let jankFrames = 0;
    const last = new Map<number, { frame: number; error: V }>();
    frames.forEach((f, i) => {
      for (const [id, pos] of f.drawn) {
        if (kinds.get(id) !== c) continue;
        const real = truthAt(id, f.at);
        if (!real) continue;
        const error: V = [pos[0] - real[0], pos[1] - real[1], pos[2] - real[2]];
        errors.push(Math.hypot(...error));
        const prev = last.get(id);
        if (prev && prev.frame === i - 1) {
          const d = dist(error, prev.error) / (frameMs / 1000);
          jank += d * d;
          jankFrames++;
        }
        last.set(id, { frame: i, error });
        const ahead = truthAt(id, f.at + 1);
        if (ahead) speeds.push(dist(ahead, real) * RATE);
        const interp = f.interpolated.get(id);
        if (interp) interpErrors.push(dist(interp, real));
      }
    });
    const m = mean(errors);
    const p95 = quantile(errors, 0.95);
    const rms = Math.sqrt(jank / Math.max(1, jankFrames));
    cells.push({
      scene,
      rtt,
      class: c,
      speed: round(mean(speeds)),
      mean: round(m),
      p95: round(p95),
      max: round(Math.max(0, ...errors)),
      jank: round(rms),
      cost: round(m + p95 + JANK_WEIGHT * rms),
      ...(c === "player" ? {} : { interpMean: round(mean(interpErrors)), interpP95: round(quantile(interpErrors, 0.95)) }),
      misses: Math.round(misses / (TICKS / RATE / 60)),
    });
  }
  return cells;
}

/** The score of a set of cells: their mean cost, times 100. Lower is better. */
export const score = (cells: Cell[]) => round(100 * mean(cells.map((c) => c.cost)), 4);

/**
 * Runs every scene at every round trip, or those given, each in a process of its own as
 * prediction.ts does, and prints the cells, the score by scene and by round trip, and the score.
 */
export async function latency(args: string[], script: string): Promise<void> {
  const [scene, rtt] = args;
  if (scene && rtt) {
    console.log(JSON.stringify(await run(scene as Scene, Number(rtt))));
    return;
  }
  const scenes = scene ? [scene as Scene] : [...SCENES];
  const cells: Cell[] = [];
  for (const sc of scenes) {
    for (const r of RTTS) {
      const out = execFileSync(process.execPath, [...process.execArgv, script, "latency", sc, String(r)], { encoding: "utf8", env: process.env });
      const got = JSON.parse(out.trim().split("\n").at(-1)!) as Cell[];
      cells.push(...got);
      console.error(`${sc} ${r} ms: ${got.map((c) => `${c.class} ${c.cost}`).join(", ")}`);
    }
  }
  console.table(cells.map(({ scene: sc, rtt: r, class: c, speed, mean: m, p95, max, jank, cost, interpMean, interpP95, misses }) => ({ scene: sc, rtt: r, class: c, speed, mean: m, p95, max, jank, cost, "interp mean": interpMean ?? "", "interp p95": interpP95 ?? "", "misses/min": misses })));
  const by = <K extends keyof Cell>(key: K) => Object.fromEntries([...new Set(cells.map((c) => c[key]))].map((v) => [String(v), score(cells.filter((c) => c[key] === v))]));
  console.log("score by scene", by("scene"));
  console.log("score by round trip", by("rtt"));
  console.log("score by class", by("class"));
  console.log(`score ${score(cells)} (lower is better)`);
  if (process.env.OUT) writeFileSync(process.env.OUT, JSON.stringify({ score: score(cells), contacts: CONTACTS, ticks: TICKS, cells }, null, 2));
}
