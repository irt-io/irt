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

/** Alice runs a square while bob watches, both probed each 60 Hz frame; returns the probe. */
async function play(yank = 0, opts: { snapDistance?: number; slideSpeed?: number } = {}, frames = new Frames({ fps: 60 })) {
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
  await t.host.advance(1500);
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
    const probe = await play(0, {}, new Frames({ fps: 144, uneven: 0.6, missed: 0.2, random: seeded(4) }));
    expect(probe.longestFrameInterval).toBeGreaterThan(2 * (1000 / 144));
    // Longer than a tick and two of the shortest frames.
    expect(probe.results.alice!.startDelay.worst).toBeGreaterThan(1000 / 30 + 2 * 0.4 * (1000 / 144));
    expectSmooth(probe);
    const worst = probe.results.alice!.uneven;
    expect(worst.worstAt).toBeGreaterThan(1500);
  });

  it("leaves pauses out of the longest frame, as while the page was hidden", () => {
    const probe = new SmoothnessProbe({ tickRate: 30 });
    for (const at of [0, 16, 33, 2033, 2050]) probe.frame(at);
    expect(probe.longestFrameInterval).toBe(17);
  });
});
