import { defineRoom, defineSchema, defineStepper, entity, type ValuesOf } from "@irtio/room";
import { describe, expect, it } from "vitest";
import { expectSmooth, Frames, SmoothnessProbe, testRoom } from "./index.js";

const Runner = entity("runner", { owner: "string", x: "f32", y: "f32", vx: "f32", vy: "f32" }, { key: "owner" });
const Rock = entity("rock", { x: "f32", vx: "f32" });
const Spinner = entity("spinner", { heading: "angle", turn: "f32" });
const RunInput = entity("input", { dx: "i8", dy: "i8" });
type RunInput = ValuesOf<typeof RunInput>;
const SPEED = 3;

const stepper = defineStepper<RunInput>({
  step(world, inputs, dt) {
    for (const r of world.all(Runner)) {
      const i = inputs.get(r.owner) ?? { dx: 0, dy: 0 };
      r.vx = i.dx * SPEED;
      r.vy = i.dy * SPEED;
      r.x += r.vx * dt;
      r.y += r.vy * dt;
    }
    for (const k of world.all(Rock)) k.x += k.vx * dt;
    // Wrapped, so the heading crosses from π to -π every lap.
    for (const sp of world.all(Spinner)) sp.heading = ((sp.heading + sp.turn * dt + 3 * Math.PI) % (2 * Math.PI)) - Math.PI;
  },
});

const seeded = (seed: number) => () => (seed = (seed * 16807) % 2147483647) / 2147483647;

/** A field where room code moves runners by `yank` every second, as a rule the stepper doesn't know. */
const field = (yank = 0) =>
  defineRoom({
    schema: defineSchema({ entities: [Runner, Rock, Spinner], input: RunInput }),
    tickRate: 30,
    stepper,
    onCreate({ room }) {
      room.entities.create(Rock, { x: 0, vx: 2 });
      room.entities.create(Spinner, { heading: 3, turn: 4 });
    },
    onJoin(conn, { room }) {
      room.entities.create(Runner, { owner: conn.player, x: 0, y: room.connections.size });
    },
    onTick({ room }) {
      if (yank !== 0 && room.tick % 30 === 0) for (const r of room.entities.all(Runner)) r.x += yank;
    },
  });

/** Alice runs a square, starting `settleMs` in, while bob watches, both probed each 60 Hz frame; returns the probe. */
async function play(yank = 0, opts: { snapDistance?: number; slideSpeed?: number } = {}, frames = new Frames({ fps: 60 }), settleMs = 1500) {
  const t = testRoom(field(yank));
  const alice = await t.connect({ player: "alice", network: { rttMs: 80, jitterMs: 5 }, random: seeded(1) });
  const bob = await t.connect({ player: "bob", network: { rttMs: 80, jitterMs: 5 }, random: seeded(2) });
  let input: RunInput = { dx: 0, dy: 0 };
  const me = alice.predict(stepper, { find: (r) => r.entities.get(Runner, "alice"), sample: () => input, idle: (i) => i.dx === 0 && i.dy === 0 });
  bob.predict(stepper, { find: (r) => r.entities.get(Runner, "bob"), sample: () => ({ dx: 0, dy: 0 }) });
  const probe = new SmoothnessProbe({ tickRate: 30, minStep: 0.001, ...opts });
  probe.predicted("alice", me, { fields: ["x", "y"], velocity: (e) => ({ x: e.vx, y: e.vy }), input: () => ({ x: input.dx, y: input.dy }) });
  probe.interpolated("alice seen by bob", bob.client, bob.client.interpolate(Runner, ["x", "y"]), { filter: (r) => r.owner === "alice" });
  probe.reckoned("rock", alice.client, me.reckon(Rock, ["x"]));
  probe.interpolated("spinner", bob.client, bob.client.interpolate(Spinner, ["heading"]), { velocity: (sp) => ({ heading: sp.turn }) });
  await t.host.advance(settleMs);
  const square: [number, RunInput][] = [
    [2000, { dx: 1, dy: 0 }],
    [800, { dx: 0, dy: 1 }],
    [400, { dx: 0, dy: 0 }],
    [800, { dx: -1, dy: 0 }],
    [800, { dx: 0, dy: -1 }],
    [600, { dx: 0, dy: 0 }],
  ];
  for (const [ms, next] of square) {
    input = next;
    for (let at = 0; at < ms; ) {
      const frame = frames.next();
      await t.host.advance(frame);
      at += frame;
      probe.frame(t.host.clock.now());
    }
  }
  return probe;
}

const Car = entity("car", { owner: "string", z: "f32", speed: "f32" }, { key: "owner" });
const Drive = entity("drive", { throttle: "i8" });
type Drive = ValuesOf<typeof Drive>;
const TOP_SPEED = 600;

