import { defineHistory, defineRoom, type RoomEntity } from "@irtio/room";
import { type ClientMessage, decodeClient, encodeEnter, encodeServer, FLAG_JSON, packParts, PROTOCOL_VERSION } from "@irtio/protocol";
import { TestClock, testRoom } from "@irtio/testing";
import { describe, expect, expectTypeOf, it, vi } from "vitest";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startLocalServer } from "@irtio/room/host";
import {
  call,
  type CallOptions,
  type Calls,
  type CallsOf,
  CloseCode,
  connect,
  defineCalls,
  defineSchema,
  defineStepper,
  entity,
  IrtError,
  type Kind,
  type Prediction,
  type Quat,
  type Reckoner,
  RoomClient,
  type RoomCloseEvent,
  type Schema,
  string,
  type ValuesOf,
  type WorldEntity,
} from "./index.js";
import { type Dial, dialWebSocket, type Transport } from "./transport.js";
import { dev } from "./ui/fakes.js";


const Body = entity("body", { owner: "string", x: "f32" });

const stepper = defineStepper({
  parseInput(raw) {
    if (typeof raw !== "number" || Math.abs(raw) > 1) throw new TypeError("input is a number from -1 to 1");
    return raw;
  },
  step(world, inputs, dt) {
    for (const b of world.all(Body)) {
      const dx = inputs.get(b.owner);
      if (dx !== undefined) b.x += dx * 3 * dt;
    }
  },
});

function movingRoom(wall?: number, tickRate = 20) {
  return defineRoom({ tickRate,
    schema: defineSchema({ entities: [Body] }),
    stepper,
    onJoin(conn, { room }) {
      room.entities.create(Body, { owner: conn.player, x: 0 });
    },
    onTick({ room }) {
      if (wall === undefined) return;
      for (const b of room.entities.all(Body)) if (b.x > wall) b.x = wall;
    },
  });
}

const mine = (c: { entities: { all(k: typeof Body): Iterable<{ owner: string }> }; player: string }) =>
  [...c.entities.all(Body)].find((b) => b.owner === c.player) as never;

describe("prediction", () => {
  const body = (room: { live: { entities: { all(k: typeof Body): Iterable<unknown> } } }) =>
    [...room.live.entities.all(Body)][0] as RoomEntity<typeof Body>;

  it("predicts the local player exactly when the room agrees", async () => {
    const room = testRoom(movingRoom());
    const alice = await room.connect({ player: "alice" });
    let input = 1;
    const p = alice.predict(stepper, { find: mine, sample: () => input });
    await room.host.tick(10);
    input = 0;
    await room.host.tick(10);
    expect(p.mispredictions).toBe(0);
    expect(p.entity!.x).toBe(body(room).x);
    expect(body(room).x).toBeGreaterThan(1);
  });

  it("stays ahead of the room by exactly the inputs it hasn't acknowledged", async () => {
    const room = testRoom(movingRoom());
    const alice = await room.connect({ player: "alice" });
    const p = alice.predict(stepper, { find: mine, sample: () => 1 });
    // Past the ticks it steps with no input to start its timeline, as the room does.
    await room.host.tick(5);
    for (let i = 0; i < 10; i++) {
      await room.host.tick();
      expect(p.pending).toBeGreaterThan(0);
      expect(p.entity!.x).toBeCloseTo(body(room).x + 0.15 * p.pending, 4);
    }
  });

  it("reconciles with the room's state and smooths the correction away", async () => {
    const room = testRoom(movingRoom(0.5));
    const alice = await room.connect({ player: "alice" });
    let input = 1;
    const p = alice.predict(stepper, { find: mine, sample: () => input });
    await room.host.tick(10);
    expect(p.mispredictions).toBeGreaterThan(0);
    input = 0;
    await room.host.tick(30);
    expect(body(room).x).toBe(0.5);
    expect(p.entity!.x).toBe(0.5);
    expect(Math.abs(p.render(["x"]).x! - 0.5)).toBeLessThan(0.01);
  });

  it("samples first at the next tick, so sample can use the prediction it belongs to", async () => {
    const room = testRoom(movingRoom());
    const alice = await room.connect({ player: "alice" });
    const seen: boolean[] = [];
    const p = alice.predict(stepper, {
      find: mine,
      sample: (self) => {
        seen.push(self === p);
        return 0;
      },
    });
    expect(seen).toEqual([]);
    await room.host.tick();
    expect(seen.length).toBeGreaterThan(0);
    expect(seen.every(Boolean)).toBe(true);
  });

  it("finds the entity before the first sample, so sample never sees it missing while it's in view", async () => {
    const room = testRoom(movingRoom());
    const alice = await room.connect({ player: "alice" });
    await room.host.tick(10);
    const missing: number[] = [];
    alice.predict(stepper, {
      find: mine,
      sample: (self) => {
        if (!self.entity) missing.push(alice.client.tick);
        return 1;
      },
    });
    await room.host.tick(5);
    expect(missing).toEqual([]);
  });

  it("drops a correction past snapDistance, or every correction on snap(), instead of smoothing it", async () => {
    const teleporting = defineRoom({ tickRate: 20,
      schema: defineSchema({ entities: [Body] }),
      stepper,
      onJoin: (c, { room: r }) => void r.entities.create(Body, { owner: c.player }),
      onMessage(_message, { room }) {
        for (const b of room.entities.all(Body)) b.x = 100;
      },
    });
    const room = testRoom(teleporting);
    const alice = await room.connect({ player: "alice" });
    const p = alice.predict(stepper, { find: mine, sample: () => 0 });
    await room.host.tick(5);
    alice.send("respawn");
    await room.host.tick(2);
    expect(p.entity!.x).toBe(100);
    expect(p.render(["x"]).x).toBeLessThan(50);
    expect(p.render(["x"], { snapDistance: 1000 }).x).toBeLessThan(50);
    expect(p.render(["x"], { snapDistance: 64 }).x).toBe(100);
    expect(p.render(["x"]).x).toBe(100);

    alice.send("respawn");
    await room.host.tick(2);
    p.snap();
    expect(p.render(["x"]).x).toBe(100);
  });

  it("turns a quat misprediction away smoothly, on the short side", async () => {
    const Turret = entity("turret", { owner: "string", rot: "quat" });
    const hold = defineStepper({
      step(world) {
        for (const t of world.all(Turret)) t.rot = t.rot;
      },
    });
    const yaw = (a: number) => ({ x: 0, y: Math.sin(a / 2), z: 0, w: Math.cos(a / 2) });
    const room = testRoom(
      defineRoom({ tickRate: 20,
        schema: defineSchema({ entities: [Turret] }),
        stepper: hold,
        onJoin: (c, { room: r }) => void r.entities.create(Turret, { owner: c.player }),
        onMessage(_message, { room }) {
          // The same rotation as yaw(π / 2) with its sign flipped.
          for (const t of room.entities.all(Turret)) t.rot = { x: 0, y: -Math.SQRT1_2, z: 0, w: -Math.SQRT1_2 };
        },
      }),
    );
    const alice = await room.connect({ player: "alice" });
    const p = alice.predict(hold, { find: (c) => [...c.entities.all(Turret)][0], sample: () => 0 });
    await room.host.tick(5);
    alice.send("turn");
    await room.host.tick(2);
    expect(p.mispredictions).toBeGreaterThan(0);
    const turned = yaw(Math.PI / 2);
    const along = (q: { x: number; y: number; z: number; w: number }) => Math.abs(q.y * turned.y + q.w * turned.w);
    const drawn = p.render(["rot"]).rot;
    expect(along(drawn)).toBeLessThan(0.99);
    expect(Math.hypot(drawn.x, drawn.y, drawn.z, drawn.w)).toBeCloseTo(1, 6);
    await room.host.tick(40);
    expect(along(p.render(["rot"]).rot)).toBeCloseTo(1, 4);
    p.snap();
    expect(p.render(["rot"]).rot).toEqual(p.entity!.rot);
  });

  it("says when it's settled, and renders fields typed by the list it's given", async () => {
    const room = testRoom(movingRoom());
    const alice = await room.connect({ player: "alice" });
    let input = 1;
    const p = alice.predict(stepper, { find: mine, sample: () => input });
    expect(p.render(["x"]).x).toBe(0);
    await room.host.tick(5);
    expect(p.settled).toBe(false);
    expect(p.pending).toBeGreaterThanOrEqual(2);
    input = 0;
    await room.host.tick(5);
    expect(p.settled).toBe(true);
    expect(p.pending).toBeGreaterThanOrEqual(2);
    const x: number = p.render(["x"]).x;
    expect(x).toBe(body(room).x);
  });

  it("discards writes the stepper makes to entities it doesn't predict", async () => {
    const pushy = defineStepper({
      step(world, inputs, dt) {
        for (const b of world.all(Body)) {
          if (inputs.has(b.owner)) b.x += 3 * dt;
          else b.x += 100;
        }
      },
    });
    const room = testRoom(defineRoom({ tickRate: 20, schema: defineSchema({ entities: [Body] }), onJoin: (c, { room: r }) => void r.entities.create(Body, { owner: c.player }) }));
    const alice = await room.connect({ player: "alice" });
    await room.connect({ player: "bob" });
    const p = alice.predict(pushy, { find: mine, sample: () => 1 });
    await room.host.tick(3);
    const bob = [...alice.client.entities.all(Body)].find((b) => b.owner === "bob")!;
    expect(bob.x).toBe(0);
    expect(p.entity!.x).toBeGreaterThan(0);
  });

  it("gives a stepper the same object for another entity in every step, keeping its writes until the next replay", async () => {
    const seen = new Set<unknown>();
    const before: number[] = [];
    const pushy = defineStepper({
      step(world, inputs) {
        for (const b of world.all(Body)) {
          if (b === world.predicted) continue;
          seen.add(b);
          before.push(b.x);
          b.x += 100;
        }
      },
    });
    const room = testRoom(defineRoom({ tickRate: 20, schema: defineSchema({ entities: [Body] }), onJoin: (c, { room: r }) => void r.entities.create(Body, { owner: c.player }) }));
    const alice = await room.connect({ player: "alice" });
    await room.connect({ player: "bob" });
    alice.predict(pushy, { find: mine, sample: () => 1 });
    await room.host.tick(5);
    expect(seen.size).toBe(1);
    expect(before.length).toBeGreaterThanOrEqual(5);
    // Each replay starts again from the room's x, 0, and each step after it sees the one before.
    expect(before[0]).toBe(0);
    expect(before).toContain(100);
    expect(before.every((x) => x % 100 === 0 && x <= 800)).toBe(true);
  });

  it("steps and replays with one world, and never saves or loads", async () => {
    const worlds = new Set<unknown>();
    const counting = defineStepper<number>({
      step(world, inputs, dt, tick) {
        worlds.add(world);
        stepper.step(world, inputs, dt, tick);
      },
      save: () => {
        throw new Error("save ran on the client");
      },
      load: () => {
        throw new Error("load ran on the client");
      },
    });
    const room = testRoom(movingRoom(0.5));
    const alice = await room.connect({ player: "alice" });
    const p = alice.predict(counting, { find: mine, sample: () => 1 });
    await room.host.tick(10);
    expect(p.mispredictions).toBeGreaterThan(0);
    expect(worlds.size).toBe(1);
  });

  it("estimates the restarted room's clock from its first update within half a tick, by the round trip known from before", async () => {
    const room = testRoom(movingRoom());
    const alice = await room.connect({ player: "alice", network: { rttMs: 150 } });
    alice.predict(stepper, { find: mine, sample: () => 1 });
    await room.host.advance(2000);
    await room.host.crash();
    const jumps: number[] = [];
    let last: { tick: number; at: number } | undefined;
    for (let i = 0; i < 300; i++) {
      await room.host.advance(5);
      if (alice.client.readyState !== "open" || alice.client.generation !== 2) {
        last = undefined;
        continue;
      }
      const tick = alice.client.serverTick();
      const at = room.host.clock.now();
      if (last) jumps.push(Math.abs(tick - last.tick - (at - last.at) / 50));
      last = { tick, at };
    }
    expect(jumps.length).toBeGreaterThan(200);
    // The first pong takes the room as answering half a tick after its tick ran, as updates don't.
    expect(Math.max(...jumps)).toBeLessThanOrEqual(0.5 + 1e-9);
  });

  it("drops prediction state when the room restarts with a new generation", async () => {
    const room = testRoom(movingRoom());
    const alice = await room.connect({ player: "alice" });
    const p = alice.client.predict(stepper, { find: mine });
    p.push(1);
    await room.host.crash();
    await alice.reconnected();
    expect(alice.client.generation).toBe(2);
    expect(p.pending).toBe(0);
    expect(p.tick).toBe(0);
    // Found again in the new generation's full state, before any input.
    expect(p.entity!.x).toBe(body(room).x);
  });
});