/** A car the throttle speeds up and the brake slows down, to a stop at worst; letting go coasts slower. */
const driving = defineStepper<Drive>({
  step(world, inputs, dt) {
    for (const c of world.all(Car)) {
      const throttle = inputs.get(c.owner)?.throttle ?? 0;
      const accel = throttle > 0 ? TOP_SPEED / 2 : throttle < 0 ? -2 * TOP_SPEED : -TOP_SPEED / 4;
      c.speed = Math.min(TOP_SPEED, Math.max(0, c.speed + accel * dt));
      c.z += c.speed * dt;
    }
  },
});

const track = defineRoom({
  schema: defineSchema({ entities: [Car], input: Drive }),
  tickRate: 30,
  stepper: driving,
  onJoin(conn, { room }) {
    room.entities.create(Car, { owner: conn.player, z: 0, speed: 0 });
  },
});

// Brakes from coasting, speeds up from braking, from a stop and from a short tap, and taps the
// brake and lets go.
const DRIVE: [number, number][] = [[1000, 1], [400, 0], [300, -1], [800, 1], [500, -1], [800, 1], [60, -1], [600, 1], [10, -1], [500, 0]];

/**
 * Alice drives DRIVE, each frame's time from `frames`, on a round trip of `rttMs` that changes
 * at the start of the part `change` numbers. From the part numbered `from` on, her car goes on
 * as it was: a twin of the run without that press, to time the press by.
 */
async function drive(frames: () => Frames, minStep: number, from = Infinity, rttMs = 80, change?: { part: number; rttMs: number }) {
  const t = testRoom(track);
  const link = { rttMs, jitterMs: 5 };
  const alice = await t.connect({ player: "alice", network: link, random: seeded(1) });
  let held = 1;
  let driven = 1;
  const me = alice.predict(driving, { find: (r) => r.entities.get(Car, "alice"), sample: () => ({ throttle: driven }) });
  const probe = new SmoothnessProbe({ tickRate: 30, minStep });
  probe.predicted("alice", me, { fields: ["z"], velocity: (e) => ({ z: e.speed }), throttle: () => ({ z: held }) });
  await t.host.advance(3000);
  const times = frames();
  const drawn: { at: number; z: number }[] = [];
  const presses: { part: number; frame: number; dir: number }[] = [];
  const delays: number[] = [];
  for (const [part, [ms, next]] of DRIVE.entries()) {
    if (next !== 0 && next !== held) presses.push({ part, frame: drawn.length - 1, dir: next });
    held = next;
    if (part === change?.part) link.rttMs = change.rttMs;
    if (part < from) driven = next;
    for (let at = 0; at < ms; ) {
      const frame = times.next();
      await t.host.advance(frame);
      at += frame;
      const before = probe.results.alice!.startDelay;
      probe.frame(t.host.clock.now());
      drawn.push({ at: t.host.clock.now(), z: me.render(["z"]).z });
      const after = probe.results.alice!.startDelay;
      if (after.count > before.count) delays.push(after.mean * after.count - before.mean * before.count);
    }
  }
  return { probe, drawn, presses, delays };
}

/** A drive, and how long each press took to show: until it draws differently from the press's twin. */
async function timed(frames: () => Frames, minStep: number, rttMs?: number, change?: { part: number; rttMs: number }) {
  const run = await drive(frames, minStep, Infinity, rttMs, change);
  const truth: number[] = [];
  for (const p of run.presses) {
    const twin = await drive(frames, minStep, p.part, rttMs, change);
    const shown = run.drawn.findIndex((f, i) => i > p.frame && (f.z - twin.drawn[i]!.z) * p.dir > minStep);
    truth.push(run.drawn[shown]!.at - run.drawn[p.frame]!.at);
  }
  return { run, truth };
}