describe("predicted events", () => {
  const Gunner = entity("gunner", { owner: "string", x: "f32", cooldown: "u8" });
  const Gate = entity("gate", { open: "bool" });
  const Shot = entity("shot", { x: "f32" });
  const Beep = entity("beep", { n: "u8" });
  const events = defineSchema({ entities: [Gunner, Gate], events: [Shot, Beep] });
  let lag = 0;
  let clientOnly = false;
  const live: (boolean | undefined)[] = [];
  // Input 1 fires while the gate is open; every 20 ticks, with or without input, each gunner
  // beeps, `lag` ticks later on the room, or on the client only.
  const shooting = defineStepper<number>({
    step(world, inputs, _dt, tick) {
      live.push(world.live);
      const gate = [...world.all(Gate)][0];
      for (const g of world.all(Gunner)) {
        if (g.cooldown > 0) g.cooldown--;
        if (inputs.get(g.owner) === 1 && g.cooldown === 0 && gate?.open) {
          g.x += 1;
          world.emit(Shot, { x: g.x }, { by: g.owner });
          g.cooldown = 10;
        }
        const room = world.live === undefined;
        if (room && clientOnly) continue;
        if ((tick - (room ? lag : 0)) % 20 === 0) world.emit(Beep, { n: tick % 256 }, { by: g.owner });
      }
    },
  });
  const gunRoom = defineRoom({
    tickRate: 20,
    schema: events,
    stepper: shooting,
    onCreate: ({ room: r }) => void r.entities.create(Gate, { open: true }),
    onJoin: (c, { room: r }) => void r.entities.create(Gunner, { owner: c.player }),
  });
  const gunner = (c: { entities: { all(k: typeof Gunner): Iterable<{ owner: string }> }; player: string }) =>
    [...c.entities.all(Gunner)].find((g) => g.owner === c.player) as never;

  function record(p: { onEvent: Prediction<number>["onEvent"] }, kind: typeof Shot | typeof Beep, opts: { window?: number } = {}) {
    const seen: string[] = [];
    p.onEvent(kind as typeof Shot, {
      ...opts,
      predict: (v, t) => seen.push(`predict ${t} ${v.x ?? ""}`),
      confirm: (a, b, t) => seen.push(`confirm ${t} ${a.x === b.x && (a as { n?: number }).n === (b as { n?: number }).n}`),
      reject: (_v, t) => seen.push(`reject ${t}`),
      unpredicted: (_v, t) => seen.push(`unpredicted ${t}`),
    });
    return seen;
  }

  it("fires once on the live step through replays at 150 ms, then confirms with the room's values", async () => {
    lag = 0;
    clientOnly = false;
    const room = testRoom(gunRoom);
    const alice = await room.connect({ player: "alice", network: { rttMs: 150 } });
    let fire = 0;
    const p = alice.predict(shooting, { find: gunner, sample: () => fire });
    const shots = record(p, Shot);
    await room.host.tick(5);
    live.length = 0;
    fire = 1;
    await room.host.tick(1);
    fire = 0;
    await room.host.tick(20);
    expect(shots).toHaveLength(2);
    expect(shots[0]).toMatch(/^predict \d+ /);
    expect(shots[1]).toBe(`confirm ${shots[0]!.split(" ")[1]} true`);
    expect(p.mispredictions).toBe(0);
    expect(live).toContain(true);
    expect(live).toContain(false);
    expect(live).toContain(undefined);
  });

  it("rejects a shot the room didn't fire once the room's state passes its tick and window", async () => {
    lag = 0;
    clientOnly = false;
    const room = testRoom(gunRoom);
    const alice = await room.connect({ player: "alice" });
    let fire = 0;
    const p = alice.predict(shooting, { find: gunner, sample: () => fire });
    const shots = record(p, Shot);
    let rejectedAt = 0;
    p.onEvent(Shot, { reject: () => (rejectedAt = room.live.tick) });
    await room.host.tick(5);
    fire = 1;
    await room.host.tick(1);
    fire = 0;
    // The room closes the gate before it runs the input; the prediction already fired.
    [...room.live.entities.all(Gate)][0]!.open = false;
    expect(shots).toHaveLength(1);
    const tick = Number(shots[0]!.split(" ")[1]);
    expect(tick).toBeGreaterThan(room.live.tick);
    await room.host.tick(10);
    expect(shots).toEqual([shots[0], `reject ${tick}`]);
    // Not before the room's state for the tick plus the window of 2 arrived.
    expect(rejectedAt).toBeGreaterThanOrEqual(tick + 2);
  });

  it("confirms an event the room emits a tick later, and a handler's window widens the match", async () => {
    clientOnly = false;
    for (const [l, window, outcome] of [
      [1, undefined, "confirm"],
      [3, undefined, "reject"],
      [3, 4, "confirm"],
    ] as const) {
      lag = l;
      const room = testRoom(gunRoom);
      const alice = await room.connect({ player: "alice" });
      // Idle and unsent, in a room whose state doesn't change: the beeps come from steps with no
      // input, and only the event ops make updates.
      const p = alice.predict(shooting, { find: gunner, sample: () => 0, idle: (i) => i === 0 });
      await room.host.tick(25);
      const beeps = record(p, Beep, { window });
      await room.host.tick(30);
      expect(beeps).toEqual(outcome === "confirm" ? ["predict 40 ", `confirm ${40 + l} false`] : ["predict 40 ", "reject 40", `unpredicted ${40 + l}`]);
    }
    lag = 0;
  });

  it("gives up on an event in a room that sends no state once the prediction is 64 ticks past it", async () => {
    lag = 0;
    clientOnly = true;
    const still = defineStepper<number>({
      step(world, _inputs, _dt, tick) {
        if (world.live !== undefined && tick % 100 === 0) for (const g of world.all(Gunner)) world.emit(Beep, { n: 1 }, { by: g.owner });
      },
    });
    const room = testRoom(defineRoom({ tickRate: 20, schema: events, stepper: still, onJoin: (c, { room: r }) => void r.entities.create(Gunner, { owner: c.player }) }));
    const alice = await room.connect({ player: "alice" });
    const p = alice.predict(still, { find: gunner, sample: () => 0, idle: (i) => i === 0 });
    const beeps = record(p, Beep);
    while (!beeps.length) await room.host.tick(1);
    await room.host.tick(40);
    expect(beeps).toHaveLength(1);
    await room.host.tick(40);
    expect(beeps.map((b) => b.split(" ")[0])).toEqual(["predict", "reject"]);
    clientOnly = false;
  });

  it("sends an event only to its player, and ignores another player's on the client", async () => {
    lag = 0;
    clientOnly = false;
    const room = testRoom(gunRoom);
    const alice = await room.connect({ player: "alice" });
    const bob = await room.connect({ player: "bob" });
    const pa = alice.predict(shooting, { find: gunner, sample: () => 0 });
    let bobFires = 0;
    const pb = bob.predict(shooting, { find: gunner, sample: () => bobFires });
    const aliceShots = record(pa, Shot);
    const bobShots = record(pb, Shot);
    await room.host.tick(5);
    bobFires = 1;
    await room.host.tick(1);
    bobFires = 0;
    await room.host.tick(10);
    expect(aliceShots).toEqual([]);
    expect(bobShots.map((b) => b.split(" ")[0])).toEqual(["predict", "confirm"]);
  });

  it("drops pending events with no handler called when the room restarts with a new generation", async () => {
    const room = testRoom(gunRoom);
    const alice = await room.connect({ player: "alice" });
    const p = alice.client.predict(shooting, { find: gunner });
    const shots = record(p, Shot);
    p.push(1);
    expect(shots).toHaveLength(1);
    await room.host.crash();
    await alice.reconnected();
    await room.host.tick(10);
    expect(shots).toHaveLength(1);
  });

  it("refuses emit outside a step on the room, and onEvent of a kind the schema doesn't list", async () => {
    const room = testRoom(gunRoom);
    const alice = await room.connect({ player: "alice" });
    expect(() => room.live.entities.emit(Shot, { x: 1 }, { by: "alice" })).toThrow(/events are for steppers/);
    const p = alice.predict(shooting, { find: gunner, sample: () => 0 });
    expect(() => p.onEvent(Gunner, {})).toThrow(/isn't one of this room's schema's events/);
  });
});

describe("drift", () => {
  const body = (room: { live: { entities: { all(k: typeof Body): Iterable<unknown> } } }) =>
    [...room.live.entities.all(Body)][0] as RoomEntity<typeof Body>;

  it("reads matched with every number 0 while the room agrees", async () => {
    const room = testRoom(movingRoom());
    const alice = await room.connect({ player: "alice" });
    let input = 1;
    const p = alice.predict(stepper, { find: mine, sample: () => input });
    await room.host.tick(10);
    input = 0;
    await room.host.tick(10);
    expect(p.drift).toEqual({ rate: 0, average: 0, peak: 0, last: 0, fields: [], verdict: "matched" });
  });

  it("reads diverging while the room enforces a rule the stepper doesn't, and matched again once it stops", async () => {
    const room = testRoom(movingRoom(0.5));
    const alice = await room.connect({ player: "alice" });
    let input = 1;
    const p = alice.predict(stepper, { find: mine, sample: () => input });
    await room.host.tick(40);
    const d = p.drift;
    expect(d.verdict).toBe("diverging");
    expect(d.rate).toBeGreaterThan(0.9);
    expect(d.fields).toEqual(["x"]);
    expect(d.last).toBeCloseTo(0.15, 4);
    expect(d.average).toBeCloseTo(0.15, 1);
    input = 0;
    await room.host.tick(20);
    expect(p.drift.verdict).toBe("jitter");
    await room.host.tick(40);
    expect(p.drift.verdict).toBe("matched");
    expect(p.drift.last).toBeCloseTo(0.15, 4);
  });

  it("reads jitter after a single misprediction, naming its fields and size", async () => {
    const room = testRoom(movingRoom());
    const alice = await room.connect({ player: "alice" });
    const p = alice.predict(stepper, { find: mine, sample: () => 0 });
    await room.host.tick(10);
    body(room).x += 1;
    await room.host.tick(2);
    const d = p.drift;
    expect(d.verdict).toBe("jitter");
    expect(d.fields).toEqual(["x"]);
    expect(d.last).toBeCloseTo(1, 4);
    expect(d.peak).toBeGreaterThan(0.8);
    await room.host.tick(60);
    expect(p.drift.verdict).toBe("matched");
    expect(p.drift.peak).toBeLessThan(0.1);
  });

  it("forgets over the same time at any tick rate", async () => {
    const verdicts: string[][] = [];
    for (const tickRate of [10, 60]) {
      const room = testRoom(movingRoom(0.5, tickRate));
      const alice = await room.connect({ player: "alice" });
      let input = 1;
      const p = alice.predict(stepper, { find: mine, sample: () => input });
      await room.host.tick(2 * tickRate);
      const seen = [p.drift.verdict];
      input = 0;
      await room.host.tick(tickRate);
      seen.push(p.drift.verdict);
      await room.host.tick(2 * tickRate);
      seen.push(p.drift.verdict);
      verdicts.push(seen);
    }
    expect(verdicts).toEqual([
      ["diverging", "jitter", "matched"],
      ["diverging", "jitter", "matched"],
    ]);
  });

  it("decays by the room's clock while no updates come", async () => {
    const room = testRoom(movingRoom());
    const alice = await room.connect({ player: "alice" });
    let input = 1;
    const p = alice.predict(stepper, { find: mine, sample: () => input, idle: (i) => i === 0 });
    await room.host.tick(5);
    input = 0;
    await room.host.tick(10);
    body(room).x += 1;
    await room.host.tick(2);
    expect(p.drift.verdict).toBe("jitter");
    const updates = alice.client.update;
    await room.host.tick(60);
    expect(alice.client.update).toBe(updates);
    expect(p.drift.verdict).toBe("matched");
  });

  it("is zeroed by snap() and by a correction past snapDistance", async () => {
    const room = testRoom(movingRoom());
    const alice = await room.connect({ player: "alice" });
    const p = alice.predict(stepper, { find: mine, sample: () => 0 });
    await room.host.tick(10);
    body(room).x += 100;
    await room.host.tick(2);
    expect(p.drift.verdict).toBe("jitter");
    p.render(["x"], { snapDistance: 64 });
    expect(p.drift).toEqual({ rate: 0, average: 0, peak: 0, last: 0, fields: [], verdict: "matched" });
    body(room).x += 1;
    await room.host.tick(2);
    expect(p.drift.last).toBeCloseTo(1, 4);
    p.snap();
    expect(p.drift.last).toBe(0);
    expect(p.drift.verdict).toBe("matched");
  });

  it("is zeroed when the room restarts", async () => {
    const room = testRoom(movingRoom());
    const alice = await room.connect({ player: "alice" });
    const p = alice.predict(stepper, { find: mine, sample: () => 0 });
    await room.host.tick(10);
    body(room).x += 1;
    await room.host.tick(2);
    expect(p.drift.last).toBeCloseTo(1, 4);
    await room.host.crash();
    await alice.reconnected();
    expect(p.drift.last).toBe(0);
    expect(p.drift.rate).toBe(0);
  });

  it("warns once each time the verdict turns diverging, with warnOnDivergence", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const room = testRoom(movingRoom(0.5));
      const alice = await room.connect({ player: "alice" });
      let input = 1;
      alice.predict(stepper, { find: mine, sample: () => input, warnOnDivergence: true });
      await room.host.tick(60);
      expect(warn).toHaveBeenCalledTimes(1);
      expect(String(warn.mock.calls[0]![0])).toMatch(/diverging at room tick \d+: \d+% of replays mispredicted x/);
      // Jitter between two stretches against the wall isn't a new divergence.
      input = 0;
      await room.host.tick(20);
      input = 1;
      await room.host.tick(20);
      expect(warn).toHaveBeenCalledTimes(1);
      input = 0;
      await room.host.tick(80);
      input = 1;
      await room.host.tick(40);
      expect(warn).toHaveBeenCalledTimes(2);
    } finally {
      warn.mockRestore();
    }
  });

  it("lists every prediction the client made", async () => {
    const room = testRoom(movingRoom());
    const alice = await room.connect({ player: "alice" });
    expect(alice.client.predictions.size).toBe(0);
    const p = alice.predict(stepper, { find: mine, sample: () => 0 });
    p.stop();
    expect([...alice.client.predictions]).toEqual([p]);
  });

  it("ignores pushes once the prediction stopped, and steps nothing", async () => {
    const room = testRoom(movingRoom());
    const alice = await room.connect({ player: "alice" });
    await room.host.tick();
    const p = alice.client.predict(stepper, { find: mine });
    p.push(1);
    const sent = alice.client.stats.sent.input?.messages ?? 0;
    expect(sent).toBe(1);
    p.stop();
    const pending = p.pending;
    p.push(1);
    p.push(1);
    expect(alice.client.stats.sent.input?.messages ?? 0).toBe(sent);
    expect(p.pending).toBe(pending);
  });
});

describe("prediction of time, room fields, idle inputs and edits", () => {
  const Racer = entity("racer", { owner: "string", x: "f32", laps: "u16" });
  const Race = entity("race", { startTick: "u32" });
  // Held on the grid until the race's start tick, which only works if both sides get the same tick.
  const racing = defineStepper<number>({
    step(world, inputs, dt, tick) {
      const race = world.get(0) as unknown as { startTick: number } | undefined;
      if (!race || tick < race.startTick) return;
      for (const r of world.all(Racer)) {
        const dx = inputs.get(r.owner);
        if (dx !== undefined) r.x += dx * 3 * dt;
      }
    },
  });
  const raceRoom = (laps = false) =>
    defineRoom({ tickRate: 20,
      schema: defineSchema({ state: Race, entities: [Racer] }),
      stepper: racing,
      onCreate: ({ room }) => void (room.state.startTick = 15),
      onJoin: (c, { room: r }) => void r.entities.create(Racer, { owner: c.player }),
      onTick({ room }) {
        if (laps && room.tick % 5 === 0) for (const r of room.entities.all(Racer)) r.laps++;
      },
    });
  const racer = (c: { entities: { all(k: typeof Racer): Iterable<{ owner: string }> }; player: string }) =>
    [...c.entities.all(Racer)].find((b) => b.owner === c.player) as never;

  it("gives the stepper the tick and the shared state on both sides, so a timed rule predicts", async () => {
    const room = testRoom(raceRoom());
    const alice = await room.connect({ player: "alice" });
    const p = alice.predict(racing, { find: racer, sample: () => 1 });
    await room.host.tick(40);
    const live = [...room.live.entities.all(Racer)][0]!;
    expect(live.x).toBeGreaterThan(1);
    expect(live.x).toBeLessThan(40 * 0.15);
    expect(p.mispredictions).toBe(0);
  });

  it("counts only fields the stepper writes as mispredictions, and reports each one's size", async () => {
    const room = testRoom(raceRoom(true));
    const alice = await room.connect({ player: "alice" });
    const p = alice.predict(racing, { find: racer, sample: () => 1 });
    const seen: { fields: string[]; delta: Record<string, number> }[] = [];
    p.addEventListener("mispredict", (e) => seen.push(e.detail));
    await room.host.tick(30);
    expect(alice.view(Racer)[0]!.laps).toBeGreaterThan(0);
    expect(p.mispredictions).toBe(0);
    // The room moves the racer back; that's the stepper's field, so it counts.
    for (const r of room.live.entities.all(Racer)) r.x -= 1;
    await room.host.tick(5);
    expect(p.mispredictions).toBe(1);
    expect(seen).toHaveLength(1);
    expect(seen[0]!.fields).toEqual(["x"]);
    expect(seen[0]!.delta.x).toBeCloseTo(1, 4);
  });

  it("sends no input while idle once the room has acknowledged the last one, and still predicts exactly", async () => {
    const room = testRoom(movingRoom());
    const alice = await room.connect({ player: "alice" });
    let input = 1;
    const p = alice.predict(stepper, { find: mine, sample: () => input, idle: (i) => i === 0 });
    await room.host.tick(10);
    input = 0;
    await room.host.tick(10);
    const sent = alice.client.stats.sent.input!.messages;
    await room.host.tick(30);
    expect(alice.client.stats.sent.input!.messages).toBe(sent);
    expect(p.pending).toBeLessThanOrEqual(64);
    input = -1;
    await room.host.tick(10);
    expect(alice.client.stats.sent.input!.messages).toBeGreaterThan(sent);
    input = 0;
    await room.host.tick(10);
    expect(p.mispredictions).toBe(0);
    expect(p.entity!.x).toBe([...room.live.entities.all(Body)][0]!.x);
  });

  it("keeps its own tick moving in a room that sends no updates, at the tick the stepper last stepped", async () => {
    const room = testRoom(movingRoom());
    const alice = await room.connect({ player: "alice" });
    const stepped: number[] = [];
    const timed = defineStepper<number>({ step: (world, inputs, dt, tick) => void (stepped.push(tick), stepper.step(world, inputs, dt, tick)) });
    const p = alice.predict(timed, { find: mine, sample: () => 0, idle: (i) => i === 0 });
    await room.host.tick(10);
    const updateTick = alice.client.tick;
    await room.host.tick(200);
    expect(alice.client.tick).toBe(updateTick);
    expect(p.tick).toBe(stepped[stepped.length - 1]);
    expect(p.tick).toBeGreaterThan(room.live.tick);
    expect(p.tick - room.live.tick).toBeLessThanOrEqual(4);
  });

  it("types a stepper's patch to the kind's bytes fields", () => {
    const Cell = entity("cell", { owner: "string", blocks: "bytes", light: "bytes" });
    expectTypeOf<Parameters<WorldEntity<typeof Cell>["patch"]>[0]>().toEqualTypeOf<"blocks" | "light">();
  });

  it("predicts the client's own edits to other entities, sent as inputs, without a misprediction", async () => {
    const Cell = entity("cell", { blocks: "bytes" });
    const Digger = entity("digger", { owner: "string", x: "f32" });
    // Moves right unless the next block is solid; input 1 digs it out first.
    const digging = defineStepper<number>({
      step(world, inputs) {
        const [cell] = world.all(Cell);
        if (!cell) return;
        for (const d of world.all(Digger)) {
          const dig = inputs.get(d.owner);
          if (dig === undefined) continue;
          const next = Math.floor(d.x) + 1;
          if (dig === 1) cell.patch("blocks", next, new Uint8Array([0]));
          if (cell.blocks[next] === 0) d.x += 1;
        }
      },
    });
    const room = testRoom(
      defineRoom({ tickRate: 20,
        schema: defineSchema({ entities: [Cell, Digger] }),
        stepper: digging,
        onCreate: ({ room: r }) => void r.entities.create(Cell, { blocks: new Uint8Array(64).fill(1) }, { id: 2 }),
        onJoin: (c, { room: r }) => void r.entities.create(Digger, { owner: c.player }),
      }),
    );
    const alice = await room.connect({ player: "alice" });
    let n = 0;
    const p = alice.predict(digging, { find: (c) => [...c.entities.all(Digger)][0] as never, sample: () => (n++ % 3 === 0 ? 1 : 0) });
    await room.host.tick(30);
    expect(p.entity!.x).toBeGreaterThan(5);
    expect(p.mispredictions).toBe(0);
  });
});

// Two failures an earlier prediction had, which a game that flipped its keys every 150 ms at 60 Hz
// found: on a link quicker than a tick the room applied a key change at a tick the client had
// already predicted, one correction per flip; and at a 144 Hz frame rate, or after the round-trip
// estimate fell, inputs were stamped for ticks far ahead of the prediction.
describe("prediction at 60 Hz on a loopback, with frames faster than the tick", () => {
  const TICK_MS = 1000 / 60;
  const FRAME_MS = 1000 / 144;
  const fast = defineRoom({
    schema: defineSchema({ entities: [Body] }),
    stepper,
    tickRate: 60,
    onJoin(conn, { room }) {
      room.entities.create(Body, { owner: conn.player, x: 0 });
    },
  });

  async function start() {
    const room = testRoom(fast);
    const alice = await room.connect({ player: "alice", network: { rttMs: 1 } });
    let input = 1;
    const p = alice.predict(stepper, { find: mine, sample: () => input });
    // Off the tick boundary, so a flip lands a few ms into a tick, as a key press does.
    await room.host.advance(505);
    return { room, alice, p, set: (i: number) => (input = i) };
  }

  /** Runs the clock a frame at a time for `ms`, reading `render` each frame as a game draws. */
  async function frames(room: Awaited<ReturnType<typeof start>>["room"], p: Awaited<ReturnType<typeof start>>["p"], ms: number, each?: () => void) {
    for (let t = 0; t < ms; t += FRAME_MS) {
      await room.host.advance(FRAME_MS);
      p.render(["x"]);
      each?.();
    }
  }

  it("applies a key flip at the tick the client predicted it, with no correction", async () => {
    const { room, alice, p, set } = await start();
    const before = p.mispredictions;
    for (let i = 0; i < 20; i++) {
      set(i % 2 === 0 ? -1 : 1);
      await frames(room, p, 150 + (i % 3));
    }
    expect(p.mispredictions - before).toBe(0);
    set(0);
    await room.host.tick(10);
    expect(p.entity!.x).toBe([...room.live.entities.all(Body)][0]!.x);
    expect(alice.client.rtt).toBeLessThan(TICK_MS);
  });

  it("stamps one input a room tick at 144 frames a second, a fixed lead ahead of the room", async () => {
    const { room, alice, p, set } = await start();
    const first = p.tick;
    const startTick = alice.client.serverTick();
    let worst = 0;
    let i = 0;
    await frames(room, p, 2000, () => {
      set((Math.floor(i++ / 20) % 2 ? -1 : 1) * 0.6);
      worst = Math.max(worst, p.tick - alice.client.serverTick());
    });
    // LEAD (2) plus half the round trip rounded up to a tick, and nothing beyond it.
    expect(worst).toBeLessThanOrEqual(3);
    const ticks = alice.client.serverTick() - startTick;
    expect(Math.abs(p.tick - first - ticks)).toBeLessThanOrEqual(1);
    expect(p.mispredictions).toBe(0);
  });

  it("samples every tick a rise of the lead adds, so a held key keeps the player moving on the room too", async () => {
    const { room, alice, p } = await start();
    const xs: number[] = [];
    const room0 = () => [...room.live.entities.all(Body)].find((b) => b.owner === "alice")!.x;
    // A slow pong raises the lead by several ticks at once, each of which is still to come.
    const client = alice.client as unknown as { pings: { rtt: number }[] };
    client.pings.push({ ...client.pings.at(-1)!, rtt: 300 });
    for (let i = 0; i < 30; i++) {
      await room.host.tick();
      xs.push(room0());
    }
    expect(p.tick - Math.floor(alice.client.serverTick())).toBeGreaterThan(8);
    // 3 a second at 60 ticks a second, every tick.
    for (const [i, x] of xs.slice(1).entries()) expect(x - xs[i]!).toBeCloseTo(0.05, 4);
    expect(p.mispredictions).toBe(0);
  });

  it("brings the lead back a tick at a time once the round trip falls, drawing the player smoothly", async () => {
    const { room, alice, p } = await start();
    // A slow pong, as from a moment of congestion, until four later ones replace it.
    const pings = (alice.client as unknown as { pings: { rtt: number }[] }).pings;
    pings.push({ ...pings.at(-1)!, rtt: 200 });
    await room.host.tick(3);
    const raised = p.tick - Math.floor(alice.client.serverTick());
    expect(raised).toBeGreaterThanOrEqual(8);
    let lastStamp = p.tick;
    let lastX = p.render(["x"]).x;
    let lead = raised;
    let fellAt = -Infinity;
    let slowest = Infinity;
    for (let frame = 0; frame < 144 * 16; frame++) {
      await room.host.advance(FRAME_MS);
      const x = p.render(["x"]).x;
      slowest = Math.min(slowest, (x - lastX) / FRAME_MS);
      lastX = x;
      expect(p.tick).toBeGreaterThanOrEqual(lastStamp);
      lastStamp = p.tick;
      const now = p.tick - Math.floor(alice.client.serverTick());
      if (now < lead) {
        // A tick at a time, a second apart, so a round trip that wavers doesn't move it back and forth.
        expect(lead - now).toBe(1);
        expect(frame - fellAt).toBeGreaterThanOrEqual(144 - 1);
        fellAt = frame;
        lead = now;
      }
    }
    expect(p.tick - Math.floor(alice.client.serverTick())).toBe(3);
    // The stepper moves 3 a second; drawing eases down the lead's fall, slowing by a tenth at most, never stopping.
    expect(slowest).toBeGreaterThan((0.85 * 3) / 1000);
    expect(p.mispredictions).toBe(0);
  });

  it("eases a moving player onto a risen lead when the game draws its fields with separate calls", async () => {
    const Aimer = entity("aimer", { owner: "string", x: "f32", aim: "angle" }, { key: "owner" });
    const walk = defineStepper<number>({
      step(world, inputs, dt) {
        for (const a of world.all(Aimer)) a.x += (inputs.get(a.owner) ?? 0) * 3 * dt;
      },
    });
    const room = testRoom(
      defineRoom({ schema: defineSchema({ entities: [Aimer] }), stepper: walk, tickRate: 60, onJoin: (conn, { room }) => void room.entities.create(Aimer, { owner: conn.player, x: 0, aim: 1 }) }),
    );
    const alice = await room.connect({ player: "alice", network: { rttMs: 1 } });
    const p = alice.predict(walk, { find: (r) => r.entities.get(Aimer, r.player), sample: () => 1 });
    await room.host.advance(505);
    const pings = (alice.client as unknown as { pings: { rtt: number }[] }).pings;
    pings.push({ ...pings.at(-1)!, rtt: 200 });
    let lastX = p.render(["x"]).x;
    let fastest = 0;
    for (let frame = 0; frame < 144 * 3; frame++) {
      await room.host.advance(FRAME_MS);
      const x = p.render(["x"]).x;
      // The aim never changes, but the player moves, so the rise is eased rather than taken at once.
      p.render(["aim"]);
      fastest = Math.max(fastest, (x - lastX) / FRAME_MS);
      lastX = x;
    }
    expect(fastest).toBeLessThan((1.15 * 3) / 1000);
  });
});

describe("prediction through stalls, restarts, lost inputs and changes of lead", () => {
  const TICK_MS = 1000 / 60;
  const seeded = (seed: number) => () => {
    seed = (seed * 1103515245 + 12345) % 2147483648;
    return seed / 2147483648;
  };
  const FRAME_MS = 1000 / 120;

  async function start(network = { rttMs: 60 }, idle = false) {
    const room = testRoom(movingRoom(undefined, 60));
    const alice = await room.connect({ player: "alice", network, random: seeded(1) });
    let input = 1;
    const p = alice.predict(stepper, { find: mine, sample: () => input, idle: idle ? (i: number) => i === 0 : undefined });
    await room.host.advance(1505);
    return { room, alice, p, set: (i: number) => (input = i) };
  }

  /** Runs `ms` a frame at a time, rendering each frame, and returns the x drawn each frame. */
  async function frames(room: Awaited<ReturnType<typeof start>>["room"], p: Awaited<ReturnType<typeof start>>["p"], ms: number, each?: () => void) {
    const xs: number[] = [];
    for (let t = 0; t < ms; t += FRAME_MS) {
      await room.host.advance(FRAME_MS);
      xs.push(p.render(["x"]).x);
      each?.();
    }
    return xs;
  }

  it("keeps predicting the inputs a stalled room still holds, and draws on without stopping", async () => {
    const { room, p } = await start();
    // Longer than the 32 ticks of inputs the room holds, so it drops the newest ones.
    room.host.stall(700);
    await frames(room, p, 700 + 1500);
    const before = p.mispredictions;
    const xs = await frames(room, p, 3000);
    expect(p.mispredictions).toBe(before);
    // 3 a second, a frame at a time: drawn ahead every frame, never held for part of a tick.
    for (let i = 1; i < xs.length; i++) expect(xs[i]! - xs[i - 1]!).toBeGreaterThan((0.85 * 3 * FRAME_MS) / 1000);
  });

  it("learns the room's clock again within a few hundred ms of a stall that skipped ticks", async () => {
    const { room, alice } = await start();
    // At points all through the 2 s between pings, so the pong that waited out the stall is
    // re-measured rather than the next ping awaited.
    for (let at = 0; at < 2000; at += 300) {
      room.host.stall(400);
      await room.host.advance(400 + 400);
      expect(Math.abs(alice.client.serverTick() - room.live.tick)).toBeLessThan(3);
      await room.host.advance(2000 + 300 - 800);
    }
  });

  it("works off the lead a jump of the room's clock added within seconds, drawing on every frame", async () => {
    const { room, alice, p } = await start();
    const lead = () => p.tick - Math.floor(alice.client.serverTick());
    await frames(room, p, 1000);
    room.host.stall(400);
    // The client learns the room skipped the stall's ticks at its next ping, within 2 s.
    let before = 0;
    for (let t = 0; t < 2500 && alice.client.clockJumps === 0; t += FRAME_MS) {
      before = lead();
      await frames(room, p, FRAME_MS);
    }
    // It carried the jump in its lead rather than draw the player back.
    expect(lead()).toBeGreaterThan(before + 15);
    const xs = await frames(room, p, 4500);
    expect(lead()).toBeLessThanOrEqual(before + 1);
    // Slowed while the lead falls, but drawn ahead every frame.
    for (let i = 1; i < xs.length; i++) expect(xs[i]! - xs[i - 1]!).toBeGreaterThan((0.85 * 3 * FRAME_MS) / 1000);
  });

  it("draws the player on from where it was after the room host restarts, without a jump", async () => {
    const { room, p } = await start();
    await frames(room, p, 1000);
    await room.host.crash();
    const xs = await frames(room, p, 3000);
    let largest = 0;
    for (let i = 1; i < xs.length; i++) largest = Math.max(largest, Math.abs(xs[i]! - xs[i - 1]!));
    // At most a tick's movement in a frame, where the jump of the clock's first pong was 3 ticks.
    expect(largest).toBeLessThan((3 * TICK_MS) / 1000);
  });

  it("doesn't take an input lost before the player stood still as one that arrived late", async () => {
    const { room, alice, p, set } = await start({ rttMs: 60 }, true);
    const lead = () => p.tick - Math.floor(alice.client.serverTick());
    const normal = lead();
    // Holds each input message until the next, so the last before the player stands still, which
    // nothing repeats, can be lost.
    const send = alice.client.sendRaw.bind(alice.client);
    let held: Uint8Array | undefined;
    let holding = true;
    alice.client.sendRaw = (data, unreliable) => {
      if (!holding || !unreliable) return send(data, unreliable);
      if (held) send(held, true);
      held = data;
    };
    set(0);
    await room.host.advance(1000);
    holding = false;
    await room.host.advance(2000);
    set(1);
    await room.host.advance(500);
    expect(lead()).toBeLessThanOrEqual(normal + 1);
  });

  it("shows a press at once after the lead rose while the player stood still", async () => {
    const { room, alice, p, set } = await start();
    set(0);
    await room.host.advance(500);
    const pings = (alice.client as unknown as { pings: { rtt: number }[] }).pings;
    pings.push({ ...pings.at(-1)!, rtt: 300 });
    await room.host.advance(3 * TICK_MS);
    const from = p.render(["x"]).x;
    set(1);
    let shown = Infinity;
    let t = 0;
    await frames(room, p, 300, () => {
      t += FRAME_MS;
      if (shown === Infinity && p.render(["x"]).x > from) shown = t;
    });
    // Eased instead, the drawn lead would trail the raised lead by 7 ticks and the press show that late.
    expect(shown).toBeLessThanOrEqual(TICK_MS + 2 * FRAME_MS + 1e-6);
  });

  it("shows a first press at once after the lead rose before anything was drawn", async () => {
    const { room, alice, p, set } = await start();
    set(0);
    await room.host.advance(500);
    const pings = (alice.client as unknown as { pings: { rtt: number }[] }).pings;
    pings.push({ ...pings.at(-1)!, rtt: 300 });
    // State updates replay the prediction meanwhile, with nothing drawn yet, as behind a loading screen.
    await room.host.advance(3 * TICK_MS);
    const from = p.entity!.x;
    set(1);
    let shown = Infinity;
    let t = 0;
    await frames(room, p, 300, () => {
      t += FRAME_MS;
      if (shown === Infinity && p.render(["x"]).x > from) shown = t;
    });
    // Eased from the lead the replays saw, the first frames would trail the raised lead by 7 ticks.
    expect(shown).toBeLessThanOrEqual(TICK_MS + 2 * FRAME_MS + 1e-6);
  });

  it("draws the player a tick behind its newest step while the lead waits to fall, not two", async () => {
    const { room, alice, p } = await start();
    const pings = (alice.client as unknown as { pings: { rtt: number }[] }).pings;
    pings.push({ ...pings.at(-1)!, rtt: 300 });
    // Until four later pongs replace the slow one, then while the lead falls a tick a second.
    await room.host.advance(8500);
    const behind: number[] = [];
    await frames(room, p, 4000, () => behind.push((p.entity!.x - p.render(["x"]).x) / ((3 * TICK_MS) / 1000)));
    behind.sort((a, b) => a - b);
    // Between the step before the newest and the newest, on average half a tick behind it.
    expect(behind[Math.floor(behind.length / 2)]).toBeLessThan(1);
  });
});