describe("SmoothnessProbe", () => {
  it("finds a predicted player, an interpolated one and a reckoned entity smooth, having measured them", async () => {
    const probe = await play();
    expectSmooth(probe);
    const r = probe.results;
    expect(r.alice!.startDelay.count).toBe(4);
    expect(r.alice!.uneven.frames).toBeGreaterThan(100);
    expect(r["alice seen by bob"]!.uneven.frames).toBeGreaterThan(100);
    // A reckoned frame waits a second for the room's states of the time it drew.
    expect(r.rock!.uneven.frames).toBeGreaterThan(200);
    expect(r.spinner!.uneven.frames).toBeGreaterThan(300);
  });

  it("counts the rubber bands of a correction drawn back against the run", async () => {
    const probe = await play(-1);
    expect(probe.results.alice!.rubberBands.count).toBeGreaterThan(0);
    expect(() => expectSmooth(probe)).toThrow(/alice: rubber bands \d+, at most 0/);
  });

  it("counts a jump smoothed across frames as slides, and one past the snap distance as a snap", async () => {
    const slid = await play(4, { slideSpeed: 20 });
    expect(slid.results.alice!.slides.count).toBeGreaterThan(0);
    expect(() => expectSmooth(slid, { rubberBands: Infinity, drift: Infinity })).toThrow(/alice: slides/);
    const snapped = await play(4, { slideSpeed: 20, snapDistance: 2 });
    expect(snapped.results.alice!.slides.count).toBe(0);
  });

  it("allows a press a tick and two of the longest frames to show, so uneven frames look smooth", async () => {
    // The square's presses come whole ticks apart, so they share one phase against the ticks,
    // which the client's clock estimate sets and every message's jitter moves. Runs started
    // across a tick find a press that waits nearly the whole tick.
    let longest = 0;
    for (let i = 0; i < 30; i++) {
      const probe = await play(0, {}, new Frames({ fps: 144, uneven: 0.6, missed: 0.2, random: seeded(4) }), 1500 + (i * 1000) / 30 / 30);
      expect(probe.longestFrameInterval).toBeGreaterThan(2 * (1000 / 144));
      expectSmooth(probe);
      expect(probe.results.alice!.uneven.worstAt).toBeGreaterThan(1500);
      longest = Math.max(longest, probe.results.alice!.startDelay.worst);
    }
    // Longer than a tick and two of the shortest frames.
    expect(longest).toBeGreaterThan(1000 / 30 + 2 * 0.4 * (1000 / 144));
  });

  const steady = () => new Frames({ fps: 60 });
  const uneven = () => new Frames({ fps: 60, uneven: 0.5, missed: 0.05, random: seeded(7) });
  // A minStep of a unit times a press by the course a few frames on, so a course that's a little
  // off counts it a frame early or late.
  for (const [name, frames, minStep] of [
    ["60 fps", steady, 0.01],
    ["uneven and missed frames", uneven, 0.01],
    ["60 fps with a minStep of 1", steady, 1],
    ["uneven and missed frames with a minStep of 1", uneven, 1],
  ] as const) {
    it(`times a throttle's press to the first frame drawn off the course it was on, at ${name}`, async () => {
      const { run, truth } = await timed(frames, minStep);
      expectSmooth(run.probe, { startDelay: Infinity });
      expect(truth).toHaveLength(7);
      expect(run.delays.map((d) => d.toFixed(3))).toEqual(truth.map((d) => d.toFixed(3)));
    });
  }

  it("times a throttle's press while drawing trails the newest step, as the lead falls", async () => {
    // From 300 ms to 40, drawing eases down a lead several ticks shorter for a while.
    const { run, truth } = await timed(steady, 0.01, 300, { part: 2, rttMs: 40 });
    expect(truth).toHaveLength(7);
    expect(run.delays.map((d) => d.toFixed(3))).toEqual(truth.map((d) => d.toFixed(3)));
  });

  it("counts no rubber band where a frame missed a tick that went back", async () => {
    // Forward 2 one tick and back 1 the next, drawn every other tick, so each frame finds the
    // simulation's direction where the last left it while drawing went back in between.
    for (const late of [0, 20]) {
      const t = testRoom(field());
      const alice = await t.connect({ player: "alice", network: { rttMs: 80, jitterMs: 5 }, random: seeded(1) });
      let ticks = 0;
      const me = alice.predict(stepper, { find: (r) => r.entities.get(Runner, "alice"), sample: () => ({ dx: ticks++ % 2 ? 2 : -1, dy: 0 }) });
      const probe = new SmoothnessProbe({ tickRate: 30, minStep: 0.001 });
      probe.predicted("alice", me, { fields: ["x"], velocity: (e) => ({ x: e.vx }) });
      await t.host.advance(1500 + late);
      for (let at = 0; at < 2000; at += 2000 / 30) {
        await t.host.advance(2000 / 30);
        probe.frame(t.host.clock.now());
      }
      expect(probe.results.alice!.rubberBands.count).toBe(0);
    }
  });

  it("doesn't time a throttle's press across a time the page was hidden", async () => {
    const t = testRoom(track);
    const alice = await t.connect({ player: "alice", network: { rttMs: 80, jitterMs: 5 }, random: seeded(1) });
    let held = 1;
    const me = alice.predict(driving, { find: (r) => r.entities.get(Car, "alice"), sample: () => ({ throttle: held }) });
    const probe = new SmoothnessProbe({ tickRate: 30, minStep: 0.01 });
    probe.predicted("alice", me, { fields: ["z"], velocity: (e) => ({ z: e.speed }), throttle: () => ({ z: held }) });
    const draw = async (ms: number, frame = 1000 / 60) => {
      for (let at = 0; at < ms; at += frame) {
        await t.host.advance(frame);
        probe.frame(t.host.clock.now());
      }
    };
    await t.host.advance(3000);
    await draw(500);
    // Pressed a short frame before the page is hidden, too soon to show, and while it's hidden.
    held = -1;
    await draw(1, 1);
    await t.host.advance(500);
    await draw(500);
    held = 1;
    await t.host.advance(300);
    await draw(500);
    expect(probe.results.alice!.startDelay.count).toBe(0);
    held = -1;
    await draw(500);
    expect(probe.results.alice!.startDelay.count).toBe(1);
  });

  it("leaves pauses out of the longest frame, as while the page was hidden", () => {
    const probe = new SmoothnessProbe({ tickRate: 30 });
    for (const at of [0, 16, 33, 2033, 2050]) probe.frame(at);
    expect(probe.longestFrameInterval).toBe(17);
  });
});