describe("typed inputs", () => {
  const Ship = entity("ship", { owner: "string", x: "f32", aim: "f32", shots: "u16" });
  const ShipInput = entity("input", { mx: "i8", aim: "f32", fire: "bool" });
  type ShipInput = ValuesOf<typeof ShipInput>;
  const parsed: unknown[] = [];
  const shipStepper = defineStepper<ShipInput>({
    parseInput(raw) {
      parsed.push(raw);
      return raw as ShipInput;
    },
    step(world, inputs, dt) {
      for (const s of world.all(Ship)) {
        const i = inputs.get(s.owner);
        if (!i) continue;
        s.x += i.mx * 100 * dt;
        s.aim = i.aim;
        if (i.fire) s.shots += 1;
      }
    },
  });
  const shipRoom = (input?: typeof ShipInput) =>
    defineRoom({
      schema: defineSchema({ entities: [Ship], input }),
      tickRate: 30,
      stepper: shipStepper,
      onJoin: (c, { room: r }) => void r.entities.create(Ship, { owner: c.player }),
    });
  const ship = (c: { entities: { all(k: typeof Ship): Iterable<{ owner: string }> }; player: string }) =>
    [...c.entities.all(Ship)].find((b) => b.owner === c.player) as never;
  const sample = (p: { entity: { x: number } | undefined }): ShipInput => ({ mx: (p.entity?.x ?? 0) < 50 ? 1 : -1, aim: Math.atan2(1, 3) + (p.entity?.x ?? 0), fire: true });

  async function inputBytes(input?: typeof ShipInput): Promise<{ perMessage: number; corrections: number }> {
    const room = testRoom(shipRoom(input));
    const alice = await room.connect({ player: "alice" });
    const p = alice.predict(shipStepper, { find: ship, sample: sample as never });
    await room.host.tick(90);
    const sent = alice.client.stats.sent[input ? "typedInput" : "input"]!;
    return { perMessage: sent.bytes / sent.messages, corrections: p.mispredictions };
  }

  it("stop the prediction when sample returns an input the kind can't encode", async () => {
    let released = 0;
    const releasing = defineStepper<ShipInput>({ step: shipStepper.step, release: () => void released++ });
    for (const [bad, error] of [
      [null, /input input must be an object/],
      [{ aim: 0, fire: true }, /input input\.mx must be an integer/],
    ] as const) {
      const room = testRoom(shipRoom(ShipInput));
      const alice = await room.connect({ player: "alice" });
      let samples = 0;
      const p = alice.predict(releasing, {
        find: ship,
        sample: () => {
          samples++;
          return bad as never;
        },
      });
      await expect(room.host.tick()).rejects.toThrow(error);
      await room.host.tick(5);
      expect(samples).toBe(1);
      expect(p.running).toBe(false);
    }
    expect(released).toBe(2);
  });

  it("go in the schema's input kind, under a quarter of the size of JSON, and predict exactly", async () => {
    const json = await inputBytes();
    parsed.length = 0;
    const typed = await inputBytes(ShipInput);
    expect(parsed[0]).toEqual({ mx: 1, aim: Math.fround(Math.atan2(1, 3)), fire: true });
    expect(typed.corrections).toBe(0);
    expect(json.perMessage).toBeGreaterThan(4 * typed.perMessage);
    expect(typed.perMessage).toBeLessThan(40);
  });
});

describe("interpolation", () => {
  it("draws remote entities between the room's last states, a little behind its clock", async () => {
    const room = testRoom(
      defineRoom({ tickRate: 20,
        schema: defineSchema({ entities: [Body] }),
        onCreate({ room }) {
          room.entities.create(Body, { owner: "npc", x: 0 });
        },
        onTick({ room }) {
          for (const b of room.entities.all(Body)) b.x += 1;
        },
      }),
    );
    const alice = await room.connect({ player: "alice" });
    const interp = alice.client.interpolate(Body, ["x"]);
    await room.host.tick(20);
    await room.host.advance(25);
    const npc = [...alice.client.entities.all(Body)][0]!;
    const drawn = interp.get(npc).x!;
    expect(drawn).toBeLessThan(npc.x);
    expect(drawn).toBeGreaterThan(npc.x - 3);
    expect(Number.isInteger(drawn)).toBe(false);
  });

  it("moves an entity already in view from where it rested, not with a jump", async () => {
    let moving = false;
    const room = testRoom(
      defineRoom({ tickRate: 20,
        schema: defineSchema({ entities: [Body] }),
        onCreate({ room }) {
          room.entities.create(Body, { owner: "npc", x: 0 });
        },
        onTick({ room }) {
          if (moving) for (const b of room.entities.all(Body)) b.x = 10;
        },
      }),
    );
    const alice = await room.connect({ player: "alice" });
    await room.host.tick(10);
    const interp = alice.client.interpolate(Body, ["x"]);
    await room.host.tick(10);
    moving = true;
    const npc = [...alice.client.entities.all(Body)][0]!;
    const drawn: number[] = [];
    for (let i = 0; i < 20; i++) {
      await room.host.advance(10);
      drawn.push(interp.get(npc).x!);
    }
    expect(npc.x).toBe(10);
    expect(drawn[0]).toBe(0);
    expect(drawn.some((x) => x > 0 && x < 10)).toBe(true);
    expect(drawn.at(-1)).toBe(10);
    expect(drawn).toEqual([...drawn].sort((a, b) => a - b));
  });

  it("turns an angle the short way round where it wraps", async () => {
    const Spinner = entity("spinner", { ry: "angle", x: "f32" });
    const room = testRoom(
      defineRoom({ tickRate: 20,
        schema: defineSchema({ entities: [Spinner] }),
        onCreate({ room }) {
          room.entities.create(Spinner, { ry: 3.1, x: 3.1 });
        },
        onTick({ room }) {
          for (const s of room.entities.all(Spinner)) s.x = s.ry = s.ry > 0 ? -3.1 : 3.1;
        },
      }),
    );
    const alice = await room.connect({ player: "alice" });
    const interp = alice.client.interpolate(Spinner, ["ry", "x"]);
    await room.host.tick(20);
    await room.host.advance(25);
    const drawn = interp.get([...alice.client.entities.all(Spinner)][0]!);
    expect(Math.abs(drawn.ry)).toBeGreaterThan(3.1 - 1e-6);
    expect(Math.abs(drawn.x)).toBeLessThan(3);
  });

  it("turns a quat on the same side, whichever sign the room sends", async () => {
    const Ship = entity("ship", { rot: "quat" });
    const q = { x: 0, y: 0.6, z: 0, w: 0.8 };
    const room = testRoom(
      defineRoom({ tickRate: 20,
        schema: defineSchema({ entities: [Ship] }),
        onCreate({ room }) {
          room.entities.create(Ship, { rot: q });
        },
        onTick({ room }) {
          for (const s of room.entities.all(Ship)) s.rot = s.rot.w > 0 ? { x: -q.x, y: -q.y, z: -q.z, w: -q.w } : q;
        },
      }),
    );
    const alice = await room.connect({ player: "alice" });
    const ships = alice.client.interpolate(Ship, ["rot"]);
    await room.host.tick(20);
    await room.host.advance(25);
    const rot = ships.get([...alice.client.entities.all(Ship)][0]!).rot;
    expectTypeOf(rot).toEqualTypeOf<Quat>();
    expect(Math.abs(rot.y)).toBeCloseTo(0.6, 5);
    expect(Math.abs(rot.w)).toBeCloseTo(0.8, 5);
  });

  describe("through trouble on the way", () => {
    /** A room where an npc walks a unit a tick, and alice predicts, interpolating the npc. */
    async function walking() {
      const room = testRoom(
        defineRoom({ tickRate: 20,
          schema: defineSchema({ entities: [Body] }),
          stepper,
          onCreate({ room }) {
            room.entities.create(Body, { owner: "npc", x: 0 });
          },
          onJoin(conn, { room }) {
            room.entities.create(Body, { owner: conn.player, x: 0 });
          },
          onTick({ room }) {
            for (const b of room.entities.all(Body)) if (b.owner === "npc") b.x += 1;
          },
        }),
      );
      const alice = await room.connect({ player: "alice", network: { rttMs: 80 } });
      alice.predict(stepper, { find: (r) => [...r.entities.all(Body)].find((b) => b.owner === r.player), sample: () => 0 });
      const interp = alice.client.interpolate(Body, ["x"]);
      await room.host.advance(1000);
      return { room, alice, interp };
    }

    /** Draws the npc every 5 ms for `frames` frames, doing `at[i]` before frame i; returns what was drawn. */
    async function draw(t: Awaited<ReturnType<typeof walking>>, frames: number, at: Record<number, () => unknown>) {
      const drawn: number[] = [];
      for (let i = 0; i < frames; i++) {
        await at[i]?.();
        await t.room.host.advance(5);
        const npc = [...t.alice.client.entities.all(Body)].find((b) => b.owner === "npc");
        if (npc) drawn.push(t.interp.get(npc).x);
      }
      return drawn.slice(1).map((x, i) => x - drawn[i]!);
    }

    it("resumes after a dropped connection, drawing what it missed rather than jumping to the present", async () => {
      const t = await walking();
      const steps = await draw(t, 400, { 20: () => t.alice.drop() });
      expect(t.alice.reconnects).toBe(1);
      expect(t.alice.client.stats.lastUpdate!.full).toBe(false);
      // A tick's walk is 1, a frame's a tenth of it.
      expect(Math.min(...steps)).toBeGreaterThanOrEqual(0);
      expect(Math.max(...steps)).toBeLessThan(0.2);
    });

    it("waits at the newest update while updates come late after a stalled room host, rather than jumping", async () => {
      const t = await walking();
      const steps = await draw(t, 400, { 20: () => t.room.host.stall(300) });
      expect(Math.min(...steps)).toBeGreaterThanOrEqual(0);
      expect(Math.max(...steps)).toBeLessThan(0.3);
    });

    it("eases from where it drew an entity before a crash onto the restarted room's state", async () => {
      const t = await walking();
      const steps = await draw(t, 400, { 20: () => t.room.host.crash() });
      expect(t.alice.client.generation).toBe(2);
      expect(Math.max(...steps.map(Math.abs))).toBeLessThan(0.5);
    });
  });

  it("doesn't take a main-thread hitch for late updates, and keeps drawing as far behind as before", async () => {
    const room = testRoom(
      defineRoom({ tickRate: 20,
        schema: defineSchema({ entities: [Body] }),
        stepper,
        onCreate({ room }) {
          room.entities.create(Body, { owner: "npc", x: 0 });
        },
        onJoin(conn, { room }) {
          room.entities.create(Body, { owner: conn.player, x: 0 });
        },
        onTick({ room }) {
          for (const b of room.entities.all(Body)) if (b.owner === "npc") b.x += 1;
        },
      }),
    );
    const alice = await room.connect({ player: "alice", network: { rttMs: 80 } });
    alice.predict(stepper, { find: (r) => [...r.entities.all(Body)].find((b) => b.owner === r.player), sample: () => 0 });
    await room.host.advance(2000);
    const behind = () => alice.client.serverTick() - alice.client.drawTick();
    const before = behind();
    alice.hitch(400);
    await room.host.advance(1000);
    expect(behind()).toBeLessThan(before + 1);
  });

  it("after a pause, sends inputs for no more than 4 ticks the room has run or soon will", async () => {
    const room = testRoom(
      defineRoom({ tickRate: 30,
        schema: defineSchema({ entities: [Body] }),
        stepper,
        onJoin(conn, { room }) {
          room.entities.create(Body, { owner: conn.player, x: 0 });
        },
      }),
    );
    const alice = await room.connect({ player: "alice", network: { rttMs: 80 } });
    alice.predict(stepper, { find: (r) => [...r.entities.all(Body)].find((b) => b.owner === r.player), sample: () => 1 });
    await room.host.advance(2000);
    for (const ms of [100, 300, 1000, 5000]) {
      const from = alice.inputs.length;
      alice.hitch(ms);
      await room.host.advance(ms + 2000);
      // A catch-up samples at most 4 ticks at once, and only those within the lead can arrive late.
      expect(alice.inputs.slice(from).filter((i) => i.tick <= i.arrived).length).toBeLessThanOrEqual(4);
    }
  });

  it("refuses a field it can't interpolate", async () => {
    const room = testRoom(defineRoom({ tickRate: 20, schema: defineSchema({ entities: [Body] }) }));
    const alice = await room.connect({ player: "alice" });
    // @ts-expect-error owner is a string field
    expect(() => alice.client.interpolate(Body, ["owner"])).toThrow("body.owner is a string field; interpolate takes numeric, angle and quat fields");
  });
});

describe("reckoning", () => {
  const Rocket = entity("rocket", { x: "f32", vx: "f32" });
  const WALL = 30;
  interface Shot {
    dx: number;
    fire?: number;
  }
  const flying = defineStepper<Shot>({
    step(world, inputs, dt) {
      for (const b of world.all(Body)) {
        const input = inputs.get(b.owner);
        if (input) b.x += input.dx * dt;
      }
      for (const r of world.all(Rocket)) {
        r.x = Math.min(WALL, r.x + r.vx * dt);
        if (r.x === WALL) r.vx = 0;
      }
    },
  });
  const rockets = defineHistory(Rocket, ["x"]);
  const mine = (c: { player: string; entities: { all(k: typeof Body): Iterable<ClientEntityOf<typeof Body>> } }) => [...c.entities.all(Body)].find((b) => b.owner === c.player);
  type ClientEntityOf<K extends Kind<any>> = ValuesOf<K> & { id: number };
  const range = (opts: { turnAt?: number; hits?: { present: number; rewound: number; reckoned: number } } = {}) =>
    defineRoom({
      tickRate: 20,
      schema: defineSchema({ entities: [Body, Rocket] }),
      stepper: flying,
      history: [rockets],
      onCreate({ room }) {
        room.entities.create(Rocket, { x: 0, vx: 10 });
      },
      onJoin(conn, { room }) {
        room.entities.create(Body, { owner: conn.player, x: 0 });
      },
      onTick({ room }) {
        const r = [...room.entities.all(Rocket)][0]!;
        if (room.tick === opts.turnAt) r.vx = -r.vx;
        for (const conn of room.connections.values()) {
          const fire = (conn.input as Shot | undefined)?.fire;
          if (fire === undefined || !opts.hits) continue;
          // Within a tick of its movement, 0.5: it's drawn a tick behind the input's tick.
          if (Math.abs(fire - r.x) <= 0.5) opts.hits.present++;
          if (Math.abs(fire - room.rewind(rockets, conn.viewTick).get(r.id)!.x) < 0.5) opts.hits.rewound++;
          if (Math.abs(fire - room.rewind(rockets, conn.reckonTick).get(r.id)!.x) < 0.01) opts.hits.reckoned++;
        }
      },
    });

  it("draws a rocket a tick behind the prediction's newest step, as render() draws the player, ahead of interpolation", async () => {
    const t = testRoom(range());
    const alice = await t.connect({ player: "alice", network: { rttMs: 100 } });
    const me = alice.predict(flying, { find: mine as never, sample: () => ({ dx: 0 }) });
    const reckoned = me.reckon(Rocket, ["x"]);
    const interpolated = alice.client.interpolate(Rocket, ["x"]);
    await t.host.tick(20);
    await t.host.advance(25);
    const rocket = [...alice.client.entities.all(Rocket)][0]!;
    const room = [...t.live.entities.all(Rocket)][0]!;
    // 10 units a second at 20 ticks a second.
    const at = (tick: number) => room.x + 0.5 * (tick - t.live.tick);
    expect(me.tick).toBeGreaterThan(t.live.tick);
    expect(Math.abs(reckoned.get(rocket).x - at(me.tick - 0.5))).toBeLessThanOrEqual(0.5);
    expect(interpolated.get(rocket).x).toBeLessThan(at(me.tick) - 2);
  });

  it("draws a rocket where it is after the page was suspended, rather than easing over the time missed", async () => {
    // Turned by room code while the page is suspended, which the stepper doesn't know.
    const t = testRoom(range({ turnAt: 50 }));
    const alice = await t.connect({ player: "alice", network: { rttMs: 100 } });
    const me = alice.predict(flying, { find: mine as never, sample: () => ({ dx: 0 }) });
    const reckoned = me.reckon(Rocket, ["x"]);
    const draw = async (ms: number) => {
      const xs: number[] = [];
      for (let at = 0; at < ms; at += 1000 / 60) {
        await t.host.advance(1000 / 60);
        if (!alice.hidden) xs.push(reckoned.get([...alice.client.entities.all(Rocket)][0]!).x);
      }
      return xs;
    };
    await draw(1500);
    alice.suspend(10_000);
    const xs = await draw(10_000 + 1000);
    // 10 a second, a frame at a time: after the jump over the time missed, never faster than that.
    for (let i = 2; i < xs.length; i++) expect(Math.abs(xs[i]! - xs[i - 1]!)).toBeLessThan(1.2 * (10 / 60));
  });

  it("stops a rocket where the stepper stops it, never drawn past it", async () => {
    const t = testRoom(range());
    const alice = await t.connect({ player: "alice", network: { rttMs: 100 } });
    const me = alice.predict(flying, { find: mine as never, sample: () => ({ dx: 0 }) });
    const reckoned = me.reckon(Rocket, ["x"]);
    const drawn: number[] = [];
    for (let i = 0; i < 400; i++) {
      await t.host.advance(10);
      drawn.push(reckoned.get([...alice.client.entities.all(Rocket)][0]!).x);
    }
    // Drawn between two steps, a tick behind the newest, as render() draws the player.
    expect(Math.max(...drawn)).toBeLessThanOrEqual(WALL);
    expect(drawn.at(-1)).toBe(WALL);
    expect(me.mispredictions).toBe(0);
  });

  it("eases a rocket onto the path the room turned it to, rather than jumping", async () => {
    const t = testRoom(range({ turnAt: 30 }));
    const alice = await t.connect({ player: "alice", network: { rttMs: 100 } });
    const me = alice.predict(flying, { find: mine as never, sample: () => ({ dx: 0 }) });
    const reckoned = me.reckon(Rocket, ["x"]);
    const drawn: number[] = [];
    for (let i = 0; i < 300; i++) {
      await t.host.advance(10);
      drawn.push(reckoned.get([...alice.client.entities.all(Rocket)][0]!).x);
    }
    const steps = drawn.slice(1).map((x, i) => Math.abs(x - drawn[i]!));
    // The turn mispredicts the rocket by several units, a tick's movement being 0.5.
    expect(Math.max(...drawn) - drawn.at(-1)!).toBeGreaterThan(2);
    expect(Math.max(...steps)).toBeLessThan(1);
  });

  it("eases a turned rocket by time when the lead rises and several steps run at once, rather than jumping", async () => {
    const t = testRoom(range({ turnAt: 30 }));
    const alice = await t.connect({ player: "alice", network: { rttMs: 100 } });
    const me = alice.predict(flying, { find: mine as never, sample: () => ({ dx: 0 }) });
    const reckoned = me.reckon(Rocket, ["x"]);
    const client = alice.client as unknown as { pings: { rtt: number }[] };
    const drawn: number[] = [];
    let raisedAt: number | undefined;
    for (let i = 0; i < 600; i++) {
      await t.host.advance(5);
      const rocket = [...alice.client.entities.all(Rocket)][0]!;
      // The turn's state is in and replayed: a slow pong raises the lead from 3 ticks to 8.
      if (raisedAt === undefined && rocket.vx < 0) {
        client.pings.push({ ...client.pings.at(-1)!, rtt: 600 });
        raisedAt = drawn.length;
      }
      drawn.push(reckoned.get(rocket).x);
    }
    // From well after the prediction's first steps, which jump from the room's state onto its timeline.
    const steps = drawn.slice(101).map((x, i) => Math.abs(x - drawn[100 + i]!));
    expect(raisedAt).toBeDefined();
    expect(Math.max(...drawn) - drawn.at(-1)!).toBeGreaterThan(2);
    // A frame is 5 ms, a tenth of a tick, in which the rocket moves 0.05.
    expect(Math.max(...steps)).toBeLessThan(0.2);
  });

  it("keeps a rocket's drawn speed steady through a latency spike that makes inputs late", async () => {
    const t = testRoom(range());
    const link = { rttMs: 60 };
    const alice = await t.connect({ player: "alice", network: link });
    const me = alice.predict(flying, { find: mine as never, sample: () => ({ dx: 0 }) });
    const reckoned = me.reckon(Rocket, ["x"]);
    await t.host.advance(500);
    const drawn: number[] = [];
    for (let i = 0; i < 300; i++) {
      if (i === 20) link.rttMs = 400;
      if (i === 120) link.rttMs = 60;
      await t.host.advance(5);
      drawn.push(reckoned.get([...alice.client.entities.all(Rocket)][0]!).x);
    }
    expect(me.mispredictions).toBe(0);
    // 10 units a second is 0.05 a frame; drawing eases by a tenth at most to follow the lead.
    const steps = drawn.slice(1).map((x, i) => x - drawn[i]!).filter((_, i) => drawn[i + 1]! < WALL - 1);
    expect(steps.length).toBeGreaterThan(200);
    expect(Math.min(...steps)).toBeGreaterThan(0.75 * 0.05);
    expect(Math.max(...steps)).toBeLessThan(1.25 * 0.05);
  });

  it("keeps a rocket moving through a stalled room host's skipped ticks, never holding it still", async () => {
    const t = testRoom(range());
    const alice = await t.connect({ player: "alice", network: { rttMs: 80, jitterMs: 30 } });
    const me = alice.predict(flying, { find: mine as never, sample: () => ({ dx: 0 }) });
    const reckoned = me.reckon(Rocket, ["x"]);
    await t.host.advance(500);
    const drawn: number[] = [];
    for (let i = 0; i < 400; i++) {
      if (i === 20) t.host.stall(300);
      await t.host.advance(5);
      drawn.push(reckoned.get([...alice.client.entities.all(Rocket)][0]!).x);
    }
    const steps = drawn.slice(1).map((x, i) => x - drawn[i]!).filter((_, i) => drawn[i + 1]! < WALL - 1);
    expect(Math.min(...steps)).toBeGreaterThan(0);
  });

  it("holds a rocket where it was drawn across a reconnect, then eases on rather than jumping", async () => {
    const t = testRoom(range());
    const alice = await t.connect({ player: "alice", network: { rttMs: 80 } });
    const me = alice.predict(flying, { find: mine as never, sample: () => ({ dx: 0 }) });
    const reckoned = me.reckon(Rocket, ["x"]);
    await t.host.advance(500);
    const drawn: number[] = [];
    for (let i = 0; i < 300; i++) {
      if (i === 50) alice.drop();
      await t.host.advance(5);
      const rocket = [...alice.client.entities.all(Rocket)][0];
      if (rocket) drawn.push(reckoned.get(rocket).x);
    }
    expect(alice.reconnects).toBe(1);
    const steps = drawn.slice(1).map((x, i) => x - drawn[i]!).filter((_, i) => drawn[i + 1]! < WALL - 1);
    // A tick's movement is 0.5; it never goes back.
    expect(Math.min(...steps)).toBeGreaterThanOrEqual(0);
    expect(Math.max(...steps)).toBeLessThan(0.5);
  });

  it("draws an entity no step moves as the room last sent it, and the room's state before the prediction steps", async () => {
    const t = testRoom(range());
    const alice = await t.connect({ player: "alice" });
    const bob = await t.connect({ player: "bob" });
    bob.predict(flying, { find: mine as never, sample: () => ({ dx: 1 }) });
    const me = alice.predict(flying, { find: mine as never, sample: () => ({ dx: 0 }) });
    const bodies = me.reckon(Body, ["x"]);
    const theirs = () => [...alice.client.entities.all(Body)].find((b) => b.owner === "bob")!;
    expect(bodies.get(theirs()).x).toBe(theirs().x);
    await t.host.tick(20);
    expect(theirs().x).toBeGreaterThan(0);
    expect(bodies.get(theirs()).x).toBe(theirs().x);
  });

  it("hits a reckoned rocket where it was drawn rewound to the reckon tick, near it in the present, and misses it at the view tick", async () => {
    const hits = { present: 0, rewound: 0, reckoned: 0 };
    const t = testRoom(range({ hits }));
    const alice = await t.connect({ player: "alice", network: { rttMs: 100 } });
    let reckoned: Reckoner<typeof Rocket, "x"> | undefined;
    let shots = 0;
    const me = alice.predict(flying, {
      find: mine as never,
      sample: () => {
        const rocket = [...alice.client.entities.all(Rocket)][0];
        if (t.live.tick < 30 || shots >= 5 || !rocket || !reckoned) return { dx: 0 };
        shots++;
        return { dx: 0, fire: reckoned.get(rocket).x };
      },
    });
    reckoned = me.reckon(Rocket, ["x"]);
    await t.host.tick(50);
    expect(shots).toBe(5);
    expect(hits).toEqual({ present: 5, rewound: 0, reckoned: 5 });
  });

  it("refuses a field it can't reckon", async () => {
    const t = testRoom(range());
    const alice = await t.connect({ player: "alice" });
    const me = alice.predict(flying, { find: mine as never, sample: () => ({ dx: 0 }) });
    // @ts-expect-error owner is a string field
    expect(() => me.reckon(Body, ["owner"])).toThrow("body.owner is a string field; reckon takes numeric, angle and quat fields");
  });
});

describe("view ticks", () => {
  const watched = (got: number[]) =>
    defineRoom({
      tickRate: 20,
      schema: defineSchema({
        entities: [Body],
        calls: defineCalls<{ look(): void }>(),
      }),
      onCreate({ room }) {
        room.entities.create(Body, { owner: "npc", x: 0 });
      },
      onTick({ room }) {
        for (const b of room.entities.all(Body)) b.x += 1;
      },
      onMessage(_message, { ...info }) {
        got.push(info.viewTick);
      },
      calls: {
        look(_, { viewTick }) {
          got.push(viewTick);
        },
      },
    });

  it("send a message and a call with the time remote entities were last drawn at", async () => {
    const got: number[] = [];
    const room = testRoom(watched(got));
    const alice = await room.connect({ player: "alice" });
    const interp = alice.client.interpolate(Body, ["x"]);
    await room.host.tick(20);
    await room.host.advance(25);
    const drawn = alice.client.drawTick();
    interp.get([...alice.client.entities.all(Body)][0]!);
    await room.host.advance(20);
    alice.client.send("shot");
    await room.settle(alice.client.calls.look());
    expect(got).toHaveLength(2);
    for (const view of got) {
      expect(view).not.toBe(Math.floor(view));
      expect(drawn - view).toBeGreaterThanOrEqual(0);
      expect(drawn - view).toBeLessThan(1 / 256);
    }
  });

  it("fall back to the interpolation time when nothing was drawn lately, or ever", async () => {
    const got: number[] = [];
    const room = testRoom(watched(got));
    const alice = await room.connect({ player: "alice" });
    await room.host.tick(20);
    await room.host.advance(25);
    const never = alice.client.drawTick();
    alice.client.send("shot");
    const interp = alice.client.interpolate(Body, ["x"]);
    interp.get([...alice.client.entities.all(Body)][0]!);
    await room.host.advance(150);
    const stale = alice.client.drawTick();
    alice.client.send("shot");
    await room.host.tick();
    expect(got).toHaveLength(2);
    expect(never - got[0]!).toBeGreaterThanOrEqual(0);
    expect(never - got[0]!).toBeLessThan(1 / 256);
    expect(stale - got[1]!).toBeGreaterThanOrEqual(0);
    expect(stale - got[1]!).toBeLessThan(1 / 256);
  });

  it("forget the last draw on a reconnect, so a new room's first message falls back", async () => {
    const clock = new TestClock();
    let transport!: Transport;
    const sent: ClientMessage[] = [];
    const dial: Dial = async () => {
      transport = { send: (data) => void sent.push(decodeClient(data)), close: () => {}, onmessage: () => {}, onclose: () => {} };
      return transport;
    };
    const client = new RoomClient("https://rooms.irt.io/p/r", dev({ token: "t", clock, dial, schema: defineSchema({ entities: [Body] }) }));
    await clock.advance(0);
    const join = (generation: number, tick: number) => {
      transport.onmessage(encodeServer({ type: "welcome", connection: generation, player: "alice", guestToken: "", generation, tickRate: 20, tick: 0, version: PROTOCOL_VERSION }));
      const [shared, priv] = client.schema.kinds;
      const [part] = packParts(1, tick, generation, true, [encodeEnter(client.schema, shared!, 0, []), encodeEnter(client.schema, priv!, 1, [])]);
      transport.onmessage(encodeServer({ type: "state", part: part! }));
    };
    join(1, 100);
    await client.ready;
    const interp = client.interpolate(Body, ["x"]);
    interp.get({ id: 9, owner: "npc", x: 0 } as never);
    const drawn = client.serverTick() - 2;
    transport.onclose(1006, "network dropped");
    await clock.advance(1000);
    // A new generation whose ticks are just past the old draw, which would still be sent were it kept.
    join(2, 101);
    const now = client.serverTick() - 2;
    expect(now - drawn).toBeGreaterThan(1 / 256);
    expect(now - drawn).toBeLessThanOrEqual(2);
    client.send("shot");
    const view = (sent.findLast((m) => m.type === "message") as { view: number }).view;
    expect(now - view).toBeGreaterThanOrEqual(0);
    expect(now - view).toBeLessThan(1 / 256);
    client.close();
  });
});

describe("quat fields", () => {
  it("take a three.js-like quaternion from the owner, and send nothing for the same rotation", async () => {
    class Quaternion {
      constructor(
        private _x: number,
        private _y: number,
        private _z: number,
        private _w: number,
      ) {}
      get x() {
        return this._x;
      }
      get y() {
        return this._y;
      }
      get z() {
        return this._z;
      }
      get w() {
        return this._w;
      }
    }
    const Ship = entity("ship", { owner: "string", rot: "quat" }, { writable: ["rot"] });
    const room = testRoom(
      defineRoom({ tickRate: 20,
        schema: defineSchema({ entities: [Ship] }),
        onJoin: (c, { room: r }) => void r.entities.create(Ship, { owner: c.player }, { owner: c.player }),
        onTick({ room }) {
          for (const s of room.entities.all(Ship)) s.rot = { ...s.rot };
        },
      }),
    );
    const alice = await room.connect({ player: "alice" });
    const ship = [...alice.client.entities.all(Ship)][0]!;
    let changes = 0;
    alice.client.entities.onChange(Ship, () => changes++);
    ship.rot = new Quaternion(0, 0, 0.6, 0.8);
    expect(Object.isFrozen(ship.rot)).toBe(true);
    await room.host.tick(5);
    const held = [...room.live.entities.all(Ship)][0]!.rot;
    expect(held).toEqual({ x: 0, y: 0, z: Math.fround(0.6), w: Math.fround(0.8) });
    expect(changes).toBe(0);
  });
});

describe("bounded strings", () => {
  it("refuse a write over the bound on the client and in the room", async () => {
    const Badge = entity("badge", { owner: "string", label: string(5) }, { writable: ["label"] });
    const room = testRoom(
      defineRoom({ tickRate: 20,
        schema: defineSchema({ entities: [Badge] }),
        onJoin: (c, { room: r }) => void r.entities.create(Badge, { owner: c.player }, { owner: c.player }),
      }),
    );
    const alice = await room.connect({ player: "alice" });
    const badge = [...alice.client.entities.all(Badge)][0]!;
    expect(() => (badge.label = "sixsix")).toThrow(new RangeError("badge.label is 6 characters; the limit for it is 5"));
    badge.label = "five5";
    await room.host.tick(2);
    const held = [...room.live.entities.all(Badge)][0]!;
    expect(held.label).toBe("five5");
    expect(() => (held.label = "sixsix")).toThrow("badge.label is 6 characters; the limit for it is 5");
    expect(() => room.live.entities.create(Badge, { label: "sixsix" })).toThrow("badge.label is 6 characters");
  });
});

describe("first connection", () => {
  it("rejects when the router can't be reached", async () => {
    await expect(connect("http://127.0.0.1:1/p/r")).rejects.toMatchObject({
      name: "NetworkError",
      code: 0,
      message: expect.stringMatching(/^can't reach room http:\/\/127\.0\.0\.1:1\/p\/r: /),
    });
  });

  it("names the Node version it needs where there is no global WebSocket", async () => {
    const original = globalThis.WebSocket;
    // As on Node 20, which has no global WebSocket.
    delete (globalThis as { WebSocket?: unknown }).WebSocket;
    try {
      await expect(connect("http://127.0.0.1:1/p/r")).rejects.toMatchObject({
        code: 0,
        message: `@irtio/client needs a global WebSocket: use Node 24 or later (this is Node ${process.versions.node}), or a browser`,
      });
    } finally {
      globalThis.WebSocket = original;
    }
  });

  it("rejects after the timeout when the room never becomes ready", async () => {
    const server = await startLocalServer({
      room: defineRoom({ tickRate: 20, onCreate: () => new Promise<void>(() => {}) }),
      dataDir: mkdtempSync(join(tmpdir(), "irt-timeout-")),
      port: 0,
    });
    try {
      await expect(connect(`${server.url}/demo/r`, { timeout: 300 })).rejects.toMatchObject({
        name: "TimeoutError",
        code: 0,
        message: "connecting to room r took longer than 300 ms; the client was connecting",
      });
    } finally {
      await server.close();
    }
  });

  it("rejects with the close code when the router refuses it for good", async () => {
    const server = await startLocalServer({ room: defineRoom({ tickRate: 20,}), dataDir: mkdtempSync(join(tmpdir(), "irt-refuse-")), port: 0 });
    try {
      await expect(connect(`${server.url}/demo/r`, { token: "not-a-token" })).rejects.toMatchObject({ name: "NotAllowedError", code: 4001 });
    } finally {
      await server.close();
    }
  });
});

describe("messages sent on join", () => {
  const greeter = defineRoom({ tickRate: 20,
    onJoin(conn, { room }) {
      room.send(conn, { n: 1 });
      room.send(conn, { n: 2 }, { unreliable: true });
      room.send(conn, { n: 3 });
      setTimeout(() => room.send(conn, { n: 4 }), 20);
    },
  });
  const until = async (test: () => boolean) => {
    for (let i = 0; i < 200 && !test(); i++) await new Promise((r) => setTimeout(r, 10));
  };

  it("are held for a ready that resolves to the client itself, whose project is its project URL", async () => {
    const server = await startLocalServer({ room: greeter, dataDir: mkdtempSync(join(tmpdir(), "irt-join-")), port: 0 });
    try {
      const client = new RoomClient(`${server.url}/demo/r`, {});
      const room = await client.ready;
      expect(room).toBe(client);
      expect(room.project).toBe(`${server.url}/demo/`);
      expectTypeOf(room.state).not.toBeUndefined();
      room.close();
    } finally {
      await server.close();
    }
  });

  it("reach a listener added after connect resolves, in order, without the unreliable ones", async () => {
    const server = await startLocalServer({ room: greeter, dataDir: mkdtempSync(join(tmpdir(), "irt-join-")), port: 0 });
    try {
      const room = await connect(`${server.url}/demo/r`, {});
      const got: unknown[] = [];
      room.addEventListener("message", (e) => got.push(e.data));
      const alsoGot: unknown[] = [];
      room.addEventListener("message", (e) => alsoGot.push(e.data));
      await until(() => got.length >= 3);
      expect(got).toEqual([{ n: 1 }, { n: 3 }, { n: 4 }]);
      expect(alsoGot).toEqual(got);
      room.close();
    } finally {
      await server.close();
    }
  });

  it("reach a listener added before ready once each, unreliable ones included", async () => {
    const server = await startLocalServer({ room: greeter, dataDir: mkdtempSync(join(tmpdir(), "irt-join-")), port: 0 });
    try {
      const room = new RoomClient(`${server.url}/demo/r`, {});
      expect(room.state).toBeUndefined();
      expect(room.private).toBeUndefined();
      const got: unknown[] = [];
      room.addEventListener("message", (e) => got.push(e.data));
      await room.ready;
      expect(room.private).toBeDefined();
      await until(() => got.length >= 4);
      expect(got).toEqual([{ n: 1 }, { n: 2 }, { n: 3 }, { n: 4 }]);
      room.close();
    } finally {
      await server.close();
    }
  });
});

describe("connection", () => {
  it("fails with 4006 and doesn't reconnect when the room kicks it", async () => {
    const room = testRoom(
      defineRoom({ tickRate: 20,
        onMessage(_message, { room, connection: conn }) {
          room.kick(conn);
        },
      }),
    );
    const alice = await room.connect({ player: "alice" });
    const closed: number[] = [];
    alice.client.addEventListener("close", (e) => closed.push(e.code));
    alice.send("bye");
    await room.host.tick(40);
    expect(closed).toEqual([4006]);
    expect(alice.client.readyState).toBe("closed");
  });

  it("keeps its estimate of the room's clock from jumping on a steady link, its clock drifting or not", async () => {
    for (const clockRate of [1, 1.0001, 0.9999]) {
      let seed = 7;
      const random = () => (seed = (seed * 16807) % 2147483647) / 2147483647;
      const room = testRoom(defineRoom({ tickRate: 30 }));
      const alice = await room.connect({ player: "alice", network: { rttMs: 80, jitterMs: 10 }, random, clockRate });
      await room.host.advance(5000);
      const jumps = alice.client.clockJumps;
      let worst = 0;
      for (let i = 0; i < 4 * 60 * 10; i++) {
        await room.host.advance(100);
        // The room's tick runs from its last tick to the next, so the estimate is off by a tick at most.
        worst = Math.max(worst, Math.abs(alice.client.serverTick() - room.live.tick - 0.5));
      }
      expect(alice.client.clockJumps).toBe(jumps);
      expect(worst).toBeLessThan(1);
    }
  });

  it("tells the game the room is waking", async () => {
    const room = testRoom(defineRoom({ tickRate: 20,}));
    const alice = await room.connect({ player: "alice" });
    await alice.close();
    await room.host.advance(31_000);
    expect(room.status).toBe("hibernated");
    const bob = await room.connect({ player: "bob" });
    expect(bob.events).toEqual(["waking"]);
    expect(bob.client.readyState).toBe("open");
  });

  it("estimates the room's tick from ping round trips", async () => {
    const room = testRoom(defineRoom({ tickRate: 20 }));
    const alice = await room.connect({ player: "alice" });
    await room.host.advance(3000);
    const live = room.live.tick;
    expect(Math.abs(alice.client.serverTick() - live)).toBeLessThan(1.5);
  });

  it("keeps its tick estimate across a reconnect until a new pong arrives", async () => {
    const clock = new TestClock();
    let transport!: Transport;
    let pinged: number | undefined;
    const dial: Dial = async () => {
      transport = {
        send: (data) => {
          const m = decodeClient(data);
          if (m.type === "ping") pinged = m.clientTime;
        },
        close: () => {},
        onmessage: () => {},
        onclose: () => {},
      };
      return transport;
    };
    const welcome = encodeServer({ type: "welcome", connection: 1, player: "alice", guestToken: "", generation: 1, tickRate: 20, tick: 0, version: PROTOCOL_VERSION });
    // The room is at tick 300 when the client first connects, 15 s after it started.
    const roomTick = (now: number) => 300 + now / 50;
    const client = new RoomClient("https://rooms.irt.io/p/r", dev({ token: "t", clock, dial }));
    await clock.advance(0);
    transport.onmessage(welcome);
    await clock.advance(10);
    transport.onmessage(encodeServer({ type: "pong", clientTime: pinged!, tick: Math.floor(roomTick(clock.now() - 5)), serverTime: 0 }));
    expect(Math.abs(client.serverTick() - roomTick(clock.now()))).toBeLessThan(1);
    await clock.advance(4000);
    transport.onclose(1006, "network dropped");
    await clock.advance(1000);
    transport.onmessage(welcome);
    expect(client.readyState).toBe("open");
    expect(Math.abs(client.serverTick() - roomTick(clock.now()))).toBeLessThan(1);
    client.close();
  });

  it("keeps pinging, backing off, until a pong measures the round trip, then every 2 seconds", async () => {
    const clock = new TestClock();
    let transport!: Transport;
    const pings: number[] = [];
    const dial: Dial = async () => {
      transport = {
        send: (data) => {
          const m = decodeClient(data);
          if (m.type === "ping") pings.push(m.clientTime);
        },
        close: () => {},
        onmessage: () => {},
        onclose: () => {},
      };
      return transport;
    };
    const client = new RoomClient("https://rooms.irt.io/p/r", dev({ token: "t", clock, dial }));
    await clock.advance(0);
    const start = clock.now();
    transport.onmessage(encodeServer({ type: "welcome", connection: 1, player: "alice", guestToken: "", generation: 1, tickRate: 20, tick: 0, version: PROTOCOL_VERSION }));
    // The welcome's burst of three is lost; the client tries again sooner than PING_INTERVAL.
    await clock.advance(1000);
    expect(pings.map((at) => at - start)).toEqual([0, 100, 200, 400, 800]);
    transport.onmessage(encodeServer({ type: "pong", clientTime: pings.at(-1)!, tick: 20, serverTime: 0 }));
    expect(client.rtt).toBe(200);
    await clock.advance(5000);
    expect(pings.slice(5).map((at) => at - start)).toEqual([1600, 3600, 5600]);
    client.close();
  });

  it("copies entities with toJSON, since spread sees only id and kind", async () => {
    const room = testRoom(movingRoom());
    const alice = await room.connect({ player: "alice" });
    const body = [...alice.client.entities.all(Body)][0]!;
    expect(Object.keys({ ...body })).toEqual(["id", "kind"]);
    expect(body.toJSON()).toEqual({ id: body.id, kind: "body", owner: "alice", x: 0 });
    expect(JSON.parse(JSON.stringify(alice.client.private))).toEqual({ id: 1, kind: "private" });
    const p = alice.predict(stepper, { find: mine, sample: () => 1 });
    await room.host.tick(2);
    expect(p.entity!.toJSON()).toEqual({ id: body.id, kind: "body", owner: "alice", x: p.entity!.x });
  });

  it("counts messages and bytes in and out by type, and the last state update", async () => {
    const room = testRoom(movingRoom());
    const alice = await room.connect({ player: "alice" });
    const stats = alice.client.stats;
    expect(stats.sent.hello!.messages).toBe(1);
    expect(stats.lastUpdate).toMatchObject({ tick: alice.client.tick, parts: 1, full: true });
    alice.predict(stepper, { find: mine, sample: () => 1 });
    await room.host.tick(10);
    expect(stats.sent.input!.messages).toBeGreaterThanOrEqual(10);
    expect(stats.received.ack!.messages).toBeGreaterThanOrEqual(5);
    expect(stats.lastUpdate).toMatchObject({ tick: alice.client.tick, parts: 1, full: false });
    const sum = (by: Record<string, { messages: number; bytes: number }>) => Object.values(by).reduce((n, c) => n + c.bytes, 0);
    expect(stats.bytesOut).toBe(sum(stats.sent));
    expect(stats.bytesIn).toBe(sum(stats.received));
    expect(stats.messagesIn).toBe(Object.values(stats.received).reduce((n, c) => n + c.messages, 0));
    expect(stats.received.state!.bytes).toBeGreaterThan(stats.lastUpdate!.bytes);
  });

  it("keeps entities read-only on the client", async () => {
    const room = testRoom(movingRoom());
    const alice = await room.connect({ player: "alice" });
    const body = [...alice.client.entities.all(Body)][0]! as { x: number };
    expect(() => (body.x = 4)).toThrow(/read-only on the client/);
  });
});

describe("reloadForNewBuild", () => {
  it("reloads once until a connection succeeds, then again", async () => {
    const store = new Map<string, string>();
    let reloads = 0;
    const g = globalThis as Record<string, unknown>;
    g.sessionStorage = { getItem: (k: string) => store.get(k) ?? null, setItem: (k: string, v: string) => void store.set(k, v), removeItem: (k: string) => void store.delete(k) };
    g.location = { reload: () => reloads++ };
    try {
      const { reloadForNewBuild } = await import("./index.js");
      expect([reloadForNewBuild(), reloadForNewBuild()]).toEqual([true, false]);
      expect(reloads).toBe(1);
      const room = testRoom(defineRoom({ tickRate: 20,}));
      await room.connect();
      expect(reloadForNewBuild()).toBe(true);
      expect(reloads).toBe(2);
    } finally {
      delete g.sessionStorage;
      delete g.location;
    }
  });
});

describe("dialWebSocket", () => {
  it("is given the room URL by connect, as a custom dial is", async () => {
    const schema = defineSchema({});
    const server = await startLocalServer({ room: defineRoom({ tickRate: 20, schema }), dataDir: mkdtempSync(join(tmpdir(), "irt-dial-")), port: 0 });
    try {
      let dialled = "";
      const client = await connect(`${server.url}/demo/r1`, dev({ schema, dial: (url) => ((dialled = url), dialWebSocket(url)) }));
      expect(dialled).toBe(`${server.url}/demo/r1`);
      expect(client.readyState).toBe("open");
      client.close();
    } finally {
      await server.close();
    }
  });

  it("dials a ws: URL as it is", async () => {
    const schema = defineSchema({});
    const server = await startLocalServer({ room: defineRoom({ tickRate: 20, schema }), dataDir: mkdtempSync(join(tmpdir(), "irt-dial-")), port: 0 });
    try {
      const socket = `${server.url.replace("http://", "ws://")}/demo/r1`;
      const client = await connect(`${server.url}/demo/r1`, dev({ schema, dial: () => dialWebSocket(socket) }));
      expect(client.readyState).toBe("open");
      client.close();
    } finally {
      await server.close();
    }
  });

  it("names the URL it dialled when it can't connect", async () => {
    const server = await startLocalServer({ room: defineRoom({ tickRate: 20,}), dataDir: mkdtempSync(join(tmpdir(), "irt-dial-")), port: 0 });
    const router = server.url;
    await server.close();
    await expect(dialWebSocket(`${router}/demo/r1`)).rejects.toThrow(`WebSocket to ${router.replace("http://", "ws://")}/demo/r1 closed with`);
  });
});

describe("native rooms", () => {
  // Plays a native room by hand: welcome, then a full state update, as the room host sends them.
  async function fakeRoom() {
    const clock = new TestClock();
    let transport!: Transport;
    const sent: ClientMessage[] = [];
    const dial: Dial = async () => {
      transport = { send: (data) => void sent.push(decodeClient(data)), close: () => {}, onmessage: () => {}, onclose: () => {} };
      return transport;
    };
    const client = new RoomClient("https://rooms.irt.io/p/r", dev({ token: "t", clock, dial }));
    await clock.advance(0);
    const deliver = (m: Parameters<typeof encodeServer>[0]) => transport.onmessage(encodeServer(m));
    const json = (v: unknown) => new TextEncoder().encode(JSON.stringify(v));
    deliver({ type: "welcome", connection: 1, player: "alice", guestToken: "", generation: 1, tickRate: 20, tick: 0, version: PROTOCOL_VERSION });
    return { client, clock, sent, deliver, json, drop: () => transport.onclose(1006, "network dropped") };
  }
  const update = (client: RoomClient) => {
    const [shared, priv] = client.schema.kinds;
    const [part] = packParts(1, 1, 1, true, [encodeEnter(client.schema, shared!, 0, []), encodeEnter(client.schema, priv!, 1, [])]);
    return part!;
  };

  it("gives each message its sender, held ones before ready included", async () => {
    const { client, clock, deliver, json } = await fakeRoom();
    const got: unknown[] = [];
    client.addEventListener("message", (e) => got.push([e.data, e.from, e.unreliable]));
    deliver({ type: "message", flags: FLAG_JSON, from: "bob", payload: json("early") });
    deliver({ type: "state", part: update(client) });
    await client.ready;
    await clock.advance(0);
    deliver({ type: "unreliable", flags: FLAG_JSON, from: "carol", payload: json("late") });
    deliver({ type: "message", flags: FLAG_JSON, from: "", payload: json("api") });
    deliver({ type: "message", flags: FLAG_JSON, payload: json("room") });
    expect(got).toEqual([
      ["early", "bob", false],
      ["late", "carol", true],
      ["api", "", false],
      ["room", undefined, false],
    ]);
    client.close();
  });

  it("queues reliable messages sent while reconnecting and sends them in order once open, dropping unreliable ones", async () => {
    const { client, clock, sent, deliver, json, drop } = await fakeRoom();
    deliver({ type: "state", part: update(client) });
    await client.ready;
    drop();
    expect(client.readyState).toBe("reconnecting");
    client.send("first");
    client.send({ at: 1 }, { unreliable: true });
    client.send("second");
    await clock.advance(1000);
    const before = sent.length;
    deliver({ type: "welcome", connection: 2, player: "alice", guestToken: "", generation: 2, tickRate: 20, tick: 0, version: PROTOCOL_VERSION });
    expect(sent.slice(before).filter((m) => m.type === "message" || m.type === "unreliable")).toEqual([]);
    const [part] = packParts(1, 1, 2, true, [encodeEnter(client.schema, client.schema.kinds[0]!, 0, []), encodeEnter(client.schema, client.schema.kinds[1]!, 1, [])]);
    deliver({ type: "state", part: part! });
    expect(sent.filter((m) => m.type === "message" || m.type === "unreliable")).toMatchObject([
      { type: "message", payload: json("first") },
      { type: "message", payload: json("second") },
    ]);
    client.close();
  });

  it("drops the queued messages when the client closes instead of reopening", async () => {
    const { client, clock, sent, deliver, drop } = await fakeRoom();
    deliver({ type: "state", part: update(client) });
    await client.ready;
    drop();
    client.send("lost");
    client.close();
    await clock.advance(1000);
    expect(sent.filter((m) => m.type === "message")).toEqual([]);
  });

  it("sends an ArrayBuffer, a typed array and a DataView as bytes", async () => {
    const { client, sent, deliver } = await fakeRoom();
    deliver({ type: "state", part: update(client) });
    await client.ready;
    const words = new Uint16Array([1, 2]);
    client.send(words.buffer);
    client.send(words);
    client.send(new DataView(new Uint8Array([9, 8, 7]).buffer, 1, 2));
    const bytes = new Uint8Array(words.buffer);
    expect(sent.filter((m) => m.type === "message")).toMatchObject([
      { flags: 0, payload: bytes },
      { flags: 0, payload: bytes },
      { flags: 0, payload: new Uint8Array([8, 7]) },
    ]);
    client.close();
  });

  it("throws a TypeError for a message or args JSON can't carry, without sending it", async () => {
    const { client, sent, deliver } = await fakeRoom();
    deliver({ type: "state", part: update(client) });
    await client.ready;
    expect(thrown(() => client.send(new Map([["a", 1]])))).toBeInstanceOf(TypeError);
    expect(thrown(() => client.send({ hits: [1, NaN] }))).toMatchObject({ message: "send()'s message.hits[1] is NaN, which JSON can't carry" });
    expect(thrown(() => client.send({ onHit: () => {} }))).toBeInstanceOf(TypeError);
    expect(thrown(() => client.send({ raw: new Uint8Array(2) }))).toBeInstanceOf(TypeError);
    const loop: Record<string, unknown> = {};
    loop.self = loop;
    expect(thrown(() => client.send(loop))).toBeInstanceOf(TypeError);
    expect(thrown(() => (client.calls as Record<string, (args: unknown) => unknown>).save!(new Set([1])))).toBeInstanceOf(TypeError);
    client.send({ at: new Date(0), skip: undefined, pos: new (class { x = 1 })() });
    expect(sent.filter((m) => m.type === "message" || m.type === "call")).toHaveLength(1);
    client.close();
  });

  it("names an abort from AbortSignal.timeout a TimeoutError, with the signal's reason as its cause", async () => {
    const { client, deliver } = await fakeRoom();
    deliver({ type: "state", part: update(client) });
    await client.ready;
    const signal = AbortSignal.abort(new DOMException("signal timed out", "TimeoutError"));
    const e = (await (client.calls as Record<string, (args: unknown, o: object) => Promise<unknown>>).slow!(undefined, { signal }).catch((e: unknown) => e)) as IrtError;
    expect(e).toMatchObject({ name: "TimeoutError", code: 0, message: "call slow timed out" });
    expect(e.cause).toBe(signal.reason);
    client.close();
  });

  it("keeps a lobby's state in lobby, and makes its calls with setLobbyReady, startCountdown and cancelCountdown", async () => {
    const { client, sent, deliver } = await fakeRoom();
    deliver({ type: "state", part: update(client) });
    await client.ready;
    expect(client.lobby).toBeUndefined();
    deliver({ type: "lobby", lobby: { phase: "waiting", ready: [], startsAt: null, min: 2, max: 4, failed: null } });
    expect(client.lobby).toMatchObject({ phase: "waiting", max: 4 });
    void client.setLobbyReady(true).catch(() => {});
    void client.startCountdown().catch(() => {});
    void client.cancelCountdown().catch(() => {});
    expect(sent.filter((m) => m.type === "call").map((m) => (m as { name: string }).name)).toEqual(["ready", "start", "cancel"]);
    client.close();
  });

  it("keeps its connection details read-only", async () => {
    const { client } = await fakeRoom();
    expect(() => {
      (client as { readyState: string }).readyState = "open";
    }).toThrow(TypeError);
    expect(client.player).toBe("alice");
    client.close();
  });

  it("follows the leader and calls lead with the player ID as JSON", async () => {
    const { client, clock, sent, deliver, json } = await fakeRoom();
    deliver({ type: "state", part: update(client) });
    await client.ready;
    const leaders: (string | undefined)[] = [];
    client.presence.addEventListener("leader", () => leaders.push(client.presence.leader));
    expect(client.presence.leader).toBeUndefined();
    deliver({ type: "leader", player: "alice" });
    deliver({ type: "leader", player: "alice" });
    deliver({ type: "leader", player: "" });
    expect(leaders).toEqual(["alice", undefined]);
    const led = client.lead("bob");
    const call = sent.find((m) => m.type === "call")!;
    expect(call).toMatchObject({ type: "call", name: "lead", flags: FLAG_JSON, payload: json("bob") });
    deliver({ type: "reply", id: (call as { id: number }).id, flags: FLAG_JSON, payload: json(null) });
    await expect(led).resolves.toBeUndefined();
    const refused = client.lead("carol");
    const second = sent.filter((m) => m.type === "call")[1] as { id: number };
    deliver({ type: "error", id: second.id, message: "only the leader can pass the lead" });
    await expect(refused).rejects.toMatchObject({ code: 422 });
    await clock.advance(0);
    client.close();
  });

  it("forgets the leader when the connection drops and when it closes", async () => {
    const { client, clock, deliver, drop } = await fakeRoom();
    deliver({ type: "state", part: update(client) });
    await client.ready;
    const leaders: (string | undefined)[] = [];
    client.presence.addEventListener("leader", () => leaders.push(client.presence.leader));
    deliver({ type: "leader", player: "bob" });
    drop();
    expect(client.readyState).toBe("reconnecting");
    expect(client.presence.leader).toBeUndefined();
    await clock.advance(1000);
    deliver({ type: "welcome", connection: 2, player: "alice", guestToken: "", generation: 1, tickRate: 20, tick: 0, version: PROTOCOL_VERSION });
    deliver({ type: "state", part: update(client) });
    deliver({ type: "leader", player: "bob" });
    client.close();
    expect(leaders).toEqual(["bob", undefined, "bob", undefined]);
  });

  it("sends a message to listed players, 1 to 16 of them", async () => {
    const { client, sent, deliver, json } = await fakeRoom();
    deliver({ type: "state", part: update(client) });
    await client.ready;
    client.send({ hi: 1 }, { to: ["bob", "carol"], unreliable: true });
    expect(sent.at(-1)).toEqual({ type: "unreliable", flags: FLAG_JSON, to: ["bob", "carol"], payload: json({ hi: 1 }) });
    expect(() => client.send("x", { to: [] })).toThrow(RangeError);
    expect(() => client.send("x", { to: Array.from({ length: 17 }, (_, i) => `p${i}`) })).toThrow(/1 to 16/);
    client.close();
  });
});

describe("sleeping rooms", () => {
  // Plays the router by hand: welcome and a full update, then `sleeping` and the wake's welcome.
  async function fakeRouter() {
    const clock = new TestClock();
    let transport!: Transport;
    const sent: ClientMessage[] = [];
    const dial: Dial = async () => {
      transport = { send: (data) => void sent.push(decodeClient(data)), close: () => {}, onmessage: () => {}, onclose: () => {} };
      return transport;
    };
    const schema = defineSchema({ calls: defineCalls<{ roll(): number }>() });
    const client = new RoomClient("https://rooms.irt.io/p/r", dev({ token: "t", clock, dial, schema }));
    await clock.advance(0);
    const deliver = (m: Parameters<typeof encodeServer>[0]) => transport.onmessage(encodeServer(m));
    const welcome = (generation: number) =>
      deliver({ type: "welcome", connection: generation, player: "alice", guestToken: "", generation, tickRate: 20, tick: 0, version: PROTOCOL_VERSION });
    const update = (generation: number) => {
      const [shared, priv] = client.schema.kinds;
      const [part] = packParts(1, 1, generation, true, [encodeEnter(client.schema, shared!, 0, []), encodeEnter(client.schema, priv!, 1, [])]);
      deliver({ type: "state", part: part! });
    };
    welcome(1);
    update(1);
    await client.ready;
    const events: string[] = [];
    for (const e of ["sleep", "wake", "open"] as const) client.addEventListener(e, () => events.push(e));
    return { client, clock, sent, deliver, welcome, update, events };
  }

  it("say so, keep a call sent while asleep for the wake, and wake after the full update", async () => {
    const { client, sent, deliver, welcome, update, events } = await fakeRouter();
    deliver({ type: "sleeping" });
    expect(client.asleep).toBe(true);
    expect(client.readyState).toBe("open");
    expect(events).toEqual(["sleep"]);
    const reply = client.calls.roll();
    const call = sent.find((m) => m.type === "call");
    expect(call).toBeDefined();
    welcome(2);
    expect(client.asleep).toBe(false);
    deliver({ type: "reply", id: (call as { id: number }).id, flags: FLAG_JSON, payload: new TextEncoder().encode("6") });
    await expect(reply).resolves.toBe(6);
    expect(events).toEqual(["sleep"]);
    update(2);
    expect(events).toEqual(["sleep", "wake"]);
    client.close();
  });

  it("don't take the router's pongs while asleep for the room's tick", async () => {
    const { client, deliver } = await fakeRouter();
    const before = client.serverTick();
    deliver({ type: "sleeping" });
    deliver({ type: "pong", clientTime: 0, tick: 0, serverTime: 1 });
    expect(client.serverTick()).toBeCloseTo(before, 6);
    client.close();
  });

  it("ping every 15 seconds while asleep, and every 2 again from the wake", async () => {
    const { client, clock, sent, deliver, welcome } = await fakeRouter();
    const pings = () => sent.filter((m) => m.type === "ping").length;
    const pingsOver = async (ms: number) => {
      const before = pings();
      await clock.advance(ms);
      return pings() - before;
    };
    await clock.advance(1000);
    expect(await pingsOver(4000)).toBe(2);
    deliver({ type: "sleeping" });
    expect(await pingsOver(14_999)).toBe(0);
    expect(await pingsOver(1)).toBe(1);
    expect(await pingsOver(30_000)).toBe(2);
    welcome(2);
    await clock.advance(1000);
    expect(await pingsOver(4000)).toBe(2);
    client.close();
  });

  it("still fail calls on a welcome without sleeping, as for a restart", async () => {
    const { client, sent, welcome, events } = await fakeRouter();
    const reply = client.calls.roll();
    expect(sent.some((m) => m.type === "call")).toBe(true);
    welcome(2);
    await expect(reply).rejects.toMatchObject({ message: expect.stringContaining("the room restarted") });
    expect(events).toEqual([]);
    client.close();
  });
});

/** A client whose router the test plays by hand: `join` welcomes it with a full update, `drop` ends its connection. */
function fakeConnection<S extends Kind<any> = Kind, P extends Kind<any> = Kind, C extends Calls<any> = Calls>(schema?: Schema<S, P, C>) {
  const clock = new TestClock();
  let transport!: Transport;
  const dial: Dial = async () => {
    transport = {
      kind: "websocket",
      send: () => {},
      close: () => {},
      onmessage: () => {},
      onclose: () => {},
    };
    return transport;
  };
  const client = new RoomClient<S, P, C>("https://rooms.irt.io/p/r", dev({ token: "t", clock, dial, schema }));
  const deliver = (m: Parameters<typeof encodeServer>[0]) => transport.onmessage(encodeServer(m));
  const join = (generation: number) => {
    deliver({ type: "welcome", connection: generation, player: "alice", guestToken: "", generation, tickRate: 20, tick: 0, version: PROTOCOL_VERSION });
    const [shared, priv] = client.schema.kinds;
    const [part] = packParts(1, 1, generation, true, [encodeEnter(client.schema, shared!, 0, []), encodeEnter(client.schema, priv!, 1, [])]);
    deliver({ type: "state", part: part! });
  };
  const message = (data: unknown, unreliable = false) => deliver({ type: unreliable ? "unreliable" : "message", flags: FLAG_JSON, payload: new TextEncoder().encode(JSON.stringify(data)) });
  return { client, clock, deliver, join, message, drop: (code = 1006, reason = "network dropped") => transport.onclose(code, reason) };
}

/** What `fn` throws. */
function thrown(fn: () => unknown): unknown {
  try {
    fn();
  } catch (e) {
    return e;
  }
  throw new Error("it didn't throw");
}

describe("events", () => {
  it("fire open with reconnected false before connect resolves, then reconnecting and open with reconnected true after a drop", async () => {
    const { client, clock, join, drop } = fakeConnection();
    const events: string[] = [];
    client.addEventListener("open", (e) => events.push(`open ${e.reconnected} ${client.readyState}`));
    client.addEventListener("reconnecting", (e) => events.push(`reconnecting ${e.code} ${e.reason} ${e.wasClean} ${client.readyState}`));
    let seenWhenReady: string[] = [];
    void client.ready.then(() => (seenWhenReady = [...events]));
    await clock.advance(0);
    join(1);
    await client.ready;
    expect(seenWhenReady).toEqual(["open false open"]);
    drop();
    await clock.advance(10_000);
    join(1);
    expect(events).toEqual(["open false open", "reconnecting 1006 network dropped false reconnecting", "open true open"]);
    client.close();
  });

  it("fire close with wasClean and no error on close(), once", async () => {
    const { client, clock, join } = fakeConnection();
    const closes: RoomCloseEvent[] = [];
    client.addEventListener("close", (e) => closes.push(e));
    await clock.advance(0);
    join(1);
    await client.ready;
    client.close();
    client.close();
    expect(closes).toHaveLength(1);
    expect(closes[0]).toMatchObject({ type: "close", code: 1000, wasClean: true, error: undefined });
    expect(client.readyState).toBe("closed");
  });

  it("fire close with the error, named for its close code, when the router ends the connection for good", async () => {
    const { client, clock, join, drop } = fakeConnection();
    const closes: RoomCloseEvent[] = [];
    client.addEventListener("close", (e) => closes.push(e));
    await clock.advance(0);
    join(1);
    await client.ready;
    drop(CloseCode.Kicked, "spamming");
    expect(closes).toHaveLength(1);
    expect(closes[0]).toMatchObject({ code: 4006, reason: "spamming", wasClean: false });
    expect(closes[0]!.error).toBeInstanceOf(IrtError);
    expect(closes[0]!.error).toMatchObject({ name: "NotAllowedError", code: 4006, reason: "spamming" });
  });

  it("reject connect with the error the close event carries when refused before opening", async () => {
    const { client, clock, drop } = fakeConnection();
    const closes: RoomCloseEvent[] = [];
    client.addEventListener("close", (e) => closes.push(e));
    await clock.advance(0);
    drop(CloseCode.RoomNotFound, "");
    const error = await client.ready.catch((e: unknown) => e);
    expect(error).toMatchObject({ name: "NotFoundError", code: 4002 });
    expect(closes[0]!.error).toBe(error);
  });

  it("reject connect with an AbortError when closed before opening", async () => {
    const { client, clock } = fakeConnection();
    await clock.advance(0);
    client.close();
    await expect(client.ready).rejects.toMatchObject({ name: "AbortError" });
  });

  it("reject connect with an AbortError when its signal aborts, and fire close", async () => {
    const clock = new TestClock();
    const aborting = new AbortController();
    const client = new RoomClient("https://rooms.irt.io/p/r", dev({ token: "t", clock, dial: () => new Promise(() => {}), signal: aborting.signal }));
    const closes: RoomCloseEvent[] = [];
    client.addEventListener("close", (e) => closes.push(e));
    aborting.abort("left the menu");
    await expect(client.ready).rejects.toMatchObject({ name: "AbortError", code: 0, cause: "left the menu" });
    expect(closes.map((e) => e.error?.name)).toEqual(["AbortError"]);
    expect(client.readyState).toBe("closed");
  });

  it("give reliable messages that came before any message listener to the listeners added with the first, once", async () => {
    const { client, clock, join, message } = fakeConnection();
    await clock.advance(0);
    message("before ready");
    join(1);
    await client.ready;
    message("after ready");
    message("lost", true);
    const first: unknown[] = [];
    const second: unknown[] = [];
    client.addEventListener("message", (e) => first.push(e.data));
    client.addEventListener("message", (e) => second.push(e.data));
    expect(first).toEqual([]);
    await Promise.resolve();
    expect(first).toEqual(["before ready", "after ready"]);
    expect(second).toEqual(first);
    const later: unknown[] = [];
    client.addEventListener("message", (e) => later.push(e.data));
    await Promise.resolve();
    message("live", true);
    expect(later).toEqual(["live"]);
    expect(first).toEqual(["before ready", "after ready", "live"]);
    client.close();
  });

  it("stop reaching a listener once its signal aborts", async () => {
    const { client, clock, join, message } = fakeConnection();
    await clock.advance(0);
    join(1);
    await client.ready;
    const listening = new AbortController();
    const got: unknown[] = [];
    client.addEventListener("message", (e) => got.push(e.data), { signal: listening.signal });
    await Promise.resolve();
    message(1);
    listening.abort();
    message(2);
    expect(got).toEqual([1]);
    client.close();
  });

  it("throw an InvalidStateError from send and calls before the client is open", async () => {
    const { client, clock } = fakeConnection(defineSchema({ calls: defineCalls<{ roll(): number }>() }));
    await clock.advance(0);
    expect(thrown(() => client.send("hi"))).toMatchObject({ name: "InvalidStateError", code: 0 });
    expect(thrown(() => client.calls.roll())).toMatchObject({ name: "InvalidStateError", code: 0 });
    client.close();
  });
});

describe("room.calls", () => {
  const schema = defineSchema({ calls: defineCalls({ buy: call({ item: "string" }).returns<{ coins: number }>(), stall: call() }) });
  const shop = defineRoom({
    tickRate: 20,
    schema,
    calls: {
      buy: ({ item }, { connection }) => ({ coins: item.length + connection.player.length }),
      stall: () => new Promise<void>(() => {}),
    },
  });

  it("are typed by the schema's calls and resolve to the room's reply", async () => {
    const room = testRoom(shop);
    const alice = await room.connect({ player: "alice" });
    expectTypeOf(alice.client.calls.buy).parameter(0).toEqualTypeOf<{ item: string }>();
    expectTypeOf(alice.client.calls.buy).returns.resolves.toEqualTypeOf<{ coins: number }>();
    // @ts-expect-error a call the schema doesn't declare
    expect(alice.client.calls.sell).toBeTypeOf("function");
    expect(await alice.client.calls.buy({ item: "sword" })).toEqual({ coins: 10 });
  });

  it("reject with an OperationError, status 422, for args the schema refuses, without sending them", async () => {
    const room = testRoom(shop);
    const alice = await room.connect({ player: "alice" });
    await expect(alice.client.calls.buy({ item: 3 } as never)).rejects.toMatchObject({ name: "OperationError", code: 422 });
    expect(alice.client.stats.sent.call).toBeUndefined();
  });

  it("reject with an AbortError when their signal aborts, and at once for one already aborted", async () => {
    const room = testRoom(shop);
    const alice = await room.connect({ player: "alice" });
    const aborting = new AbortController();
    const stalled = alice.client.calls.stall(undefined, { signal: aborting.signal });
    expect(alice.client.unsettled.calls).toEqual(["stall"]);
    aborting.abort("gave up");
    await expect(stalled).rejects.toMatchObject({ name: "AbortError", code: 0, cause: "gave up" });
    expect(alice.client.unsettled.calls).toEqual([]);
    await expect(alice.client.calls.buy({ item: "sword" }, { signal: aborting.signal })).rejects.toMatchObject({ name: "AbortError" });
    expect(alice.client.stats.sent.call!.messages).toBe(1);
  });

  it("reject with a TimeoutError after their timeout", async () => {
    const room = testRoom(shop);
    const alice = await room.connect({ player: "alice" });
    const outcome = alice.client.calls.stall(undefined, { timeout: 500 }).catch((e: unknown) => e);
    await room.host.advance(499);
    expect(alice.client.unsettled.calls).toEqual(["stall"]);
    await room.host.advance(1);
    expect(await outcome).toMatchObject({ name: "TimeoutError", code: 0, message: "call stall got no reply within 500 ms" });
  });

  it("reject with a NetworkError when the connection drops before the reply", async () => {
    const room = testRoom(shop);
    const alice = await room.connect({ player: "alice" });
    const stalled = alice.client.calls.stall();
    alice.drop();
    await expect(stalled).rejects.toMatchObject({ name: "NetworkError", code: 0 });
  });

  it("reject with an InvalidStateError after the client closed", async () => {
    const room = testRoom(shop);
    const alice = await room.connect({ player: "alice" });
    await alice.close();
    await expect(alice.client.calls.buy({ item: "sword" })).rejects.toMatchObject({ name: "InvalidStateError" });
  });
});

describe("IrtError", () => {
  it("is named for its close code or HTTP status with the web's error names", () => {
    const names: Record<number, string> = {
      0: "NetworkError",
      4000: "NotSupportedError",
      4001: "NotAllowedError",
      4002: "NotFoundError",
      4003: "QuotaExceededError",
      4004: "VersionError",
      4005: "QuotaExceededError",
      4006: "NotAllowedError",
      4007: "OperationError",
      4009: "QuotaExceededError",
      4010: "TimeoutError",
      4011: "InvalidStateError",
      4012: "InvalidStateError",
      4013: "NotAllowedError",
      4014: "NotAllowedError",
      4015: "NotSupportedError",
      401: "NotAllowedError",
      403: "NotAllowedError",
      404: "NotFoundError",
      422: "OperationError",
      429: "QuotaExceededError",
      500: "OperationError",
    };
    const got = Object.fromEntries(Object.keys(names).map((code) => [code, new IrtError(Number(code), "failed").name]));
    expect(got).toEqual(Object.fromEntries(Object.entries(names)));
  });

  it("takes a name its code can't say, and stays an Error with its code and reason", () => {
    const e = new IrtError(0, "connecting was aborted", "left the menu", "AbortError");
    expect(e).toBeInstanceOf(Error);
    expect(e).not.toBeInstanceOf(DOMException);
    expect([e.name, e.code, e.reason, e.message]).toEqual(["AbortError", 0, "left the menu", "connecting was aborted"]);
    expect(String(e)).toBe("AbortError: connecting was aborted");
  });
});

describe("connection details", () => {
  const fakeRouter = async () => fakeConnection();

  it("times the join from construction, and says when the router started the room on the way", async () => {
    const { client, clock, deliver, join } = await fakeRouter();
    expect(client.joinTime).toBeUndefined();
    await clock.advance(200);
    deliver({ type: "status", status: "waking" });
    await clock.advance(1200);
    join(1);
    await client.ready;
    expect(client.joinTime).toEqual({ ms: 1400, started: true });
    client.close();
  });

  it("times a reconnect from the drop", async () => {
    const { client, clock, join, drop } = await fakeRouter();
    await clock.advance(50);
    join(1);
    expect(client.joinTime).toEqual({ ms: 50, started: false });
    await clock.advance(5000);
    drop();
    await clock.advance(1000);
    join(1);
    expect(client.joinTime!.ms).toBe(1000);
    client.close();
  });

  it("takes the transport's kind and the round trips' mean deviation as jitter", async () => {
    const { client, clock, deliver, join } = await fakeRouter();
    await clock.advance(0);
    expect(client.transportKind).toBe("websocket");
    join(1);
    for (const rtt of [40, 60, 40, 60]) deliver({ type: "pong", clientTime: clock.now() - rtt, tick: 1, serverTime: 0 });
    expect(client.rtt).toBe(40);
    expect(client.jitter).toBe(10);
    client.close();
  });
});

describe("owner writes", () => {
  const Dot = entity("dot", { x: "f32" }, { writable: ["x"] });
  const dots = defineRoom({ tickRate: 20,
    schema: defineSchema({ entities: [Dot], calls: defineCalls<{ ping(): void }>() }),
    onJoin(conn, { room }) {
      room.entities.create(Dot, {}, { owner: conn.player });
    },
    calls: { ping() {} },
  });

  async function joined() {
    const room = testRoom(dots);
    const alice = await room.connect({ player: "alice" });
    await room.host.tick();
    const writes = () => alice.client.stats.sent.write?.messages ?? 0;
    return { room, alice, dot: alice.mine(Dot)[0]!, writes };
  }

  it("sends pending writes on flush, and not again at the next tick", async () => {
    const { room, dot, alice, writes } = await joined();
    dot.x = 3;
    alice.client.flush();
    expect(writes()).toBe(1);
    await room.host.tick(2);
    expect(writes()).toBe(1);
    expect([...room.live.entities.all(Dot)][0]!.x).toBe(3);
  });

  it("sends nothing on flush, or before a call, with no pending writes", async () => {
    const { room, alice, writes } = await joined();
    alice.client.flush();
    await alice.client.calls.ping();
    await room.host.tick();
    expect(writes()).toBe(0);
    expect(alice.client.stats.sent.call!.messages).toBe(1);
  });

  it("sends pending writes before a call or message", async () => {
    const { dot, alice, writes } = await joined();
    dot.x = 1;
    void alice.client.calls.ping();
    expect(writes()).toBe(1);
    dot.x = 2;
    alice.send("hi");
    expect(writes()).toBe(2);
  });

  it("sends pending writes before closing, so the room has them in onLeave", async () => {
    const { room, dot, alice, writes } = await joined();
    dot.x = 4;
    await alice.close();
    expect(writes()).toBe(1);
    expect([...room.live.entities.all(Dot)][0]!.x).toBe(4);
  });

  it("drops writes not yet sent when the connection drops, and takes the room's values again", async () => {
    const kept = defineRoom({ tickRate: 20,
      schema: defineSchema({ entities: [Dot] }),
      onJoin(conn, { room }) {
        if (room.entities.ownedBy(conn.player, Dot).next().done) room.entities.create(Dot, {}, { owner: conn.player });
      },
    });
    const room = testRoom(kept);
    const alice = await room.connect({ player: "alice" });
    await room.host.tick();
    alice.mine(Dot)[0]!.x = 5;
    alice.drop();
    await alice.reconnected();
    await room.host.tick();
    alice.client.flush();
    await room.host.tick();
    expect(alice.client.stats.sent.write?.messages ?? 0).toBe(0);
    expect([...room.live.entities.all(Dot)].map((d) => d.x)).toEqual([0]);
    expect(alice.mine(Dot).map((d) => d.x)).toEqual([0]);
  });

  it("sends many writes within a tick as one write message", async () => {
    const { room, dot, writes } = await joined();
    for (let i = 1; i <= 5; i++) dot.x = i;
    await room.host.tick();
    expect(writes()).toBe(1);
    expect([...room.live.entities.all(Dot)][0]!.x).toBe(5);
  });
});

describe("CallsOf", () => {
  it("types a schema's calls as the functions on room.calls, from call() or signatures", async () => {
    const declared = defineSchema({ calls: defineCalls({ buy: call({ item: "string" }).returns<{ coins: number }>(), ping: call() }) });
    expectTypeOf<CallsOf<typeof declared>>().toEqualTypeOf<{
      buy: (args: { item: string }, opts?: CallOptions) => Promise<{ coins: number }>;
      ping: (args?: undefined, opts?: CallOptions) => Promise<void>;
    }>();
    const signed = defineSchema({ calls: defineCalls<{ roll(args: { sides: number }): number; save(args: Uint8Array): Promise<void>; who(): string }>() });
    expectTypeOf<CallsOf<typeof signed>>().toEqualTypeOf<{
      roll: (args: { sides: number }, opts?: CallOptions) => Promise<number>;
      save: (args: Uint8Array, opts?: CallOptions) => Promise<void>;
      who: (args?: undefined, opts?: CallOptions) => Promise<string>;
    }>();
    const none = defineSchema({});
    expectTypeOf<CallsOf<typeof none>>().toEqualTypeOf<{}>();

    const room = testRoom(defineRoom({ tickRate: 20, schema: declared, calls: { buy: ({ item }) => ({ coins: item.length }), ping() {} } }));
    const alice = await room.connect({ player: "alice" });
    expectTypeOf(alice.client.calls).toEqualTypeOf<CallsOf<typeof declared>>();
    expect(await alice.client.calls.buy({ item: "sword" })).toEqual({ coins: 5 });
  });
});

describe("the default dial", () => {
  it("remembers for the tab that WebTransport failed once WebSocket connects, and goes straight to WebSocket after", async () => {
    const session = new Map<string, string>();
    let tries = 0;
    vi.stubGlobal("sessionStorage", { getItem: (k: string) => session.get(k) ?? null, setItem: (k: string, v: string) => session.set(k, v) });
    vi.stubGlobal(
      "WebTransport",
      class {
        readonly ready = Promise.reject(new Error("UDP is blocked"));
        constructor() {
          tries++;
        }
        close() {}
      },
    );
    vi.stubGlobal(
      "WebSocket",
      class {
        onopen: (() => void) | undefined;
        constructor() {
          queueMicrotask(() => this.onopen?.());
        }
        close() {}
      },
    );
    try {
      vi.resetModules();
      const { defaultDial } = await import("./transport.js");
      expect((await defaultDial("https://rooms.irt.io/p/r")).kind).toBe("websocket");
      await defaultDial("https://rooms.irt.io/p/r");
      expect(tries).toBe(1);
      expect(session.get("irt.webtransport-failed")).toBe("1");
      vi.resetModules();
      const reloaded = await import("./transport.js");
      await reloaded.defaultDial("https://rooms.irt.io/p/r");
      expect(tries).toBe(1);
    } finally {
      vi.unstubAllGlobals();
    }
  });
});
